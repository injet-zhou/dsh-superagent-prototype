/** Read one immutable history cut without starting an Agent, including for a cold Session. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'

export async function sessionHistory(context: Context, id: SessionId, signal?: AbortSignal, expectedCwd?: string): Promise<readonly SessionEvent[]> {
  using observation = await context.sessionQuery.observeSession(id, { signal, projectionMode: 'none' })
  signal?.throwIfAborted()
  const { header, data, cursor } = observation
  if (header.id !== id || (expectedCwd && header.cwd !== expectedCwd)) throw new Error('session_history_mismatch')
  // A live data view continues to grow after observation. The cursor is inclusive, readEvents' upper bound is exclusive.
  const events = await data.readEvents(undefined, SessionLogOffset(cursor + 1))
  signal?.throwIfAborted()
  return events
}
