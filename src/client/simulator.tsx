/**
 * Single-source-of-truth Policy Simulator (Dry-Run) component.
 * Supports testing against saved or unsaved draft settings, replaying recent filtered inbound triggers with
 * layer-by-layer rejection attribution, and optional read-only Stage 2 LLM rule dry-runs.
 */
import { useState } from 'react'
import type { RecentFilteredTrigger, SimulationResult } from '../app/simulator.ts'
import { usePoll } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, Input, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { Field, SwitchRow } from './settings-kit.tsx'
import { reasonLabel } from './text.ts'
import { Hint } from './widgets.tsx'

export function PolicySimulator({
  draft,
}: {
  draft?: { eval?: unknown; policy?: unknown; sources?: Record<string, unknown> }
}) {
  const { t, call } = usePanel()
  const [source, setSource] = useState('github')
  const [githubKind, setGithubKind] = useState<'conversation' | 'inline' | 'review' | 'issue' | 'pull'>('conversation')
  const [actorId, setActorId] = useState('')
  const [human, setHuman] = useState(true)
  const [addressed, setAddressed] = useState<'mention' | 'direct' | 'none'>('mention')
  const [chatId, setChatId] = useState('')
  const [hasActiveThreadTicket, setHasActiveThreadTicket] = useState(false)
  const [text, setText] = useState('')
  const [runStage2, setRunStage2] = useState(false)
  const [result, setResult] = useState<SimulationResult>()
  const [recentOpen, setRecentOpen] = useState(false)

  const { data: recent } = usePoll(() => call('GET policy/recent-filtered', { query: { limit: 10 } }), [call], 15_000)

  const simulate = useAction(async (override?: Partial<{
    triggerId: string; source: string; actorId: string; human: boolean; addressed: 'mention' | 'direct' | 'none'; chatId: string; text: string
  }>) => {
    const activeSource = override?.source ?? source
    const res = await call('POST policy/simulate', {
      body: {
        ...(override?.triggerId ? { triggerId: override.triggerId } : {}),
        source: activeSource,
        ...(activeSource === 'github' && !override?.triggerId ? { kind: githubKind } : {}),
        actorId: override?.actorId ?? actorId,
        human: override?.human ?? human,
        addressed: override?.addressed ?? addressed,
        ...(override?.chatId || chatId ? { chatId: override?.chatId ?? chatId } : {}),
        direct: (override?.addressed ?? addressed) === 'direct',
        hasActiveThreadTicket,
        text: override?.text ?? text,
        ...(draft ? { draft } : {}),
        runStage2,
      },
    })
    setResult(res)
  })

  const replayFiltered = (item: RecentFilteredTrigger) => {
    setSource(item.source)
    setActorId(item.actorId)
    setHuman(item.human)
    setAddressed(item.addressed === 'direct' ? 'direct' : item.addressed === 'mention' ? 'mention' : 'none')
    setChatId(item.chatId ?? '')
    setText(item.text)
    void simulate.run({
      triggerId: item.id,
      source: item.source,
      actorId: item.actorId,
      human: item.human,
      addressed: item.addressed === 'direct' ? 'direct' : item.addressed === 'mention' ? 'mention' : 'none',
      chatId: item.chatId ?? '',
      text: item.text,
    })
  }

  return <section className="dt-form" aria-label={t('simulatorTitle')}>
    <h3 className="dt-section-title">{t('simulatorTitle')}</h3>
    <div className="dt-form">
      <Field label={t('simulatorSource')}>
        <select className="dt-select" aria-label={t('simulatorSource')} value={source} onChange={e => setSource(e.target.value)}>
          <option value="github">GitHub / Gitea / GitLab</option>
          <option value="wecom">WeCom</option>
          <option value="discord">Discord</option>
          <option value="feishu">Feishu</option>
        </select>
      </Field>
      {source === 'github' && (
        <Field label={t('simulatorGithubKind')}>
          <select className="dt-select" aria-label={t('simulatorGithubKind')} value={githubKind}
            onChange={e => setGithubKind(e.target.value as typeof githubKind)}>
            <option value="conversation">{t('simulatorKind.conversation')}</option>
            <option value="inline">{t('simulatorKind.inline')}</option>
            <option value="review">{t('simulatorKind.review')}</option>
            <option value="issue">{t('simulatorKind.issue')}</option>
            <option value="pull">{t('simulatorKind.pull')}</option>
          </select>
        </Field>
      )}
      <Field label={t('simulatorActor')}>
        <Input value={actorId} onChange={e => setActorId(e.target.value)} placeholder="alice" />
      </Field>
      <Field label={t('simulatorAddressed')}>
        <select className="dt-select" aria-label={t('simulatorAddressed')} value={addressed}
          onChange={e => setAddressed(e.target.value as 'mention' | 'direct' | 'none')}>
          <option value="mention">{t('simulatorAddressed.mention')}</option>
          <option value="direct">{t('simulatorAddressed.direct')}</option>
          <option value="none">{t('simulatorAddressed.none')}</option>
        </select>
      </Field>
      {source !== 'github' && (
        <Field label={t('simulatorChatId')}>
          <Input value={chatId} onChange={e => setChatId(e.target.value)} placeholder="chat_id / channel_id" />
        </Field>
      )}
      <SwitchRow label={human ? t('simulatorHuman') : t('simulatorBot')} checked={human} onChange={setHuman} />
      <SwitchRow label={t('simulatorActiveThread')} checked={hasActiveThreadTicket} onChange={setHasActiveThreadTicket} />
      <Field label={t('simulatorText')}>
        <textarea className="dt-textarea" rows={2} value={text} onChange={e => setText(e.target.value)} />
      </Field>
      <SwitchRow label={t('simulatorRunStage2')} checked={runStage2} onChange={setRunStage2} />
      <div className="dt-actions">
        <Button variant="primary" size="sm" disabled={simulate.busy} onClick={() => { void simulate.run() }}>
          {t('simulatorRun')}
        </Button>
      </div>
    </div>

    {result && <div className="dt-disclosure-body dt-form" role="status">
      <div className="dt-row-title">
        <Dot state={result.verdict === 'admitted' ? 'done' : 'warning'} />
        <span>{t(`simulatorVerdict.${result.verdict}` as never)}</span>
        <Tag tone={result.verdict === 'admitted' ? 'neutral' : 'warning'}>{reasonLabel(t, result.reasonCode)}</Tag>
      </div>
      <ul className="dt-list">
        {result.steps.map(step => (
          <li key={step.stage} className="dt-row">
            <Dot state={step.ok ? 'done' : 'idle'} />
            <div className="dt-row-main">
              <div className="dt-row-title">{t(`simulatorStage.${step.stage}` as never)}</div>
              <div className="dt-row-meta">{step.detail}</div>
            </div>
          </li>
        ))}
      </ul>
      {result.stage2?.executed && (
        <p className="dt-hint">
          {t('simulatorStage2Result', { decision: result.stage2.decision ?? 'defer' })} — {result.stage2.reasoning}
        </p>
      )}
      {result.stage2?.error && <p className="dt-error">{result.stage2.error}</p>}
    </div>}

    <DisclosureRow icon={<Icon name="filter" />} title={t('simulatorRecentFiltered')} open={recentOpen}
      onToggle={() => setRecentOpen(!recentOpen)}>
      <div className="dt-disclosure-body">
        {(!recent || recent.length === 0) ? <Hint>{t('simulatorRecentNone')}</Hint> : (
          <ul className="dt-list">
            {recent.map(item => (
              <li key={item.id} className="dt-row">
                <Dot state="idle" />
                <div className="dt-row-main">
                  <div className="dt-row-title">{item.source} · {item.actorId || 'system'}: {item.text}</div>
                  <div className="dt-row-meta"><Tag tone="neutral">{reasonLabel(t, item.reasonCode)}</Tag></div>
                </div>
                <Button size="sm" onClick={() => replayFiltered(item)}>{t('simulatorRun')}</Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </DisclosureRow>
  </section>
}
