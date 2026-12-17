/**
 * Live Readiness Checklist computed directly from Setup state, saved Settings, and Source health.
 * Prevents misconfiguration pitfalls (such as enabling a channel without any allowed senders).
 */
import type { Settings } from '../policy.ts'
import type { SetupProblem } from '../setup.ts'
import type { Health } from '../sources/host.ts'

export interface ReadinessItem {
  id: 'repository' | 'workspace' | 'channel' | 'senders' | 'model'
  ok: boolean
  detail?: string
}

export interface ReadinessChecklist {
  ready: boolean
  completed: number
  total: number
  items: ReadinessItem[]
}

export interface ReadinessInput {
  configured: boolean
  repository?: string
  setupProblem?: SetupProblem
  settings: Settings
  health: Readonly<Record<string, Health>>
}

/** Computes a deterministic real-time Readiness Checklist for a repository. */
export function computeReadiness(input: ReadinessInput): ReadinessChecklist {
  const { configured, repository, setupProblem, settings, health } = input

  const repoOk = configured && !setupProblem && Boolean(repository)
  const workspaceOk = repoOk

  const enabledSources = Object.entries(settings.sources).filter(([, src]) => src?.enabled !== false)
  const readySources = enabledSources.filter(([id]) => health[id]?.state === 'ready')
  const channelOk = readySources.length > 0

  const sendersOk = readySources.some(([id]) => (settings.policy.sources[id]?.allowed.length ?? 0) > 0)

  const modelHealth = health.models
  const modelOk = modelHealth?.state !== 'error' && Boolean(settings.eval.model || settings.executor.model || configured)

  const items: ReadinessItem[] = [
    { id: 'repository', ok: repoOk, ...(repository ? { detail: repository } : setupProblem ? { detail: setupProblem.detail } : {}) },
    { id: 'workspace', ok: workspaceOk, detail: settings.executor.prepare.trim() ? 'custom' : 'managed_mirror' },
    { id: 'channel', ok: channelOk, detail: (readySources.length ? readySources : enabledSources).map(([id]) => id).join(', ') },
    { id: 'senders', ok: sendersOk },
    { id: 'model', ok: modelOk, ...(modelHealth?.state === 'error' && modelHealth.detail ? { detail: modelHealth.detail } : {}) },
  ]

  const completed = items.filter(item => item.ok).length
  return {
    ready: repoOk && workspaceOk && channelOk && sendersOk && modelOk,
    completed,
    total: items.length,
    items,
  }
}
