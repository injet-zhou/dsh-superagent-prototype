/**
 * Single-source-of-truth Policy Simulator (Dry-Run) and rejection attribution engine.
 * Reuses the exact `SourceRegistry.scope()` and `settingsPolicy().gate()` logic against saved or unsaved draft
 * settings with zero SQLite, outbox, or session side effects. Optionally runs a read-only Stage 2 LLM rule check.
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, threadKey, type GateResult, type ScopeResult, type Thread, type Ticket, type Trigger } from '../core/index.ts'
import { SettingsSchema, settingsPolicy, type Settings } from '../policy.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Store } from './store.ts'

export const SimulateInputSchema = z.object({
  /** Optional stored trigger ID to replay directly instead of constructing a synthetic event. */
  triggerId: z.string().trim().optional(),
  source: z.string().trim().min(1).optional(),
  actorId: z.string().trim().default(''),
  human: z.boolean().default(true),
  addressed: z.enum(['none', 'mention', 'direct']).default('mention'),
  chatId: z.string().trim().optional(),
  channelId: z.string().trim().optional(),
  direct: z.boolean().optional(),
  kind: z.string().trim().optional(),
  text: z.string().default(''),
  threadKey: z.string().trim().optional(),
  hasActiveThreadTicket: z.boolean().default(false),
  /** Optional unsaved draft overrides merged onto current saved settings for what-if dry-runs. */
  draft: z.object({
    eval: z.unknown().optional(),
    policy: z.unknown().optional(),
    sources: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
  /** When true, runs an explicit read-only Stage 2 LLM rule dry-run if Stage 1 admits the event. */
  runStage2: z.boolean().default(false),
})

export type SimulateInput = z.infer<typeof SimulateInputSchema>

export interface SimulationStep {
  stage: 'source_enabled' | 'scope' | 'thread_followup' | 'stage1_gate' | 'stage2_boundary'
  ok: boolean
  code: string
  detail: string
}

export interface SimulationStage2Result {
  executed: boolean
  decision?: 'accept' | 'reject' | 'defer'
  matchedRules?: string[]
  reasoning?: string
  error?: string
}

export interface SimulationResult {
  /** Final Stage 1 outcome: 'admitted' (passes to Stage 2 LLM Eval), 'filtered' (dropped before Eval), or 'rejected' (blocked by deterministic gate). */
  verdict: 'admitted' | 'filtered' | 'rejected'
  /** Exact reason code matching `Engine.receive()` / `settingsPolicy().gate()`. */
  reasonCode: string
  strength?: 'explicit' | 'inferred'
  via?: string
  scope: ScopeResult
  gate?: GateResult
  evalMode: Settings['eval']['mode']
  activeRules: number
  willCallLlm: boolean
  steps: SimulationStep[]
  stage2?: SimulationStage2Result
}

export interface RecentFilteredTrigger {
  id: string
  source: string
  at: string
  actorId: string
  human: boolean
  addressed?: string
  chatId?: string
  text: string
  reasonCode: string
}

export interface SimulatorHost {
  readonly store: Pick<Store, 'settings' | 'triggers' | 'threads' | 'tickets'>
  readonly sources: SourceRegistry
  readonly context?: Pick<Context, 'llm'>
  readonly masterId?: string
}

const Stage2ResponseSchema = z.object({
  decision: z.enum(['accept', 'reject', 'defer']),
  matchedRules: z.array(z.string()).default([]),
  reasoning: z.string().default(''),
})

function buildEffectiveSettings(base: Settings, draft: SimulateInput['draft']): Settings {
  if (!draft) return base
  const merged = {
    ...base,
    ...(draft.eval !== undefined ? { eval: draft.eval } : {}),
    ...(draft.policy !== undefined ? { policy: draft.policy } : {}),
    ...(draft.sources ? { sources: { ...base.sources, ...draft.sources } } : {}),
  }
  return SettingsSchema.parse(merged)
}

function buildSyntheticTrigger(input: SimulateInput): Trigger {
  const source = input.source || 'github'
  const meta: Record<string, unknown> = {}
  if (source === 'discord') {
    if (input.direct || input.addressed === 'direct') meta.direct = true
    if (input.channelId || input.chatId) meta.channelId = input.channelId || input.chatId
  } else if (source === 'feishu' || source === 'wecom') {
    if (input.direct || input.addressed === 'direct') meta.direct = true
    if (input.chatId || input.channelId) meta.chatId = input.chatId || input.channelId
  } else if (source === 'github') {
    meta.kind = input.kind || 'conversation'
  }
  const threadId = input.threadKey || `${source}:${input.chatId || input.channelId || 'sim'}`
  return {
    id: `sim:${key('sim', source, input.actorId, threadId)}`,
    source,
    at: new Date().toISOString(),
    actor: { source, id: input.actorId },
    human: input.human,
    ...(input.addressed !== 'none' ? { addressed: input.addressed } : {}),
    text: input.text,
    threads: [{ source, id: threadId }],
    meta,
  }
}

function resolveTrigger(host: Pick<SimulatorHost, 'store'>, input: SimulateInput): Trigger {
  if (input.triggerId) {
    const stored = host.store.triggers.get(input.triggerId)
    if (!stored) throw new Error(`Trigger not found: ${input.triggerId}`)
    return stored
  }
  return buildSyntheticTrigger(input)
}

/**
 * Pure synchronous Stage 1 simulation reusing `SourceRegistry.scope()` and `settingsPolicy().gate()`.
 * Guaranteed zero side effects on Store, Outbox, or Sessions.
 */
export function simulateStage1(host: Pick<SimulatorHost, 'store' | 'sources'>, raw: SimulateInput): SimulationResult {
  const input = SimulateInputSchema.parse(raw)
  const settings = buildEffectiveSettings(host.store.settings(), input.draft)
  const trigger = resolveTrigger(host, input)

  const steps: SimulationStep[] = []
  const sourceEnabled = settings.sources[trigger.source]?.enabled !== false
  steps.push({
    stage: 'source_enabled',
    ok: sourceEnabled,
    code: sourceEnabled ? 'source_enabled' : 'source_disabled',
    detail: sourceEnabled ? `Source "${trigger.source}" is enabled` : `Source "${trigger.source}" is disabled`,
  })

  const scope = host.sources.scope({ source: trigger.source, meta: trigger.meta }, settings)
  steps.push({
    stage: 'scope',
    ok: scope.listened,
    code: scope.listened ? (scope.observed ? 'listened_observed' : 'listened') : scope.reason,
    detail: scope.listened
      ? `Listened${scope.row ? ` (scope: ${scope.row})` : ''}${scope.observed ? ', observing all messages' : ', mentions only'}`
      : `Filtered before gate: ${scope.reason}`,
  })

  const activeRules = settings.policy.rules.filter(rule => rule.enabled).length

  if (!scope.listened) {
    steps.push({
      stage: 'stage2_boundary',
      ok: false,
      code: 'not_reached',
      detail: 'Dropped at Stage 1 scope filter; Stage 2 LLM Eval will not run',
    })
    return {
      verdict: 'filtered',
      reasonCode: scope.reason,
      scope,
      evalMode: settings.eval.mode,
      activeRules,
      willCallLlm: false,
      steps,
    }
  }

  // Construct read-only thread & ticket context for gate evaluation (never mutates store).
  const primaryRef = trigger.threads[0]!
  const tKey = threadKey(primaryRef)
  const storedThread = host.store.threads.get(tKey)
  const syntheticTicket: Ticket | undefined = input.hasActiveThreadTicket ? {
    id: 'sim-ticket',
    origin: { triggerId: trigger.id, triggerIds: [trigger.id], at: trigger.at },
    mandate: {
      actor: trigger.actor,
      strength: 'explicit',
      basis: { source: trigger.source, via: 'addressed' },
      policyVersion: 'sim',
    },
    threads: [primaryRef],
    assignments: [],
    inputs: [],
    undelivered: [],
  } as unknown as Ticket : undefined

  const thread: Thread = storedThread ?? {
    key: tKey,
    ref: primaryRef,
    createdAt: trigger.at,
    subscriptions: syntheticTicket ? [syntheticTicket.id] : [],
    correlated: [],
    pending: [],
    meta: {},
  }
  const tickets: Ticket[] = storedThread
    ? storedThread.subscriptions.flatMap(id => host.store.tickets.get(id) ?? [])
    : (syntheticTicket ? [syntheticTicket] : [])

  const hasParticipating = thread.subscriptions.length > 0 && tickets.length > 0
  steps.push({
    stage: 'thread_followup',
    ok: hasParticipating,
    code: hasParticipating ? 'participating_thread' : 'new_thread',
    detail: hasParticipating ? `Thread has ${tickets.length} participating ticket(s)` : 'No active ticket on this thread',
  })

  const scoped = { scope: (item: { source: string; meta: Record<string, unknown> }) => host.sources.scope(item, settings) }
  const gate = settingsPolicy(settings, scoped).gate(trigger, thread, tickets)

  if (!gate.admissible) {
    steps.push({
      stage: 'stage1_gate',
      ok: false,
      code: gate.reason,
      detail: `Rejected by Stage 1 deterministic gate: ${gate.reason}`,
    })
    steps.push({
      stage: 'stage2_boundary',
      ok: false,
      code: 'not_reached',
      detail: 'Blocked by Stage 1 gate; Stage 2 LLM Eval will not run',
    })
    return {
      verdict: 'rejected',
      reasonCode: gate.reason,
      scope,
      gate,
      evalMode: settings.eval.mode,
      activeRules,
      willCallLlm: false,
      steps,
    }
  }

  steps.push({
    stage: 'stage1_gate',
    ok: true,
    code: gate.basis.via,
    detail: `Admitted as ${gate.strength} (via ${gate.basis.via})`,
  })

  const willCallLlm = !settings.paused
  steps.push({
    stage: 'stage2_boundary',
    ok: willCallLlm,
    code: settings.paused ? 'paused' : `eval_${settings.eval.mode}`,
    detail: settings.paused
      ? 'Processing is paused; event is queued until resumed'
      : `Passes to Stage 2 LLM Eval (mode: ${settings.eval.mode}, ${activeRules} enabled rule(s))`,
  })

  return {
    verdict: 'admitted',
    reasonCode: gate.basis.via,
    strength: gate.strength,
    via: gate.basis.via,
    scope,
    gate,
    evalMode: settings.eval.mode,
    activeRules,
    willCallLlm,
    steps,
  }
}

/**
 * Full simulator entry point: runs pure Stage 1 simulation, and if `runStage2` is explicitly enabled and Stage 1
 * admitted the event, runs a read-only Stage 2 LLM rule dry-run without creating tickets or writing to SQLite.
 */
export async function simulatePolicy(host: SimulatorHost, raw: unknown): Promise<SimulationResult> {
  const input = SimulateInputSchema.parse(raw)
  const result = simulateStage1(host, input)
  if (!input.runStage2 || result.verdict !== 'admitted') return result

  const settings = buildEffectiveSettings(host.store.settings(), input.draft)
  const trigger = resolveTrigger(host, input)
  const llm = host.context?.llm
  if (!llm || typeof llm.stream !== 'function') {
    return { ...result, stage2: { executed: false, error: 'LLM service unavailable in this runtime' } }
  }
  const model = settings.eval.model
  if (!model) {
    return { ...result, stage2: { executed: false, error: 'Configure an Eval model in settings to run Stage 2 dry-run' } }
  }
  const rules = settings.policy.rules.filter(rule => rule.enabled)
  const system = 'You simulate Stage 2 admission evaluation in dry-run mode (no ticket will be created). '
    + 'You have no tools. Respond ONLY with a single JSON object: '
    + '{"decision":"accept"|"reject"|"defer","matchedRules":["rule-id"],"reasoning":"one short sentence"}.'
  const prompt = [
    `Eval mode: ${settings.eval.mode}`,
    `Stage 1 strength: ${result.strength} (via ${result.via})`,
    rules.length
      ? `Enabled rules:\n${rules.map(r => `- ${r.id} (${r.name}): ${r.instruction}`).join('\n')}`
      : 'Enabled rules: none',
    `Message text:\n${trigger.text || '(empty)'}`,
  ].join('\n\n')

  try {
    const assembler = new BlockAssembler()
    const signal = AbortSignal.timeout(Math.min(settings.eval.timeoutSeconds * 1000, 30_000))
    let finished = false
    for await (const chunk of llm.stream({
      provider: model.provider,
      model: model.model,
      sessionId: SessionId(`sim-${host.masterId ?? randomUUID()}`),
      ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}),
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      tools: [],
      maxTokens: 512,
      temperature: 0,
      signal,
    })) {
      signal.throwIfAborted()
      if (chunk.type === 'finish') {
        if (chunk.reason.kind === 'error') {
          return { ...result, stage2: { executed: false, error: `LLM error: ${chunk.reason.failure.code}` } }
        }
        if (chunk.reason.kind !== 'stop') {
          return { ...result, stage2: { executed: false, error: `Incomplete LLM response: ${chunk.reason.kind}` } }
        }
        finished = true
      }
      assembler.push(chunk)
    }
    if (!finished) {
      return { ...result, stage2: { executed: false, error: 'LLM stream ended without finishing' } }
    }
    const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
    const match = /\{[\s\S]*\}/.exec(text)
    if (!match) {
      return { ...result, stage2: { executed: false, error: 'LLM did not return a JSON object' } }
    }
    const parsed = Stage2ResponseSchema.safeParse(JSON.parse(match[0]))
    if (!parsed.success) {
      return { ...result, stage2: { executed: false, error: 'LLM returned invalid Stage 2 JSON schema' } }
    }
    return {
      ...result,
      stage2: {
        executed: true,
        decision: parsed.data.decision,
        matchedRules: parsed.data.matchedRules,
        reasoning: parsed.data.reasoning,
      },
    }
  } catch (error) {
    return { ...result, stage2: { executed: false, error: error instanceof Error ? error.message : String(error) } }
  }
}

/** Lists recent filtered/rejected inbound triggers from SQLite so operators can inspect and replay them in the Simulator. */
export function recentFilteredTriggers(store: Pick<Store, 'triggers'>, limit = 15): RecentFilteredTrigger[] {
  const recent = store.triggers.recent ? store.triggers.recent(limit * 4) : []
  const out: RecentFilteredTrigger[] = []
  for (const trigger of recent) {
    const disp = store.triggers.disposition(trigger.id)
    const reasonCode = disp?.filtered?.code
    if (!reasonCode) continue
    out.push({
      id: trigger.id,
      source: trigger.source,
      at: trigger.at,
      actorId: trigger.actor.id,
      human: trigger.human,
      ...(trigger.addressed ? { addressed: trigger.addressed } : {}),
      ...(typeof trigger.meta.chatId === 'string' ? { chatId: trigger.meta.chatId } : typeof trigger.meta.channelId === 'string' ? { chatId: trigger.meta.channelId } : {}),
      text: trigger.text.replace(/\s+/g, ' ').slice(0, 140),
      reasonCode,
    })
    if (out.length >= limit) break
  }
  return out
}
