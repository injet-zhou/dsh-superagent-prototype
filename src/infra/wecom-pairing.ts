/**
 * TTL-bounded interactive `permit_join` pairing sessions for WeCom robots.
 * Reuses the shared `wecomTransport` connection pool with a priority interceptor so inbound pairing messages are
 * captured in memory without kicking active connections, polluting SQLite `triggers`, leaking to peer repositories,
 * or sending accidental replies/Evals.
 */
import { randomBytes } from 'node:crypto'
import { wecomTransport, type WecomConnection, type WecomConnectionOptions } from './wecom.ts'

/** One captured inbound message during a WeCom `permit_join` pairing session. */
export interface WecomPairingCapture {
  id: string
  chatId: string
  chatType: 'single' | 'group'
  senderId: string
  preview: string
  receivedAt: string
}

/** Public snapshot of a WeCom `permit_join` pairing session returned by the management HTTP API. */
export interface WecomPairingSnapshot {
  id: string
  repositoryId: string
  botId: string
  active: boolean
  startedAt: string
  expiresAt: string
  remainingMs: number
  captures: WecomPairingCapture[]
}

interface ActiveSession {
  id: string
  repositoryId: string
  botId: string
  startedAt: number
  expiresAt: number
  captures: WecomPairingCapture[]
  unintercept: () => void
  timer: ReturnType<typeof setTimeout>
}

const DEFAULT_TTL_MS = 120_000
const MAX_TTL_MS = 300_000
const MAX_CAPTURES = 20

function extractWecomMessage(body: unknown): Omit<WecomPairingCapture, 'id' | 'receivedAt'> | undefined {
  if (!body || typeof body !== 'object') return undefined
  const record = body as Record<string, unknown>
  const from = record.from as Record<string, unknown> | undefined
  const senderId = typeof from?.userid === 'string' ? from.userid.trim() : ''
  if (!senderId) return undefined
  const chattype = record.chattype === 'group' ? 'group' : 'single'
  const rawChatId = typeof record.chatid === 'string' ? record.chatid.trim() : ''
  const chatId = chattype === 'group' ? rawChatId : (rawChatId || senderId)
  if (!chatId) return undefined
  const textObj = record.text as Record<string, unknown> | undefined
  const content = typeof textObj?.content === 'string' ? textObj.content.trim() : ''
  const preview = content.replace(/\s+/g, ' ').slice(0, 120) || (typeof record.msgtype === 'string' ? `[${record.msgtype}]` : '[message]')
  return { chatId, chatType: chattype, senderId, preview }
}

/**
 * Manages active WeCom `permit_join` pairing sessions across repositories.
 * Ensures at most one active pairing session per repository and cleans up interceptors automatically on expiry or stop.
 */
export class WecomPairingManager {
  private readonly sessions = new Map<string, ActiveSession>()

  /**
   * Starts (or replaces) a TTL-bounded pairing session for `repositoryId` using the shared `wecomTransport` connection.
   * Messages whose `chatId` is already claimed (`isClaimed(chatId) === true`) are NOT intercepted so active chats on
   * this or peer repositories continue unaffected.
   */
  async start(options: {
    repositoryId: string
    connectionOptions: WecomConnectionOptions
    connection?: WecomConnection
    ttlMs?: number
    isClaimed?: (chatId: string, chatType: 'single' | 'group') => boolean
  }): Promise<WecomPairingSnapshot> {
    this.stop(options.repositoryId)
    const ttlMs = Math.max(5_000, Math.min(options.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS))
    const transport = options.connection ?? wecomTransport(options.connectionOptions)
    await transport.connect()

    const id = `pair_${randomBytes(6).toString('hex')}`
    const startedAt = Date.now()
    const expiresAt = startedAt + ttlMs
    const captures: WecomPairingCapture[] = []

    const interceptor = (body: unknown): boolean => {
      if (Date.now() >= expiresAt) {
        this.stop(options.repositoryId)
        return false
      }
      const extracted = extractWecomMessage(body)
      if (!extracted) return false
      if (options.isClaimed?.(extracted.chatId, extracted.chatType)) return false
      const duplicate = captures.find(item => item.chatId === extracted.chatId && item.senderId === extracted.senderId)
      if (duplicate) {
        duplicate.preview = extracted.preview
        duplicate.receivedAt = new Date().toISOString()
      } else {
        captures.unshift({
          id: `cap_${randomBytes(4).toString('hex')}`,
          ...extracted,
          receivedAt: new Date().toISOString(),
        })
        if (captures.length > MAX_CAPTURES) captures.pop()
      }
      // Consume the pairing message so it never enters SQLite triggers, peer repos, ack replies, or LLM Eval.
      return true
    }

    const unintercept = transport.onIntercept
      ? transport.onIntercept(interceptor)
      : transport.onMessage(body => { interceptor(body) })

    const timer = setTimeout(() => { this.stop(options.repositoryId) }, ttlMs)
    timer.unref?.()

    const session: ActiveSession = {
      id,
      repositoryId: options.repositoryId,
      botId: options.connectionOptions.botId,
      startedAt,
      expiresAt,
      captures,
      unintercept,
      timer,
    }
    this.sessions.set(options.repositoryId, session)
    return this.snapshotOf(session)
  }

  /** Returns the current pairing session snapshot for `repositoryId`, or undefined if none is active. */
  status(repositoryId: string): WecomPairingSnapshot | undefined {
    const session = this.sessions.get(repositoryId)
    if (!session) return undefined
    if (Date.now() >= session.expiresAt) {
      this.stop(repositoryId)
      return undefined
    }
    return this.snapshotOf(session)
  }

  /** Ends an active pairing session immediately and releases its transport interceptor. */
  stop(repositoryId: string): boolean {
    const session = this.sessions.get(repositoryId)
    if (!session) return false
    clearTimeout(session.timer)
    session.unintercept()
    this.sessions.delete(repositoryId)
    return true
  }

  /** Stops all active pairing sessions (used during shutdown or tests). */
  stopAll(): void {
    for (const repoId of [...this.sessions.keys()]) this.stop(repoId)
  }

  private snapshotOf(session: ActiveSession): WecomPairingSnapshot {
    const remainingMs = Math.max(0, session.expiresAt - Date.now())
    return {
      id: session.id,
      repositoryId: session.repositoryId,
      botId: session.botId,
      active: remainingMs > 0,
      startedAt: new Date(session.startedAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      remainingMs,
      captures: [...session.captures],
    }
  }
}
