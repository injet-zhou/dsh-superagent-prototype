/** Architectural and contract invariants previously stated only in prose docs (`007`, `008`, `009`). */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SettingsSchema, policyVersion } from '../src/policy.ts'
import { discordKind } from '../src/sources/discord.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { wecomKind } from '../src/sources/wecom.ts'

const ROOT = join(import.meta.dirname, '..')
const SRC = join(ROOT, 'src')

const tsFiles = (directory: string): string[] => readdirSync(join(SRC, directory), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map(entry => relative(SRC, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  .sort()

const read = (path: string): string => readFileSync(join(SRC, path), 'utf8')

/** All ES module import/export specifiers in a source file, with whether the statement is `import type`. */
function importsOf(source: string): { specifier: string; typeOnly: boolean }[] {
  const found: { specifier: string; typeOnly: boolean }[] = []
  for (const match of source.matchAll(/^[ \t]*(?:import|export)\s+(type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/gm)) {
    found.push({ specifier: match[2]!, typeOnly: !!match[1] })
  }
  return found
}

describe('layer import boundaries', () => {
  it('keeps src/core pure: only relative ./ imports and node:crypto, no I/O or dynamic imports', () => {
    const violations: string[] = []
    for (const file of tsFiles('core')) {
      const source = read(file)
      for (const { specifier } of importsOf(source)) {
        if (!specifier.startsWith('./') && specifier !== 'node:crypto') violations.push(`${file} imports ${specifier}`)
      }
      for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (!match[1]!.startsWith('./')) violations.push(`${file} imports ${match[1]}`)
      }
      if (/\bfetch\s*\(/.test(source)) violations.push(`${file} uses fetch()`)
    }
    expect(violations).toEqual([])
  })

  it('prevents src/sources from importing src/app, src/client, src/executor or reading process.env directly', () => {
    const violations: string[] = []
    for (const file of tsFiles('sources')) {
      const source = read(file)
      for (const { specifier } of importsOf(source)) {
        if (/^\.\.\/(?:app|client|executor)(?:\/|$)/.test(specifier)) violations.push(`${file} imports ${specifier}`)
      }
      if (/\bprocess\.env\b/.test(source)) violations.push(`${file} reads process.env directly`)
    }
    expect(violations).toEqual([])
  })

  it('requires every Source plugin entry to mount through mountSource rather than registering directly', () => {
    for (const file of ['sources/github.ts', 'sources/feishu.ts', 'sources/discord.ts', 'sources/wecom.ts']) {
      const source = read(file)
      expect(source, file).toContain('mountSource(')
      expect(source, file).not.toMatch(/\.orchestrator\.sources\.register\s*\(|\brepositoryHosts\s*\(/)
    }
  })

  it('restricts src/client value imports from ../ to the shared pure-helper allowlist', () => {
    const allowed = new Set([
      '../admission.ts', '../limits.ts', '../setup.ts', '../navigation.ts', '../workspace.ts',
      '../sources/host.ts', '../core/errors.ts', '../core/reasons.ts', '../app/api.ts',
    ])
    const violations: string[] = []
    for (const file of tsFiles('client')) {
      for (const { specifier, typeOnly } of importsOf(read(file))) {
        if (!typeOnly && specifier.startsWith('../') && !allowed.has(specifier)) {
          violations.push(`${file} value-imports ${specifier}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('keeps DshMemoryAnalyzer tool-free and isolated from Sessions/Agents/Executor, and keeps Reviews isolated from Memory', () => {
    const analyzer = read('app/memory/dsh-analyzer.ts')
    for (const { specifier } of importsOf(analyzer)) {
      expect(specifier).not.toMatch(/@deepseek-ai\/dsh-agent|\bsessions\.ts$|\bexecutor\//)
    }
    const reviews = read('app/reviews.ts')
    for (const { specifier } of importsOf(reviews)) {
      expect(specifier).not.toMatch(/\bmemory\b/)
    }
    expect(reviews).not.toContain('orchestrator_memory_search')
  })
})

describe('single-writer SQLite discipline', () => {
  const allSrc = tsFiles('.')

  it('restricts raw .db. access to store, migration, effects and memory storage modules', () => {
    const allowed = new Set([
      'app/store.ts', 'app/migration.ts', 'app/effects.ts',
      'app/memory/store.ts', 'app/memory/service.ts', 'app/memory/capture.ts', 'app/memory/dreaming.ts',
    ])
    const violations = allSrc.filter(file => !allowed.has(file) && /\.db\./.test(read(file)))
    expect(violations).toEqual([])
  })

  it('restricts outbox receipt mutations to src/app/outbox.ts', () => {
    const allowed = new Set(['app/outbox.ts', 'app/store.ts'])
    const violations = allSrc.filter(file => !allowed.has(file) && /\.receipts\.(?:add|settle|withdraw)\s*\(/.test(read(file)))
    expect(violations).toEqual([])
  })

  it('restricts store.saveSettings calls to store, settings, and application chat transfers', () => {
    const allowed = new Set(['app/store.ts', 'app/settings.ts', 'app/applications/service.ts'])
    const violations = allSrc.filter(file => !allowed.has(file) && /\.saveSettings\s*\(/.test(read(file)))
    expect(violations).toEqual([])
  })
})

describe('SourceKind and Policy contracts', () => {
  const kinds = [githubKind, feishuKind, discordKind, wecomKind] as const

  it('namespaces every Source environment variable under DSH_SUPERAGENT_ without exposing secrets', () => {
    for (const kind of kinds) {
      for (const variable of kind.environment?.variables ?? []) {
        expect(variable.key).toMatch(/^DSH_SUPERAGENT_[A-Z0-9_]+$/)
        expect(variable.key).not.toMatch(/TOKEN|SECRET|PASSWORD|API_KEY/)
      }
    }
  })

  it('defaults SourceKind scope to not listening on arbitrary unlisted conversations', () => {
    for (const kind of [feishuKind, discordKind, wecomKind]) {
      const defaults = kind.schema.parse({})
      const result = kind.scope!({ meta: { chatId: 'unlisted_chat', channelId: '999999', direct: false } }, defaults as never)
      expect(result.listened, kind.kind).toBe(false)
    }
  })

  it('keeps policyVersion invariant to any memory configuration change', () => {
    const base = SettingsSchema.parse({})
    const modified = SettingsSchema.parse({
      ...base,
      memory: {
        enabled: true,
        retrieval: true,
        autoCapture: true,
        dreaming: true,
        dailyCallBudget: 500,
        consolidationReservedCalls: 50,
        analyzerModel: { provider: 'demo', model: 'demo-model', reasoningEffort: 'low' },
      },
    })
    expect(policyVersion(modified)).toBe(policyVersion(base))
  })
})
