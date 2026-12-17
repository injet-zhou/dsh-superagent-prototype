/** Zero-downtime reload & transactional batch save integration tests. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Settings, SettingsConflict } from '../src/app/settings.ts'
import { computeReadiness } from '../src/app/readiness.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { mountSource, type SourceHost } from '../src/sources/host.ts'
import { z } from 'zod'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-zero-downtime-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Zero-downtime per-repository & per-source reload', () => {
  it('reloads Repo B source without cancelling Repo A active workers or interrupting Repo A source loop', async () => {
    const repoACancel = vi.fn()
    const repoAStop = vi.fn()
    let repoALoopStarts = 0
    let repoALoopAborts = 0
    let repoBLoopStarts = 0
    let repoBLoopAborts = 0

    // Simulate an active worker session running on Repo A whose cancel/stop hooks are wired to its AbortController.
    const repoAWorker = new AbortController()
    repoAWorker.signal.addEventListener('abort', () => { repoACancel() })

    const makeHost = (onStop?: () => void) => {
      const listeners = new Set<(kinds?: readonly string[]) => void>()
      const board = new HealthBoard()
      const sources = new SourceRegistry(() => SettingsSchema.parse({}), board)
      const host: SourceHost & { triggerReload(kinds?: readonly string[]): void; stop(): void } = {
        sources,
        onReload(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
        triggerReload(kinds) { for (const fn of listeners) fn(kinds) },
        stop() { onStop?.() },
        context: () => ({
          ready: Promise.resolve(),
          configured: () => true,
          config: () => ({}),
          report: () => {},
          onTicketCreated: () => () => {},
        }) as never,
      }
      return host
    }

    const repoA = makeHost(() => { repoAStop(); repoAWorker.abort() })
    const repoB = makeHost()

    const activeHosts: SourceHost[] = [repoA]
    const watchers = new Set<(h: SourceHost) => () => void | Promise<void>>()
    const rootHost: SourceHost = {
      sources: repoA.sources,
      context: repoA.context,
      watchRepositories(mount) {
        const disposers = new Map<SourceHost, () => void | Promise<void>>()
        for (const h of activeHosts) disposers.set(h, mount(h))
        const sub = (h: SourceHost) => { const d = mount(h); disposers.set(h, d); return d }
        watchers.add(sub)
        return async () => { watchers.delete(sub); await Promise.all([...disposers.values()].map(d => d())) }
      },
    }

    const effectCleanups: (() => void | Promise<void>)[] = []
    const fakeCtx = {
      orchestrator: rootHost,
      effect(fn: () => () => void | Promise<void>) { effectCleanups.push(fn()) },
    } as never

    const testKind = {
      kind: 'wecom',
      title: { zh: '企微', en: 'WeCom' },
      description: { zh: '测试', en: 'Test' },
      schema: z.object({}).passthrough(),
      fields: [],
      health: ['wecom'],
    }

    mountSource(fakeCtx, testKind, async (_src, signal) => {
      if (repoALoopStarts === 0) {
        repoALoopStarts++
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { repoALoopAborts++; resolve() }, { once: true }))
      } else {
        repoBLoopStarts++
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { repoBLoopAborts++; resolve() }, { once: true }))
      }
    })

    await new Promise(r => setTimeout(r, 20))
    expect(repoALoopStarts).toBe(1)
    expect(repoALoopAborts).toBe(0)

    // Dynamically mount Repo B while Repo A is active
    activeHosts.push(repoB)
    for (const w of watchers) w(repoB)
    await new Promise(r => setTimeout(r, 20))

    expect(repoBLoopStarts).toBe(1)
    expect(repoALoopAborts).toBe(0)

    // Hot-reload Repo B's wecom source only
    repoB.triggerReload(['wecom'])
    await new Promise(r => setTimeout(r, 30))

    expect(repoBLoopAborts).toBe(1)
    expect(repoBLoopStarts).toBe(2)
    expect(repoALoopAborts).toBe(0)
    expect(repoAWorker.signal.aborted).toBe(false)
    expect(repoACancel).toHaveBeenCalledTimes(0)
    expect(repoAStop).toHaveBeenCalledTimes(0)

    for (const cleanup of effectCleanups) await cleanup()
  })

  it('commits Settings.saveBatch atomically, triggers reloadSetup on SETUP_FIELDS change, and reports reload failure accurately', async () => {
    const dir = makeDir()
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => store.settings(), board)
    sources.register({
      kind: 'wecom',
      title: { zh: '企微', en: 'WeCom' },
      description: { zh: '企微', en: 'WeCom' },
      schema: z.object({
        credentialId: z.string().optional(),
        secretFile: z.string().default(''),
        wsUrl: z.string().default(''),
        chats: z.array(z.object({ chatId: z.string() })).default([]),
      }),
      fields: [],
      health: ['wecom'],
      policy: {
        schema: z.object({ allowed: z.array(z.object({ id: z.string(), name: z.string().optional() })).default([]), admission: z.record(z.string(), z.unknown()).default({}) }),
        fields: [],
        explicit: { zh: '@机器人', en: '@bot' },
      },
    })

    let reloadShouldSucceed = true
    const reloadSetup = vi.fn(async () => reloadShouldSucceed)
    const restart = vi.fn()
    const requestPass = vi.fn()
    const settings = new Settings({
      store,
      sources,
      engine: { policyChanged: vi.fn() },
      health: board,
      context: {} as never,
      lifetime: new AbortController().signal,
      sessions: { notify: vi.fn(), delivery: vi.fn(async () => 'injected' as const) },
      sourceHost: {} as never,
      setup: {
        configured: () => true,
        checkAccounts: vi.fn(async () => {}),
        blockCommands: vi.fn(async () => {}),
        restart,
        get problem() { return reloadShouldSucceed ? undefined : { place: 'wecom' as const, code: 'wecomBotFailed' as const, detail: 'WeCom auth failed', values: {} } },
      },
      reloadSetup,
      requestPass,
    })

    const srcRev = store.blockRevision('source:wecom')
    const polRev = store.blockRevision('policy')

    // Conflict on policy revision must reject the entire batch without persisting source:wecom
    await expect(settings.saveBatch([
      { block: 'source:wecom', value: { enabled: true, config: { credentialId: 'cred_0123456789abcdef', secretFile: '', wsUrl: '', chats: [{ chatId: 'chat_1' }] } }, revision: srcRev },
      { block: 'policy', value: { ...store.settings().policy, sources: { wecom: { allowed: [{ id: 'alice' }], admission: {} } } }, revision: polRev + 99 },
    ], 'panel')).rejects.toBeInstanceOf(SettingsConflict)

    expect((store.settings().sources.wecom?.config.chats as unknown[]) ?? []).toEqual([])
    expect(store.settings().policy.sources.wecom?.allowed ?? []).toEqual([])

    // Valid batch mutating a SETUP_FIELDS key (credentialId) triggers reloadSetup once without full restart
    const res = await settings.saveBatch([
      { block: 'source:wecom', value: { enabled: true, config: { credentialId: 'cred_0123456789abcdef', secretFile: '', wsUrl: '', chats: [{ chatId: 'chat_1' }] } }, revision: srcRev },
      { block: 'policy', value: { ...store.settings().policy, sources: { wecom: { allowed: [{ id: 'alice' }], admission: {} } } }, revision: polRev },
    ], 'panel')

    expect(res.saved).toBe(true)
    expect(res.restarting).toBe(false)
    expect(res.reloaded).toBe(true)
    expect(reloadSetup).toHaveBeenCalledTimes(1)
    expect(reloadSetup).toHaveBeenCalledWith(['wecom'])
    expect(restart).toHaveBeenCalledTimes(0)

    // When reloadSetup fails, save() must report reloaded: false + reload_error and NOT claim success
    reloadShouldSucceed = false
    const failRes = await settings.save('source:wecom', {
      enabled: true,
      config: { credentialId: 'cred_fedcba9876543210', secretFile: '', wsUrl: '', chats: [{ chatId: 'chat_1' }] },
    }, res.revisions['source:wecom']!, 'panel')

    expect(failRes.saved).toBe(true)
    expect(failRes.reloaded).toBe(false)
    expect(failRes.reload_error).toContain('WeCom auth failed')

    store.close()
  })

  it('computes readiness strictly from ready enabled sources, matching allowed senders, and healthy models', () => {
    const base = SettingsSchema.parse({
      sources: {
        github: { enabled: false, config: { repository: 'acme/widgets' } },
        wecom: { enabled: true, config: { credentialId: 'cred_0123456789abcdef', chats: [{ chatId: 'chat_1' }] } },
      },
      policy: {
        sources: {
          github: { allowed: [{ id: 'alice' }], admission: {} },
          wecom: { allowed: [], admission: {} },
        },
      },
    })

    // Disabled source's allowed sender + starting active source + error model must NOT be ready
    const degraded = computeReadiness({
      configured: true,
      repository: 'acme/widgets',
      settings: base,
      health: {
        wecom: { state: 'starting', detail: '' },
        models: { state: 'error', detail: 'API key missing' },
      },
    })
    expect(degraded.ready).toBe(false)
    expect(degraded.completed).toBe(2)
    expect(degraded.items.find(i => i.id === 'channel')?.ok).toBe(false)
    expect(degraded.items.find(i => i.id === 'senders')?.ok).toBe(false)
    expect(degraded.items.find(i => i.id === 'model')?.ok).toBe(false)

    // Once wecom is ready, has an allowed sender, and models are ready, checklist is 5/5 ready
    const ready = computeReadiness({
      configured: true,
      repository: 'acme/widgets',
      settings: SettingsSchema.parse({
        ...base,
        policy: { ...base.policy, sources: { wecom: { allowed: [{ id: 'alice' }], admission: {} } } },
      }),
      health: {
        wecom: { state: 'ready', detail: '' },
        models: { state: 'ready', detail: '' },
      },
    })
    expect(ready.ready).toBe(true)
    expect(ready.completed).toBe(5)
  })
})
