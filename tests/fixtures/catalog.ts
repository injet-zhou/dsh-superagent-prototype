import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'

export function sessionCatalog(listed: string[], refresh: ISessions['refresh']) {
  const ids = listed.map(SessionId)
  const state: SessionListState = { phase: 'ready', ids, byId: {}, projectionsBySession: {} }
  for (const id of ids) state.byId[id] = { id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 0 }
  const sessions = { list: { getSnapshot: () => state, subscribe: () => () => {} }, refresh } satisfies Pick<ISessions, 'list' | 'refresh'>
  return { state, sessions }
}
