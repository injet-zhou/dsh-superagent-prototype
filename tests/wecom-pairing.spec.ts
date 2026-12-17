/** WeCom permit_join interactive pairing zero-pollution & connection-reuse tests. */
import { describe, expect, it, vi } from 'vitest'
import { WecomPairingManager } from '../src/infra/wecom-pairing.ts'
import type { WecomConnection } from '../src/infra/wecom.ts'

function createFakeConnection() {
  const messageListeners = new Set<(body: unknown, reply: (text: string) => Promise<void>) => void>()
  const interceptors = new Set<(body: unknown) => boolean>()
  let connectCount = 0
  let disconnectCount = 0
  const replies: string[] = []

  const connection: WecomConnection & { emitInbound(body: unknown): void; stats(): { connectCount: number; disconnectCount: number; replies: string[] } } = {
    get connected() { return connectCount > 0 },
    async connect() { connectCount++ },
    disconnect() { disconnectCount++ },
    async send() { return 'sent' },
    onMessage(fn) { messageListeners.add(fn); return () => { messageListeners.delete(fn) } },
    onIntercept(fn) { interceptors.add(fn); return () => { interceptors.delete(fn) } },
    onState() { return () => {} },
    emitInbound(body: unknown) {
      for (const interceptor of [...interceptors]) {
        if (interceptor(body)) return
      }
      const reply = async (text: string) => { replies.push(text) }
      for (const listener of [...messageListeners]) listener(body, reply)
    },
    stats: () => ({ connectCount, disconnectCount, replies }),
  }
  return connection
}

describe('WeCom permit_join pairing zero-pollution', () => {
  it('reuses shared transport, captures unbound test messages without polluting SQLite/peers/replies, and auto-expires', async () => {
    vi.useFakeTimers()
    try {
      const transport = createFakeConnection()
      const repoAReceived: unknown[] = []
      const repoBReceived: unknown[] = []

      transport.onMessage(body => { repoAReceived.push(body) })
      transport.onMessage(body => { repoBReceived.push(body) })

      const manager = new WecomPairingManager()
      const snap = await manager.start({
        repositoryId: 'repo-b',
        connectionOptions: { botId: 'bot_shared', secretFile: '/tmp/secret.json' },
        connection: transport,
        ttlMs: 10_000,
        isClaimed: chatId => chatId === 'chat_A',
      })

      expect(snap.active).toBe(true)
      expect(transport.stats().connectCount).toBe(1)
      expect(transport.stats().disconnectCount).toBe(0)

      // 1. Message in Repo A's already-bound chat passes straight through to Repo A untouched
      transport.emitInbound({ chattype: 'group', chatid: 'chat_A', from: { userid: 'alice' }, text: { content: 'hi repo A' } })
      expect(repoAReceived.length).toBe(1)
      expect(manager.status('repo-b')?.captures.length).toBe(0)

      // 2. Test message in unbound chat is captured by Repo B pairing session and NEVER reaches normal listeners or replies
      transport.emitInbound({ chattype: 'group', chatid: 'chat_NEW', from: { userid: 'bob' }, text: { content: 'pairing ping' } })
      const updated = manager.status('repo-b')
      expect(updated?.captures.length).toBe(1)
      expect(updated?.captures[0]?.chatId).toBe('chat_NEW')
      expect(updated?.captures[0]?.senderId).toBe('bob')
      expect(repoAReceived.length).toBe(1)
      expect(repoBReceived.length).toBe(1) // Only the earlier chat_A message; chat_NEW never leaked!
      expect(transport.stats().replies.length).toBe(0)

      // 3. Auto-expires after TTL and removes interceptor
      vi.advanceTimersByTime(10_500)
      expect(manager.status('repo-b')).toBeUndefined()

      transport.emitInbound({ chattype: 'group', chatid: 'chat_AFTER', from: { userid: 'carol' }, text: { content: 'normal msg' } })
      expect(repoBReceived.length).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
