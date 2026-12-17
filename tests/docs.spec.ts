import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = join(ROOT, 'docs')
const SRC = join(ROOT, 'src')
const NUMBERED = /^(\d{3})-[a-z0-9-]+\.md$/
const docFiles = existsSync(DOCS) ? readdirSync(DOCS).filter(name => name.endsWith('.md')).sort() : []
const numbered = docFiles.filter(name => NUMBERED.test(name))
const entries = ['AGENTS.md', 'README.md', 'SETUP.md'].filter(name => existsSync(join(ROOT, name)))
const documents = [...entries, ...docFiles.map(name => `docs/${name}`)]
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
function links(file: string): string[] {
  return [...readFileSync(file, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!.split('#')[0]!).filter(target => target && !/^[a-z]+:/.test(target))
}

describe('documentation', () => {
  it('numbers any numbered documents consecutively from 000', () => {
    expect(numbered.map(name => name.slice(0, 3))).toEqual(numbered.map((_, index) => String(index).padStart(3, '0')))
  })
  it('links numbered documents only to earlier numbered documents', () => {
    const violations = numbered.flatMap(name => links(join(DOCS, name)).flatMap(target => {
      const linked = resolve(DOCS, target)
      if (!linked.endsWith('.md')) return []
      const number = NUMBERED.exec(linked.slice(linked.lastIndexOf('/') + 1))?.[1]
      return dirname(linked) === DOCS && number !== undefined && number < name.slice(0, 3) ? [] : [`${name} → ${target}`]
    }))
    expect(violations).toEqual([])
  })
  it('resolves every local link in root and docs markdown files', () => {
    const files = documents.map(name => join(ROOT, name))
    const missing = files.flatMap(file => links(file).filter(target => !existsSync(resolve(dirname(file), target))).map(target => `${file.slice(ROOT.length + 1)} → ${target}`))
    expect(missing).toEqual([])
  })
  it('leaves no dead references to deleted local markdown docs in src/', () => {
    const srcFiles = readdirSync(SRC, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name))
      .map(entry => join(entry.parentPath, entry.name))
    const missing: string[] = []
    for (const file of srcFiles) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/\b((?:docs\/[\w-]+|SETUP|scripts\/memory-smoke\/README)\.md)\b/g)) {
        if (!existsSync(join(ROOT, match[1]!))) missing.push(`${file.slice(ROOT.length + 1)} → ${match[1]}`)
      }
    }
    expect(missing).toEqual([])
  })
  it('leaves no merge conflict markers in any document', () => {
    expect(documents.filter(path => /^(<{7}|>{7}) /m.test(read(path)))).toEqual([])
  })
})
