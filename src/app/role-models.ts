/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null, routing = false): Promise<void> {
  if (!model && !routing) return
  const { session } = agent
  const recorded = () => {
    const { values, error } = ctx.sessionProjections.getProjections(session, ['modelSelection'])
    if (error !== undefined) throw error
    if (!values.modelSelection) throw new Error('Missing Agent model selection projection')
    return values.modelSelection
  }
  const flush = async () => {
    if (!await ctx.sessions.flush(session)) throw new Error('No Session durability listener for the model selection')
  }
  const existing = recorded()
  if (existing.lastUsed) return
  // select() changes the in-memory projection before flush can fail. Retry durability without selecting twice.
  if (existing.next) return flush()
  if (routing && !model?.reasoningEffort) {
    const route = model ?? ctx.get('agentDefaultModel')?.currentSelection()
    if (route) {
      // Failure to discover a cheaper effort must not prevent the router from starting.
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model).catch(() => undefined)
      const efforts = info?.reasoning?.efforts ?? []
      const low = efforts.findIndex(e => e.id === 'low')
      const effort = route.reasoningEffort ?? info?.reasoning?.defaultEffort
      if (low >= 0 && (!effort || efforts.findIndex(e => e.id === effort) > low)) model = { ...route, reasoningEffort: 'low' }
    }
  }
  if (!model) return
  const selected = await resolveRoleModel(ctx, model)
  // A user may have chosen a model during provider discovery. The controller RPC would also save the global default.
  if (!recorded().next) agent.model.select(selected)
  await flush()
}
