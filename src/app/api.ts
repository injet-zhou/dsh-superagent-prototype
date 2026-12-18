/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { MemoryBrowse, MemoryDetails, MemoryHealth, MemoryPage, MemoryReview } from './memory/types.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET applications': { response: import('./applications/types.ts').Application[] }
  'POST applications': { body: { value: import('./applications/types.ts').ApplicationConfig; revision: number; transfer?: boolean }; response: import('./applications/types.ts').Application }
  'GET applications/:id': { response: import('./applications/types.ts').Application }
  'PUT applications/:id': { body: { value: import('./applications/types.ts').ApplicationConfig; revision: number; transfer?: boolean }; response: import('./applications/types.ts').Application }
  'GET applications/:id/tasks': { response: import('./applications/types.ts').ApplicationTask[] }
  'GET applications/:id/tasks/:taskId': { response: import('./applications/types.ts').ApplicationTask }
  'GET applications/:id/tasks/:taskId/usage': { response: import('./usage.ts').TaskUsage }
  'POST applications/:id/tasks/:taskId/retry': { response: import('./applications/types.ts').ApplicationTask }
  'POST applications/:id/tasks/:taskId/stop': { response: import('./applications/types.ts').ApplicationTask }
  'GET memory': { query?: MemoryBrowse; response: MemoryPage & { health: MemoryHealth } }
  'GET memory/:id': { response: MemoryDetails }
  'POST memory/:id/review': { body: MemoryReview; response: MemoryDetails }
  'POST memory/consolidate': { response: { queued: boolean } }
  'POST memory/rebuild': { response: { rebuilt: boolean } }
  'GET repositories': { response: { id: string; name: string; repository: string; configured: boolean;
    state?: 'starting' | 'ready' | 'paused' | 'error'; health?: Record<string, import('../sources/host.ts').Health>; error?: string;
    load?: { running: number; queued: number; maxWorkers: number }; attention?: number;
    problems?: import('../setup.ts').SetupProblem[];
    globalLoad?: { running: number; maxWorkers: number } }[] }
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources/:id/discovery': { response: { id: string; at: string; preview: string; userId: string; chatId: string; filtered: boolean }[] }
  'POST setup/workspace/check': { body: { path: string }; response: import('../workspace.ts').WorkspaceCheck }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'GET tickets/:id/usage': { response: import('./usage.ts').TaskUsage }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'GET credentials': { query?: { kind?: import('../infra/credentials.ts').CredentialKind }; response: import('../infra/credentials.ts').CredentialMeta[] }
  'POST credentials': { body: import('../infra/credentials.ts').CredentialSaveInput; response: import('../infra/credentials.ts').CredentialMeta }
  'DELETE credentials/:id': { response: { deleted: boolean } }
  'PUT settings/batch': { body: { items: { block: string; value: unknown; revision: number }[] }; response: { saved: boolean; revisions: Record<string, number>; policy_changed: boolean; restarting: boolean; reloaded: boolean; reload_error?: string } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean; reloaded?: boolean; reload_error?: string } }
  'POST sources/:id/check': { body: { config?: unknown }; response: import('../sources/kind.ts').SourceCheckResult }
  'POST sources/:id/discover': { body: { config?: unknown }; response: import('../sources/kind.ts').SourceDiscoverResult }
  'GET sources/wecom/pairing': { response: import('../infra/wecom-pairing.ts').WecomPairingSnapshot | null }
  'POST sources/wecom/pairing/start': { body: { config?: unknown; ttlMs?: number }; response: import('../infra/wecom-pairing.ts').WecomPairingSnapshot }
  'POST sources/wecom/pairing/stop': { response: { stopped: boolean } }
  'POST policy/simulate': { body: import('./simulator.ts').SimulateInput; response: import('./simulator.ts').SimulationResult }
  'GET policy/recent-filtered': { query?: { limit?: number }; response: import('./simulator.ts').RecentFilteredTrigger[] }
  'GET setup/readiness': { response: import('./readiness.ts').ReadinessChecklist }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: boolean } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
