/**
 * In-memory DSH host fixture (as in tests/runtime.spec.ts) running a configured Runtime with GitHub and Feishu sources,
 * allowed member Alice (`ou_alice`), listened chat `oc_team`, and `auto` eval mode. Stop it with `stop()`.
 */
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, emitAgentEvent, type Agent } from '@deepseek-ai/dsh-agent'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi, type Mock } from 'vitest'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { ToolRuntime, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JobId, JobOutcome } from '@deepseek-ai/dsh-jobs'
import LocalJobs from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { agentPresets, agentSession, readHandle, sessionController, sessionProjections, sessionQuery } from './session.ts'
import { executeBody, toolScope } from './tools.ts'
import { Runtime, type RuntimeOptions } from '../../src/app/runtime.ts'
import type { Machine } from '../../src/deployment.ts'
import { Store } from '../../src/app/store.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { feishuKind, feishuTrigger } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import { Commands } from '../../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../../src/infra/environment.ts'
import type { Trigger } from '../../src/core/index.ts'
import { testMachine } from './deployment.ts'

export const MEMBER = 'ou_alice'
export const CHAT = 'oc_team'

/** Build a Feishu mention trigger from Alice in `oc_team`, using the digits in `id` as the timestamp offset in seconds. */
export function feishu(id: string, text: string, overrides: Record<string, unknown> = {}): Trigger {
  const at = String(Date.parse('2026-09-09T00:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 1000)
  return feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT, chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, create_time: at,
    mentions: [{ id: 'ou_bot' }], ...overrides }, 'ou_bot', 'cli_bot')!
}

type FakeAgent = {
  id: string; status: string; inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[] }
  cancel: Mock; inject: Mock<(message: UserMessage) => void>; steer: Mock<(message: UserMessage) => void>; followup: Mock<(message: UserMessage) => void>
}
type HttpHandler = (req: unknown, res: unknown) => Promise<void>
type Delivery = { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }

export function collectedProcess(done: Promise<SubprocessOutcome>, stdout: string, stderr = ''): Pick<SubprocessHandle, 'done' | 'collected'> {
  const reader = (text: string) => {
    const bytes = Buffer.from(text)
    return { readFrom: (offset: number) => ({ text: bytes.subarray(offset).toString(), nextOffset: bytes.length, lossy: false }) }
  }
  return { done, collected: { stdout: reader(stdout), stderr: reader(stderr) } }
}

// Only the external process is simulated. DSH owns the job, waits, kill, settlement and completion message.
export async function jobRegistry(agents: ReadonlyMap<string, unknown>) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.reflect.provide('agents', agents)
  ctx.reflect.provide('systemPrompt', { section: () => () => {}, tools: () => () => {}, getSectionOrder: () => 1 })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeTools)
  await ctx.plugin(LocalJobs, {})
  await ctx.plugin(ToolJobs, { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 })
  const service = ctx.jobs
  const kill = vi.spyOn(service, 'kill'), wait = vi.spyOn(service, 'wait')
  const processes = new Map<JobId, { done: PromiseWithResolvers<JobOutcome>; settled: PromiseWithResolvers<void> }>()
  let released = 0
  service.events.subscribe({ owners: 'all' }, event => {
    if (event.type !== 'settled') return
    if (event.awaited) released++
    processes.get(event.job.id)?.settled.resolve()
  })
  const run = (owner: string, label = 'test command') => {
    const done = Promise.withResolvers<JobOutcome>(), settled = Promise.withResolvers<void>()
    const id = service.start({ owner: SessionId(owner), kind: 'bash', label,
      run: () => ({ done: done.promise, cancel: () => done.resolve({ status: 'killed' }) }) })
    processes.set(id, { done, settled })
    return id
  }
  const end = (id: JobId, status: JobOutcome['status'] = 'completed') => {
    const process = processes.get(id)!
    process.done.resolve({ status })
    return process.settled.promise
  }
  return { service, kill, wait, run, end, get released() { return released } }
}

/**
 * A tree's join follows every descendant. Publication is scoped to the root, settlement wakes the direct parent
 * before the join resolves, and a canceled child leaves the live registry while its catalog entry remains.
 */
export function subagentRuntime(agents: Map<string, FakeAgent>) {
  const children = new Map<string, { parent: string; root: string; live: boolean; settled: PromiseWithResolvers<void> }>()
  const live = (root: string) => [...children.values()].filter(child => child.root === root && child.live)
  const settle = (id: string) => {
    const child = children.get(id)
    if (!child?.live) return
    child.live = false
    agents.delete(id)
    const parent = agents.get(child.parent), summary = `Subagent ${id} settled`
    const ended = createUserMessage({ content: [{ type: 'text', text: summary }],
      source: { kind: 'subagent-settled', senderSessionId: SessionId(id), form: 'notice', summary } })
    if (parent?.status === 'idle') parent.followup(ended)
    else parent?.steer(ended)
    child.settled.resolve()
  }
  const service = {
    rootOf: (child: { id: string }) => agents.get(children.get(child.id)?.root ?? child.id),
    capacityOf: (agent: { id: string }) => ({ running: live(agent.id).length, limit: 8 }),
    waitForTreeWork: vi.fn(async (parent: { id: string }) => {
      const active = live(parent.id)
      await Promise.all(active.map(child => child.settled.promise))
      return active.length > 0
    }),
    listDescendants: vi.fn(async (id: string) => [...children].filter(([, child]) => child.root === id).map(([id]) => ({ id }))),
    interrupt: vi.fn((id: string) => { settle(id) }),
  }
  const spawn = (parent: string) => {
    const id = `child-${children.size + 1}`, root = children.get(parent)?.root ?? parent
    children.set(id, { parent, root, live: true, settled: Promise.withResolvers<void>() })
    const child = { id, ctx: new Context(), status: 'running', session: { header: { parentSession: parent } },
      cancel: vi.fn(() => queueMicrotask(() => settle(id))), followup: vi.fn(), steer: vi.fn(), inject: vi.fn(), inbox: { nextTurn: [], nextStep: [] } }
    agents.set(id, child)
    return id
  }
  return { service, settle, spawn, live: (id: string) => !!children.get(id)?.live }
}

/** @param seed - writes to the database before the Runtime opens it, such as records an earlier version stored. */
export async function startRuntime(seed?: (store: Store) => void, machine: Partial<Machine> = {}, options: RuntimeOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'orchestrator-host-'))
  const AGENT = join(directory, 'agent-gh'), BOT = join(directory, 'lark-bot')
  const repository = { default_branch: 'master', permissions: { push: true } }
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : repository)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  const scoped = 'git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$'
  const answers: Record<string, string> = {
    [`${AGENT} api user`]: '{"login":"agent-bot","id":7}',
    [`${AGENT} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
    [`${BOT} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${BOT} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${BOT} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
    ['git config -z --show-origin --get-all credential.https://github.com.helper']: `file:${workerGitConfig(directory)}\0${credentialHelper(AGENT)}\0`,
    [scoped]: `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(AGENT)}\0`,
  }
  /** A prepare command (`sh -c`) waits for this while it is set. */
  const hooks: { prepare?: Promise<void> } = {}
  const subprocess = { spawn: vi.fn((spec: SubprocessSpawnSpec) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const exited = { exitCode: 0, signal: null }
    const done = argv[0] === 'sh' && hooks.prepare ? hooks.prepare.then(() => exited) : Promise.resolve(exited)
    return collectedProcess(done, answers[argv.join(' ')] ?? '')
  }) }
  const agents = new Map<string, FakeAgent>()
  Object.assign(agents, { list: () => [...agents.values()] })
  /** Each Session's next step, which takes the messages that wait for one. */
  const steps = new Map<string, () => void>(), claims = new Map<string, () => void>()
  const tools = new Map<string, Map<string, ToolDefinition>>()
  const deliveries = vi.fn<(request: Delivery) => void>()
  let http!: HttpHandler
  const ctx = new Context()
  const controller = sessionController(ctx, async (sessionId, workspaceId, agentPreset) => {
    if (agents.has(sessionId)) return
    let status = 'idle'
    const idle: (() => void)[] = []
    const agent = { id: sessionId, get status() { return status },
      set status(next: string) { status = next; if (next === 'idle') for (const wake of idle.splice(0)) wake() } }
    // A plugin outside this Agent also offers a reserved name. It must never replace the local memory tool.
    const { ctx: agentCtx, own } = toolScope(agent, vi.fn(() => () => {}),
      ['bash', 'subagent', 'apply_patch', 'wait_agent', 'orchestrator_memory_search'])
    tools.set(sessionId, own)
    agentCtx.reflect.provide('skills', { register: () => () => {} })
    const { session, model } = await agentSession(sessionId, workspaceId, agentPreset)
    const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
      // A pending message taken out, as DSH's inbox does by its id.
      remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
        const at = list.findIndex(message => message.id === id)
        if (at >= 0) list.splice(at, 1)
        return at >= 0
      }) }
    // A step claims each message once, all that wait for a step and, as a turn starts, the next queued one, and takes them into
    // the Session's history, unless it is `cut` off before, as a cancel in its pre-step does; DSH says each.
    const taken = new Set<string>()
    let turn = 0
    let subject: Agent
    const take = (starts: boolean, cut = false) => {
      const queued = starts ? inbox.nextTurn.filter(message => !taken.has(message.id)).slice(0, 1) : []
      for (const message of [...inbox.nextStep.filter(item => !taken.has(item.id)), ...queued]) {
        taken.add(message.id)
        emitAgentEvent(ctx, subject, 'agent/inbox/claimed', { message, turn })
        if (!cut) ctx.emit('session/event', session, session.append('user/message', message, { surfaceOp: 'append' }))
      }
    }
    steps.set(sessionId, () => { take(false) })
    claims.set(sessionId, () => { take(false, true) })
    function transition(status: Agent['status']) {
      agent.status = status
      // This fixture's per-Agent ToolRuntime has its own Cordis root.
      for (const target of [ctx, agentCtx]) emitAgentEvent(target, subject, 'agent/status', { status })
    }
    const wake = () => {
      transition('running')
      turn++
      take(true)
    }
    const deliver = (mode: 'queue' | 'steer') => vi.fn((message: UserMessage) => {
      inbox[mode === 'queue' ? 'nextTurn' : 'nextStep'].push(message)
      deliveries({ sessionId, mode, id: message.id, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
      // A message wakes an idle agent: its turn starts at once, and DSH says so, and its first step takes what waits.
      if (maintenance) maintenance.wake = true
      else if (agent.status === 'idle') wake()
    })
    // DSH reports idle during maintenance but excludes a second claimant synchronously and latches follow-ups.
    let maintenance: { controller: AbortController; done: PromiseWithResolvers<void>; wake: boolean } | undefined
    const runMaintenance: Agent['runMaintenance'] = work => {
      if (maintenance || status !== 'idle') throw new Error('Already active')
      const activity = { controller: new AbortController(), done: Promise.withResolvers<void>(), wake: false }
      maintenance = activity
      const { signal } = activity.controller
      return (async () => {
        try { return await work(signal) } finally {
          maintenance = undefined
          if (activity.wake && signal.reason?.kind !== 'disposed' && (inbox.nextTurn.length || inbox.nextStep.length)) wake()
          activity.done.resolve()
        }
      })()
    }
    const whenIdle = async () => {
      while (maintenance || status !== 'idle') await (maintenance?.done.promise ?? new Promise<void>(resolve => idle.push(resolve)))
    }
    // A cancel drops the inbox unless kept, and the turn it stops ends a moment later, which DSH says.
    const cancel = vi.fn<Agent['cancel']>((cause, options) => {
      if (!options?.keepInbox) { inbox.nextTurn.length = 0; inbox.nextStep.length = 0 }
      if (maintenance) {
        if (!options?.keepInbox) maintenance.wake = false
        maintenance.controller.abort(cause)
      }
      if (status === 'idle') return
      queueMicrotask(() => {
        if (agent.status !== 'idle') transition('idle')
      })
    })
    agents.set(sessionId, Object.assign(agent, { ctx: agentCtx, inbox, followup: deliver('queue'),
      steer: deliver('steer'), inject: vi.fn((message: UserMessage) => { inbox.nextStep.push(message) }), session, model, cancel, runMaintenance, whenIdle }))
    subject = ctx.agents.get(session.id)!
    try {
      await agentEvents(ctx, subject).serial('agent/created', { source: 'startup' })
    } catch (error) {
      agents.delete(sessionId)
      emitAgentEvent(ctx, subject, 'agent/disposed', {})
      throw error
    }
  })
  const history = vi.fn<Parameters<typeof sessionQuery>[0]>(async () => ({ events: [] }))
  const persistence = { flush: vi.fn(async () => {}), open: vi.fn(async (id: SessionId) => readHandle(id)) }
  const webServer = { host: '127.0.0.1', port: 3082, register: (route: { handler: HttpHandler }) => { http = route.handler; return () => {} } }
  const jobs = await jobRegistry(agents)
  const subagents = subagentRuntime(agents)
  const catalog = vi.fn<() => Promise<ModelCatalog>>(async () => ({
    default: { provider: 'host', model: 'default' }, routableProviders: [], groups: [], failures: [],
  }))
  const services = { agents, agentPresets, sessionProjections, modelController: { catalog }, llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) }, sessionController: controller,
    sessions: { flush: vi.fn(async () => true) }, sessionQuery: sessionQuery(history), sessionPersistence: persistence, workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) }, permissionPresets: { set: () => {} }, subprocess, webServer,
    jobs: jobs.service, subagents: subagents.service }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  const seeded = new Store(join(directory, 'orchestrator.sqlite'))
  const sources = { github: { enabled: true, config: { repository: 'acme/widgets', cli: AGENT } }, feishu: { enabled: true, config: { cli: BOT } } }
  seeded.saveSettings(SettingsSchema.parse({ ...seeded.settings(), sources }))
  seed?.(seeded)
  seeded.close()
  const runtime = new Runtime(ctx, testMachine({ stateDir: directory, ...machine }), vi.fn(), options)
  await runtime.ready
  runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'auto' },
    policy: { ...settings.policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } } },
    sources: { ...sources, feishu: { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } } })
  deliveries.mockClear()

  /** Parsed JSON payloads delivered to `sessionId`. */
  const relays = (sessionId: string) => deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
    .map(call => JSON.parse(call.text) as Record<string, unknown>)
  const candidates = () => relays(runtime.masterId).filter(item => item.kind === 'candidate').map(item => item.trigger_id)
  const runTool = async (sessionId: string, name: string, args: unknown) => {
    const tool = tools.get(sessionId)?.get(name)
    if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
    return await executeBody(tool, args) as Record<string, unknown>
  }
  /** Route one decision with the main Session's orchestrator_route, answering its result; a refused one throws its reason. */
  async function route(item: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { results } = await runTool(runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: Record<string, unknown>[] }
    if (results[0]!.refused) throw new Error(String(results[0]!.refused))
    return results[0]!
  }
  async function acceptedTicket(trigger: Trigger) {
    runtime.receive(trigger)
    await runtime.idle()
    const result = await route({ kind: 'accept', trigger_id: trigger.id, title: `Fix ${trigger.id}`, worktree_name: 'fix-regression', acknowledgement: '收到，修复回归。' })
    await runtime.idle()
    const ticket = runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
    return { trigger, ticket, sessionId: `worker-${ticket.id}` }
  }
  async function api(method: string, path: string, json?: unknown) {
    let status = 0, text = ''
    const chunks = json === undefined ? [] : [Buffer.from(JSON.stringify(json))]
    const req = { method, url: path.startsWith('/') ? path : `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
    await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  async function stop() { await runtime.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) }
  /** The Session's model takes its next step, which takes the messages steered in since its last. */
  const step = (sessionId: string) => { steps.get(sessionId)!() }
  /** A step of the worker claims what waits for it, and is cut off before the Session took it. */
  const claim = (sessionId: string) => { claims.get(sessionId)!() }
  return { runtime, ctx, directory, agents, tools, history, catalog, deliveries, relays, candidates, runTool, route, acceptedTicket, api, controller, subprocess, hooks, stop,
    jobs, subagents, step, claim, answers }
}
export type Host = Awaited<ReturnType<typeof startRuntime>>
