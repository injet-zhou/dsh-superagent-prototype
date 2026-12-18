import { agentEvents, AgentModel, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { buildSessionHeader, SessionLogOffset, type Session, type SessionEvent, type SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation, SessionObservationOptions } from '@deepseek-ai/dsh-session-query'
import { SessionReadOnlyError, type SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID } from 'node:crypto'
import { vi, type Mock } from 'vitest'

const logs = new Context()
new MemorySessionDataService(logs)
export const sessionProjections = new SessionProjectionRegistry(logs)
const modelProjection = sessionProjections.register(modelSelectionProjectionDefinition)
const presetProjection = await sessionProjections.register(agentPresetProjectionDefinition)
export const agentPresets = {
  presetForSession: session => presetProjection.stateOf(session),
  select: async (agent, agentPreset) => {
    agent.session.append('agent-preset/selected', { agentPreset })
    return agentPreset
  },
} satisfies Pick<Context['agentPresets'], 'presetForSession' | 'select'>

type Controller = Context['sessionController']
export type TestController = { [K in 'create' | 'resolveAgent' | 'rename' | 'prompt']: Mock<Controller[K]> }

/** The test workspace registry uses the path itself as the workspace id. */
export function sessionController(ctx: Context, mount: (id: SessionId, cwd?: string, preset?: string) => Promise<void>): TestController {
  const lookup = (sessionId: SessionId) => {
    const agent = ctx.agents.get(sessionId)
    return agent ? { agent } : { error: new RemoteError('session/not-found', 'Session not found', { sessionId }) }
  }
  return {
    create: vi.fn<Controller['create']>(async ({ sessionId = SessionId(randomUUID()), workspaceId, cwd, agentPreset }) => {
      if (workspaceId !== undefined && cwd !== undefined) throw new RemoteError('gateway/bad-request', 'Conflicting workspace and cwd', {})
      await mount(sessionId, workspaceId ?? cwd, agentPreset)
      return { sessionId, agentPreset }
    }),
    resolveAgent: vi.fn<Controller['resolveAgent']>(async id => lookup(id)),
    rename: vi.fn<Controller['rename']>(async ({ sessionId, title }) => {
      const result = lookup(sessionId)
      if (!result.agent) throw result.error
      const { seq } = result.agent.session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      return { title, seq }
    }),
    prompt: vi.fn<Controller['prompt']>(() => { throw new Error('Plugin delivery must not use user RPC') }),
  }
}

/** Dispatch with the registered Agent as both the payload subject and DSH scope key. */
export function eventsFor(ctx: Context, id: string) {
  const agent = ctx.agents.get(SessionId(id))
  if (!agent) throw new Error(`No active Agent for ${id}`)
  return agentEvents(ctx, agent)
}

/** The read handle contract includes an inherited cut even for ordinary, unseeded Sessions. */
export function readHandle(id: SessionId, events: readonly SessionEvent[] = [], inherited = 0, pageSize = Infinity): SessionHandle {
  const close = async () => {}
  return { id, header: buildSessionHeader(id), inheritedEventCount: SessionLogOffset(inherited), access: 'read',
    read: async (offset = 0, length = events.length, options) => {
      options?.signal?.throwIfAborted()
      return { eventState: 'detached', events: structuredClone(events.slice(offset, offset + Math.min(length, pageSize))) }
    },
    append: async () => { throw new SessionReadOnlyError(id, 'append') },
    flush: async () => {}, close, [Symbol.asyncDispose]: close }
}

/** Use DSH's validated writable log and restoration path, including seed boundaries and surface projections. */
export function newSession(id: SessionId, cwd?: string, agentPreset?: string, parentSession?: SessionId): Promise<Session> {
  return createUnpublishedSession(logs, { id, meta: { cwd, agentPreset, ...parentSession && { origin: 'subagent', parentSession } } })
}
export async function restoreSession(session: Session) {
  return replaySessionFixture(logs, { id: session.id, header: session.header, events: await session.readEvents(),
    inheritedEventCount: SessionLogOffset(0), eventState: 'shared-frozen' })
}

type Cut = Pick<SessionObservation, 'header' | 'cursor' | typeof Symbol.dispose> & { data: Pick<SessionObservation['data'], 'readEvents'> }
type History = { events: readonly SessionEvent[]; header?: SessionHeader }

/** Only the observation lease and bounded read used by memory capture. A cut can deliberately contain gaps. */
export function sessionQuery(read: (id: SessionId, signal?: AbortSignal) => Promise<History>) {
  const dispose = vi.fn<() => void>()
  const observeSession = vi.fn(async (id: SessionId, options?: SessionObservationOptions): Promise<Cut> => {
    const { events, header = buildSessionHeader(id) } = await read(id, options?.signal)
    return { header, cursor: events.at(-1)?.seq ?? -1, [Symbol.dispose]: dispose,
      data: { readEvents: async (from, to) => events.filter(event => (from === undefined || event.seq >= from) && (to === undefined || event.seq < to)) } }
  })
  return { observeSession, dispose }
}

export async function agentSession(id: string, cwd?: string, agentPreset?: string, parentSession?: SessionId) {
  const projection = await modelProjection
  const session = await newSession(SessionId(id), cwd, agentPreset, parentSession)
  const model = new AgentModel(projection.readerFor(session), session, { provider: 'host', model: 'default' })
  return { session, model }
}
