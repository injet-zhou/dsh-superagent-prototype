/** Background work in DSH, using the production Agent loop, scoped events and local job registry. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { JobHandle, JobOutcome } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SubagentRunId } from '@deepseek-ai/dsh-subagent'
import { expect, it, onTestFinished, vi } from 'vitest'
import { collectJob, killJobs, observeExternalRuns, stopBackground, stopSubagents, untilQuiet } from '../src/executor/background.ts'

const notice = () => createUserMessage({ content: [{ type: 'text', text: 'settled' }], source: { kind: 'user' } })

async function setup() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const create = (id: string) => loop.create(SessionId(id), { provider: 'local', model: 'unused' })
  const agent = await create('worker-t1')
  const tree = new Set<Agent>()
  const child = async (id: string) => { const a = await create(id); tree.add(a); return a }
  const subagents = {
    rootOf: (a: Agent) => tree.has(a) ? agent : a,
    capacityOf: () => ({ running: tree.size, limit: 8 }),
    waitForTreeWork: vi.fn(async (_root: Agent) => false),
  }
  ctx.reflect.provide('subagents', subagents)
  await ctx.plugin(LocalJobRegistry, {})
  ctx.jobs.attachController('test')
  const start = (owner = agent.id) => {
    const outcome = Promise.withResolvers<JobOutcome>()
    let output!: JobHandle
    const cancel = vi.fn(() => outcome.resolve({ status: 'killed' }))
    const id = ctx.jobs.start({ kind: 'bash', owner, label: 'test', run: job => {
      output = job
      return { cancel, done: outcome.promise }
    } })
    return { id, output, cancel, end: () => outcome.resolve({ status: 'completed' }) }
  }
  const cancel = vi.spyOn(agent, 'cancel')
  const turns: string[] = []
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'running') turns.push(agent.id) })
  return { ctx, agent, cancel, start, subagents, child, create, tree, turns }
}

it('stops live descendants and suppresses settlement wakes while retaining parked input and an unrelated tree', async () => {
  const { ctx, agent, cancel, subagents, child, create, tree, turns } = await setup()
  const parent = await child('child'), grandchild = await child('grandchild'), other = await create('unrelated')
  const first = vi.spyOn(parent, 'cancel'), second = vi.spyOn(grandchild, 'cancel'), unrelated = vi.spyOn(other, 'cancel')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(true)
  expect(subagents.waitForTreeWork).toHaveBeenCalledWith(agent)
  const parked = notice()
  agent.inject(parked)
  subagents.waitForTreeWork.mockImplementationOnce(async () => {
    // A grandchild's settlement wakes its direct parent before the join can resolve.
    parent.followup(notice())
    await parent.whenIdle()
    agent.followup(notice())
    return true
  })
  await stopBackground(ctx, agent.id, 'Assignment ended', true)
  expect(subagents.waitForTreeWork).toHaveBeenCalledTimes(2)
  for (const stop of [first, second]) {
    expect(stop).toHaveBeenCalledWith({ kind: 'parent' }, { keepInbox: false })
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(subagents.waitForTreeWork.mock.invocationCallOrder[1]!)
  }
  expect(first).toHaveBeenCalledTimes(2)
  expect(unrelated).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledWith({ kind: 'disposed' }, { keepInbox: true })
  expect(turns).toEqual([parent.id])
  expect(agent.inbox.nextStep.map(message => message.id)).toContain(parked.id)
  expect(agent.status).toBe('idle')
  tree.clear()
  cancel.mockClear()
  await stopBackground(ctx, agent.id, 'Assignment ended')
  expect(cancel).not.toHaveBeenCalled()
})

it('interrupts only this root’s external runs, including an uncatalogued caller and a run predating the listener', async () => {
  const { ctx, agent, create, subagents } = await setup()
  const other = await create('unrelated')
  const release = observeExternalRuns(agent)
  const external = (id: string, parent = agent) => ({
    id: SessionId(id), provider: 'external', parentSessionId: parent.id, local: false, runId: SubagentRunId(id),
  })
  const carrier = scopeTarget(ctx.subagents, agent)
  const ended = external('already-ended')
  ctx.emit(carrier, 'subagent/start', ended)
  ctx.emit(carrier, 'subagent/end', { ...ended, stopReason: 'completed' })
  ctx.emit(scopeTarget(ctx.subagents, other), 'subagent/start', external('other', other))
  ctx.emit(carrier, 'subagent/start', external('caller'))
  const interrupt = vi.fn<Context['subagents']['interrupt']>()
  const row = { kind: 'child', parentId: agent.id, depth: 1, activity: 'inactive', hasChildren: false } as const
  Object.assign(subagents, {
    capacityOf: () => ({ running: 2, limit: 8 }),
    listDescendants: async () => [
      { ...row, id: SessionId('old'), mode: 'external' },
      { ...row, id: SessionId('cold'), mode: 'one-shot' },
    ],
    interrupt,
  } satisfies Pick<Context['subagents'], 'capacityOf' | 'listDescendants' | 'interrupt'>)
  subagents.waitForTreeWork.mockImplementationOnce(async () => {
    ctx.emit(carrier, 'subagent/start', external('late'))
    return true
  })
  await stopSubagents(ctx, agent)
  expect(interrupt.mock.calls).toEqual(['caller', 'old', 'late'].map(id => [id, { kind: 'ancestor', agent }]))
  release()
})

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, subagents, start } = await setup()
  const job = start()
  const gate = Promise.withResolvers<void>()
  ctx.on('agent/pre-step', async (_payload, next) => { await gate.promise; return next() })
  subagents.waitForTreeWork.mockImplementationOnce(async () => {
    job.end()
    agent.followup(notice())
    return false
  })
  try { expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false) }
  finally { agent.cancel({ kind: 'user' }); gate.resolve(); await agent.whenIdle() }
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  const { ctx, agent, subagents } = await setup()
  const joined = Promise.withResolvers<void>()
  subagents.waitForTreeWork.mockImplementationOnce(() => { joined.resolve(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await joined.promise
  stop.abort()
  expect(await quiet).toBe(false)
})

it('does not begin an uncancellable join after shutdown', async () => {
  const { ctx, agent, subagents } = await setup()
  expect(await untilQuiet(ctx, agent, AbortSignal.abort())).toBe(false)
  expect(subagents.waitForTreeWork).not.toHaveBeenCalled()
})

it('still cancels descendants when another maintenance task already holds the idle root', async () => {
  const { ctx, agent, subagents, child, turns } = await setup()
  const cancel = vi.spyOn(await child('child'), 'cancel')
  const gate = Promise.withResolvers<void>()
  const maintenance = agent.runMaintenance(() => gate.promise)
  subagents.waitForTreeWork.mockImplementationOnce(async () => {
    gate.resolve()
    await maintenance
    await new Promise(resolve => setImmediate(resolve))
    agent.followup(notice())
    return true
  })
  try {
    await stopSubagents(ctx, agent, true)
    expect(cancel).toHaveBeenCalledWith({ kind: 'parent' }, { keepInbox: false })
    expect(turns).toEqual([])
    expect(agent.inbox.nextTurn).toHaveLength(1)
  } finally { gate.resolve(); await maintenance }
})

it('looks at jobs only when one ends and leaves the natural settlement uncollected', async () => {
  const { ctx, agent, start } = await setup()
  const job = start(), list = vi.spyOn(ctx.jobs, 'list')
  const awaited: boolean[] = []
  ctx.jobs.events.subscribe({ owner: agent.id }, event => { if (event.type === 'settled') awaited.push(event.awaited) })
  const quiet = untilQuiet(ctx, agent, new AbortController().signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = list.mock.calls.length
  expect(looked).toBeGreaterThan(0)
  for (let line = 0; line < 100; line++) job.output.append('line\n')
  expect(list.mock.calls.length).toBe(looked)
  job.end()
  expect(await quiet).toBe(true)
  expect(awaited).toEqual([false])
})

it('collects killed and handed-off jobs in the host before settlement, and leaves other owners alone', async () => {
  const { ctx, agent, start, create } = await setup()
  const killed = start(), handed = start(), other = start((await create('other')).id)
  const awaited: boolean[] = []
  ctx.jobs.events.subscribe({ owner: agent.id }, event => { if (event.type === 'settled') awaited.push(event.awaited) })
  const collected = collectJob(ctx, agent.id, { id: handed.id, name: 'review' }, new AbortController().signal)
  await killJobs(ctx, agent.id, 'ended', new Set([handed.id]))
  expect(killed.cancel).toHaveBeenCalledWith('ended')
  expect(handed.cancel).not.toHaveBeenCalled()
  expect(other.cancel).not.toHaveBeenCalled()
  handed.end()
  expect(await collected).toEqual({ name: 'review', status: 'completed' })
  expect(awaited).toEqual([true, true])
  other.end()
})

it('shares one uncancellable tree join across repeated looks', async () => {
  const { ctx, agent, subagents } = await setup()
  subagents.waitForTreeWork.mockImplementation(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForTreeWork).toHaveBeenCalledTimes(1)
})

it('holds a running root at its first idle until the last descendant settles', async () => {
  const { ctx, agent, subagents, child, turns } = await setup()
  await child('child')
  const entered = Promise.withResolvers<void>(), idle = Promise.withResolvers<void>()
  ctx.on('agent/pre-step', async ({ signal }, next) => {
    entered.resolve()
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return next()
  })
  agent.ctx.on('agent/status', ({ status }) => { if (status === 'idle') idle.resolve() })
  agent.followup(notice())
  await entered.promise
  subagents.waitForTreeWork.mockImplementationOnce(async () => {
    await idle.promise
    agent.followup(notice())
    return true
  })
  agent.cancel({ kind: 'user' })
  await stopBackground(ctx, agent.id, 'Assignment ended')
  expect(turns).toEqual([agent.id])
  expect(agent.inbox.nextTurn).toEqual([])
})

it('coalesces overlapping stops, drops a superseded inbox and catches children publishing during the join', async () => {
  const { ctx, agent, subagents, child, turns } = await setup()
  const pending = Promise.withResolvers<void>()
  agent.inject(notice())
  subagents.waitForTreeWork.mockImplementationOnce(async () => { await pending.promise; return true })
  const shutdown = stopSubagents(ctx, agent, true)
  const ended = stopSubagents(ctx, agent)
  const late = await child('late')
  const cancel = vi.spyOn(late, 'cancel')
  ctx.emit(scopeTarget(ctx.subagents, agent), 'subagent/start', {
    id: late.id, provider: 'spawn', parentSessionId: agent.id, local: true, runId: SubagentRunId('late-run'),
  })
  late.followup(notice())
  agent.followup(notice())
  pending.resolve()
  await Promise.all([shutdown, ended])
  expect(subagents.waitForTreeWork).toHaveBeenCalledOnce()
  expect(cancel).toHaveBeenCalledWith({ kind: 'parent' }, { keepInbox: false })
  expect(turns).toEqual([late.id])
  expect(agent.inbox.nextTurn).toEqual([])
  expect(agent.inbox.nextStep).toEqual([])
})

it('gives up a stuck tree release after 10 seconds, cancels pending wakes and releases the maintenance lock', async () => {
  const { ctx, agent, cancel, child, subagents } = await setup()
  await child('child')
  subagents.waitForTreeWork.mockImplementationOnce(() => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
  await expect(agent.runMaintenance(async () => true)).resolves.toBe(true)
})
