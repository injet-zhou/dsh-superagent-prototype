import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, LlmAdapter, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
import { DshMemoryAnalyzer } from '../src/app/memory/dsh-analyzer.ts'

class LocalAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  efforts = ['off', 'low', 'high']
  override async resolveModel(provider: string, id: string) {
    return { provider, id, name: id, reasoning: { efforts: this.efforts.map(name => ({ id: ReasoningEffortId(name), name })) } }
  }
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '[]' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '[]' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture(effort = 'high') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const adapter = new LocalAdapter()
  ctx.llm.registerAdapter(['host', 'worker', 'manual'], adapter)
  const host = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId(effort) }
  ctx.reflect.provide('agentDefaultModel', { currentSelection: () => host })
  const agent = await loop.create(SessionId('role-model'), host)
  const flush = vi.fn(async () => {})
  const removeFlush = ctx.on('session/flush', flush)
  const send = async () => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] }))
    await agent.whenIdle()
    return adapter.requests.at(-1)
  }
  return { ctx, agent, adapter, host, flush, removeFlush, send }
}

it.each(['high', 'off', 'unsupported', 'explicit', 'worker'])('lowers only implicit routing effort when supported (%s)', async mode => {
  const { ctx, agent, adapter, host } = await fixture(mode === 'off' ? 'off' : 'high')
  const info = vi.spyOn(ctx.llm, 'resolveModelInfo')
  if (mode === 'unsupported') adapter.efforts = []
  await initializeRoleModel(ctx, agent, mode === 'explicit' ? host : null, mode !== 'worker')
  expect(agent.model.current()?.reasoningEffort).toBe(mode === 'high' ? 'low' : mode === 'off' ? 'off' : 'high')
  if (mode === 'worker' || mode === 'explicit') expect(info).not.toHaveBeenCalled()
})

it('uses the role model for prompt variables and repeated requests without saving the host default', async () => {
  const { ctx, agent, host, flush, send } = await fixture()
  const selected = { provider: 'worker', model: 'one' }
  await initializeRoleModel(ctx, agent, selected)
  const assembly = await agent.ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: agent.model.current() })
  expect(assembly.variables).toMatchObject(selected)
  expect((await agent.session.readEvents()).filter(event => event.type === 'model/selection')).toHaveLength(1)
  expect(flush).toHaveBeenCalledExactlyOnceWith(agent.session)
  expect(await send()).toMatchObject(selected)
  expect(await send()).toMatchObject(selected)
  expect(ctx.agentDefaultModel.currentSelection()).toEqual(host)
})

it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, send } = await fixture()
  const initial = { provider: 'worker', model: 'one' }
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  await initializeRoleModel(ctx, agent, initial)
  ctx.on('agent/pre-step', async (_step, next) => { agent.model.select(manual); return next() })
  expect(await send()).toMatchObject(initial)
  expect(await send()).toMatchObject(manual)
})

it('does not overwrite a manual selection made during provider discovery', async () => {
  const { ctx, agent, adapter } = await fixture()
  const manual = { provider: 'manual', model: 'two' }
  const resolve = adapter.resolveModel.bind(adapter)
  vi.spyOn(adapter, 'resolveModel').mockImplementationOnce((...args) => {
    agent.model.select(manual)
    return resolve(...args)
  })
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  expect(agent.model.current()).toEqual(manual)
})

it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent } = await fixture()
  const existing = { provider: 'manual', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.model.select(existing)
  const resolve = vi.spyOn(ctx.llm, 'resolveCallConfig')
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(agent.model.current()).toEqual(existing)
})

it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, host } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(agent.model.current()).toEqual(host)
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow()
  expect((await agent.session.readEvents()).some(event => event.type === 'model/selection')).toBe(false)
})

it('rejects a role selection when the real Session store has no durability listener', async () => {
  const { ctx, agent, removeFlush } = await fixture()
  removeFlush()
  const initialize = () => initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await expect(initialize()).rejects.toThrow('durability listener')
  await expect(initialize()).rejects.toThrow('durability listener')
  const saved = vi.fn(async () => {})
  ctx.on('session/flush', saved)
  await initialize()
  expect(saved).toHaveBeenCalledExactlyOnceWith(agent.session)
  expect((await agent.session.readEvents()).filter(event => event.type === 'model/selection')).toHaveLength(1)
})

it('runs one memory analysis through the host LLM without creating an Agent or offering any tools', async () => {
  const { ctx, adapter } = await fixture()
  const created = vi.fn()
  ctx.on('agent/created', created)
  const analyzer = new DshMemoryAnalyzer(ctx.llm, { provider: 'worker', model: 'memory' })
  expect(await analyzer.propose({ mode: 'capture', notes: [], events: [] }, new AbortController().signal)).toEqual([])
  expect(adapter.requests).toHaveLength(1)
  expect(adapter.requests[0]).toMatchObject({ provider: 'worker', model: 'memory', tools: [], maxTokens: 2048 })
  expect(created).not.toHaveBeenCalled()
})
