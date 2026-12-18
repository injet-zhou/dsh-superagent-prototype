import { Context } from '@deepseek-ai/cordis'
import { newSession, sessionQuery, restoreSession } from './fixtures/session.ts'
import { type Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { analyze, MemoryCapture } from '../src/app/memory/capture.ts'
import { sessionHistory } from '../src/app/session-history.ts'
import { MemoryConfigSchema } from '../src/policy.ts'
import { Effects } from '../src/app/effects.ts'
import { MemoryAnalysisFailure, type MemoryAnalysisInput, type MemoryAnalyzer } from '../src/app/memory/analyzer.ts'
import type { Ticket } from '../src/core/index.ts'
import { exampleNote, memoryFixture } from './fixtures/memory.ts'
import { startRuntime, feishu } from './fixtures/host.ts'
import { waitUntil, deferred } from './fixtures/async.ts'
import { fingerprint } from '../src/app/memory/security.ts'
import { cancelled } from '../src/executor/background.ts'
import { DshMemoryAnalyzer } from '../src/app/memory/dsh-analyzer.ts'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { KV } from '../src/kv.ts'

function turn(session: Session, number: number, text = 'Migration regression command passed on this checkout') {
  session.append('turn/start', { turn: number })
  session.append('user/message', { id: MessageId(`message-${number}`), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
  return session.append('turn/end', { turn: number, reason: { kind: 'completed' } })
}
const proposal = (input: Readonly<MemoryAnalysisInput>) => input.events.slice(0, 1).map(event => ({ action: 'create', note: exampleNote,
  evidenceRefs: [event.ref], reason: 'Potentially reusable workflow', uncertainty: 'Not independently verified' }))
async function captureFixture(analyzer: MemoryAnalyzer = { propose: async input => proposal(input) }) {
  const f = memoryFixture()
  f.store.saveSettings({ ...f.store.settings(), memory: MemoryConfigSchema.parse({ enabled: true, autoCapture: true, dailyCallBudget: 20 }) })
  f.service.configure(f.store.settings().memory)
  const context = new Context(), lifetime = new AbortController(), effects = new Effects(f.store, f.board)
  const session = await newSession(SessionId('worker-ticketA'))
  const ticket: Ticket = { id: 'ticketA', title: 'A', decisionId: 'decision', mandate: { scope: 'migration', policyVersion: 'v1', strength: 'explicit',
    actor: { source: 'github', id: 'alice' }, basis: { via: 'listed' } }, assignments: [{ id: 'assignmentA', state: 'running', createdAt: '' }],
    origin: { triggerId: 'triggerA', triggerIds: ['triggerA'] }, channels: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '' }
  f.store.tickets.save(ticket)
  const readHistory = vi.fn<Parameters<typeof sessionQuery>[0]>(async () => ({ events: await session.readEvents() }))
  const query = sessionQuery(readHistory)
  context.reflect.provide('sessionQuery', query)
  context.reflect.provide('sessionPersistence', { flush: vi.fn(async () => {}) })
  const host = { store: f.store, memory: f.service, effects, context, lifetime: lifetime.signal, analyzer, paused: () => false }
  const capture = new MemoryCapture(host)
  effects.start()
  onTestFinished(async () => { lifetime.abort(); await effects.drain() })
  const cursor = () => JSON.parse(String(f.store.db.prepare('SELECT cursor_json FROM memory_capture_checkpoint').get()?.cursor_json ?? 'null')) as { seq: number; partial: boolean } | null
  return { ...f, host, context, effects, session, readHistory, query, capture, cursor, lifetime }
}

it('deduplicates repeated effects, keeps identical text at distinct events, and commits source checkpoints', async () => {
  const f = await captureFixture()
  const first = turn(f.session, 1)
  f.capture.enqueue('ticketA', 'assignmentA', first); f.capture.enqueue('ticketA', 'assignmentA', first)
  await f.effects.idle('memory-capture')
  expect(f.memory.list('candidate')).toHaveLength(1)
  expect(f.cursor()).toEqual({ seq: Number(first.seq), hash: fingerprint(first), partial: false })
  f.capture.enqueue('ticketA', 'assignmentA', first)
  const second = turn(f.session, 2)
  f.capture.enqueue('ticketA', 'assignmentA', second)
  expect(f.store.db.prepare("SELECT count(*) AS n FROM effect WHERE kind='memory-capture'").get()?.n).toBe(2)
  await f.effects.idle('memory-capture')
  const notes = f.memory.list('candidate')
  expect(notes).toHaveLength(2)
  expect(new Set(notes.map(note => f.memory.get(note.id)!.evidence[0]!.eventRef)).size).toBe(2)
  expect(f.memory.list()).toEqual([])
})

it.each(['x'.repeat(2000), '"\\'.repeat(1000), '记忆'.repeat(1000)])('splits complete serialized payloads (%#) for the production adapter without blocking later turns', async text => {
  const stream = vi.fn(async function* (_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: '[]' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const f = await captureFixture(new DshMemoryAnalyzer({ stream }, { provider: 'p', model: 'm' }))
  let end!: SessionEvent<'turn/end'>
  for (let i = 1; i <= 55; i++) end = turn(f.session, i, text)
  f.capture.enqueue('ticketA', 'assignmentA', end)
  const later = turn(f.session, 56, 'Follow-up after the long batch')
  f.capture.enqueue('ticketA', 'assignmentA', later)
  await f.effects.idle('memory-capture')
  expect(f.cursor()?.seq).toBe(Number(later.seq))
  expect(f.effects.pending('memory-capture')).toBe(false)
  expect(stream.mock.calls.length).toBeGreaterThan(1)
  expect(stream.mock.calls.every(([options]) => Buffer.byteLength(options.messages.map(message => message.content
    .filter(block => block.type === 'text').map(block => block.text).join('')).join('')) <= 12_000)).toBe(true)
  expect(f.store.get(KV.memory.usage)?.calls).toBe(stream.mock.calls.length)
})

it('does not debit the budget when the complete analysis payload exceeds the adapter limit', async () => {
  const propose = vi.fn(async () => [])
  const f = await captureFixture({ propose })
  await expect(analyze(f.host, { mode: 'capture', events: [{ ref: 'source', type: 'user/message', text: 'x'.repeat(100_001) }], notes: [] }))
    .rejects.toThrow('memory_input_too_large')
  expect(f.store.get(KV.memory.usage)).toBeUndefined()
  expect(propose).not.toHaveBeenCalled()
})

it('keeps a failed Session queued without blocking capture from another Ticket', async () => {
  const propose = vi.fn(async (input: Readonly<MemoryAnalysisInput>) => {
    if (input.events.some(event => event.text === 'healthy Ticket B')) return proposal(input)
    throw new MemoryAnalysisFailure('memory_analysis_timeout')
  })
  const f = await captureFixture({ propose }), other = await newSession(SessionId('worker-ticketB'))
  f.store.tickets.save({ ...f.store.tickets.get('ticketA')!, id: 'ticketB' })
  f.readHistory.mockImplementation(async id => ({ events: id === 'worker-ticketB' ? await other.readEvents() : await f.session.readEvents() }))
  f.capture.enqueue('ticketA', 'assignmentA', turn(f.session, 1))
  f.capture.enqueue('ticketB', 'assignmentA', turn(other, 1, 'healthy Ticket B'))
  await f.effects.idle('memory-capture')
  expect(f.memory.list('candidate')).toHaveLength(1)
  expect(f.memory.get(f.memory.list('candidate')[0]!.id)!.evidence[0]!.ticketId).toBe('ticketB')
  expect(f.effects.pending('memory-capture')).toBe(true)
  expect(f.store.db.prepare("SELECT error FROM effect WHERE kind='memory-capture'").get()?.error).toBe('Error: memory_analysis_timeout')
})

it('stops charging the same failing cursor after three calls, survives restart and resumes after a settings change', async () => {
  const propose = vi.fn(async (_input: Readonly<MemoryAnalysisInput>): Promise<unknown> => { throw new MemoryAnalysisFailure('memory_model_incomplete') })
  const f = await captureFixture({ propose }), first = turn(f.session, 1)
  f.capture.enqueue('ticketA', 'assignmentA', first)
  for (let attempt = 0; attempt < 5; attempt++) {
    f.store.db.exec('UPDATE effect SET due=0'); await f.effects.idle('memory-capture')
  }
  expect(propose).toHaveBeenCalledTimes(3)
  expect(f.cursor()).toBeNull()
  await f.effects.drain()
  const restarted = new Effects(f.store, { claim: () => ({ get: () => undefined, set: () => {}, release: () => {} }) })
  const capture = new MemoryCapture({ ...f.host, effects: restarted })
  onTestFinished(() => restarted.drain())
  capture.enqueue('ticketA', 'assignmentA', turn(f.session, 2))
  restarted.start(); f.store.db.exec('UPDATE effect SET due=0'); await restarted.idle('memory-capture')
  expect(propose).toHaveBeenCalledTimes(3)
  expect(f.board.all.memory?.detail).toBe('memory_capture_retry_limit')
  expect(f.store.get(KV.memory.usage)?.calls).toBe(3)
  f.store.saveSettings({ ...f.store.settings(), memory: { ...f.store.settings().memory, dailyCallBudget: 21 } })
  f.service.configure(f.store.settings().memory)
  propose.mockImplementation(async input => proposal(input))
  f.store.db.exec('UPDATE effect SET due=0'); await restarted.idle('memory-capture')
  expect(f.cursor()?.seq).toBe(Number((await f.session.readEvents()).at(-1)!.seq))
  expect(restarted.pending('memory-capture')).toBe(false)
  expect(propose).toHaveBeenCalledTimes(5)
})

it('rolls back candidates and evidence when checkpoint publication fails, then retries exactly once', async () => {
  const f = await captureFixture()
  f.store.db.exec("CREATE TRIGGER reject_checkpoint BEFORE INSERT ON memory_capture_checkpoint BEGIN SELECT RAISE(ABORT,'checkpoint unavailable'); END")
  const end = turn(f.session, 1)
  f.capture.enqueue('ticketA', 'assignmentA', end)
  await f.effects.idle('memory-capture')
  expect(f.memory.list('candidate')).toEqual([])
  expect(f.cursor()).toBeNull()
  expect(f.effects.pending('memory-capture')).toBe(true)
  f.store.db.exec('DROP TRIGGER reject_checkpoint; UPDATE effect SET due=0')
  await f.effects.idle('memory-capture')
  expect(f.memory.list('candidate')).toHaveLength(1)
  expect(f.cursor()?.seq).toBe(Number(end.seq))
})

it('records partial_capture without advancing when history disappears or an anchor changes', async () => {
  const f = await captureFixture()
  const first = turn(f.session, 1)
  f.capture.enqueue('ticketA', 'assignmentA', first); await f.effects.idle('memory-capture')
  const second = turn(f.session, 2)
  f.readHistory.mockResolvedValue({ events: (await f.session.readEvents()).filter(event => event.seq !== first.seq) })
  f.capture.enqueue('ticketA', 'assignmentA', second); await f.effects.idle('memory-capture')
  expect(f.cursor()).toMatchObject({ seq: Number(first.seq), partial: true })
  expect(f.board.all.memory?.detail).toBe('partial_capture')
  expect(f.effects.pending('memory-capture')).toBe(true)
  expect(f.memory.list('candidate')).toHaveLength(1)
  f.readHistory.mockImplementation(async () => ({ events: await f.session.readEvents() }))
  f.store.db.exec('UPDATE effect SET due=0'); await f.effects.idle('memory-capture')
  expect(f.cursor()).toMatchObject({ seq: Number(second.seq), partial: false })
  expect(f.memory.list('candidate')).toHaveLength(2)
})

it('keeps raw DSH anchors through a real surface replacement and Session restore', async () => {
  const f = await captureFixture(), first = turn(f.session, 1)
  f.capture.enqueue('ticketA', 'assignmentA', first); await f.effects.idle('memory-capture')
  const original = (await f.session.readEvents()).find(event => event.type === 'user/message')!
  f.session.append('user/message', { id: MessageId('summary'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Compacted summary' }] },
    { surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq] })
  const restored = await restoreSession(f.session)
  const end = turn(restored, 2)
  f.readHistory.mockResolvedValue({ events: await restored.readEvents() })
  f.capture.enqueue('ticketA', 'assignmentA', end); await f.effects.idle('memory-capture')
  expect(f.cursor()).toMatchObject({ seq: Number(end.seq), partial: false })
  expect((await restored.readEvents())[Number(first.seq)]).toEqual(first)
  expect(f.memory.list('candidate')).toHaveLength(2)
})

it('captures through a bounded DSH observation and releases its retained history lease', async () => {
  const f = await captureFixture(), end = turn(f.session, 1)
  const { observeSession, dispose } = f.query
  f.capture.enqueue('ticketA', 'assignmentA', end); await f.effects.idle('memory-capture')
  expect(f.cursor()).toMatchObject({ seq: Number(end.seq), partial: false })
  expect(f.memory.list('candidate')).toHaveLength(1)
  expect(observeSession).toHaveBeenCalledWith(f.session.id, { signal: expect.any(AbortSignal), projectionMode: 'none' })
  expect(dispose).toHaveBeenCalledOnce()
})

it('ends a live history read at the inclusive observation cursor even if another turn has arrived', async () => {
  const { session, context, query } = await captureFixture()
  const first = turn(session, 1)
  const expected = await session.readEvents()
  query.observeSession.mockImplementationOnce(async () => {
    turn(session, 2)
    return { header: session.header, cursor: first.seq, data: session, [Symbol.dispose]: query.dispose }
  })
  expect(await sessionHistory(context, session.id)).toEqual(expected)
  expect((await session.readEvents()).length).toBeGreaterThan(expected.length)
  expect(query.dispose).toHaveBeenCalledOnce()
})

it('releases a late query observation after shutdown without publishing or advancing its checkpoint', async () => {
  const f = await captureFixture(), end = turn(f.session, 1), pending = deferred<{ events: readonly SessionEvent[] }>()
  const { observeSession, dispose } = f.query
  f.readHistory.mockReturnValueOnce(pending.promise)
  f.capture.enqueue('ticketA', 'assignmentA', end)
  await waitUntil(() => observeSession.mock.calls.length === 1)
  f.lifetime.abort(); await f.effects.idle('memory-capture')
  pending.resolve({ events: await f.session.readEvents() })
  await waitUntil(() => dispose.mock.calls.length === 1)
  expect(f.cursor()).toBeNull()
  expect(f.memory.list('candidate')).toEqual([])
  expect(f.effects.pending('memory-capture')).toBe(true)
})

it('rejects a query observation for another Session and releases its lease', async () => {
  const f = await captureFixture(), end = turn(f.session, 1)
  const { dispose } = f.query
  f.readHistory.mockResolvedValueOnce({ header: { ...f.session.header, id: SessionId('worker-other') }, events: await f.session.readEvents() })
  f.capture.enqueue('ticketA', 'assignmentA', end); await f.effects.idle('memory-capture')
  expect(f.cursor()).toMatchObject({ partial: true, seq: -1 })
  expect(f.memory.list('candidate')).toEqual([])
  expect(dispose).toHaveBeenCalledOnce()
})

it('bounds incremental batches, redacts before analysis, and prevents fabricated verification/evidence', async () => {
  const propose = vi.fn(async (input: Readonly<MemoryAnalysisInput>) => proposal(input))
  const f = await captureFixture({ propose })
  let end!: SessionEvent<'turn/end'>
  for (let i = 1; i <= 75; i++) end = turn(f.session, i, 'token=private-value person@example.com ghp_abcdefgh12345678')
  f.capture.enqueue('ticketA', 'assignmentA', end); await f.effects.idle('memory-capture')
  expect(f.cursor()?.seq).toBe(Number(end.seq))
  expect(propose.mock.calls.length).toBeGreaterThan(1)
  expect(JSON.stringify(propose.mock.calls)).not.toMatch(/private-value|person@example.com|ghp_abcdefgh/)
  expect(propose.mock.calls.every(([input]) => input.events.length <= 200)).toBe(true)
  const later = turn(f.session, 76)
  propose.mockImplementationOnce(async input => proposal(input).map(item => ({ ...item, evidenceRefs: [`seq:999:${fingerprint('invented')}`] })))
  const count = f.memory.list('candidate').length
  f.capture.enqueue('ticketA', 'assignmentA', later); await f.effects.idle('memory-capture')
  expect(f.memory.list('candidate')).toHaveLength(count)
  expect(f.cursor()?.seq).toBe(Number(end.seq))
})

it('holds disabled and exhausted work durably, sanitizes model errors and resumes after dispatcher restart', async () => {
  const propose = vi.fn(async (input: Readonly<MemoryAnalysisInput>) => proposal(input))
  const f = await captureFixture({ propose })
  f.store.saveSettings({ ...f.store.settings(), memory: { ...f.store.settings().memory, dailyCallBudget: 0 } })
  f.service.configure(f.store.settings().memory)
  f.capture.enqueue('ticketA', 'assignmentA', turn(f.session, 1)); await f.effects.idle('memory-capture')
  expect(propose).not.toHaveBeenCalled()
  expect(f.effects.pending('memory-capture')).toBe(true)
  f.service.configure(MemoryConfigSchema.parse({ enabled: false }))
  f.store.db.exec('UPDATE effect SET due=0'); await f.effects.idle('memory-capture')
  expect(f.effects.pending('memory-capture')).toBe(true)
  await f.effects.drain()
  f.store.saveSettings({ ...f.store.settings(), memory: MemoryConfigSchema.parse({ enabled: true, autoCapture: true, dailyCallBudget: 2 }) })
  f.service.configure(f.store.settings().memory)
  const restarted = new Effects(f.store, { claim: () => ({ get: () => undefined, set: () => {}, release: () => {} }) })
  const secondCapture = new MemoryCapture({ ...f.host, effects: restarted })
  restarted.start(); await restarted.idle('memory-capture')
  expect(f.memory.list('candidate')).toHaveLength(1)
  expect(restarted.pending('memory-capture')).toBe(false)
  const next = turn(f.session, 2)
  propose.mockRejectedValueOnce(new Error('API_KEY=private-error'))
  secondCapture.enqueue('ticketA', 'assignmentA', next)
  await restarted.idle('memory-capture')
  expect(f.store.db.prepare("SELECT error FROM effect WHERE kind='memory-capture'").get()?.error).toBe('Error: memory_capture_failed')
  expect(JSON.stringify(f.board.all)).not.toContain('private-error')
  expect(f.memory.list('candidate')).toHaveLength(1)
  await restarted.drain()
})

it('rejects schema-based privilege escalation and records initial retention gaps as partial', async () => {
  const f = await captureFixture({ propose: async input => proposal(input).map(item => ({ ...item, status: 'verified', command: 'rm -rf /' })) })
  const end = turn(f.session, 1)
  f.capture.enqueue('ticketA', 'assignmentA', end); await f.effects.idle('memory-capture')
  expect(f.memory.list('candidate')).toEqual([])
  expect(f.cursor()).toBeNull()
  f.readHistory.mockResolvedValue({ events: (await f.session.readEvents()).slice(1) })
  f.store.db.exec('UPDATE effect SET due=0'); await f.effects.idle('memory-capture')
  expect(f.cursor()).toMatchObject({ seq: -1, partial: true })
})

it('stops a non-cooperative transcript inspection on shutdown without losing its effect', async () => {
  const f = await captureFixture()
  const pending = deferred<{ events: readonly SessionEvent[] }>()
  f.readHistory.mockImplementation(async () => pending.promise)
  f.capture.enqueue('ticketA', 'assignmentA', turn(f.session, 1))
  const active = f.effects.idle('memory-capture')
  await waitUntil(() => f.readHistory.mock.calls.length === 1)
  f.lifetime.abort(); await active
  expect(f.effects.pending('memory-capture')).toBe(true)
  expect(f.cursor()).toBeNull()
  pending.resolve({ events: [] })
})

it('persists partial_capture for failed inspection, keeps the cursor unchanged and never logs provider text', async () => {
  const f = await captureFixture()
  f.readHistory.mockRejectedValueOnce(new Error('token=private-readHistory-error'))
  f.capture.enqueue('ticketA', 'assignmentA', turn(f.session, 1))
  await f.effects.idle('memory-capture')
  expect(f.cursor()).toMatchObject({ seq: -1, partial: true })
  expect(f.memory.list('candidate')).toEqual([])
  expect(f.effects.pending('memory-capture')).toBe(true)
  expect(f.board.all.memory?.detail).toBe('partial_capture')
  expect(String(f.store.db.prepare("SELECT error FROM effect WHERE kind='memory-capture'").get()?.error)).toBe('Error: partial_capture')
  expect(JSON.stringify(f.board.all)).not.toContain('private-readHistory-error')
})

it('retains an interrupted model job on shutdown and never commits its late result', async () => {
  const pending = deferred<unknown>()
  const f = await captureFixture({ propose: async () => pending.promise })
  f.capture.enqueue('ticketA', 'assignmentA', turn(f.session, 1))
  const active = f.effects.idle('memory-capture')
  await waitUntil(() => f.store.get('memory-usage') !== undefined)
  f.lifetime.abort(); await active
  expect(f.effects.pending('memory-capture')).toBe(true)
  expect(f.cursor()).toBeNull()
  pending.resolve([]); await Promise.resolve(); await Promise.resolve()
  expect(f.memory.list('candidate')).toEqual([])
})

it('waits for background review jobs after ready without occupying a WorkerSlot, and captures blocked turns', async () => {
  const analyze = vi.fn(async (input: Readonly<MemoryAnalysisInput>) => proposal(input))
  const h = await startRuntime(store => store.saveSettings({ ...store.settings(), memory: { enabled: true, autoCapture: true, dailyCallBudget: 10 } }), {}, { memoryAnalyzer: { propose: analyze } })
  onTestFinished(() => h.stop())
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '修复回归'))
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '99' }, true)
  const session = await newSession(SessionId(sessionId)), end = turn(session, 1)
  h.history.mockImplementation(async id => ({ events: id === sessionId ? await session.readEvents() : [] }))
  const job = h.jobs.run(sessionId, 'review server')
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Ready to review' })
  h.ctx.emit('session/event', session, end)
  h.agents.get(sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.ctx.agents.get(SessionId(sessionId))!, status: 'idle' })
  await waitUntil(() => h.runtime.executor.activeCount() === 0)
  expect(analyze).not.toHaveBeenCalled()
  expect(h.runtime.effects.pending('memory-capture')).toBe(false)
  await h.jobs.end(job)
  await waitUntil(() => h.runtime.memory.publisher().list('candidate').length === 1)
  const second = await h.acceptedTicket(feishu('2', '处理测试失败'))
  const blocked = await newSession(SessionId(second.sessionId)), blockedEnd = turn(blocked, 1)
  h.history.mockImplementation(async id => ({ events: id === sessionId ? await session.readEvents() : await blocked.readEvents() }))
  await h.runTool(second.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Need test fixture' })
  h.ctx.emit('session/event', blocked, blockedEnd)
  h.agents.get(second.sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.ctx.agents.get(SessionId(second.sessionId))!, status: 'idle' })
  await waitUntil(() => h.runtime.memory.publisher().list('candidate').length === 2)
})

it('does not capture retry backoff or interrupted background turns and captures a later stable Assignment', async () => {
  const analyze = vi.fn(async (input: Readonly<MemoryAnalysisInput>) => proposal(input))
  const h = await startRuntime(store => store.saveSettings({ ...store.settings(), memory: { enabled: true, autoCapture: true, dailyCallBudget: 10 } }), {}, { memoryAnalyzer: { propose: analyze } })
  onTestFinished(() => h.stop())
  const first = await h.acceptedTicket(feishu('1', '处理暂时失败'))
  const session = await newSession(SessionId(first.sessionId)), end = turn(session, 1)
  h.history.mockImplementation(async () => ({ events: await session.readEvents() }))
  h.ctx.emit('session/event', session, end)
  h.ctx.emit('agent/error', { agent: h.ctx.agents.get(SessionId(first.sessionId))!, error: new Error('ECONNRESET') } as never)
  h.agents.get(first.sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.ctx.agents.get(SessionId(first.sessionId))!, status: 'idle' })
  await Promise.resolve(); await Promise.resolve()
  expect(h.runtime.effects.pending('memory-capture')).toBe(false)
  expect(analyze).not.toHaveBeenCalled()
  h.runtime.engine.stopTicket(first.ticket.id)
  const second = await h.acceptedTicket(feishu('2', '处理阻塞'))
  const other = await newSession(SessionId(second.sessionId))
  h.history.mockImplementation(async id => ({ events: id === first.sessionId ? await session.readEvents() : await other.readEvents() }))
  const job = h.jobs.run(second.sessionId, 'pending test')
  const early = turn(other, 1)
  h.ctx.emit('session/event', other, early)
  h.agents.get(second.sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.ctx.agents.get(SessionId(second.sessionId))!, status: 'idle' })
  await Promise.resolve(); await Promise.resolve()
  expect(h.runtime.effects.pending('memory-capture')).toBe(false)
  // The job wakes a new turn. Only its subsequent quiet end may be captured.
  await h.jobs.end(job)
  await h.runTool(second.sessionId, 'orchestrator_report', { state: 'failed', summary: 'Need a retry' })
  const final = turn(other, 2)
  h.ctx.emit('session/event', other, final)
  h.agents.get(second.sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.ctx.agents.get(SessionId(second.sessionId))!, status: 'idle' })
  await waitUntil(() => h.runtime.memory.publisher().list('candidate').length === 1)
  h.runtime.engine.retryTicket(second.ticket.id)
  await h.runtime.idle()
  const retried = turn(other, 3)
  h.ctx.emit('session/event', other, retried)
  h.agents.get(second.sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.ctx.agents.get(SessionId(second.sessionId))!, status: 'idle' })
  await waitUntil(() => h.runtime.memory.publisher().list('candidate').length === 2)
  expect(h.runtime.store.tickets.get(second.ticket.id)?.assignments).toHaveLength(2)
})

it('keeps a handoff anchor when draining children wakes and cancels a synthetic turn', async () => {
  const h = await startRuntime(store => store.saveSettings({ ...store.settings(), memory: { enabled: true, autoCapture: true, dailyCallBudget: 5 } }), {},
    { memoryAnalyzer: { propose: async input => proposal(input) } })
  onTestFinished(() => h.stop())
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '处理交接'))
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '99' }, true)
  const session = await newSession(SessionId(sessionId)), first = turn(session, 1), job = h.jobs.run(sessionId, 'review job')
  h.history.mockResolvedValue({ events: await session.readEvents() })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Ready' })
  h.ctx.emit('session/event', session, first)
  h.agents.get(sessionId)!.status = 'idle'
  const agent = h.ctx.agents.get(SessionId(sessionId))!
  h.ctx.emit('agent/status', { agent, status: 'idle' })
  await waitUntil(() => h.runtime.executor.activeCount() === 0)
  cancelled.add(agent)
  const synthetic = turn(session, 2, 'Child shutdown notice')
  h.ctx.emit('session/event', session, synthetic)
  h.ctx.emit('agent/status', { agent, status: 'idle' })
  h.history.mockResolvedValue({ events: await session.readEvents() })
  await h.jobs.end(job)
  await waitUntil(() => h.runtime.memory.publisher().list('candidate').length === 1)
  const cursor = JSON.parse(String(h.runtime.store.db.prepare('SELECT cursor_json FROM memory_capture_checkpoint WHERE ticket_id=?').get(ticket.id)?.cursor_json)) as { seq: number }
  expect(cursor.seq).toBe(Number(first.seq))
})
