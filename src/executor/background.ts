/**
 * A worker's background work in DSH: the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`). They
 * keep the worker busy after its turn ended, and they stop with its Assignment. A profile without either service has none.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { JobId, type JobRegistry, type JobStatus, type JobView } from '@deepseek-ai/dsh-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunId, SubagentRuntime } from '@deepseek-ai/dsh-subagent'

/** How long a stop waits for a killed job to end, collecting its end so the worker is not woken to hear of it. */
const KILL_WAIT_MS = 10_000
/** How long a release of subagents may take; it can hold up a shutdown, so DSH's own callers bound it too. */
const DRAIN_LIMIT_MS = 10_000
/** How long one wait that collects a job's end runs; one that ends with the job running is followed by the next. */
const COLLECT_WAIT_MS = 10 * 60_000

const running = (status: JobStatus) => status === 'running' || status === 'stopping'
/** The jobs the Session owns that run, but those in `except`, such as the ones left to a person. */
const owned = (jobs: JobRegistry, sessionId: SessionId, except?: ReadonlySet<string>) =>
  jobs.list(sessionId).filter(job => job.owner === sessionId && running(job.status) && !except?.has(job.id))
/** `work`, or false once `signal` aborts or `ms` pass first. */
export function until<T>(work: Promise<T>, signal?: AbortSignal, ms?: number): Promise<T | false> {
  if (signal?.aborted) return Promise.resolve(false)
  let stop!: () => void
  const stopped = new Promise<false>(resolve => { stop = () => { resolve(false) } })
  signal?.addEventListener('abort', stop, { once: true })
  const timer = ms === undefined ? undefined : setTimeout(stop, ms)
  timer?.unref?.()
  return Promise.race([work, stopped]).finally(() => { signal?.removeEventListener('abort', stop); clearTimeout(timer) })
}
/** The workers whose turn a stop of their subagents cancelled, whose next idle ends that turn rather than one of their own. */
export const cancelled = new WeakSet<Agent>()
/** The pending join of each worker's subagents, which DSH cannot cancel, so a later look joins the same one. */
const joins = new WeakMap<Agent, Promise<boolean>>()
/** A hand-off and an Assignment end may overlap. Only the latter should clear the worker's inbox. */
const stops = new WeakMap<Agent, { promise: Promise<void>; keepInbox: boolean }>()
const external = new WeakMap<Agent, Map<SubagentRunId, SessionId>>()

/** Caller-delivered external activations have neither an Agent nor a catalog entry. Events cover the entire root. */
export function observeExternalRuns(agent: Agent): () => void {
  const runs = new Map<SubagentRunId, SessionId>()
  const start = agent.ctx.on('subagent/start', ({ local, runId, id }) => { if (!local) runs.set(runId, id) })
  const end = agent.ctx.on('subagent/end', ({ runId }) => { runs.delete(runId) })
  external.set(agent, runs)
  return () => { start(); end(); if (external.get(agent) === runs) external.delete(agent) }
}

function childrenEnd(subagents: SubagentRuntime, agent: Agent): Promise<boolean> {
  let join = joins.get(agent)
  if (!join) {
    join = subagents.waitForTreeWork(agent).finally(() => { joins.delete(agent) })
    joins.set(agent, join)
  }
  return join
}

/** A job by its id and the first line of its label. */
const named = (job: JobView) => { const line = job.label?.split('\n')[0]?.trim(); return line ? `${job.id} (${line})` : job.id }
/** The shell jobs the Session owns that still run, but those in `except`, with their names. */
export const runningJobs = (ctx: Context, sessionId: string, except?: ReadonlySet<string>): { id: string; name: string }[] => {
  const jobs = ctx.get('jobs')
  return jobs ? owned(jobs, SessionId(sessionId), except).map(job => ({ id: job.id, name: named(job) })) : []
}

/**
 * Wait until no shell job the Session owns runs; false at once when none ran, or when `signal` aborts first. The wait is
 * no waiter on any job, so each job's end still reaches the worker.
 */
function jobsEnd(ctx: Context, sessionId: string, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  const jobs = ctx.get('jobs')
  if (!jobs || !owned(jobs, SessionId(sessionId), except).length) return Promise.resolve(false)
  return new Promise(resolve => {
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true; unsubscribe(); signal.removeEventListener('abort', aborted); resolve(value)
    }
    const aborted = () => { done(false) }
    // Only an end can leave no job running; a job's output does not.
    const unsubscribe = jobs.events.subscribe({ owner: SessionId(sessionId) }, event => {
      if ((event.type === 'settled' || event.type === 'removed') && !owned(jobs, SessionId(sessionId), except).length) done(true)
    })
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
  })
}

/**
 * Wait until nothing runs for a worker that went idle: its shell jobs, but those in `except`, and its subagents. A job's or a
 * subagent's end wakes the worker with its result, which ends this look: the turn it starts ends with an idle of its own,
 * which looks afresh.
 * @returns true once all of it ended with the worker idle; false when the worker runs again, or when `signal` aborts first,
 * as when the host stops or the look's time is up.
 */
export async function untilQuiet(ctx: Context, agent: Agent, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  for (;;) {
    if (signal.aborted || agent.status !== 'idle') return false
    const subagents = ctx.get('subagents')
    const children = subagents ? await until(childrenEnd(subagents, agent), signal) : false
    if (signal.aborted || agent.status !== 'idle') return false
    const jobs = await jobsEnd(ctx, agent.id, signal, except)
    if (signal.aborted || agent.status !== 'idle') return false
    if (!children && !jobs) return true
  }
}

/**
 * Kill the shell jobs the Session owns, but those in `except`, collecting each end so the worker is not woken to hear of it.
 * One failure stops none other.
 */
export async function killJobs(ctx: Context, sessionId: string, reason: string, except?: ReadonlySet<string>): Promise<void> {
  const jobs = ctx.get('jobs')
  if (!jobs) return
  const owner = SessionId(sessionId), live = owned(jobs, owner, except)
  const failures: unknown[] = []
  // The waits start before the kills, so each end counts as collected.
  const collected = live.map(job => jobs.wait(job.id, KILL_WAIT_MS, owner).catch(() => undefined))
  for (const job of live) try { jobs.kill(job.id, owner, reason) } catch (error) { failures.push(error) }
  await Promise.all(collected)
  if (failures.length) throw new AggregateError(failures, `Killing the shell jobs of ${sessionId} failed`)
}

/**
 * Collect the end of a shell job the Session owns, so it wakes no one, until `signal` aborts.
 * @returns the job's name and status once it ended; undefined when `signal` aborted first.
 */
export async function collectJob(ctx: Context, sessionId: string, job: { id: string; name: string }, signal: AbortSignal):
  Promise<{ name: string; status: string } | undefined> {
  const jobs = ctx.get('jobs')
  while (jobs && !signal.aborted) {
    const view = await jobs.wait(JobId(job.id), COLLECT_WAIT_MS, SessionId(sessionId), signal).catch(() => undefined)
    if (!view) return undefined
    if (!running(view.status)) return { name: job.name, status: view.status }
  }
  return undefined
}

/**
 * Stop a reusable Assignment tree. drainDescendants closes admission for the lifetime of the root.
 * A child starts idle and may wake again when its own children settle, even after its first cancellation.
 */
export function stopSubagents(ctx: Context, agent: Agent, keepInbox = false): Promise<void> {
  const pending = stops.get(agent)
  if (pending) {
    pending.keepInbox &&= keepInbox
    return pending.promise
  }
  const subagents = ctx.get('subagents')
  if (!subagents) return Promise.resolve()
  const stop = { ...Promise.withResolvers<void>(), keepInbox }
  stops.set(agent, stop)
  void releaseTree(ctx, subagents, agent, stop).finally(() => stops.delete(agent)).then(stop.resolve, stop.reject)
  return stop.promise
}

async function releaseTree(ctx: Context, subagents: SubagentRuntime, agent: Agent, stopRequest: { keepInbox: boolean }): Promise<void> {
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), DRAIN_LIMIT_MS)
  timer.unref?.()
  let stopped = false
  const release = async () => {
    const listeners = new Map<Agent, () => void>()
    const stop = (child: Agent) => {
      if (listeners.has(child)) return
      const cancel = () => child.cancel({ kind: 'parent' }, { keepInbox: false })
      listeners.set(child, child.ctx.on('agent/status', ({ status }) => { if (status === 'running') cancel() }))
      cancel()
    }
    const interrupt = (id: SessionId) => {
      subagents.interrupt(id, { kind: 'ancestor', agent })
      stopped = true
    }
    // The host scopes publication to the root, after residency and before the first waking message.
    const published = agent.ctx.on('subagent/start', ({ id, local }) => {
      const child = ctx.agents.get(id)
      if (child) stop(child)
      else if (!local) interrupt(id)
    })
    try {
      // A cold continuation need not have a live direct parent. Catalog entries alone do not prove ownership.
      for (const child of ctx.agents.list()) {
        if (child === agent) continue
        let root: Agent
        try { root = subagents.rootOf(child) } catch { continue } // another tree still publishing or disposing
        if (root === agent) stop(child)
      }
      const known = new Set(external.get(agent)?.values())
      for (const id of known) interrupt(id)
      if (subagents.capacityOf(agent).running > listeners.size + known.size) {
        // A parent-delivered external run may predate our listeners. DSH checks the exact ancestor at interrupt.
        const rows = await until(subagents.listDescendants(agent.id, deadline.signal), deadline.signal)
        if (rows) for (const row of rows) {
          if (row.kind === 'child' && row.mode === 'external' && !known.has(row.id)) interrupt(row.id)
        }
      }
      if (!deadline.signal.aborted) await until(childrenEnd(subagents, agent), deadline.signal)
    } finally {
      published()
      for (const dispose of listeners.values()) dispose()
      stopped ||= listeners.size > 0
      if (stopped) {
        if (agent.status !== 'idle') cancelled.add(agent)
        // Only a disposed maintenance activity suppresses the latched wake while retaining queued input.
        const { keepInbox } = stopRequest
        agent.cancel({ kind: keepInbox ? 'disposed' : 'user' }, { keepInbox })
      }
    }
  }
  // A cancelled driver can go idle while its children are still flushing. Claim that transition synchronously,
  // before the first settlement queues a new turn. whenIdle() itself waits for maintenance, so release it first.
  const hold = Promise.withResolvers<void>()
  let maintenance: Promise<void> | undefined
  let released = false
  const protect = () => {
    if (released || maintenance) return
    try { maintenance = agent.runMaintenance(() => hold.promise) }
    catch {
      // A compaction or another maintenance task also reports idle. It already holds wakes.
      // Take over when it finishes without blocking the cancellation of children on its release.
      void agent.whenIdle().then(protect)
    }
  }
  const watch = agent.ctx.on('agent/status', ({ status }) => { if (status === 'idle') protect() })
  try {
    try {
      if (agent.status === 'idle') protect()
      await release()
    } finally {
      released = true
      watch()
      hold.resolve()
      await maintenance
    }
    if (stopped) await until(agent.whenIdle(), deadline.signal)
  } finally { clearTimeout(timer) }
}

/**
 * Stop what a worker runs in the background once its Assignment ends: kill its shell jobs and release its subagents (see
 * `stopSubagents`). A Session not loaded has no subagent at work. One failure stops nothing else.
 */
export async function stopBackground(ctx: Context, sessionId: string, reason: string, keepInbox = false): Promise<void> {
  // Register collectors before firing kills, then cover child settlements without waiting for shell teardown.
  const work = [killJobs(ctx, sessionId, reason)]
  const agent = ctx.agents.get(SessionId(sessionId))
  if (agent) work.push(stopSubagents(ctx, agent, keepInbox))
  const failures = (await Promise.allSettled(work)).flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (failures.length) throw new AggregateError(failures, `Stopping the background work of ${sessionId} failed`)
}
