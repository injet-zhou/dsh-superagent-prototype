/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { wecomDiscovery } from './onboarding.ts'
import { UserError, ticketStage, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import type { MemoryService } from './memory/service.ts'
import { MemoryBrowse, MemoryId, MemoryReview } from './memory/types.ts'
import { MemoryConflict } from './memory/store.ts'
import { ApplicationInvalid, ApplicationMissing } from './applications/service.ts'
import { taskUsage, ticketSessions } from './usage.ts'
import { CredentialIsolationError, CredentialKindSchema, type CredentialStore } from '../infra/credentials.ts'
import type { WecomPairingManager } from '../infra/wecom-pairing.ts'
import { resetWecomTransports } from '../infra/wecom.ts'
import { resolveWecomBot, type Probe } from '../deployment.ts'
import { checkSource, discoverSource, type PeerRepositorySnapshot } from './source-probe.ts'
import { recentFilteredTriggers, simulatePolicy } from './simulator.ts'
import { computeReadiness } from './readiness.ts'

export interface HttpHost {
  applications?: () => import('./applications/service.ts').Applications | undefined
  readonly credentials?: CredentialStore
  reloadSetup?(changedSources: readonly string[]): Promise<boolean>
  readonly wecomPairing?: WecomPairingManager
  probe?(): Probe
  readonly lifetime?: AbortSignal
  peers?(): PeerRepositorySnapshot[]
  allRepositories?(): PeerRepositorySnapshot[]
  readonly memory?: Pick<MemoryService, 'requestConsolidation' | 'rebuildProjection' | 'browse' | 'details' | 'review'>
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'saveBatch' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly repositoryHealth?: Record<string, Health>
  globalLoad?: (() => { running: number; maxWorkers: number }) | undefined
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  readonly discordProblem?: SetupProblem | undefined
  readonly wecomProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkWorkspace(path: string): Promise<import('../workspace.ts').WorkspaceCheck>
  checkSetup(): { restarting: boolean } | void
  requestPass(): void
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404 | 503, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number | undefined): boolean {
  if (port === undefined) return false
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof CredentialIsolationError) return [503, { error: error.message }]
  if (error instanceof ApplicationMissing) return [404, { error: error.message }]
  if (error instanceof ApplicationInvalid) return [400, { error: error.message }]
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict || error instanceof MemoryConflict) return [409, { error: error.message }]
  if (error instanceof Error && error.message === 'memory_unavailable') return [503, { error: 'Repository memory is not available until setup completes' }]
  return [500, { error: 'Internal server error' }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null, ...(runtime.discordProblem ? { discordProblem: runtime.discordProblem } : {}), ...(runtime.wecomProblem ? { wecomProblem: runtime.wecomProblem } : {}),
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, ...(resolved.discord ? { discord: { botId: resolved.discord.botId, name: resolved.discord.name } } : {}), ...(resolved.wecom ? { wecom: { botId: resolved.wecom.botId } } : {}), feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status`. */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    ...runtime.globalLoad ? { globalLoad: runtime.globalLoad() } : {},
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem, discordProblem: runtime.discordProblem, wecomProblem: runtime.wecomProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor', 'memory']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

type RepositoryHosts = () => readonly { id: string; name: string; host?: HttpHost; error?: string }[]

function routes(ctx: Context, runtime: HttpHost, catalog: () => ApiResponse<'GET repositories'>, repositories: RepositoryHosts): Routes {
  const { store } = runtime
  const reloadCredential = async (id: string) => {
    await Promise.all(repositories().map(async ({ host }) => {
      if (!host?.reloadSetup || host.lifetime?.aborted) return
      const changed = Object.entries(host.store.settings().sources)
        .filter(([kind, source]) => (kind === 'github' || source.enabled) && source.config.credentialId === id)
        .map(([kind]) => kind)
      if (!changed.length) return
      await host.ready
      await host.reloadSetup(changed)
    }))
  }
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  const memory = () => { if (!runtime.memory) throw new RouteError(503, 'Repository memory is unavailable'); return runtime.memory }
  const apps = () => { const value = runtime.applications?.(); if (!value) throw new RouteError(503, 'Applications are unavailable'); return value }
  return {
    'GET applications': () => apps().list(),
    'POST applications': async ({ body }) => { const request = SaveRequest.extend({ transfer: z.boolean().default(false) }).parse(await body()); return apps().save(request.value, request.revision, request.transfer) },
    'GET applications/:id': ({ params }) => apps().get(params.id),
    'PUT applications/:id': async ({ params, body }) => {
      const request = SaveRequest.extend({ transfer: z.boolean().default(false) }).parse(await body())
      if ((request.value as { id?: string })?.id !== params.id) throw new RouteError(400, 'Application ID cannot change')
      return apps().save(request.value, request.revision, request.transfer)
    },
    'GET applications/:id/tasks': ({ params }) => apps().listTasks(params.id),
    'GET applications/:id/tasks/:taskId': ({ params }) => apps().task(params.id, params.taskId),
    'GET applications/:id/tasks/:taskId/usage': ({ params }) => taskUsage(ctx, apps().taskSessions(params.id, params.taskId)),
    'POST applications/:id/tasks/:taskId/retry': ({ params }) => apps().retry(params.id, params.taskId),
    'POST applications/:id/tasks/:taskId/stop': ({ params }) => apps().stop(params.id, params.taskId),
    'GET memory': ({ query }) => memory().browse(MemoryBrowse.parse(query)),
    'GET memory/:id': ({ params }) => {
      const details = memory().details(MemoryId.parse(params.id))
      if (!details) throw new RouteError(404, 'Memory note not found')
      return details
    },
    'POST memory/:id/review': async ({ params, body }) => memory().review(MemoryId.parse(params.id), MemoryReview.parse(await body())),
    'POST memory/consolidate': () => runtime.memory?.requestConsolidation() ?? { queued: false },
    'POST memory/rebuild': () => runtime.memory?.rebuildProjection() ?? { rebuilt: false },
    'GET repositories': catalog,
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem ?? runtime.discordProblem ?? runtime.wecomProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources/:id/discovery': ({ params }) => {
      if (params.id !== 'wecom' || !runtime.sources.kind('wecom')) throw new RouteError(404, 'Source not found')
      return wecomDiscovery(store)
    },
    'POST setup/workspace/check': async ({ body }) => {
      const { path } = z.object({ path: z.string().trim().min(1).max(4096).refine(value => !value.includes('\0')) }).strict().parse(await body())
      if (!runtime.configured()) throw new RouteError(503, 'Configure the repository account first')
      return runtime.checkWorkspace(path)
    },
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'GET tickets/:id/usage': ({ params }) => taskUsage(ctx, ticketSessions(store, ticket(params.id))),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'GET credentials': async ({ query }) => {
      if (!runtime.credentials) throw new RouteError(503, 'Credential store unavailable')
      const kind = query.kind ? CredentialKindSchema.parse(query.kind) : undefined
      return runtime.credentials.list(kind)
    },
    'POST credentials': async ({ body }) => {
      if (!runtime.credentials) throw new RouteError(503, 'Credential store unavailable')
      const saved = await runtime.credentials.save(await body())
      // Shared consumers can otherwise keep an old login alive through a same-ID secret rotation.
      if (saved.kind === 'wecom') resetWecomTransports(runtime.credentials.secretFile(saved.id))
      await reloadCredential(saved.id)
      return saved
    },
    'DELETE credentials/:id': async ({ params }) => {
      if (!runtime.credentials) throw new RouteError(503, 'Credential store unavailable')
      const deleted = await runtime.credentials.remove(params.id)
      if (deleted) {
        resetWecomTransports(runtime.credentials.secretFile(params.id))
        await reloadCredential(params.id)
      }
      return { deleted }
    },
    'PUT settings/batch': async ({ body }) => {
      const request = z.object({ items: z.array(z.object({ block: SettingsBlockSchema, value: z.unknown(), revision: z.number().int().nonnegative() })).min(1) }).parse(await body())
      for (const item of request.items) {
        const known = !item.block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === item.block)
        if (!known) throw new RouteError(404, `Source not found: ${item.block}`)
      }
      return runtime.settings.saveBatch(request.items, 'panel')
    },
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'POST sources/:id/check': async ({ params, body }) => {
      if (!runtime.credentials || !runtime.probe) throw new RouteError(503, 'Source probe unavailable')
      const parsed = z.object({ config: z.unknown().optional() }).parse(await body().catch(() => ({})))
      const config = parsed.config ?? store.settings().sources[params.id]?.config ?? {}
      return checkSource({
        repositoryId: runtime.machine.repositoryId ?? 'default',
        machine: runtime.machine,
        credentials: runtime.credentials,
        lifetime: runtime.lifetime ?? new AbortController().signal,
        probe: runtime.probe,
        peers: () => runtime.peers?.() ?? [],
      }, params.id, config)
    },
    'POST sources/:id/discover': async ({ params, body }) => {
      if (!runtime.credentials || !runtime.probe) throw new RouteError(503, 'Source probe unavailable')
      const parsed = z.object({ config: z.unknown().optional() }).parse(await body().catch(() => ({})))
      const config = parsed.config ?? store.settings().sources[params.id]?.config ?? {}
      return discoverSource({
        repositoryId: runtime.machine.repositoryId ?? 'default',
        machine: runtime.machine,
        credentials: runtime.credentials,
        lifetime: runtime.lifetime ?? new AbortController().signal,
        probe: runtime.probe,
        peers: () => runtime.peers?.() ?? [],
      }, params.id, config)
    },
    'GET sources/wecom/pairing': () => {
      if (!runtime.wecomPairing) return null
      return runtime.wecomPairing.status(runtime.machine.repositoryId ?? 'default') ?? null
    },
    'POST sources/wecom/pairing/start': async ({ body }) => {
      if (!runtime.wecomPairing) throw new RouteError(503, 'WeCom pairing unavailable')
      const parsed = z.object({ config: z.unknown().optional(), ttlMs: z.number().int().positive().optional() }).parse(await body().catch(() => ({})))
      const config = parsed.config ?? store.settings().sources.wecom?.config ?? {}
      const bot = await resolveWecomBot(config, runtime.credentials)
      if (!bot) throw new RouteError(400, 'Configure a WeCom robot credential before starting pairing')
      const isClaimed = (chatId: string, chatType: 'single' | 'group') => {
        const repos = runtime.allRepositories?.() ?? [{ id: runtime.machine.repositoryId ?? 'default', settings: store.settings() }, ...(runtime.peers?.() ?? [])]
        if (repos.some(repo => {
          const wecom = repo.settings.sources.wecom
          if (!wecom?.enabled) return false
          if (chatType === 'single') return wecom.config.directMessages !== false
          if (wecom.config.otherChats === 'mentions') return true
          const chats = wecom.config.chats as { chatId?: string }[] | undefined
          return Array.isArray(chats) && chats.some(chat => chat?.chatId === chatId)
        })) return true
        const apps = runtime.applications?.()?.list() ?? []
        return apps.some(app => {
          const wecom = app.sources.wecom
          if (!wecom?.enabled) return false
          if (chatType === 'single') return wecom.config.directMessages !== false
          const chats = wecom.config.chats as { chatId?: string }[] | undefined
          return Array.isArray(chats) && chats.some(chat => chat?.chatId === chatId)
        })
      }
      return runtime.wecomPairing.start({
        repositoryId: runtime.machine.repositoryId ?? 'default',
        connectionOptions: { botId: bot.botId, secretFile: bot.secretFile, ...(bot.wsUrl ? { wsUrl: bot.wsUrl } : {}) },
        ttlMs: parsed.ttlMs,
        isClaimed,
      })
    },
    'POST sources/wecom/pairing/stop': () => {
      if (!runtime.wecomPairing) return { stopped: false }
      return { stopped: runtime.wecomPairing.stop(runtime.machine.repositoryId ?? 'default') }
    },
    'POST policy/simulate': async ({ body }) => simulatePolicy({ store, sources: runtime.sources, context: ctx, masterId: runtime.masterId }, await body()),
    'GET policy/recent-filtered': ({ query }) => recentFilteredTriggers(store, limit(15, 50).parse(query.limit)),
    'GET setup/readiness': () => computeReadiness({
      configured: runtime.configured(),
      repository: runtime.configured() ? runtime.deployment.repository : undefined,
      setupProblem: runtime.setupProblem,
      settings: store.settings(),
      health: runtime.repositoryHealth ?? runtime.health,
    }),
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => runtime.checkSetup() ?? { restarting: false },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost,
  repositories: RepositoryHosts = () => [{ id: 'default', name: 'Default', host: runtime }]): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const catalog = (): ApiResponse<'GET repositories'> => {
    let complete = true
    const entries: ApiResponse<'GET repositories'> = repositories().map(({ id, name, host, error }) => {
      try {
        if (!host) return { id, name, repository: '', configured: false, state: error ? 'error' : 'starting', ...error ? { error } : {} }
        const settings = host.store.settings(), tickets = host.store.tickets.open()
        const health = Object.fromEntries(Object.entries(host.repositoryHealth ?? host.health).filter(([key]) =>
          settings.sources.feishu?.enabled !== false || !['feishu', 'history', 'sync:feishu'].includes(key))
          .filter(([key]) => settings.sources.discord?.enabled !== false || !['discord', 'sync:discord'].includes(key))
          .filter(([key]) => settings.sources.wecom?.enabled !== false || !['wecom', 'sync:wecom'].includes(key)))
        const problems = [host.setupProblem, settings.sources.feishu?.enabled !== false ? host.feishuProblem : undefined,
          settings.sources.discord?.enabled !== false ? host.discordProblem : undefined,
          settings.sources.wecom?.enabled !== false ? host.wecomProblem : undefined].flatMap(problem => problem ? [problem] : [])
        const state = error || problems.length || Object.values(health).some(item => item.state === 'error' || item.code === 'setupPending') ? 'error'
          : health.runtime?.state === 'starting' ? 'starting' : settings.paused ? 'paused' : health.runtime?.state ?? 'starting'
        let queued = 0, attention = 0
        for (const ticket of tickets) {
          const stage = ticketStage(ticket)
          if (stage.stage === 'person') attention++
          if (stage.stage === 'working' && stage.action === 'queued') queued++
        }
        return { id, name, repository: host.configured() ? host.deployment.repository : '', configured: host.configured(), state, health,
          ...error ? { error } : {}, ...problems.length ? { problems } : {}, attention,
          load: { running: host.executor.activeCount(tickets), queued, maxWorkers: settings.executor.maxWorkers } }
      } catch (error) {
        complete = false
        return { id, name, repository: '', configured: false, state: 'error', error: error instanceof Error ? error.message : String(error) }
      }
    })
    const primary = entries.find(entry => entry.id === 'default')?.load
    const globalLoad = complete && primary ? { running: entries.reduce((sum, entry) => sum + (entry.load?.running ?? 0), 0)
      + (runtime.applications?.()?.runningIds().length ?? 0), maxWorkers: primary.maxWorkers } : undefined
    return entries.map(entry => ({ ...entry, ...globalLoad ? { globalLoad } : {} }))
  }
  const table = routes(ctx, runtime, catalog, repositories)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        const scoped = /^\/orchestrator\/repositories\/([^/]+)\/api\/(.*)$/.exec(url.pathname)
        const entry = scoped ? repositories().find(entry => entry.id === scoped[1]) : undefined
        if (scoped && !entry) throw new RouteError(404, 'Repository not found')
        if (!scoped && !url.pathname.startsWith('/orchestrator/api/')) throw new RouteError(404, 'Unknown operation')
        const path = scoped ? scoped[2]! : url.pathname.slice('/orchestrator/api/'.length)
        if (req.method === 'GET' && path === 'repositories') { json(res, 200, catalog()); return }
        if (entry && !entry.host) throw new RouteError(503, entry.error ?? 'Repository is still initializing')
        const selected = entry?.host ?? runtime
        if (req.method !== 'GET' && selected.repositoryHealth?.runtime?.state === 'starting') throw new RouteError(503, 'Repository setup is still running; retry after it finishes')
        const route = match(selected === runtime ? table : routes(ctx, selected, catalog, repositories), req.method ?? 'GET', path.split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
