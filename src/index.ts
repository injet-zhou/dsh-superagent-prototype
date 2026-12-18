/** Main plugin entry: mounts the Runtime, shared CredentialStore, and dynamic zero-downtime per-repository fibers. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { Sessions } from './app/sessions.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'
import { join } from 'node:path'
import type { RepositoryMount, SourceDisposer, SourceHost } from './sources/host.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkerSlots, ticketOfSession } from './executor/dsh.ts'
import { installScopedEnvironment } from './infra/scoped-environment.ts'
import { assertRepositoryIsolation } from './app/repository-isolation.ts'
import { Applications } from './app/applications/service.ts'
import { CredentialStore } from './infra/credentials.ts'
import { verifyWorkerIsolation } from './infra/worker-sandbox.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessions', 'sessionController', 'sessionPersistence', 'sessionProjections', 'sessionQuery', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess', 'modelController']
export { Config }

interface RepositoryEntry {
  id: string
  name: string
  runtime?: Runtime
  error?: string
  dispose?: () => Promise<void>
}

export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  const configured = config.repositories.get()
  let applications: Applications | undefined
  const ids = new Set(['default'])
  for (const entry of configured) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(entry.id) || ids.has(entry.id)) throw new Error(`Invalid or duplicate repository id: ${entry.id}`)
    ids.add(entry.id)
  }
  const credentials = new CredentialStore(machine.stateDir, verifyWorkerIsolation)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const repositories: RepositoryEntry[] = [
    { id: 'default', name: 'Default' }, ...configured.map(({ id, name }) => ({ id, name: name || id })),
  ]
  const appHosts = new Set<SourceHost>()
  const watchers = new Set<{ mount: RepositoryMount; disposers: Map<SourceHost, SourceDisposer> }>()
  const publish = (runtime: SourceHost) => {
    for (const watcher of watchers) watcher.disposers.set(runtime, watcher.mount(runtime))
  }
  const unpublish = async (runtime: SourceHost) => {
    await Promise.all([...watchers].map(watcher => {
      const dispose = watcher.disposers.get(runtime)
      watcher.disposers.delete(runtime)
      return dispose?.()
    }))
  }
  const watchRepositories = (mount: RepositoryMount) => {
    const watcher = { mount, disposers: new Map<SourceHost, SourceDisposer>() }
    for (const entry of repositories) if (entry.runtime) watcher.disposers.set(entry.runtime, mount(entry.runtime))
    for (const host of appHosts) watcher.disposers.set(host, mount(host))
    watchers.add(watcher)
    return async () => { watchers.delete(watcher); await Promise.all([...watcher.disposers.values()].map(dispose => dispose())) }
  }
  const isMulti = () => repositories.length > 1
  const managedSession = (id: string): boolean => {
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const agent = ctx.agents.get(SessionId(id))
      if ((agent && Sessions.manages(agent)) || applications?.isManaged(id) || repositories.some(({ runtime }) => runtime && (runtime.masterId === id
        || !!runtime.store.tickets.get(ticketOfSession(id) ?? '') || !!runtime.reviews.session(id)))) return true
      id = agent?.session.header.parentSession ?? ''
    }
    return false
  }
  // Always use scoped environments so single-repo and multi-repo behave identically and adding a repo never restarts default.
  const restore = installScopedEnvironment(ctx.subprocess, managedSession, () => credentials.isolationRequired)
  const slots = new WorkerSlots(() => [...repositories.flatMap(entry => entry.runtime?.executor.activeTicketIds() ?? []), ...applications?.runningIds() ?? []],
    () => repositories[0]!.runtime?.store.settings().executor.maxWorkers ?? 0, () => isMulti() || applications?.hasApplications() ? 0 : 1)
  const globalLoad = () => ({ running: repositories.reduce((n, entry) => n + (entry.runtime?.executor.activeCount() ?? 0), 0) + (applications?.runningIds().length ?? 0),
    maxWorkers: repositories[0]!.runtime?.store.settings().executor.maxWorkers ?? 0 })
  const validateSettings = (id: string) => (settings: import('./policy.ts').Settings) => {
    const multi = isMulti()
    const peers = repositories.flatMap(entry => {
      if (entry.id === id || !entry.runtime || entry.runtime.health.runtime?.state === 'error') return []
      const saved = entry.runtime.store.settings(), feishu = saved.sources.feishu
      // Invalid wildcard configurations cannot start; do not let their admission error poison other repositories.
      if (multi && feishu?.enabled && feishu.config.otherChats === 'mentions') return []
      return [{ id: entry.id, settings: saved }]
    })
    assertRepositoryIsolation([...peers, { id, settings }], multi, credentials)
    applications?.validateRepository(id, settings)
  }
  const aggregateHealth = () => Object.fromEntries(repositories.slice(1).flatMap(entry => entry.error
    ? [[`repository:${entry.id}`, { state: 'error' as const, detail: entry.error }]]
    : Object.entries(entry.runtime?.health ?? {}).map(([key, value]) => [`repository:${entry.id}:${key}`, value])))

  const mountAdditionalRepository = (entry: RepositoryEntry): void => {
    const fiber = ctx.isolate('orchestrator').plugin({ name: `dsh-superagent-repository-${entry.id}`, inject, apply: child => {
      try {
        const repoRuntime = new Runtime(child, { ...machine, stateDir: join(machine.stateDir, 'repositories', entry.id), rootStateDir: machine.stateDir, repositoryId: entry.id }, restart,
          { http: false, credentials, repositories: () => repositories, slots, globalLoad, applications: () => applications, validateSettings: validateSettings(entry.id) })
        entry.runtime = repoRuntime
        entry.error = undefined
        child.effect(() => async () => {
          entry.runtime = undefined
          await unpublish(repoRuntime)
          await repoRuntime.stop()
        })
        publish(repoRuntime)
      } catch (error) { entry.error = String(error); ctx.logger.error('Repository %s failed: %s', entry.id, entry.error) }
    } })
    entry.dispose = () => fiber.dispose()
    void Promise.resolve(fiber).catch(error => { entry.error = String(error) })
  }

  let reconcileQueue: Promise<void> = Promise.resolve()
  const reconcileRepositories = () => {
    reconcileQueue = reconcileQueue.then(async () => {
      const nextList = config.repositories.get()
      const nextById = new Map<string, string>()
      for (const item of nextList) {
        if (!/^[a-z][a-z0-9-]{0,47}$/.test(item.id) || item.id === 'default' || nextById.has(item.id)) {
          ctx.logger.error('Ignoring invalid or duplicate repository id during dynamic reconcile: %s', item.id)
          return
        }
        nextById.set(item.id, item.name || item.id)
      }
      // Dispose removed repositories without touching surviving ones.
      for (let i = repositories.length - 1; i >= 1; i--) {
        const existing = repositories[i]!
        if (!nextById.has(existing.id)) {
          repositories.splice(i, 1)
          await existing.dispose?.().catch(error => { ctx.logger.error('Failed to unmount repository %s: %s', existing.id, String(error)) })
        }
      }
      // Update renamed repositories and mount newly added repositories dynamically.
      for (const [id, name] of nextById) {
        const existing = repositories.find(entry => entry.id === id)
        if (existing) {
          existing.name = name
        } else {
          const entry: RepositoryEntry = { id, name }
          repositories.push(entry)
          mountAdditionalRepository(entry)
        }
      }
      ctx.get('settings')?.describe()
    })
  }

  ctx.on('loader/volatile-update', paths => {
    if (!paths.some(path => path[0] === 'repositories')) return
    applications?.assertRepositoriesRetained(['default', ...config.repositories.get().map(repo => repo.id)])
    reconcileRepositories()
  })

  let runtime: Runtime
  try {
    runtime = new Runtime(ctx, { ...machine, rootStateDir: machine.stateDir }, restart,
      { credentials, repositories: () => repositories, watchRepositories, slots, globalLoad, aggregateHealth, applications: () => applications, validateSettings: validateSettings('default') })
  } catch (error) { restore(); throw error }
  repositories[0]!.runtime = runtime
  applications = new Applications({ context: ctx, primary: runtime, repositories: () => repositories, slots,
    mount: host => { appHosts.add(host); publish(host) }, unmount: async host => {
      appHosts.delete(host)
      await unpublish(host)
    } })
  ctx.effect(() => async () => {
    await applications?.close()
    const active = repositories.flatMap(entry => entry.runtime ? [entry.runtime] : [])
    for (const entry of repositories) entry.runtime = undefined
    try {
      const disposers = [...watchers].flatMap(watcher => [...watcher.disposers.values()])
      watchers.clear()
      await Promise.allSettled(disposers.map(dispose => dispose()))
      const results = await Promise.allSettled(active.map(runtime => runtime.stop()))
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, 'Some repositories could not stop')
    }
    finally { restore() }
  })
  for (const entry of repositories.slice(1)) mountAdditionalRepository(entry)
  void applications.start().catch(error => ctx.logger.error('Application startup failed: %s', String(error)))
  if (!isMulti()) await runtime.ready
  ctx.logger.info('dsh-superagent management is available; repositories initialize independently')
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
