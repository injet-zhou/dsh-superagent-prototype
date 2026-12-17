/** An isolated rc.3 web profile exercises the installed bundle, its real presets and built JS. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { bwrapProfileArgs } from '@deepseek-ai/dsh-util-bwrap'

export const name = 'dsh-superagent-rc3-smoke'
export const inject = ['orchestrator', 'agentPresets', 'agents', 'jobs', 'llm', 'permissionPresets', 'settings', 'shellEnv', 'subagents', 'subprocess', 'tools']

export function apply(ctx) {
  // Hold actual driver turns before model IO. All work finishes by cancellation, including pending starts.
  ctx.on('agent/pre-step', async ({ signal }) => {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
  })
  void probe(ctx).then(() => console.log('SMOKE completed'), error => {
    for (const line of String(error.stack).split('\n')) console.error('SMOKE', line)
  }).finally(() => process.kill(process.pid, 'SIGTERM'))
}

async function until(predicate) {
  const signal = AbortSignal.timeout(5000)
  while (!predicate()) await delay(20, undefined, { signal })
}

const tools = agent => agent.ctx.tools.getAll(agent).map(tool => tool.name)
let serial = 0
async function call(agent, name, args) {
  const calls = [{ type: 'tool-call', id: 'call-' + ++serial, name, arguments: JSON.stringify(args) }]
  const response = await agent.ctx.tools.execute({ agent, signal: AbortSignal.timeout(15000), calls })
  return response.results[0].result
}
const bash = (agent, command, options) => call(agent, 'bash', { command, description: 'smoke', ...options })

async function configure(ctx, runtime) {
  await runtime.ready
  const repo = runtime.machine.repositoryId ?? 'default'
  const repository = 'acme/' + repo
  const cli = join(runtime.machine.stateDir, 'fake-gh')
  await writeFile(cli, `#!/bin/sh
case "$*" in
"api user") echo '{"login":"agent-bot","id":7}' ;;
"api repos/${repository} --jq {name: .full_name, push: .permissions.push}") echo '{"name":"${repository}","push":true}' ;;
"api repos/${repository}/notifications?"*" --include") printf 'HTTP/1.1 200 OK\\nX-Poll-Interval: 60\\n\\n[]\\n' ;;
*) exit 1 ;;
esac
`, { mode: 0o700 })
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: true, sources: { github: { enabled: true, config: { repository, cli } } } })
  assert.ok(await runtime.reloadSetup(), JSON.stringify(runtime.setupProblem))
  await until(() => runtime.health.github?.state === 'ready')

  const id = 'smoke-' + repo, directory = join(runtime.machine.stateDir, 'work', id), now = new Date().toISOString()
  await mkdir(directory, { recursive: true })
  runtime.store.tickets.save({ id, title: 'Smoke ticket', decisionId: 'smoke',
    mandate: { scope: 'fixture/config.json', policyVersion: 'fixture', strength: 'explicit',
      actor: { source: 'github', id: 'alice' }, basis: { via: 'listed' } },
    assignments: [{ id: 'assignmentA', state: 'running', createdAt: now }], origin: { triggerId: 'smoke', triggerIds: ['smoke'] },
    channels: [], inputs: [], undelivered: [], createdAt: now, updatedAt: now,
    execution: { name: id, directory, assignment: 'assignmentA' }, follows: [{ thread: 'github:42', own: true }] })
  const worker = await runtime.sessions.ensure('worker-' + id, directory, 'smoke-worker', 'worker')
  const reviewId = 'review-' + id, runId = 'run-' + id
  runtime.store.set('pr-review-session:' + reviewId, runId)
  runtime.store.set('pr-review:' + runId, { id: runId, sessionId: reviewId, state: 'running', ticketId: id, number: 42, repository })
  const reviewer = await runtime.sessions.ensure(reviewId, directory, 'smoke-review', 'reviewer')
  return { runtime, repository, id, router: ctx.agents.get(runtime.masterId), worker, reviewer }
}

// Exercise the real model routing and assembler without using a network provider or trusting model-generated evidence.
async function probeMemory(ctx) {
  const calls = []
  assert.equal(process.env.DSH_MEMORY_SMOKE_PROVIDER, 'superagent-fixture')
  class LocalMemoryAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, reasoning: { efforts: [{ id: 'low', name: 'low' }] } }
    }
    async *stream(request) {
      assert.deepEqual(request.tools, [])
      assert.equal(request.messages.length, 1)
      const payload = request.messages[0].content[0].text
      assert.ok(!payload.includes('fixture-never-persist-this-secret'))
      const { mode, events } = JSON.parse(payload)
      calls.push(mode)
      const text = JSON.stringify(mode === 'capture' ? [{
        action: 'create', note: { kind: 'fact', title: 'Schema check', body: 'Check the schemaVersion field.', scope: { paths: ['config.json'] } },
        evidenceRefs: [events[0].ref], reason: 'Fixture observation', uncertainty: 'Not verified',
      }] : [])
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['superagent-fixture'], new LocalMemoryAdapter())
  const memory = await import(pathToFileURL(join(dirname(process.env.SMOKE_SCRIPT), 'memory-smoke/index.mjs')))
  await ctx.plugin(memory)
  assert.deepEqual(calls, ['capture', 'consolidate'])
}

async function probe(ctx) {
  const require = createRequire(import.meta.resolve('dsh-superagent'))
  const { peerDependencies, devDependencies } = require('dsh-superagent/package.json')
  for (const id of Object.keys(peerDependencies)) {
    if (id.startsWith('@deepseek-ai/dsh-')) assert.equal(devDependencies[id], '0.3.0-rc.3', id)
    assert.equal(require(id + '/package.json').version, devDependencies[id], id)
  }
  const register = key => ctx.shellEnv.register({ name: 'probe', variables: { [key]: { description: 'test' } }, resolve: () => ({ [key]: 'value' }) })
  for (const key of ['PATH', 'GIT_CONFIG_GLOBAL']) assert.throws(() => register(key), /invalid key/)
  const unregister = register('DSH_SUPERAGENT_PROBE')
  unregister()
  const mounts = bwrapProfileArgs({ mode: 'workspace-write', workspaceRoot: process.cwd() })
  assert.deepEqual(mounts.slice(0, 3), ['--ro-bind', '/', '/'])
  assert.ok(!mounts.includes('--unshare-net') && !mounts.includes('--clearenv'))
  const hosts = () => ctx.orchestrator.repositoryHosts()
  await until(() => hosts().length === 2)
  const [primary, peer] = await Promise.all(hosts().map(host => configure(ctx, host)))
  const { runtime, router, worker, reviewer } = primary
  const cli = action => promisify(execFile)('python3', [
    process.env.SMOKE_SCRIPT, action, '--profile', process.env.SMOKE_PROFILE,
  ], { timeout: 8000 })
  const { stdout } = await cli('status')
  assert.ok(!stdout.includes('token='))
  const status = JSON.parse(stdout)
  assert.equal(status.health.runtime, 'ready')
  assert.equal(status.health.github, 'ready')
  const checked = await cli('check')
  assert.equal(checked.stdout + checked.stderr, '')
  console.log('SMOKE authenticated CLI status and source readiness')
  const presets = (await ctx.agentPresets.list()).filter(row => row.id.startsWith('dsh-superagent-'))
  assert.deepEqual(presets.map(row => row.order), [90, 91, 92])
  assert.ok(presets.every(row => !row.broken))
  for (const agent of [router, worker, reviewer]) {
    const role = ctx.agentPresets.composedPreset(agent.ctx), before = tools(agent)
    const changes = []
    const off = ctx.on('agent-preset/selected', (id, selected) => {
      if (agent.id === id) changes.push({ selected, visible: tools(agent) })
    })
    await ctx.agentPresets.select(agent, 'standard')
    await until(() => ctx.agentPresets.composedPreset(agent.ctx) === role && ctx.agentPresets.presetForSession(agent.session) === role)
    off()
    assert.deepEqual(changes.map(row => row.selected), ['standard', role])
    for (const { visible } of changes) assert.ok(!visible.includes('apply_patch') && !visible.includes('wait_agent'))
    assert.deepEqual(tools(agent), before)
  }
  assert.ok(tools(worker).includes('interrupt_agent'))
  assert.ok(tools(reviewer).includes('orchestrator_review_report'))
  // A host plugin must not take over a reserved local name when repository memory is disabled.
  const name = 'orchestrator_memory_search'
  const release = ctx.tools.register({ name, description: 'Inherited counterexample', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) })
  assert.ok(!tools(worker).includes(name))
  assert.ok((await call(worker, name, {})).isError)
  release()
  for (const agent of [router, reviewer]) assert.ok(!tools(agent).some(name => ['write', 'edit', 'subagent'].includes(name)))
  assert.match((await bash(router, 'sleep 1')).error.message, /instead of waiting/)
  const managed = process.env.CHECK_MANAGED === '1'
  const boundary = async agent => {
    if (agent.session.header.origin === 'subagent') {
      assert.equal(ctx.agentPresets.composedPreset(agent.ctx), 'standard')
      assert.ok(!tools(agent).includes('interrupt_agent'))
    }
    for (const name of ['apply_patch', 'wait_agent']) {
      assert.ok(!tools(agent).includes(name))
      assert.ok((await call(agent, name, {})).isError)
    }
    if (managed) {
      const read = await call(agent, 'read', { file_path: join(process.env.HOME, 'sentinel') })
      assert.match(read.error.message, /isolated/)
      assert.throws(() => ctx.subprocess.spawnTerminal({ env: { DSH_SESSION_ID: agent.id } }), /Interactive terminals/)
    }
  }
  if (managed) await runtime.credentials.save({ kind: 'github', label: 'Sample', token: 'synthetic-smoke-token' })
  for (const agent of [router, worker, reviewer]) await boundary(agent)
  await Promise.all([primary, peer].map(async ({ worker, id, repository, runtime }) => {
    const result = await bash(worker, 'printf "%s|%s|%s" "$GIT_CONFIG_GLOBAL" "$DSH_SUPERAGENT_GITHUB_REPOSITORY" "$DSH_SUPERAGENT_TICKET"')
    assert.equal(result.content[0].text, [join(runtime.machine.stateDir, 'worker-gitconfig'), repository, id].join('|'))
    if (managed) {
      const check = await bash(worker, `test ! -e "${process.env.HOME}/sentinel" && test ! -e "${runtime.credentials.dir}" && test -z "$MOCK_TOKEN" && test -S /run/dsh/repository && test "$HOME" = /tmp`)
      assert.equal(check.value.exitCode, 0)
    }
  }))
  console.log('SMOKE role tools and concurrent repositories, managed =', managed)

  const start = Date.now()
  const [promoted, other] = await Promise.all([
    bash(worker, 'sleep 40', { timeoutMs: 30000 }), bash(peer.worker, 'sleep 42', { run_in_background: true }),
  ])
  const promotedMs = Date.now() - start
  assert.equal(promoted.value.kind, 'promoted')
  assert.equal(promoted.value.timeoutMs, 5000)
  assert.equal(other.value.kind, 'background')
  const job = promoted.value.jobId, before = Date.now()
  const result = await call(worker, 'job_output', { job_id: job, wait: true, timeout_ms: 25000 })
  const elapsed = Date.now() - before
  assert.equal(result.value.job.status, 'running')
  for (const ms of [promotedMs, elapsed]) assert.ok(ms >= 4800 && ms < 10000, 'unexpected wait of ' + ms + ' ms')
  console.log('SMOKE bash promotion and job_output wait in ms', promotedMs, elapsed)

  const second = { id: 'second', name: 'Second' }
  for (const repositories of [[second, { id: 'third', name: 'Third' }], [second]]) {
    const { ns, revision } = ctx.settings.describe().find(row => row.ns === 'dsh-superagent')
    await ctx.settings.mutate(ns, [{ op: 'set', path: ['repositories'], value: repositories }], revision)
    await until(() => hosts().length === repositories.length + 1)
    assert.equal(ctx.agents.get(worker.id), worker)
    assert.ok(ctx.jobs.list(worker.id).some(row => row.id === job && row.status === 'running'))
  }
  console.log('SMOKE live settings 2 -> 3 -> 2, same Agent and job')

  const spawn = async parent => {
    const { childId } = await ctx.subagents.startActivation({ parent, provider: 'spawn', prompt: [{ type: 'text', text: 'test' }],
      label: 'test', signal: AbortSignal.timeout(5000), delivery: 'parent', agentPreset: 'standard' })
    return ctx.agents.get(childId)
  }
  const child = await spawn(worker), grandchild = await spawn(child), independent = await spawn(peer.worker)
  for (const agent of [child, grandchild]) await boundary(agent)
  // External providers occupy a slot without creating an Agent. Caller-delivered runs also lack a catalog entry.
  const disposed = []
  ctx.subagents.registerProvider({
    name: 'test-external', inheritsParentContext: false,
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    async start({ label }) {
      const { promise, resolve } = Promise.withResolvers()
      return { id: 'external-' + label, result: promise, async dispose() {
        disposed.push(label)
        resolve({ stopReason: 'aborted', output: [] })
      } }
    },
  })
  for (const delivery of ['parent', 'caller']) await ctx.subagents.startActivation({
    parent: worker, provider: 'test-external', prompt: [{ type: 'text', text: 'test' }],
    label: delivery, delivery, signal: new AbortController().signal,
  })
  ctx.permissionPresets.set(child.session, 'danger-full-access')
  assert.equal((await bash(child, 'sleep 28', { run_in_background: true })).value.kind, 'background')
  const states = [], collected = []
  ctx.on('agent/status', ({ agent, status }) => { if (agent === worker) states.push(status) })
  ctx.jobs.events.subscribe({ owner: worker.id }, event => { if (event.type === 'settled') collected.push(event.awaited) })
  const pending = spawn(worker)
  await Promise.all([runtime.executor.shutdown(), pending])
  assert.deepEqual(states, [])
  assert.deepEqual(collected, [true])
  assert.deepEqual(disposed.sort(), ['caller', 'parent'])
  assert.equal(ctx.subagents.capacityOf(worker).running, 0)
  assert.ok(!ctx.jobs.list(child.id).some(row => row.status === 'running'))
  assert.equal(independent.status, 'running')
  assert.ok(ctx.jobs.list(peer.worker.id).some(row => row.status === 'running'))
  console.log('SMOKE idle shutdown with pending spawn, no wake or interference')

  // Resume the grandchild with its direct creator unloaded, then stop a running worker through the public ticket path.
  await ctx.subagents.sendMessage(worker, grandchild.id, [{ type: 'text', text: 'wake' }],
    { delivery: 'steer', source: { kind: 'user' }, signal: AbortSignal.timeout(3000) })
  const restored = ctx.agents.get(grandchild.id)
  assert.ok(restored && restored !== grandchild && !ctx.agents.get(child.id))
  await boundary(restored)
  assert.equal((await bash(restored, 'printf %s "$DSH_SUPERAGENT_TICKET"')).content[0].text, primary.id)
  worker.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'busy' }] }))
  await until(() => worker.status === 'running')
  states.length = 0
  runtime.engine.stopTicket(primary.id)
  await until(() => worker.status === 'idle' && !ctx.subagents.capacityOf(worker).running)
  await worker.whenIdle()
  assert.deepEqual(states, ['idle'])
  await assert.rejects(ctx.agentPresets.select(worker, 'standard'), { code: 'agent-preset/locked' })
  assert.equal(independent.status, 'running')
  console.log('SMOKE cold continuation and active ticket stop')
  await probeMemory(ctx)

  // A natural completion may race the first await of Runtime.stop(), before its effects finish draining.
  const routerJob = await bash(peer.router, 'tail -f /dev/null', { run_in_background: true })
  assert.equal(routerJob.value.kind, 'background')
  const end = Promise.withResolvers()
  ctx.jobs.start({ kind: 'bash', owner: peer.worker.id, label: 'finishing',
    run: () => ({ cancel: () => end.resolve({ status: 'killed' }), done: end.promise }) })
  const wakes = []
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running' && (agent === peer.worker || agent === peer.router)) wakes.push(agent.id)
  })
  const closing = peer.runtime.stop()
  end.resolve({ status: 'completed' })
  await closing
  assert.deepEqual(wakes, [])
  assert.equal(ctx.subagents.capacityOf(peer.worker).running, 0)
  for (const agent of [peer.router, peer.worker]) assert.ok(!ctx.jobs.list(agent.id).some(row => row.status === 'running'))
  console.log('SMOKE runtime shutdown race with job settlement')

  const { ns, revision } = ctx.settings.describe().find(row => row.ns === 'dsh-superagent')
  await ctx.settings.mutate(ns, [{ op: 'set', path: ['repositories'], value: [] }], revision)
  await until(() => hosts().length === 1)
  for (const agent of [peer.worker, peer.router, peer.reviewer]) {
    assert.equal(ctx.agents.get(agent.id), agent)
    assert.throws(() => tools(agent), /registry is unavailable/)
    assert.throws(() => agent.ctx.get('subprocess').spawnTerminal({ env: { DSH_SESSION_ID: agent.id } }), /Interactive terminals/)
    if (managed) assert.throws(() => ctx.subprocess.spawn({ env: { DSH_SESSION_ID: agent.id } }), /outside its worker sandbox/)
  }
  console.log('SMOKE removed repository retains terminal isolation')
}
