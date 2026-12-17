import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolRuntime, type ToolDefinition, type ToolExecution, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { vi } from 'vitest'

/** The real DSH scope, registration validation, inherited tools and selected root. Record local bodies for unit tests. */
export function toolScope<T>(agent: object, section: (spec: T) => () => void, inherited: string[] = [], local: string[] = []) {
  const root = new Context()
  root.reflect.provide('systemPrompt', { tools: () => () => {}, section })
  const runtime = new ToolRuntime(root)
  const ctx = createScope(root, agent).ctx
  const stub = (name: string): ToolDefinition => ({ name, description: name, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) })
  for (const name of inherited) root.tools.register(stub(name))
  for (const name of local) ctx.tools.register(stub(name))
  const own = new Map<string, ToolDefinition>()
  const register = ctx.tools.register.bind(ctx.tools)
  vi.spyOn(runtime, 'register').mockImplementation(tool => {
    const release = register(tool)
    own.set(tool.name, tool)
    return () => { own.delete(tool.name); release() }
  })
  const guard = vi.spyOn(runtime, 'guard')
  const setRoot = vi.spyOn(runtime, 'setRoot')
  return { ctx, own, guard, setRoot, visible: () => ctx.tools.getAll(agent).map(tool => tool.name) }
}

export function toolExecution(name: string, args: unknown = {}, agent?: Agent): ToolExecution {
  const callId = ToolCallId('test')
  return { signal: new AbortController().signal, callId, rootCallId: callId, name, arguments: args,
    token: Symbol() as ToolExecutionToken, agent }
}

/** Direct body calls keep the thrown domain error available to unit tests. Batch dispatch is tested separately. */
export function executeBody(tool: ToolDefinition, args: unknown) {
  return tool.execute(args, { ...toolExecution(tool.name, args), deferContext() {}, concludeTurn() {} })
}
