/** Source status view (health, filtered Triggers, dropped replies) and channel-cohesive Source settings cards. */
import { useEffect, useState, type FormEvent } from 'react'
import type { CredentialKind } from '../infra/credentials.ts'
import type { DiscoveredResource, FieldSpec } from '../sources/kind.ts'
import { usePoll, type DroppedReply, type Settings, type SourceStatusRow, type SourceView } from './api.ts'
import { DisclosureRow, Dot, Icon, InfoTip, Switch, Tag } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { sourceMark } from './marks.ts'
import { CheckDiscoverBar, CredentialPicker, WecomLivePairing } from './provisioning.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { ConfigHistory, Fields, SourceField, useBlockDraft, useSettings } from './settings-kit.tsx'
import { actorName, healthText, localized, readableMarkers, reasonLabel, valueLabel, when } from './text.ts'
import { CheckSetupButton, Hint, LabelValue, LoadState, SetupMessage, StatusHead, When } from './widgets.tsx'

const LEGACY_CREDENTIAL_KEYS = new Set(['cli', 'tokenFile', 'secretFile', 'wsUrl', 'proxyUrl'])

function credentialKindFor(sourceId: string, config: Record<string, unknown>): CredentialKind | undefined {
  if (sourceId === 'github') {
    const provider = config.provider
    return provider === 'gitea' || provider === 'gitlab' ? provider : 'github'
  }
  if (sourceId === 'discord' || sourceId === 'wecom' || sourceId === 'feishu') return sourceId
  return undefined
}

function SourceCard({ source }: { source: SourceView }) {
  const { t, call } = usePanel()
  const { settings, reload } = useSettings()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchError, setBatchError] = useState('')

  const refreshLabels = async () => { const { added } = await call('POST sources/:id/labels',
    { id: source.id }); await reload(); return added }
  const draft = useBlockDraft(`source:${source.id}`, source.value, source.revision)
  const savedAllowed = settings.blocks.policy.value.sources[source.id]?.allowed ?? []
  const [allowedDraft, setAllowedDraft] = useState<Settings['policy']['sources'][string]['allowed'] | undefined>(undefined)
  useEffect(() => { setAllowedDraft(undefined) }, [settings.blocks.policy.revision, source.id])

  const value = draft.value
  const { problem, value: saved } = source
  const changed = (key: string) => String(value.config[key] ?? '') !== String(saved.config[key] ?? '')
  const description = localized(t, source.description)

  const credKind = credentialKindFor(source.id, value.config)
  const currentAllowed = allowedDraft ?? savedAllowed
  const allowedDirty = allowedDraft !== undefined && JSON.stringify(allowedDraft) !== JSON.stringify(savedAllowed)
  const allowedField = source.policy?.fields.find(spec => spec.key === 'allowed')

  const field = (spec: FieldSpec) => <SourceField key={spec.key} field={spec} value={value.config[spec.key]} saved={saved.config[spec.key]}
    labels={source.labels}
    refreshLabels={refreshLabels} fact={spec.type === 'fact' || !changed(spec.key) ? source.facts[spec.key] : undefined}
    onChange={next => draft.edit({ ...value, config: { ...value.config, [spec.key]: next } })} />

  const primaryFields = source.fields.filter(spec => !spec.advanced && !LEGACY_CREDENTIAL_KEYS.has(spec.key))
  const advancedFields = source.fields.filter(spec => spec.advanced || LEGACY_CREDENTIAL_KEYS.has(spec.key))

  const handleDiscoverPick = (item: DiscoveredResource) => {
    if (source.id === 'github') {
      draft.edit({ ...value, enabled: true, config: { ...value.config, repository: item.id } })
    } else if (source.id === 'discord') {
      const channels = (value.config.channels ?? []) as { channelId: string; listen?: string; name?: string }[]
      if (!channels.some(ch => ch.channelId === item.id)) {
        draft.edit({ ...value, enabled: true, config: { ...value.config, channels: [...channels, { channelId: item.id, listen: 'mentions' }] } })
      }
    } else if (source.id === 'feishu') {
      const chats = (value.config.chats ?? []) as { chatId: string; listen?: string; name?: string }[]
      if (!chats.some(ch => ch.chatId === item.id)) {
        draft.edit({ ...value, enabled: true, config: { ...value.config, chats: [...chats, { chatId: item.id, listen: 'mentions' }] } })
      }
    } else if (source.id === 'wecom') {
      const chats = (value.config.chats ?? []) as { chatId: string; name?: string }[]
      if (!chats.some(ch => ch.chatId === item.id)) {
        draft.edit({ ...value, enabled: true, config: { ...value.config, chats: [...chats, { chatId: item.id }] } })
      }
    }
  }

  const anyDirty = draft.dirty || allowedDirty
  const busy = draft.busy || batchBusy

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setBatchError('')
    const latestPolicy = settings.blocks.policy.value
    const mergedPolicy = allowedDirty ? {
      ...latestPolicy,
      sources: {
        ...latestPolicy.sources,
        [source.id]: {
          ...(latestPolicy.sources[source.id] ?? { allowed: [], admission: {} }),
          allowed: currentAllowed,
        },
      },
    } : undefined
    if (draft.dirty && mergedPolicy) {
      setBatchBusy(true)
      try {
        const res = await call('PUT settings/batch', {
          body: {
            items: [
              { block: `source:${source.id}`, value: draft.value, revision: source.revision },
              { block: 'policy', value: mergedPolicy, revision: settings.blocks.policy.revision },
            ],
          },
        })
        setAllowedDraft(undefined)
        await reload()
        if (res.reloaded === false && res.reload_error) setBatchError(res.reload_error)
      } catch (err) {
        setBatchError(err instanceof Error ? err.message : String(err))
      } finally {
        setBatchBusy(false)
      }
      return
    }
    if (draft.dirty) {
      await draft.submit(event)
      return
    }
    if (mergedPolicy) {
      setBatchBusy(true)
      try {
        await call('PUT settings/:block', {
          block: 'policy',
          body: { value: mergedPolicy, revision: settings.blocks.policy.revision },
        })
        setAllowedDraft(undefined)
        await reload()
      } catch (err) {
        setBatchError(err instanceof Error ? err.message : String(err))
      } finally {
        setBatchBusy(false)
      }
    }
  }

  return <form id={`dt-source-${source.id}`} className="dt-card" onSubmit={event => { void onSubmit(event) }}>
    <Fields disabled={busy}>
      <div className="dt-card-head">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span className="dt-card-title">{localized(t, source.title)}</span>{description && <InfoTip text={description} />}
            {!source.installed && <Tag tone="warning">{t('sourceNotInstalled')}</Tag>}
          </div>
        </div>
        {source.installed && <Switch checked={value.enabled} onChange={enabled => draft.edit({ ...value, enabled })}
          label={t('sourceEnable', { name: localized(t, source.title) })} />}
      </div>
      {problem && <div className="dt-row-buttons">
        <p className="dt-error" role="status"><SetupMessage problem={problem} lead /></p><CheckSetupButton />
      </div>}
      {!source.installed && <Hint>{t('sourceNotInstalledHint')}</Hint>}
      {source.installed && credKind && (
        <CredentialPicker
          kind={credKind}
          value={String(value.config.credentialId ?? '')}
          onChange={(credentialId, meta) => draft.edit({
            ...value,
            config: {
              ...value.config,
              credentialId,
              ...(credKind === 'gitea' || credKind === 'gitlab' ? { baseUrl: meta?.baseUrl ?? '' } : {}),
              ...(credKind === 'discord' ? { proxyUrl: meta?.proxyUrl ?? '' } : {}),
              ...(credKind === 'wecom' ? { wsUrl: meta?.wsUrl ?? '' } : {}),
            },
          })}
        />
      )}
      {source.installed && primaryFields.map(field)}
      {source.installed && (
        <CheckDiscoverBar
          sourceId={source.id}
          config={value.config}
          onPick={handleDiscoverPick}
          showDiscover={source.id !== 'wecom'}
        />
      )}
      {source.installed && source.id === 'wecom' && (
        <WecomLivePairing
          config={value.config}
          allowed={currentAllowed}
          onBind={chatId => {
            const chats = (value.config.chats ?? []) as { chatId: string }[]
            if (!chats.some(c => c.chatId === chatId)) draft.edit({ ...value, config: { ...value.config, chats: [...chats, { chatId }] } })
          }}
          onAllow={id => {
            if (!currentAllowed.some(p => p.id === id)) {
              setAllowedDraft([...currentAllowed, { id }])
            }
          }}
        />
      )}
      {source.installed && allowedField && (
        <SourceField
          field={{ ...allowedField, label: { zh: t('channelAllowedSenders'), en: 'Allowed senders' } }}
          value={currentAllowed}
          saved={savedAllowed}
          labels={source.labels}
          fact={undefined}
          onChange={allowed => setAllowedDraft(allowed as typeof currentAllowed)}
        />
      )}
      {source.installed && advancedFields.length > 0 && <DisclosureRow icon={<Icon name="settings" />} title={t('advanced')} open={advancedOpen}
        onToggle={() => setAdvancedOpen(!advancedOpen)}>
        <div className="dt-disclosure-body">{advancedFields.map(field)}</div>
      </DisclosureRow>}
    </Fields>
    {batchError && <p className="dt-error" role="alert">{batchError}</p>}
    <SaveBar
      {...draft}
      dirty={anyDirty}
      busy={busy}
      onDiscard={() => { draft.discard(); setAllowedDraft(undefined); setBatchError('') }}
    />
  </form>
}

export function SourceSettings({ focus }: { focus?: string }) {
  const { sources } = useSettings().settings
  useEffect(() => { if (focus) document.getElementById(`dt-source-${focus}`)?.scrollIntoView?.({ block: 'start' }) }, [focus])
  return <div className="dt-form">
    {sources.map(source => <SourceCard key={source.id} source={source} />)}
    <ConfigHistory blocks={['source:']} />
  </div>
}

function DroppedReplies({ items }: { items: DroppedReply[] }) {
  const { t, navigate } = usePanel()
  const [open, setOpen] = useState(false)
  // Link to the message's Ticket, or fall back to its Thread for messages queued before receipts recorded `ticketId`.
  const target = (item: DroppedReply): { route: Route; name: string } | undefined => item.ticket
    ? { route: { page: 'execution', id: item.ticket.id }, name: item.ticket.title }
    : item.thread ? { route: { page: 'trigger', id: item.thread }, name: t('term.thread') } : undefined
  return <DisclosureRow icon={<Icon name="dismiss" />} title={<>{t('sourceDroppedTitle')} <span
    className="dt-count">{items.length}</span></>} open={open}
    onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('sourceDroppedHint')}</Hint>
      <ul className="dt-list">{items.map(item => {
        const link = target(item)
        return <li key={item.id} className="dt-row"><Dot state="idle" /><div className="dt-row-main">
          <div className="dt-row-title dt-line">{readableMarkers(t, item.preview) || t('empty')}</div>
          <div className="dt-row-meta">
            <Tag tone="neutral">{reasonLabel(t, item.dropped.reason)}</Tag><When at={item.dropped.at} />
            {link && <button type="button" className="dt-textlink" onClick={() => navigate(link.route)}>{link.name}</button>}
          </div>
        </div></li>
      })}</ul>
    </div>
  </DisclosureRow>
}
function SourceRow({ source }: { source: SourceStatusRow }) {
  const { t, navigate } = usePanel()
  const { setup } = usePanelData()
  const [filteredOpen, setFilteredOpen] = useState(false)
  const { problem, dropped } = source
  const { dot, label: state } = sourceMark(t, source.state)
  const { received, filtered, lastAt } = source.stats
  // Omit healthy parts and suppress per-part notes when a setup problem already explains why the Source is stopped.
  const notes = source.enabled && !problem && !setup?.problem ? source.health.filter(item => item.state === 'error'
    || item.state === 'paused') : []
  return <li className="dt-row">
    <Dot state={dot} label={state} />
    <div className="dt-row-main">
      <div className="dt-row-title"><span className="dt-row-name">{localized(t, source.title)}</span><span className="dt-status-text"
        data-state={dot}>{state}</span></div>
      <div className="dt-row-meta">
        {received > 0 && <LabelValue label={t('sourceReceivedLabel')}
          value={received} />}{filtered > 0 && <LabelValue label={t('sourceFilteredLabel')} value={filtered} />}
        {lastAt && <LabelValue label={t('sourceLatestLabel')} value={when(lastAt, t('lang'))} />}
      </div>
      {problem && <p className="dt-error">
        <SetupMessage problem={problem} lead /> <button type="button" className="dt-textlink"
          onClick={() => navigate(settingsRoute('source', { source: source.id }))}>
          {t('sourceOpenSettings')}
        </button>
      </p>}
      {notes.map(item => <p key={item.name} className={item.state === 'error' ? 'dt-error dt-clamp' : 'dt-hint dt-clamp'}>
        {valueLabel(t, 'health', item.name)}{t('labelSeparator')}<span className={item.code ? undefined : 'dt-mono'}>{healthText(t,
          item)}</span>
      </p>)}
      {source.filtered.length > 0 && <DisclosureRow icon={<Icon name="filter" />} title={t('sourceFilteredTitle')} open={filteredOpen}
        onToggle={() => setFilteredOpen(!filteredOpen)}>
        <div className="dt-disclosure-body">
          <ul className="dt-list">{source.filtered.map(item => <li key={item.id} className="dt-row"><Dot state="idle" /><div
            className="dt-row-main">
            <div className="dt-row-title">{actorName(t, item.actor)}{t('labelSeparator')}{readableMarkers(t, item.preview)
              || t('empty')}</div>
            <div className="dt-row-meta"><Tag tone="neutral">{reasonLabel(t, item.reason)}</Tag><When at={item.at} /></div>
          </div></li>)}</ul>
        </div>
      </DisclosureRow>}
      {dropped.length > 0 && <DroppedReplies items={dropped} />}
    </div>
  </li>
}

export function SourceStatus() {
  const { t, call, navigate } = usePanel()
  const { setup } = usePanelData()
  const { data, error } = usePoll(() => call('GET sources'), [])
  // Global deployment setup problems halt all Sources and show at the top; Source-specific setup problems show on that Source's row.
  const elsewhere = setup?.problem?.place === 'deployment' ? setup.problem : undefined
  return <div className="dt-form">
    <StatusHead hint={t('sourceStatusIntro')} settings="source" />
    {elsewhere && <p className="dt-error">
      <SetupMessage problem={elsewhere} lead /> <button type="button" className="dt-textlink"
        onClick={() => navigate(setupPage(elsewhere.place))}>{t('setupFixLink')}</button>
    </p>}
    <LoadState error={error} loading={!data} />
    {data && <ul className="dt-list">{data.map(source => <SourceRow key={source.id} source={source} />)}</ul>}
  </div>
}
