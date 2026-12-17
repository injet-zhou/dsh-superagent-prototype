/** Reusable Guided Provisioning widgets: write-only CredentialPicker, live CheckDiscoverBar, WeCom permit_join pairing, and ReadinessCard. */
import { useEffect, useState } from 'react'
import type { CredentialKind, CredentialMeta } from '../infra/credentials.ts'
import type { WecomPairingSnapshot } from '../infra/wecom-pairing.ts'
import type { DiscoveredResource, SourceCheckResult, SourceDiscoverResult } from '../sources/kind.ts'
import { usePoll } from './api.ts'
import { Button, Dot, Input, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { Field } from './settings-kit.tsx'
import { ConfirmButton, Hint } from './widgets.tsx'

/** Write-only global managed credential selector and inline creator/rotator (secrets never round-trip back to the browser). */
export function CredentialPicker({
  kind, value, onChange,
}: {
  kind: CredentialKind
  value: string
  onChange: (credentialId: string, meta?: CredentialMeta) => void
}) {
  const { t, call } = usePanel()
  const { data: list, reload } = usePoll(() => call('GET credentials', { query: { kind } }), [call, kind], 30_000)
  const [formMode, setFormMode] = useState<'closed' | 'create' | 'rotate'>('closed')
  const [label, setLabel] = useState('')
  const [token, setToken] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [botId, setBotId] = useState('')
  const [secret, setSecret] = useState('')
  const [wsUrl, setWsUrl] = useState('')
  const [proxyUrl, setProxyUrl] = useState('')
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [error, setError] = useState('')

  const selected = list?.find(item => item.id === value)

  const openCreate = () => {
    setError('')
    setLabel('')
    setToken('')
    setBaseUrl('')
    setBotId('')
    setSecret('')
    setWsUrl('')
    setProxyUrl('')
    setAppId('')
    setAppSecret('')
    setFormMode(formMode === 'create' ? 'closed' : 'create')
  }

  const openRotate = () => {
    if (!selected) return
    setError('')
    setLabel(selected.label)
    setToken('')
    setBaseUrl(selected.baseUrl ?? '')
    setBotId(selected.botId ?? '')
    setSecret('')
    setWsUrl(selected.wsUrl ?? '')
    setProxyUrl(selected.proxyUrl ?? '')
    setAppId(selected.appId ?? '')
    setAppSecret('')
    setFormMode(formMode === 'rotate' ? 'closed' : 'rotate')
  }

  const save = useAction(async () => {
    setError('')
    try {
      const idField = formMode === 'rotate' && selected ? { id: selected.id } : {}
      let body: Record<string, unknown>
      if (kind === 'github') body = { ...idField, kind, label: label.trim() || 'GitHub', token: token.trim() }
      else if (kind === 'gitea' || kind === 'gitlab') body = { ...idField, kind, label: label.trim() || kind, baseUrl: baseUrl.trim(), token: token.trim() }
      else if (kind === 'discord') body = { ...idField, kind, label: label.trim() || 'Discord Bot', token: token.trim(), ...(proxyUrl.trim() ? { proxyUrl: proxyUrl.trim() } : {}) }
      else if (kind === 'wecom') body = { ...idField, kind, label: label.trim() || 'WeCom Bot', botId: botId.trim(), secret: secret.trim(), ...(wsUrl.trim() ? { wsUrl: wsUrl.trim() } : {}) }
      else body = { ...idField, kind: 'feishu', label: label.trim() || 'Feishu App', appId: appId.trim(), appSecret: appSecret.trim(), brand: 'feishu' }
      const saved = await call('POST credentials', { body: body as never })
      await reload()
      onChange(saved.id, saved)
      setFormMode('closed')
      setToken('')
      setSecret('')
      setAppSecret('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  })

  const remove = useAction(async () => {
    if (!selected) return
    setError('')
    await call('DELETE credentials/:id', { id: selected.id })
    await reload()
    onChange('', undefined)
    setFormMode('closed')
  })

  return <div className="dt-form">
    <Field label={t('managedCredential')}>
      <div className="dt-row-buttons">
        <select className="dt-select" aria-label={t('managedCredential')} value={value}
          onChange={event => {
            const id = event.target.value
            setFormMode('closed')
            onChange(id, list?.find(item => item.id === id))
          }}>
          <option value="">{t('credentialNone')}</option>
          {(list ?? []).map(item => (
            <option key={item.id} value={item.id}>
              {item.label}{item.botId ? ` (${item.botId})` : item.baseUrl ? ` (${item.baseUrl})` : item.appId ? ` (${item.appId})` : ''}
            </option>
          ))}
        </select>
        <Button size="sm" variant="outline" onClick={openCreate}>{t('credentialNew')}</Button>
        {selected && <Button size="sm" variant="outline" onClick={openRotate}>{t('credentialRotate')}</Button>}
        {selected && (
          <ConfirmButton
            variant="ghost"
            label={t('credentialDelete')}
            title={t('credentialDelete')}
            message={t('credentialDeleteConfirm', { label: selected.label })}
            onConfirm={async () => { await remove.run() }}
          />
        )}
      </div>
    </Field>
    {formMode !== 'closed' && <div className="dt-disclosure-body dt-form">
      <Hint>{t('credentialWriteOnlyHint')}</Hint>
      <Field label={t('credentialLabel')}><Input value={label} onChange={e => setLabel(e.target.value)} placeholder={kind} /></Field>
      {(kind === 'gitea' || kind === 'gitlab') && (
        <Field label={t('credentialBaseUrl')}><Input value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://git.example.com" /></Field>
      )}
      {(kind === 'github' || kind === 'gitea' || kind === 'gitlab' || kind === 'discord') && (
        <Field label={t('credentialToken')}><Input type="password" value={token} onChange={e => setToken(e.target.value)} /></Field>
      )}
      {kind === 'discord' && (
        <Field label={t('credentialProxyUrl')}><Input value={proxyUrl} onChange={e => setProxyUrl(e.target.value)} placeholder="http://127.0.0.1:7890" /></Field>
      )}
      {kind === 'wecom' && <>
        <Field label={t('credentialBotId')}><Input value={botId} onChange={e => setBotId(e.target.value)} /></Field>
        <Field label={t('credentialSecret')}><Input type="password" value={secret} onChange={e => setSecret(e.target.value)} /></Field>
        <Field label={t('credentialWsUrl')}><Input value={wsUrl} onChange={e => setWsUrl(e.target.value)} placeholder="wss://openws.work.weixin.qq.com" /></Field>
      </>}
      {kind === 'feishu' && <>
        <Field label={t('credentialAppId')}><Input value={appId} onChange={e => setAppId(e.target.value)} placeholder="cli_..." /></Field>
        <Field label={t('credentialAppSecret')}><Input type="password" value={appSecret} onChange={e => setAppSecret(e.target.value)} /></Field>
      </>}
      {error && <p className="dt-error" role="alert">{error}</p>}
      <div className="dt-actions">
        <Button size="sm" variant="primary" disabled={save.busy} onClick={() => { void save.run() }}>{t('credentialSave')}</Button>
      </div>
    </div>}
  </div>
}

/** Pre-save live Check and Discover action bar with multi-repository conflict badges. */
export function CheckDiscoverBar({
  sourceId, config, onPick, showDiscover = true,
}: {
  sourceId: string
  config: Record<string, unknown>
  onPick?: (item: DiscoveredResource) => void
  showDiscover?: boolean
}) {
  const { t, call } = usePanel()
  const [checkResult, setCheckResult] = useState<SourceCheckResult>()
  const [discoverResult, setDiscoverResult] = useState<SourceDiscoverResult>()

  const runCheck = useAction(async () => {
    const res = await call('POST sources/:id/check', { id: sourceId, body: { config } })
    setCheckResult(res)
  })
  const runDiscover = useAction(async () => {
    const res = await call('POST sources/:id/discover', { id: sourceId, body: { config } })
    setDiscoverResult(res)
  })

  return <div className="dt-form">
    <div className="dt-actions">
      <Button size="sm" variant="outline" disabled={runCheck.busy} onClick={() => { void runCheck.run() }}>{t('checkConnection')}</Button>
      {showDiscover && (
        <Button size="sm" variant="outline" disabled={runDiscover.busy} onClick={() => { void runDiscover.run() }}>{t('discoverResources')}</Button>
      )}
    </div>
    {checkResult && (
      <p role="status" className={checkResult.ok ? 'dt-hint' : 'dt-error'}>
        {checkResult.summary}
      </p>
    )}
    {discoverResult && <div className="dt-form">
      {!discoverResult.ok && discoverResult.detail && <p className="dt-error">{discoverResult.detail}</p>}
      {discoverResult.ok && discoverResult.items.length === 0 && <Hint>{discoverResult.detail || t('discoverEmpty')}</Hint>}
      {discoverResult.items.length > 0 && <ul className="dt-list">
        {discoverResult.items.map(item => (
          <li key={item.id} className="dt-row">
            <Dot state={item.conflictRepoId ? 'warning' : 'done'} />
            <div className="dt-row-main">
              <div className="dt-row-title">
                <span className="dt-mono">{item.name}</span>
                {item.group && <span className="dt-hint"> · {item.group}</span>}
                {item.conflictRepoId && <Tag tone="warning">{t('discoverConflict', { repo: item.conflictRepoId })}</Tag>}
              </div>
            </div>
            {onPick && (
              <Button size="sm" disabled={Boolean(item.conflictRepoId)} onClick={() => onPick(item)}>{t('discoverUse')}</Button>
            )}
          </li>
        ))}
      </ul>}
    </div>}
  </div>
}

/** TTL-bounded interactive `permit_join` pairing panel for WeCom robots. */
export function WecomLivePairing({
  config, allowed, onBind, onAllow,
}: {
  config: Record<string, unknown>
  allowed: { id: string }[]
  onBind: (chatId: string) => void
  onAllow: (userId: string) => void
}) {
  const { t, call } = usePanel()
  const [session, setSession] = useState<WecomPairingSnapshot | null>(null)
  const [error, setError] = useState('')

  const start = useAction(async () => {
    setError('')
    try {
      const snap = await call('POST sources/wecom/pairing/start', { body: { config, ttlMs: 120_000 } })
      setSession(snap)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  })

  const stop = useAction(async () => {
    await call('POST sources/wecom/pairing/stop', {})
    setSession(null)
  })

  useEffect(() => {
    if (!session?.active) return
    const timer = setInterval(() => {
      void call('GET sources/wecom/pairing').then(next => {
        setSession(next)
      }).catch(() => {})
    }, 1500)
    return () => clearInterval(timer)
  }, [call, session?.active])

  const chats = (config.chats ?? []) as { chatId: string }[]
  const seconds = session ? Math.ceil(session.remainingMs / 1000) : 0

  return <section className="dt-form" aria-label={t('pairingStart')}>
    <div className="dt-actions">
      {!session?.active ? (
        <Button size="sm" variant="outline" disabled={start.busy || (!config.credentialId && !config.secretFile)}
          onClick={() => { void start.run() }}>{t('pairingStart')}</Button>
      ) : (
        <Button size="sm" variant="outline" disabled={stop.busy} onClick={() => { void stop.run() }}>{t('pairingStop')}</Button>
      )}
      {session?.active && <Tag tone="neutral">{t('pairingActive', { seconds: String(seconds) })}</Tag>}
    </div>
    <Hint>{t('pairingHint')}</Hint>
    {error && <p className="dt-error" role="alert">{error}</p>}
    {session?.active && session.captures.length === 0 && <Hint>{t('pairingEmpty')}</Hint>}
    {session && session.captures.length > 0 && <ul className="dt-list">
      {session.captures.map(cap => {
        const bound = cap.chatType === 'group' && chats.some(c => c.chatId === cap.chatId)
        const listed = allowed.some(p => p.id === cap.senderId)
        return <li key={cap.id} className="dt-row">
          <Dot state="done" />
          <div className="dt-row-main">
            <div className="dt-row-title">{cap.preview}</div>
            <div className="dt-row-meta">
              <span className="dt-mono">{cap.chatId}</span> · <span className="dt-mono">{cap.senderId}</span>
            </div>
            <div className="dt-actions">
              {cap.chatType === 'group' && (
                <Button size="sm" disabled={bound} onClick={() => onBind(cap.chatId)}>{t(bound ? 'onboardingBound' : 'onboardingBind')}</Button>
              )}
              <Button size="sm" disabled={listed} onClick={() => onAllow(cap.senderId)}>{t(listed ? 'onboardingAllowed' : 'onboardingAllow')}</Button>
            </div>
          </div>
        </li>
      })}
    </ul>}
  </section>
}

/** Real-time Readiness Checklist showing exact completed/total counts and staying quiet when ready. */
export function ReadinessCard({ onJump }: { onJump?: (id: string) => void }) {
  const { t, call } = usePanel()
  const { data } = usePoll(() => call('GET setup/readiness'), [call], 5000)
  if (!data) return null
  const formatDetail = (detail?: string) => {
    if (!detail) return undefined
    if (detail === 'managed_mirror' || detail === 'custom') return t(`readinessDetail.${detail}`)
    return detail
  }
  return <section className="dt-form" aria-label={t('readinessTitle')}>
    <div className="dt-row-title">
      <h3 className="dt-section-title">{t('readinessTitle')}</h3>
      <Tag tone={data.ready ? 'neutral' : 'warning'}>{t('readinessSummary', { done: String(data.completed), total: String(data.total) })}</Tag>
    </div>
    <ul className="dt-list">
      {data.items.map(item => {
        const detail = formatDetail(item.detail)
        return <li key={item.id} className="dt-row">
          <Dot state={item.ok ? 'done' : 'warning'} />
          <div className="dt-row-main">
            <span className="dt-row-title">{t(`readiness.${item.id}` as never)}</span>
            {detail && <span className="dt-row-meta">{detail}</span>}
          </div>
          {!item.ok && onJump && (
            <Button size="sm" onClick={() => onJump(item.id)}>{t('repositoryConfigure')}</Button>
          )}
        </li>
      })}
    </ul>
  </section>
}
