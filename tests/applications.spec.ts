import { afterEach, expect, it, vi } from 'vitest'
import { Applications, type ApplicationsHost } from '../src/app/applications/service.ts'
import { ApplicationSchema, type ApplicationTask } from '../src/app/applications/types.ts'
import { taskUsage } from '../src/app/usage.ts'
import { WorkerSlots } from '../src/executor/dsh.ts'
import { KV } from '../src/kv.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { startRuntime, feishu, MEMBER, type Host } from './fixtures/host.ts'
import type { SourceHost } from '../src/sources/host.ts'
import { Commands } from '../src/infra/commands.ts'
import { discordKind, discordTrigger } from '../src/sources/discord.ts'
import { wecomKind, wecomTrigger } from '../src/sources/wecom.ts'
import { ticketBranch } from '../src/sources/github-pull.ts'
import { DiscordApi, DiscordMessage } from '../src/infra/discord.ts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { deferred } from './fixtures/async.ts'

let fixture: Host | undefined, apps: Applications | undefined
const others: Host[] = []
afterEach(async () => { await apps?.close(); for (const host of others.splice(0)) await host.stop(); await fixture?.stop(); vi.restoreAllMocks() })
async function setup() {
  fixture = await startRuntime(undefined, {}, { applications: () => apps })
  const mounted = new Map<string, SourceHost>()
  const repositories = [{ id: 'default', runtime: fixture.runtime }]
  fixture.runtime.sources.register(discordKind); fixture.runtime.sources.register(wecomKind)
  const host: ApplicationsHost = { context: fixture.ctx, primary: fixture.runtime, repositories: () => repositories,
    slots: new WorkerSlots(() => apps?.runningIds() ?? [], () => 3, 0),
    mount: host => { host.sources.register(feishuKind); host.sources.register(discordKind); host.sources.register(wecomKind); mounted.set('app', host) }, unmount: async () => { mounted.clear() } }
  apps = new Applications(host)
  await apps.start()
  const config = ApplicationSchema.parse({ id: 'shop', name: 'Shop', repositories: ['default'],
    sources: { feishu: { enabled: true, config: { cli: fixture.runtime.store.settings().sources.feishu!.config.cli,
      directMessages: false, otherChats: 'none', chats: [{ chatId: 'oc_app', listen: 'mentions' }] } } } })
  const app = await apps.save(config, 0)
  const trigger = (id = 'a1', text = 'Fix checkout failure') => feishu(id, text, { chat_id: 'oc_app' })
  return { app, config, trigger, mounted, runtime: fixture.runtime, apps, repositories, host }
}

it('admits requests from any person in a configured chat, deduplicates deliveries, and attaches thread followups', async () => {
  const { apps, trigger } = await setup()
  expect(apps.receive('shop', trigger())).toBe('stored')
  expect(apps.receive('shop', trigger())).toBe('duplicate')
  const followup = trigger('a2', 'Here is the request ID')
  followup.threads = trigger().threads
  followup.addressed = undefined
  expect(apps.receive('shop', followup)).toBe('stored')
  expect(apps.listTasks('shop')).toHaveLength(1)
  expect(apps.listTasks('shop')[0]!.messages).toHaveLength(2)
  expect(apps.receive('shop', { ...trigger('a3'), actor: { source: 'feishu', id: 'ou_other' } })).toBe('stored')
  expect(apps.receive('shop', { ...trigger('a4'), human: false })).toBe('filtered')
  expect(apps.receive('shop', feishu('a5', 'Fix checkout', { chat_id: 'oc_other' }))).toBe('filtered')
  expect(apps.receive('shop', feishu('a6', 'Fix checkout', { chat_id: 'oc_app', chat_type: 'p2p' }))).toBe('filtered')
  expect(apps.receive('shop', feishu('a7', 'Just chatting', { chat_id: 'oc_app', mentions: [] }))).toBe('filtered')
  expect(apps.listTasks('shop')).toHaveLength(2)
})

it.each([{}, { feishu: [{ id: MEMBER }] }])('ignores legacy application sender lists (%j)', async allowed => {
  const { apps, app, config, runtime, trigger } = await setup()
  runtime.store.set('application:shop', { ...app, allowed })
  expect(apps.get('shop')).not.toHaveProperty('allowed')
  expect(apps.list()[0]).not.toHaveProperty('allowed')
  expect(apps.receive('shop', { ...trigger(), actor: { source: 'feishu', id: 'ou_other' } })).toBe('stored')
  await apps.tick()
  expect(apps.listTasks('shop')[0]!.state).toBe('investigating')
  expect(await apps.save({ ...config, allowed }, 1)).not.toHaveProperty('allowed')
  expect(runtime.store.get('application:shop')).not.toHaveProperty('allowed')
})

it('keeps bounded WeCom sender IDs for discovery for any person in the application chat', async () => {
  const { apps, config, runtime } = await setup()
  const secretFile = join(fixture!.directory, 'wecom-discovery.json')
  writeFileSync(secretFile, JSON.stringify({ botId: 'bot', secret: 'private-secret' }), { mode: 0o600 })
  await apps.save({ ...config, sources: {
    wecom: { enabled: true, config: { secretFile, chats: [{ chatId: 'app-group' }], directMessages: false, otherChats: 'none' } },
  } }, 1)
  const trigger = (id: string, userId = 'new-user') => wecomTrigger({ msgid: id, msgtype: 'text', chattype: 'group',
    chatid: 'app-group', from: { userid: userId }, text: { content: 'PRIVATE MESSAGE BODY' } })!
  const first = trigger('new')
  expect(apps.receive('shop', first)).toBe('stored')
  expect(apps.listTasks('shop')).toHaveLength(1)
  expect(runtime.store.get('application-wecom-messages:shop')).toEqual([{
    id: first.id, at: first.at, userId: 'new-user', chatId: 'app-group', direct: false, filtered: false,
  }])
  expect(apps.receive('shop', trigger('known', 'known'))).toBe('stored')
  expect(apps.receive('shop', trigger('known', 'known'))).toBe('duplicate')
  expect(runtime.store.get<unknown[]>('application-wecom-messages:shop')).toHaveLength(2)
  for (let i = 0; i < 101; i++) apps.receive('shop', trigger(`new-${i}`))
  const recent = runtime.store.get<{ userId: string; filtered: boolean }[]>('application-wecom-messages:shop')!
  expect(recent).toHaveLength(100)
  expect(recent.every(row => row.userId === 'new-user' && !row.filtered)).toBe(true)
  expect(JSON.stringify(recent)).not.toContain('PRIVATE MESSAGE BODY')
  expect(JSON.stringify(recent)).not.toContain('private-secret')
})

it.each([undefined, 'om_topic'])('resumes a ready Feishu task on a direct topic reply without a new mention (root %s)', async topic => {
  const { apps, runtime } = await setup()
  const original = feishu('a1', '修复下单失败', { chat_id: 'oc_app', ...topic ? { root_id: topic } : {} })
  apps.receive('shop', original)
  const task = apps.listTasks('shop')[0]!, child = apps.dispatch(task, 'default', 'Fix checkout', 'fix')
  runtime.engine.report(child.ticketId, { state: 'ready', summary: 'Checkout fixed' })
  apps.report(apps.task('shop', task.id), 'ready', '下单问题已修复。')
  const reply = feishu('a2', '仍然失败', { chat_id: 'oc_app', root_id: topic ?? 'om_a1', parent_id: 'om_bot_result', mentions: [] })
  expect(reply.addressed).toBeUndefined()
  expect(apps.receive('shop', reply)).toBe('stored')
  expect(apps.receive('shop', reply)).toBe('duplicate')
  expect(apps.listTasks('shop')).toHaveLength(1)
  expect(apps.task('shop', task.id).state).toBe('queued')
  await apps.tick()
  const prompts = fixture!.relays(task.sessionId) as { task: ApplicationTask }[]
  expect(prompts.at(-1)!.task.messages.at(-1)).toEqual(reply)
  await fixture!.runTool(task.sessionId, 'application_followup', { repositoryId: 'default', text: 'The original user says checkout still fails. Continue within the original repair scope.' })
  expect(runtime.store.tickets.get(child.ticketId)!.ended).toBeUndefined()
  expect(runtime.store.tickets.list()).toHaveLength(1)
  apps.stop('shop', task.id)
  const afterStop = feishu('a3', '仍然失败', { chat_id: 'oc_app', root_id: topic ?? 'om_a1', mentions: [] })
  expect(apps.receive('shop', afterStop)).toBe('filtered')
})

it('starts a separate task and repair for a new Discord request after the previous task is ready', async () => {
  const { apps, config, runtime } = await setup()
  vi.spyOn(DiscordApi.prototype, 'request').mockResolvedValue({ id: '123', bot: true, username: 'Shop Bot' })
  await apps.save({ ...config, sources: { ...config.sources,
    discord: { enabled: true, config: { tokenFile: '/tmp/discord-test-token', channels: [{ channelId: '789', listen: 'mentions' }] } } } }, 1)
  const request = (id: string, content: string) => discordTrigger(DiscordMessage.parse({ id, channel_id: '789', content,
    author: { id: '456', username: 'Alice', bot: false }, mentions: [{ id: '123', username: 'Shop Bot', bot: true }], timestamp: new Date().toISOString() }), '123')!
  const original = request('1001', 'Fix checkout')
  apps.receive('shop', original)
  const previous = apps.listTasks('shop')[0]!
  const oldChild = apps.dispatch(previous, 'default', 'Fix checkout', 'fix')
  runtime.engine.report(oldChild.ticketId, { state: 'ready', summary: 'Checkout fixed' })
  apps.report(apps.task('shop', previous.id), 'ready', 'Checkout fixed')
  const next = request('1002', 'Fix search')
  expect(apps.receive('shop', next)).toBe('stored')
  const fresh = apps.listTasks('shop').find(task => task.trigger.id === next.id)
  expect(fresh).toBeDefined()
  expect(apps.task('shop', previous.id).state).toBe('ready')
  expect(apps.receive('shop', next)).toBe('duplicate')
  const newChild = apps.dispatch(fresh!, 'default', 'Fix search', 'fix')
  expect(newChild.ticketId).not.toBe(oldChild.ticketId)
  expect(runtime.store.tickets.get(newChild.ticketId)!.mandate.scope).toBe('Fix search')
  const reply = discordTrigger(DiscordMessage.parse({ id: '1003', channel_id: '789', content: 'Checkout still fails',
    author: { id: '456', username: 'Alice', bot: false }, message_reference: { message_id: '1001', channel_id: '789' }, timestamp: new Date().toISOString() }), '123')!
  expect(apps.receive('shop', reply)).toBe('stored')
  expect(apps.task('shop', previous.id).messages.at(-1)).toEqual(reply)
  expect(apps.task('shop', fresh!.id).messages).toEqual([next])
})

it('rejects overlapping subscriptions and supports an explicit, durable chat transfer', async () => {
  const { apps, config, runtime } = await setup()
  const next = { ...config, sources: { feishu: { ...config.sources.feishu!, config: { ...config.sources.feishu!.config,
    chats: [{ chatId: 'oc_team', listen: 'mentions' }] } } } }
  await expect(apps.save(next, 1)).rejects.toThrow('Subscription is already assigned')
  await apps.save(next, 1, true)
  expect(runtime.store.settings().sources.feishu!.config.chats).toEqual([])
  expect(apps.get('shop').revision).toBe(2)
  await expect(apps.save(next, 1)).rejects.toThrow('Application changed')
  expect(() => apps.assertRepositoriesRetained([])).toThrow('is used by application')
})

it('rejects transferring a chat with active repository work', async () => {
  const { apps, config } = await setup()
  await fixture!.acceptedTicket(feishu('r1', 'Fix wording'))
  const next = { ...config, sources: { feishu: { ...config.sources.feishu!, config: { ...config.sources.feishu!.config,
    chats: [{ chatId: 'oc_team', listen: 'mentions' }] } } } }
  await expect(apps.save(next, 1, true)).rejects.toThrow('Stop active tickets')
})

it('reads and dispatches within linked repositories without sender lists, and records exact source revisions', async () => {
  const { apps, trigger, runtime } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  const api = vi.spyOn(Commands.prototype, 'api').mockImplementation((async (_schema: unknown, path?: string) => {
    if (path === '') return { default_branch: 'main' }
    if (path === 'commits/main') return { sha: 'revision123' }
    return 'export const checkout = true'
  }) as Commands['api'])
  const result = await apps.read(task, 'default', 'src/checkout.ts', 'file', new AbortController().signal)
  expect(result.revision).toBe('revision123')
  expect(api.mock.calls.at(-1)).toEqual(['contents/src/checkout.ts?ref=revision123', '-H', 'Accept: application/vnd.github.raw'])
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources, feishu: { allowed: [] } } } })
  expect((await apps.read(task, 'default', 'src/checkout.ts', 'file', new AbortController().signal)).revision).toBe('revision123')
  const child = apps.dispatch(task, 'default', 'Fix checkout', 'fix')
  await runtime.idle()
  const ticket = runtime.store.tickets.get(child.ticketId)!
  expect(ticket.assignments.at(-1)!.state).toBe('running')
  expect(apps.authorized(ticket.mandate, 'default')).toBe(true)
  expect(apps.authorized(ticket.mandate, 'unknown')).toBe(false)
  const agent = fixture!.agents.get(`worker-${child.ticketId}`) as unknown as Agent
  const guard = vi.mocked(agent.ctx.tools.guard).mock.calls.at(-1)![0]
  expect(guard({ name: 'bash' } as never)).toBeUndefined()
  await apps.tick()
  runtime.engine.report(child.ticketId, { state: 'ready', summary: 'Checkout fixed' })
  await fixture!.runTool(task.sessionId, 'application_followup', { repositoryId: 'default', text: 'Continue the checkout fix' })
  expect(runtime.store.tickets.get(child.ticketId)!.ended).toBeUndefined()
  expect(() => apps.dispatch(task, 'unknown', 'Fix checkout', 'fix')).toThrow('outside this application')
  runtime.store.saveSettings({ ...runtime.store.settings(), sources: { ...runtime.store.settings().sources, feishu: { ...settings.sources.feishu!, enabled: false } } })
  await expect(apps.read(task, 'default', 'src/checkout.ts', 'file', new AbortController().signal)).rejects.toThrow('Source is disabled')
})

it.each(['HEAD', 'content'] as const)('pins one revision while the first %s request is pending', async phase => {
  const { apps, trigger } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!, started = deferred(), release = deferred()
  let commits = 0, files = 0
  vi.spyOn(Commands.prototype, 'api').mockImplementation((async (schema: unknown, path?: string) => {
    if (path === '') {
      if (phase === 'HEAD') { started.resolve(); await release.promise }
      return { default_branch: 'main' }
    }
    if (path === 'commits/main') return { sha: `revision-${++commits}` }
    if (typeof schema === 'string' && schema.startsWith('contents/')) {
      files++
      if (phase === 'content') { started.resolve(); await release.promise }
      return 'Source content'
    }
    throw new Error('Unexpected repository request')
  }) as Commands['api'])
  const first = apps.read(task, 'default', 'src/a.ts', 'file', new AbortController().signal)
  await started.promise
  const second = apps.read(task, 'default', 'src/b.ts', 'file', new AbortController().signal)
  try { if (phase === 'content') await vi.waitFor(() => expect(files).toBe(2)) }
  finally { release.resolve(); await Promise.allSettled([first, second]) }
  const results = await Promise.all([first, second])
  expect(results.map(result => result.revision)).toEqual(['revision-1', 'revision-1'])
  expect(commits).toBe(1)
  expect(apps.task('shop', task.id).reads.map(read => read.revision)).toEqual(['revision-1', 'revision-1'])
})

it('can retry pinning a revision after a failed HEAD lookup', async () => {
  const { apps, trigger } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  let failed = false
  vi.spyOn(Commands.prototype, 'api').mockImplementation((async (_schema: unknown, path?: string) => {
    if (!failed) { failed = true; throw new Error('Temporary lookup failure') }
    if (path === '') return { default_branch: 'main' }
    if (path === 'commits/main') return { sha: 'pinned-revision' }
    return 'Source content'
  }) as Commands['api'])
  await expect(apps.read(task, 'default', 'src/a.ts', 'file', new AbortController().signal)).rejects.toThrow('Temporary lookup failure')
  expect((await apps.read(task, 'default', 'src/a.ts', 'file', new AbortController().signal)).revision).toBe('pinned-revision')
})

it.each([
  ['github', undefined, 'https://github.com/acme/widgets/pull/42'],
  ['gitea', 'https://code.example.test/git', 'https://code.example.test/git/acme/widgets/pulls/42'],
  ['gitlab', 'https://code.example.test/git', 'https://code.example.test/git/acme/widgets/-/merge_requests/42'],
] as const)('uses the %s PR URL in application results', async (provider, baseUrl, expected) => {
  const { apps, trigger, runtime } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  const child = apps.dispatch(task, 'default', 'Fix checkout', 'fix')
  runtime.engine.bindThread(child.ticketId, { source: 'github', id: '42' }, true)
  const deployment = runtime.deployment
  vi.spyOn(runtime, 'deployment', 'get').mockReturnValue({ ...deployment, github: { ...deployment.github, provider, baseUrl } })
  expect(apps.listTasks('shop')[0]!.children[0]!.result!.pr!.url).toBe(expected)
})

it.each(['question', 'blocked', 'merged'] as const)('observes a child %s after application readiness and replies in the original chat', async change => {
  const { apps, trigger, runtime, mounted } = await setup()
  const send = vi.spyOn(mounted.get('app')!.sources, 'send').mockResolvedValue('sent')
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!, child = apps.dispatch(task, 'default', 'Fix checkout', 'fix')
  runtime.engine.bindThread(child.ticketId, { source: 'github', id: '42' }, true)
  runtime.engine.report(child.ticketId, { state: 'ready', summary: 'PR ready for review' })
  await apps.tick()
  await fixture!.runTool(task.sessionId, 'application_report', { state: 'ready', summary: 'PR ready for review' })
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await vi.waitFor(() => expect(apps.runningIds()).toEqual([]))
  await apps.tick()
  expect(apps.task('shop', task.id).state).toBe('ready')
  const before = fixture!.relays(task.sessionId).length
  if (change === 'merged') runtime.engine.threadClosed({ source: 'github', id: '42' }, 'merged', new Date(Date.now() + 1000).toISOString())
  else runtime.engine.report(child.ticketId, { state: change === 'blocked' ? 'blocked' : 'progress', summary: 'Review follow-up',
    ...change === 'question' ? { question: 'Which checkout flow should be supported?' } : {} })
  await apps.tick()
  const prompts = fixture!.relays(task.sessionId) as { children: { ticket: { attention?: { question: string }; ended?: { outcome: string } } }[] }[]
  expect(prompts).toHaveLength(before + 1)
  if (change === 'question') expect(prompts.at(-1)!.children[0]!.ticket.attention?.question).toBe('Which checkout flow should be supported?')
  if (change === 'merged') expect(prompts.at(-1)!.children[0]!.ticket.ended?.outcome).toBe('merged')
  await fixture!.runTool(task.sessionId, 'application_report', { state: change === 'merged' ? 'ready' : 'waiting', summary: 'The PR has a follow-up update.' })
  await apps.tick()
  expect(send.mock.calls.at(-1)![0]).toMatchObject({ channel: task.trigger.channel, text: 'The PR has a follow-up update.' })
  apps.stop('shop', task.id)
  const stopped = fixture!.relays(task.sessionId).length
  await apps.tick()
  expect(fixture!.relays(task.sessionId)).toHaveLength(stopped)
})

it.each([false, true])('preserves ready state across a processing pause without rerunning diagnosis (child %s)', async withChild => {
  const { apps, trigger, runtime, mounted } = await setup()
  vi.spyOn(mounted.get('app')!.sources, 'send').mockResolvedValue('sent')
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  if (withChild) {
    const child = apps.dispatch(task, 'default', 'Fix checkout', 'fix')
    runtime.engine.bindThread(child.ticketId, { source: 'github', id: '42' }, true)
    runtime.engine.report(child.ticketId, { state: 'ready', summary: 'PR ready' })
    await apps.tick()
  }
  apps.report(apps.task('shop', task.id), 'ready', 'PR ready')
  const agent = fixture!.agents.get(task.sessionId)
  if (agent) { agent.status = 'idle'; await vi.waitFor(() => expect(apps.runningIds()).toEqual([])) }
  await apps.tick()
  const ready = apps.task('shop', task.id), before = fixture!.relays(task.sessionId).length
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: true })
  await apps.tick(); await apps.tick()
  expect(apps.task('shop', task.id)).toEqual(ready)
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: false })
  await apps.tick()
  expect(apps.task('shop', task.id)).toEqual(ready)
  expect(fixture!.relays(task.sessionId)).toHaveLength(before)
  expect(apps.runningIds()).toEqual([])
})

it('records a direct reply during a pause and delivers it once processing resumes', async () => {
  const { apps, trigger, runtime, mounted } = await setup()
  vi.spyOn(mounted.get('app')!.sources, 'send').mockResolvedValue('sent')
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  apps.report(task, 'ready', 'Checkout fixed')
  await apps.tick()
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: true })
  const reply = feishu('a2', '仍然失败', { chat_id: 'oc_app', root_id: 'om_a1', mentions: [] })
  expect(apps.receive('shop', reply)).toBe('stored')
  await apps.tick()
  expect(apps.task('shop', task.id).state).toBe('queued')
  expect(fixture!.relays(task.sessionId)).toHaveLength(0)
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: false })
  await apps.tick()
  const prompts = fixture!.relays(task.sessionId) as { task: ApplicationTask }[]
  expect(prompts).toHaveLength(1)
  expect(prompts[0]!.task.messages.at(-1)).toEqual(reply)
})

it('observes a real child update on resume without treating the pause as new work', async () => {
  const { apps, trigger, runtime, mounted } = await setup()
  vi.spyOn(mounted.get('app')!.sources, 'send').mockResolvedValue('sent')
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!, child = apps.dispatch(task, 'default', 'Fix checkout', 'fix')
  runtime.engine.bindThread(child.ticketId, { source: 'github', id: '42' }, true)
  runtime.engine.report(child.ticketId, { state: 'ready', summary: 'PR ready' })
  await apps.tick()
  apps.report(apps.task('shop', task.id), 'ready', 'PR ready')
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await vi.waitFor(() => expect(apps.runningIds()).toEqual([]))
  await apps.tick()
  const ready = apps.task('shop', task.id), before = fixture!.relays(task.sessionId).length
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: true })
  runtime.engine.report(child.ticketId, { state: 'blocked', summary: 'New review blocker' })
  await apps.tick()
  expect(apps.task('shop', task.id)).toEqual(ready)
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: false })
  await apps.tick()
  const prompts = fixture!.relays(task.sessionId) as { children: { ticket: { assignments: { report?: { summary: string } }[] } }[] }[]
  expect(prompts).toHaveLength(before + 1)
  expect(prompts.at(-1)!.children[0]!.ticket.assignments.at(-1)!.report?.summary).toBe('New review blocker')
})

it('keeps a ready application settled while its child repository is paused', async () => {
  const { apps, config, trigger, repositories, mounted } = await setup()
  vi.spyOn(mounted.get('app')!.sources, 'send').mockResolvedValue('sent')
  const backend = await startRuntime(undefined, { repositoryId: 'backend' }, { applications: () => apps })
  others.push(backend)
  const settings = backend.runtime.store.settings()
  backend.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    github: { enabled: true, config: { ...settings.sources.github!.config, repository: 'acme/backend' } },
    feishu: { enabled: true, config: { ...settings.sources.feishu!.config, chats: [], directMessages: false } } } })
  repositories.push({ id: 'backend', runtime: backend.runtime })
  await apps.save({ ...config, repositories: ['default', 'backend'] }, 1)
  vi.spyOn(mounted.get('app')!.sources, 'send').mockResolvedValue('sent')
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!, child = apps.dispatch(task, 'backend', 'Fix checkout', 'fix')
  backend.runtime.engine.bindThread(child.ticketId, { source: 'github', id: '42' }, true)
  backend.runtime.engine.report(child.ticketId, { state: 'ready', summary: 'PR ready' })
  await apps.tick()
  apps.report(apps.task('shop', task.id), 'ready', 'PR ready')
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await vi.waitFor(() => expect(apps.runningIds()).toEqual([]))
  await apps.tick()
  const ready = apps.task('shop', task.id), before = fixture!.relays(task.sessionId).length
  backend.runtime.store.saveSettings({ ...backend.runtime.store.settings(), paused: true })
  await apps.tick()
  expect(apps.task('shop', task.id)).toEqual(ready)
  backend.runtime.store.saveSettings({ ...backend.runtime.store.settings(), paused: false })
  await apps.tick()
  expect(apps.task('shop', task.id)).toEqual(ready)
  expect(fixture!.relays(task.sessionId)).toHaveLength(before)
})

it('creates an idempotent repository ticket with the original actor and no chat reply channels', async () => {
  const { apps, trigger, runtime } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  const child = apps.dispatch(task, 'default', 'Fix checkout only; add a regression test', 'fix')
  expect(apps.dispatch(apps.task('shop', task.id), 'default', 'Different duplicate text', 'fix').ticketId).toBe(child.ticketId)
  const ticket = runtime.store.tickets.get(child.ticketId)!
  expect(ticket.mandate.actor).toEqual(task.trigger.actor)
  expect(ticket.mandate.basis).toMatchObject({ via: 'application', applicationId: 'shop', taskId: task.id })
  expect(ticket.channels).toEqual([])
  expect(runtime.store.tickets.list().filter(t => t.id === child.ticketId)).toHaveLength(1)
  expect(() => apps.report(apps.task('shop', task.id), 'ready', 'Fixed')).toThrow('not ready')
  apps.stop('shop', task.id)
  expect(runtime.store.tickets.get(child.ticketId)!.ended?.outcome).toBe('stopped')
  expect(apps.authorized(ticket.mandate, 'default')).toBe(false)
})

it.each([false, true])('selects the host native executor without presentAs (initialization failure: %s)', async fail => {
  const { apps, trigger } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  await fixture!.controller.create({ sessionId: task.sessionId })
  const agent = fixture!.agents.get(task.sessionId) as unknown as Agent
  Reflect.deleteProperty(agent.ctx.tools, 'presentAs')
  const dispose = vi.fn()
  const setExecutor = vi.fn((_executor: unknown) => dispose)
  Object.assign(agent.ctx.tools, { setExecutor })
  class NativeToolExecutor { constructor(readonly ctx: unknown) {} }
  const load = vi.fn(async () => ({ NativeToolExecutor }))
  fixture!.ctx.reflect.provide('loader', { import: load })
  if (fail) vi.spyOn(agent.ctx.systemPrompt, 'section').mockImplementationOnce(() => { throw new Error('Prompt unavailable') })

  await apps.tick()
  if (fail) {
    expect(apps.task('shop', task.id)).toMatchObject({ state: 'blocked', error: 'Prompt unavailable' })
    expect(fixture!.tools.get(task.sessionId)?.size).toBe(0)
    expect(dispose).toHaveBeenCalledOnce()
    apps.retry('shop', task.id)
    await apps.tick()
  }
  expect(load).toHaveBeenCalledWith('@deepseek-ai/dsh-tool-executor-native')
  const executor = setExecutor.mock.calls.at(-1)![0] as unknown as NativeToolExecutor
  expect(executor).toBeInstanceOf(NativeToolExecutor)
  expect(executor.ctx).toBe(agent.ctx)
  expect(agent.ctx.tools.restrict).toHaveBeenCalledWith({ allow: [] })
  expect([...fixture!.tools.get(task.sessionId)!.keys()]).toEqual([
    'application_read', 'application_context', 'application_dispatch', 'application_followup', 'application_report', 'application_stop',
  ])
  const guard = vi.mocked(agent.ctx.tools.guard).mock.calls.at(-1)![0]
  for (const name of ['bash', 'subagent', 'run_code']) expect(guard({ name } as never)).toBe('Only application diagnosis tools are available')
  expect(apps.task('shop', task.id).state).toBe('investigating')
})

it('uses a restricted diagnosis session, releases its slot on idle, and reports in the original chat', async () => {
  const { apps, trigger, mounted } = await setup()
  apps.receive('shop', trigger())
  await apps.tick()
  const task = apps.listTasks('shop')[0]!
  expect(fixture!.controller.rename).toHaveBeenCalledWith({ sessionId: task.sessionId, title: 'Fix checkout failure · Shop' })
  expect(apps.runningIds()).toEqual([task.id])
  const registered = fixture!.tools.get(task.sessionId)!
  expect([...registered.keys()]).toEqual(['application_read', 'application_context', 'application_dispatch', 'application_followup', 'application_report', 'application_stop'])
  const agent = fixture!.agents.get(task.sessionId) as unknown as Agent
  expect(agent.ctx.tools.presentAs).toHaveBeenCalledWith('native')
  const guards = vi.mocked(agent.ctx.tools.guard).mock.calls.map(([guard]) => guard)
  expect(guards.some(guard => guard({ name: 'subagent' } as never) === 'Only application diagnosis tools are available')).toBe(true)
  expect(guards.some(guard => guard({ name: 'bash' } as never) === 'Only application diagnosis tools are available')).toBe(true)
  const send = vi.spyOn(mounted.get('app')!.sources, 'send').mockResolvedValue('sent')
  await fixture!.runTool(task.sessionId, 'application_report', {
    state: 'waiting', summary: '请提供失败请求的响应。', title: '结账失败排查',
  })
  expect(apps.task('shop', task.id).title).toBe('结账失败排查')
  expect(fixture!.controller.rename).toHaveBeenCalledWith({ sessionId: task.sessionId, title: '结账失败排查 · Shop' })
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await Promise.resolve(); await Promise.resolve()
  await apps.tick()
  expect(apps.runningIds()).toEqual([])
  expect(send).toHaveBeenCalledOnce()
  await apps.tick()
  expect(send).toHaveBeenCalledOnce()
  expect(apps.task('shop', task.id).state).toBe('waiting')
})

it('uses the model’s repository-specific title and worktree name for the worker and its PR branch', async () => {
  const { apps, trigger, runtime } = await setup()
  apps.receive('shop', trigger('a1', '提交订单时结账失败，请帮忙定位和修复。'))
  await apps.tick()
  const task = apps.listTasks('shop')[0]!
  const dispatch = { repositoryId: 'default', scope: '修复结账表单提交失败并补回归测试', purpose: 'fix', title: '修复结账表单提交失败' }
  await expect(fixture!.runTool(task.sessionId, 'application_dispatch', { ...dispatch, worktree_name: 'unsafe/branch' })).rejects.toThrow()
  expect(runtime.store.tickets.list()).toEqual([])
  await fixture!.runTool(task.sessionId, 'application_dispatch', { ...dispatch, worktree_name: 'fix-checkout-form' })
  const child = apps.task('shop', task.id).children[0]!
  await runtime.idle()
  const ticket = runtime.store.tickets.get(child.ticketId)!
  expect(ticket.title).toBe(dispatch.title)
  expect(ticket.execution!.name).toMatch(/^fix-checkout-form-[a-f0-9]{12}$/)
  expect(ticketBranch(ticket, `agent/${ticket.execution!.name}`)).toBe(true)
  expect(fixture!.controller.rename).toHaveBeenCalledWith({ sessionId: `worker-${child.ticketId}`, title: dispatch.title })
})

it('does not poll the model after a turn without a report, and accepts a manual retry', async () => {
  const { apps, trigger } = await setup()
  apps.receive('shop', trigger())
  await apps.tick()
  const task = apps.listTasks('shop')[0]!
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await vi.waitFor(() => expect(apps.runningIds()).toEqual([]))
  const blocked = apps.task('shop', task.id)
  expect(blocked).toMatchObject({ state: 'blocked', version: task.version })
  expect(blocked.retryAt).toBeUndefined()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000)
  await apps.tick(); await apps.tick()
  expect(fixture!.relays(task.sessionId)).toHaveLength(1)
  apps.retry('shop', task.id)
  await apps.tick()
  expect(fixture!.relays(task.sessionId)[1]).toEqual({ task: { version: task.version + 1, messages: [] }, children: [], resume: true })
})

it('waits for a free slot without spending the launch retry budget', async () => {
  const { apps, trigger, host } = await setup()
  for (const id of ['a', 'b', 'c']) host.slots.reserve(id, 'launch')
  apps.receive('shop', trigger())
  await apps.tick()
  const task = apps.listTasks('shop')[0]!
  expect(task.state).toBe('queued')
  expect(task.failures).toBeUndefined()
  host.slots.free('a')
  await apps.tick()
  expect(fixture!.relays(task.sessionId)).toHaveLength(1)
})

it('backs off and stops after three launch failures until a real message arrives', async () => {
  const { apps, trigger } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  const resolve = vi.spyOn(fixture!.controller, 'resolveAgent').mockClear().mockRejectedValue(new Error('offline'))
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  for (const delay of [10_000, 20_000, 0]) {
    await apps.tick()
    const failed = apps.task('shop', task.id)
    expect(failed.retryAt).toBe(delay ? Date.now() + delay : undefined)
    await apps.tick()
    clock.mockReturnValue(Date.now() + delay)
  }
  expect(resolve).toHaveBeenCalledTimes(3)
  resolve.mockImplementation(fixture!.resolveDefault)
  const reply = trigger('a2', 'More information')
  reply.threads = task.trigger.threads
  apps.receive('shop', reply)
  await apps.tick()
  expect(apps.task('shop', task.id).failures).toBeUndefined()
  expect(fixture!.relays(task.sessionId)).toMatchObject([{ task: { messages: [task.trigger, reply] } }])
})

it('sends only changed child results and omits stored snapshots and input history', async () => {
  const { apps, trigger, runtime } = await setup()
  apps.receive('shop', trigger())
  await apps.tick()
  const task = apps.listTasks('shop')[0]!
  const child = apps.dispatch(task, 'default', 'Reproduce the checkout error', 'investigate')
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await vi.waitFor(() => expect(apps.runningIds()).toEqual([]))
  await apps.tick()
  expect(fixture!.relays(task.sessionId)).toHaveLength(1)
  runtime.engine.report(child.ticketId, { state: 'ready', summary: 'Reproduced checkout timeout' })
  await apps.tick()
  const update = fixture!.relays(task.sessionId)[1] as { children: { ticket: object }[] }
  expect(update).toMatchObject({ task: { messages: [] }, children: [{ repositoryId: 'default',
    ticket: { assignments: [{ report: { summary: 'Reproduced checkout timeout' } }] } }] })
  expect(update.children[0]!.ticket).not.toHaveProperty('inputs')
  expect(JSON.stringify(update)).not.toContain(task.trigger.text)
  expect(JSON.stringify(update)).not.toContain('observed')
})

it('counts the coordinator, earlier investigation, fix and all review attempts without opening unrelated sessions', async () => {
  const { apps, trigger, runtime } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  const investigation = apps.dispatch(task, 'default', 'Reproduce checkout', 'investigate')
  runtime.engine.report(investigation.ticketId, { state: 'ready', summary: 'Reproduced' })
  const fix = apps.dispatch(apps.task('shop', task.id), 'default', 'Fix checkout', 'fix')
  runtime.store.set(KV.reviews.run('one'), { id: 'one', attempt: 2, ticketId: fix.ticketId } as never)
  await runtime.idle()
  const read = vi.spyOn(fixture!.ctx.sessionPersistence, 'open').mockClear().mockImplementation(async () => ({
    read: async (offset: number) => ({ events: offset ? [] : [{ type: 'assistant/message', data: {
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500, totalTokens: 620 },
      message: { source: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } } }] }),
    [Symbol.asyncDispose]: async () => {},
  }) as never)
  const path = `applications/shop/tasks/${task.id}/usage`
  const result = await fixture!.api('GET', path)
  expect(result).toMatchObject({ status: 200, body: { calls: 5, inputTokens: 500, outputTokens: 100, cacheReadTokens: 2500,
    cacheWriteTokens: null, partial: false } })
  expect(result.body.estimatedUsd).toBeCloseTo(0.0001425, 9)
  expect(read.mock.calls.map(([id]) => id).sort()).toEqual([task.sessionId, `worker-${investigation.ticketId}`, `worker-${fix.ticketId}`,
    'reviewer-one-1', 'reviewer-one-2'].sort())
  expect((await fixture!.api('GET', `tickets/${fix.ticketId}/usage`)).body.calls).toBe(3)
  expect((await fixture!.api('GET', 'tickets/unknown/usage')).status).toBe(404)
  expect((await fixture!.api('GET', path.replace('/shop/', '/other/'))).status).toBe(404)
})

it('skips inherited events, counts compaction once and withholds estimates for writes or missing sessions', async () => {
  const { runtime } = await setup()
  await runtime.idle()
  const source = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }
  const events = [
    { type: 'assistant/message', data: { message: { source }, usage: { inputTokens: 900, outputTokens: 100 } } },
    { type: 'compaction/summary', data: { ...source, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 25 } } },
    { type: 'assistant/message', data: { message: { source }, usage: { inputTokens: 30, outputTokens: 7, cacheWriteTokens: 13 } } },
  ]
  vi.spyOn(fixture!.ctx.sessionPersistence, 'open').mockImplementation(async id => {
    if (id === 'missing') throw new Error('Session unavailable')
    return { inheritedEventCount: 1, read: async (offset: number) => ({ events: events.slice(offset, offset + 1) }),
      [Symbol.asyncDispose]: async () => {} } as never
  })
  expect(await taskUsage(fixture!.ctx, ['shared', 'shared'])).toEqual({ calls: 2, inputTokens: 40, outputTokens: 12,
    cacheReadTokens: 25, cacheWriteTokens: 13, partial: false, estimatedUsd: null })
  events.pop()
  expect(await taskUsage(fixture!.ctx, ['shared', 'missing'])).toMatchObject({ calls: 1, partial: true, estimatedUsd: null })
})

it.each(['waiting', 'working', 'ready', 'blocked'] as const)('keeps a mid-turn follow-up queued after an older %s report', async state => {
  const { apps, trigger } = await setup()
  apps.receive('shop', trigger())
  await apps.tick()
  const task = apps.listTasks('shop')[0]!
  const followup = trigger('a2', state === 'ready' ? 'Stop this task' : 'The failed request ID is checkout-123')
  followup.threads = task.trigger.threads; followup.addressed = undefined
  expect(apps.receive('shop', followup)).toBe('stored')
  await fixture!.runTool(task.sessionId, 'application_report', { state, summary: 'Report from the original input.' })
  expect(apps.task('shop', task.id).state).toBe('queued')
  expect(apps.task('shop', task.id).notifications).toEqual([])
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await vi.waitFor(() => expect(apps.runningIds()).toEqual([]))
  await apps.tick()
  const prompts = fixture!.relays(task.sessionId) as { task: ApplicationTask }[]
  expect(prompts).toHaveLength(2)
  expect(prompts[1]!.task.version).toBe(task.version + 1)
  expect(prompts[1]!.task.messages).toEqual([followup])
  expect(prompts[1]!.task).not.toHaveProperty('reads')
  expect(prompts[1]!.task).not.toHaveProperty('notifications')
  await fixture!.runTool(task.sessionId, 'application_report', { state: 'waiting', summary: 'Current input received.' })
  expect(apps.task('shop', task.id).state).toBe('waiting')
})

it('requeues new input when an older turn dispatches a child and ends without reporting', async () => {
  const { apps, trigger } = await setup()
  apps.receive('shop', trigger())
  await apps.tick()
  const task = apps.listTasks('shop')[0]!
  const followup = trigger('a2', 'Stop this task')
  followup.threads = task.trigger.threads
  apps.receive('shop', followup)
  await fixture!.runTool(task.sessionId, 'application_dispatch', {
    repositoryId: 'default', scope: 'Reproduce checkout', purpose: 'investigate', title: 'Reproduce checkout', worktree_name: 'reproduce-checkout',
  })
  fixture!.agents.get(task.sessionId)!.status = 'idle'
  await vi.waitFor(() => expect(apps.runningIds()).toEqual([]))
  expect(apps.task('shop', task.id).state).toBe('queued')
})

it('disabling an application stops its active tasks and keeps the history', async () => {
  const { apps, config, trigger } = await setup()
  apps.receive('shop', trigger())
  const id = apps.listTasks('shop')[0]!.id
  await apps.save({ ...config, enabled: false }, 1)
  expect(apps.task('shop', id).state).toBe('stopped')
  expect(apps.receive('shop', trigger('b2'))).toBe('filtered')
})

it('accepts all three chat sources without assigning a repository identity to the app', async () => {
  const { apps, config, trigger, mounted } = await setup()
  vi.spyOn(DiscordApi.prototype, 'request').mockResolvedValue({ id: '123', bot: true, username: 'Shop Bot' })
  const secret = join(fixture!.directory, 'wecom.json')
  writeFileSync(secret, JSON.stringify({ botId: 'shopbot', secret: 'test-secret' }), { mode: 0o600 })
  await apps.save({ ...config,
    sources: { ...config.sources, discord: { enabled: true, config: { tokenFile: '/tmp/test-discord-token', channels: [{ channelId: '789', listen: 'mentions' }] } },
      wecom: { enabled: true, config: { secretFile: secret, directMessages: false, otherChats: 'none', chats: [{ chatId: 'shopgroup' }] } } } }, 1)
  expect(apps.receive('shop', trigger())).toBe('stored')
  for (const [source, sender, meta] of [['discord', '456', { channelId: '789' }], ['wecom', 'alice', { chatId: 'shopgroup', direct: false }]] as const) {
    expect(apps.receive('shop', { ...trigger(source), source, actor: { source, id: sender }, threads: [{ source, id: source }], meta })).toBe('stored')
    expect(apps.receive('shop', { ...trigger(`${source}-other`), source, actor: { source, id: sender },
      meta: source === 'discord' ? { channelId: '999' } : { chatId: 'other-group', direct: false } })).toBe('filtered')
  }
  expect(apps.listTasks('shop')).toHaveLength(3)
  expect(() => mounted.get('app')!.context(feishuKind).deployment.repository).toThrow('no repository identity')
})

it('keeps an investigation immutable when a separately scoped fix follows it', async () => {
  const { apps, trigger, runtime } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  const investigation = apps.dispatch(task, 'default', 'Reproduce checkout without source edits', 'investigate')
  runtime.engine.report(investigation.ticketId, { state: 'ready', summary: 'Response field differs from frontend expectation' })
  const original = runtime.store.triggers.get(runtime.store.tickets.get(investigation.ticketId)!.origin.triggerId)!
  const fix = apps.dispatch(apps.task('shop', task.id), 'default', 'Fix the response field and test it', 'fix')
  expect(fix.ticketId).not.toBe(investigation.ticketId)
  expect(fix.investigations).toEqual([investigation.ticketId])
  expect(runtime.store.triggers.get(original.id)).toEqual(original)
  expect(runtime.store.tickets.get(fix.ticketId)!.origin.triggerId).not.toBe(original.id)
})

it('retries notification delivery without restarting finished diagnosis', async () => {
  const { apps, trigger, mounted } = await setup()
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  apps.report(task, 'ready', 'The request was diagnostic only; no code change was needed.')
  const send = vi.spyOn(mounted.get('app')!.sources, 'send').mockRejectedValue(new Error('temporary delivery failure'))
  await apps.tick()
  expect(apps.task('shop', task.id).state).toBe('ready')
  expect(apps.task('shop', task.id).deliveryError).toBe('temporary delivery failure')
  send.mockResolvedValue('sent')
  const saved = apps.task('shop', task.id)
  saved.deliveryRetryAt = 0
  fixture!.runtime.store.set(`application-task:${task.id}`, saved)
  await apps.tick()
  expect(send).toHaveBeenCalledTimes(2)
  expect(apps.task('shop', task.id).notifications[0]!.sent).toBe(true)
  expect(apps.runningIds()).toEqual([])
})

it('recovers a chat transfer interrupted between the repository save and the application commit', async () => {
  const { apps, config, runtime } = await setup()
  const next = { ...config, sources: { feishu: { ...config.sources.feishu!, config: { ...config.sources.feishu!.config,
    chats: [{ chatId: 'oc_team', listen: 'mentions' }] } } } }
  const original = runtime.store.set.bind(runtime.store)
  let interrupted = false
  const set = vi.spyOn(runtime.store, 'set').mockImplementation((k, value) => {
    if (k === 'application:shop' && !interrupted) { interrupted = true; throw new Error('simulated interruption') }
    original(k, value)
  })
  await expect(apps.save(next, 1, true)).rejects.toThrow('simulated interruption')
  set.mockRestore()
  await apps.tick()
  expect(apps.get('shop').revision).toBe(2)
  expect(runtime.store.settings().sources.feishu!.config.chats).toEqual([])
  expect(runtime.store.get('application-transfer')).toBeUndefined()
})

it('exposes global application APIs, revision conflicts and missing-task errors', async () => {
  const { apps, trigger, config } = await setup()
  apps.receive('shop', trigger())
  const list = await fixture!.api('GET', 'applications')
  expect(list.status).toBe(200)
  const missing = await fixture!.api('GET', 'applications/shop/tasks/missing')
  expect(missing.status).toBe(404)
  const conflict = await fixture!.api('PUT', 'applications/shop', { value: config, revision: 0 })
  expect(conflict.status).toBe(409)
})

it('waits for a backend result before dispatching its dependent frontend fix and exposes PR links', async () => {
  const { apps, config, trigger, repositories, runtime } = await setup()
  const backend = await startRuntime(undefined, { repositoryId: 'backend' }, { applications: () => apps })
  others.push(backend)
  const settings = backend.runtime.store.settings()
  backend.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    github: { enabled: true, config: { ...settings.sources.github!.config, repository: 'acme/backend' } },
    feishu: { enabled: true, config: { ...settings.sources.feishu!.config, chats: [], directMessages: false } } } })
  repositories.push({ id: 'backend', runtime: backend.runtime })
  await apps.save({ ...config, repositories: ['default', 'backend'] }, 1)
  apps.receive('shop', trigger())
  const task = apps.listTasks('shop')[0]!
  const back = apps.dispatch(task, 'backend', 'Correct the response contract', 'fix')
  const front = apps.dispatch(apps.task('shop', task.id), 'default', 'Adapt to the corrected contract', 'fix', ['backend'])
  expect(runtime.store.tickets.get(front.ticketId)).toBeUndefined()
  backend.runtime.engine.report(back.ticketId, { state: 'ready', summary: 'Backend contract verified by its tests' })
  await apps.tick()
  expect(runtime.store.tickets.get(front.ticketId)).toBeDefined()
  runtime.engine.bindThread(front.ticketId, { source: 'github', id: '42' }, true)
  runtime.engine.report(front.ticketId, { state: 'ready', summary: 'Frontend tests pass; business flow awaits deployment' })
  expect(apps.listTasks('shop')[0]!.children.find(child => child.repositoryId === 'default')!.result!.pr!.url).toBe('https://github.com/acme/widgets/pull/42')
})

it('restores an interrupted diagnosis and reuses its persisted session after restart', async () => {
  const { trigger, host } = await setup()
  apps!.receive('shop', trigger())
  await apps!.tick()
  const before = apps!.listTasks('shop')[0]!
  expect(before.state).toBe('investigating')
  await apps!.close()
  apps = new Applications(host)
  await apps.start()
  const restored = apps.task('shop', before.id)
  expect(restored.state).toBe('queued')
  expect(restored.sessionId).toBe(before.sessionId)
  expect(restored.version).toBeGreaterThan(before.version)
  await apps.tick()
  expect(apps.runningIds()).toEqual([before.id])
  expect(fixture!.relays(before.sessionId).at(-1)).toMatchObject({ task: { messages: [] }, resume: true })
})
