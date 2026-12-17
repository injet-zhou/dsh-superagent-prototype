/** Differential consistency & zero-side-effect tests for the single-source-of-truth Policy Simulator. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { simulatePolicy, simulateStage1 } from '../src/app/simulator.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { settingsPolicy, type Settings } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { wecomKind } from '../src/sources/wecom.ts'
import { githubKind } from '../src/sources/github.ts'
import type { Thread, Trigger } from '../src/core/index.ts'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sim-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Policy Simulator differential consistency & zero side effects', () => {
  it('matches real SourceRegistry.scope() + settingsPolicy().gate() across the full matrix with zero DB side effects', () => {
    const dir = makeDir()
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => store.settings(), board)
    sources.register(wecomKind)
    sources.register(githubKind)

    const base: Settings = {
      ...store.settings(),
      eval: { ...store.settings().eval, mode: 'auto' },
      sources: {
        ...store.settings().sources,
        wecom: {
          enabled: true,
          config: {
            secretFile: '',
            wsUrl: '',
            chats: [{ chatId: 'chat_bound' }],
            otherChats: 'none',
            directMessages: true,
          },
        },
      },
      policy: {
        ...store.settings().policy,
        sources: {
          ...store.settings().policy.sources,
          wecom: {
            allowed: [{ id: 'alice' }],
            admission: {},
          },
        },
      },
    }
    store.saveSettings(base, { source: 'panel', block: 'policy', policyVersion: 'v1', policyChanged: true, notified: [] })

    const cases = [
      { name: 'allowed human @mention in bound chat', actorId: 'alice', human: true, addressed: 'mention' as const, chatId: 'chat_bound', direct: false },
      { name: 'unlisted human @mention in bound chat', actorId: 'mallory', human: true, addressed: 'mention' as const, chatId: 'chat_bound', direct: false },
      { name: 'allowed human unmentioned in bound chat', actorId: 'alice', human: true, addressed: 'none' as const, chatId: 'chat_bound', direct: false },
      { name: 'allowed human in unbound chat', actorId: 'alice', human: true, addressed: 'mention' as const, chatId: 'chat_unknown', direct: false },
      { name: 'allowed human DM', actorId: 'alice', human: true, addressed: 'direct' as const, chatId: 'alice', direct: true },
      { name: 'unlisted human DM', actorId: 'mallory', human: true, addressed: 'direct' as const, chatId: 'mallory', direct: true },
      { name: 'unlisted bot @mention in bound chat', actorId: 'bot_x', human: false, addressed: 'mention' as const, chatId: 'chat_bound', direct: false },
    ]

    const beforeTriggerCount = store.triggers.recent(100).length
    const beforeThreadCount = store.threads.list().length
    const seenVerdicts = new Set<string>()

    for (const c of cases) {
      const sim = simulateStage1({ store, sources }, {
        source: 'wecom',
        actorId: c.actorId,
        human: c.human,
        addressed: c.addressed,
        chatId: c.chatId,
        direct: c.direct,
        hasActiveThreadTicket: false,
        text: 'please fix bug',
        runStage2: false,
      })
      seenVerdicts.add(sim.verdict)

      const trigger: Trigger = {
        id: `t_${c.name}`,
        source: 'wecom',
        at: new Date().toISOString(),
        actor: { source: 'wecom', id: c.actorId },
        human: c.human,
        ...(c.addressed !== 'none' ? { addressed: c.addressed } : {}),
        text: 'please fix bug',
        threads: [{ source: 'wecom', id: `wecom:${c.chatId}` }],
        meta: { ...(c.direct ? { direct: true } : {}), chatId: c.chatId },
      }
      const realScope = sources.scope(trigger, store.settings())
      expect(sim.scope, c.name).toEqual(realScope)

      if (!realScope.listened) {
        expect(sim.verdict, c.name).toBe('filtered')
        expect(sim.reasonCode, c.name).toBe(realScope.reason)
      } else {
        const emptyThread: Thread = {
          key: `wecom:wecom:${c.chatId}`,
          ref: trigger.threads[0]!,
          createdAt: trigger.at,
          subscriptions: [],
          correlated: [],
          pending: [],
          meta: {},
        }
        const realGate = settingsPolicy(store.settings(), sources).gate(trigger, emptyThread, [])
        expect(sim.gate, c.name).toEqual(realGate)
        expect(sim.verdict, c.name).toBe(realGate.admissible ? 'admitted' : 'rejected')
        expect(sim.reasonCode, c.name).toBe(realGate.admissible ? realGate.basis.via : realGate.reason)
      }
    }

    // Ensure the matrix genuinely exercised all three outcomes (prevents vacuously-passing invalid config regressions)
    expect(seenVerdicts.has('admitted')).toBe(true)
    expect(seenVerdicts.has('rejected')).toBe(true)
    expect(seenVerdicts.has('filtered')).toBe(true)

    // Unsaved draft override: adding mallory to allowed in draft flips verdict without mutating store
    const draftSim = simulateStage1({ store, sources }, {
      source: 'wecom',
      actorId: 'mallory',
      human: true,
      addressed: 'mention',
      chatId: 'chat_bound',
      direct: false,
      hasActiveThreadTicket: false,
      text: 'fix please',
      runStage2: false,
      draft: {
        policy: {
          ...store.settings().policy,
          sources: {
            wecom: { allowed: [{ id: 'alice' }, { id: 'mallory' }], admission: {} },
          },
        },
      },
    })
    expect(draftSim.verdict).toBe('admitted')
    expect(store.settings().policy.sources.wecom?.allowed).toEqual([{ id: 'alice' }])

    // GitHub default comment kind is 'conversation' (recognized by githubKind.scope)
    const ghSim = simulateStage1({ store, sources }, {
      source: 'github',
      actorId: 'alice',
      human: true,
      addressed: 'mention',
      hasActiveThreadTicket: false,
      text: '@agent please review',
      runStage2: false,
      draft: {
        sources: { github: { enabled: true, config: { observeComments: true } } },
        policy: { ...store.settings().policy, sources: { github: { allowed: [{ id: 'alice' }], admission: {} } } },
      },
    })
    expect(ghSim.scope).toMatchObject({ listened: true, observed: true })
    expect(ghSim.verdict).toBe('admitted')

    // Assert zero SQLite side effects
    expect(store.triggers.recent(100).length).toBe(beforeTriggerCount)
    expect(store.threads.list().length).toBe(beforeThreadCount)

    store.close()
  })

  it('reports Stage 2 failure honestly instead of faking executed: true when LLM is unavailable or unconfigured', async () => {
    const dir = makeDir()
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => store.settings(), board)
    sources.register(wecomKind)

    store.saveSettings({
      ...store.settings(),
      sources: {
        ...store.settings().sources,
        wecom: { enabled: true, config: { secretFile: '', wsUrl: '', chats: [{ chatId: 'chat_1' }], otherChats: 'none', directMessages: true } },
      },
      policy: {
        ...store.settings().policy,
        sources: { wecom: { allowed: [{ id: 'alice' }], admission: {} } },
      },
    }, { source: 'panel', block: 'policy', policyVersion: 'v1', policyChanged: true, notified: [] })

    const res = await simulatePolicy({ store, sources }, {
      source: 'wecom',
      actorId: 'alice',
      human: true,
      addressed: 'mention',
      chatId: 'chat_1',
      text: 'fix bug',
      runStage2: true,
    })
    expect(res.verdict).toBe('admitted')
    expect(res.stage2?.executed).toBe(false)
    expect(res.stage2?.error).toBeTruthy()
    store.close()
  })
})
