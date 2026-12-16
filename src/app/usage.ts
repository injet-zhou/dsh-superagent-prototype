/** On-demand accounting from durable Session events. No model calls or transcript content leave this module. */
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { workerSessionId } from '../executor/dsh.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

export function ticketSessions(store: Store, ticketId: string) {
  const ids = [workerSessionId(ticketId)]
  for (const name of store.keys(KV.reviews.run)) {
    const run = store.get(name)!
    if (run.ticketId !== ticketId) continue
    for (let attempt = 1; attempt <= run.attempt; attempt++) ids.push(`reviewer-${run.id}-${attempt}`)
  }
  return ids
}

interface UsageEvent {
  type: string
  data: { usage?: TokenUsage; message?: { source?: { provider?: string; model?: string } }; provider?: string; model?: string }
}

export async function taskUsage(ctx: Context, ids: (string | undefined)[]) {
  let calls = 0, input = 0, output = 0, read = 0, write = 0
  let hasReads = false, hasWrites = false, partial = false, priced = true
  for (const id of new Set(ids)) {
    if (!id) { partial = true; continue }
    try {
      await using handle = await ctx.sessionPersistence.open(SessionId(id), 'read')
      for (let offset = Number(handle.inheritedEventCount ?? 0); ; ) {
        const { events } = await handle.read(offset, 128)
        if (!events.length) break
        for (const event of events) {
          // Compaction is an optional Harness plugin, so its event isn't always in the type registry.
          const { type, data } = event as UsageEvent
          if (type !== 'assistant/message' && type !== 'compaction/summary') continue
          const usage = data.usage
          if (!usage) { partial = true; continue }
          const source = type === 'assistant/message' ? data.message?.source : data
          if (source?.provider !== 'opencode-go' || source.model !== 'deepseek-v4.1-flash') priced = false
          calls++
          input += usage.inputTokens
          output += usage.outputTokens
          read += usage.cacheReadTokens ?? 0
          write += usage.cacheWriteTokens ?? 0
          if (usage.cacheReadTokens !== undefined) hasReads = true
          if (usage.cacheWriteTokens !== undefined) hasWrites = true
        }
        offset += events.length
      }
    } catch { partial = true }
  }
  // Reference USD per million tokens from the OpenCode Go catalog in pi-ai 1.5.2.
  const estimatedUsd = priced && calls && !write && !partial ? (input * 0.15 + read * 0.003 + output * 0.60) / 1e6 : null
  return { calls, inputTokens: input, outputTokens: output, cacheReadTokens: hasReads ? read : null, cacheWriteTokens: hasWrites ? write : null,
    partial, estimatedUsd }
}

export type TaskUsage = Awaited<ReturnType<typeof taskUsage>>
