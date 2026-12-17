import type { Agent } from '@deepseek-ai/dsh-agent'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

/** Pin catalog and dispatch to one list. A disabled local tool must never reveal an inherited namesake. */
export async function nativeTools(agent: Agent, preset: string[], local: string[], disposers: (() => void)[]): Promise<void> {
  if (local.length) disposers.push(agent.ctx.tools.restrict(preset.length ? { deny: local } : { allow: [] }))
  const registry = agent.ctx.plugin(NativeToolRegistry, { allow: [...preset, ...local] })
  disposers.push(() => { registry.dispose().catch(error => agent.ctx.logger.warn('Could not release the native tool registry: %s', String(error))) })
  await registry
}
