/** Open a DSH Session in the workspace after ensuring the session catalog is loaded. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Thrown by `openKnownSession` when the host Session catalog is not ready or does not list the target Session.
 * The management panel catches it to display a localized error message.
 */
export class SessionNavigationError extends Error {
  constructor(readonly code: 'not-ready' | 'not-listed') { super(code) }
}

/** Select `id` in the workspace once the catalog lists it, unless aborted first. */
export async function openKnownSession(sessions: Pick<ISessions, 'list' | 'refresh'>, id: string, open: (id: SessionId) => void, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  // byId also includes retained subagent summaries. Only ids identifies the host's navigable catalog.
  let list = sessions.list.getSnapshot()
  const listed = () => list.phase === 'ready' ? list.ids.find(candidate => candidate === id) : undefined
  let target = listed()
  if (!target) {
    await sessions.refresh()
    if (signal.aborted) return false
    list = sessions.list.getSnapshot()
    target = listed()
    if (!target) throw new SessionNavigationError(list.phase === 'ready' ? 'not-listed' : 'not-ready')
  }
  open(target)
  return true
}
