/**
 * Pre-save live `check` and `discover` probes across all supported Source kinds (GitHub/Gitea/GitLab, Discord, Feishu, WeCom).
 * Supports both managed credentials (`credentialId`) and legacy out-of-band CLI/file paths, annotates multi-repository
 * isolation conflicts on discovered resources, and scrubs all managed secrets from diagnostic outputs.
 */
import { z } from 'zod'
import {
  DiscordBotSchema, FeishuBotSchema, GithubAccountsSchema, WecomBotSchema,
  executable, repositoryBaseUrl, resolveDeployment, resolveDiscordBot, resolveFeishuBot, resolveWecomBot,
  type Machine, type Probe,
} from '../deployment.ts'
import type { CredentialStore } from '../infra/credentials.ts'
import { DiscordApi, DiscordChannel, DiscordGuild } from '../infra/discord.ts'
import { workerBin } from '../infra/environment.ts'
import { wecomTransport } from '../infra/wecom.ts'
import type { Settings } from '../policy.ts'
import type { DiscoveredResource, SourceCheckResult, SourceDiscoverResult } from '../sources/kind.ts'

export interface PeerRepositorySnapshot {
  id: string
  settings: Settings
}

export interface SourceProbeHost {
  readonly repositoryId: string
  readonly machine: Machine
  readonly credentials: CredentialStore
  readonly lifetime: AbortSignal
  probe(): Probe
  peers(): PeerRepositorySnapshot[]
}

const msg = (error: unknown, credentials: CredentialStore): string =>
  credentials.redactSync(error instanceof Error ? error.message : String(error))

function peerRepoConflict(peers: PeerRepositorySnapshot[], provider: string, baseUrl: string, repo: string): string | undefined {
  const normBase = (provider === 'github' ? 'https://github.com' : baseUrl).replace(/\/$/, '').toLowerCase()
  const normRepo = repo.toLowerCase()
  for (const peer of peers) {
    const gh = GithubAccountsSchema.safeParse(peer.settings.sources.github?.config ?? {})
    if (!gh.success || !gh.data.repository) continue
    const peerBase = (gh.data.provider === 'github' ? 'https://github.com' : gh.data.baseUrl).replace(/\/$/, '').toLowerCase()
    if (gh.data.provider === provider && peerBase === normBase && gh.data.repository.toLowerCase() === normRepo) {
      return peer.id
    }
  }
  return undefined
}

function peerChatConflict(peers: PeerRepositorySnapshot[], sourceId: 'discord' | 'feishu' | 'wecom', idField: string, value: string): string | undefined {
  for (const peer of peers) {
    const src = peer.settings.sources[sourceId]
    if (!src?.enabled) continue
    const list = (sourceId === 'discord' ? src.config.channels : src.config.chats) as Record<string, unknown>[] | undefined
    if (Array.isArray(list) && list.some(item => item?.[idField] === value)) return peer.id
  }
  return undefined
}

async function resolveGithubCliForDraft(host: SourceProbeHost, config: unknown): Promise<{
  accounts: z.infer<typeof GithubAccountsSchema>
  cli: string
  baseUrl?: string
}> {
  const accounts = GithubAccountsSchema.parse(config ?? {})
  let cliName = accounts.cli
  let rawBaseUrl = accounts.baseUrl
  if (accounts.credentialId) {
    const managed = await host.credentials.resolveRepositoryCli(accounts.credentialId, accounts.provider)
    cliName = managed.cli
    if (!rawBaseUrl && managed.baseUrl) rawBaseUrl = managed.baseUrl
  }
  const baseUrl = accounts.provider === 'github' ? undefined : repositoryBaseUrl(rawBaseUrl)
  if (!cliName) throw new Error('Select a managed credential or configure a CLI executable first')
  const cli = executable(cliName, process.env.PATH ?? '', workerBin(host.machine.stateDir))
  return { accounts, cli, baseUrl }
}

/** Runs a live pre-save check for `sourceId` against draft or saved config without mutating settings. */
export async function checkSource(host: SourceProbeHost, sourceId: string, rawConfig: unknown, signal?: AbortSignal): Promise<SourceCheckResult> {
  const combinedSignal = signal ? AbortSignal.any([host.lifetime, signal]) : host.lifetime
  const checks: SourceCheckResult['checks'] = []
  try {
    if (sourceId === 'github') {
      const accounts = GithubAccountsSchema.parse(rawConfig ?? {})
      const probe = host.probe()
      if (accounts.repository) {
        const dep = await resolveDeployment(host.machine, accounts, probe, undefined, host.credentials)
        const conflict = peerRepoConflict(host.peers(), dep.github.provider ?? 'github', dep.github.baseUrl ?? '', dep.repository)
        checks.push({ id: 'auth', ok: true, label: 'Account verified', detail: dep.github.login })
        checks.push({ id: 'push', ok: true, label: 'Repository push access', detail: dep.repository })
        if (conflict) {
          checks.push({ id: 'isolation', ok: false, label: 'Repository isolation', detail: `Already bound to repository "${conflict}"` })
          return { ok: false, identity: dep.github.login, summary: `Repository ${dep.repository} is already used by ${conflict}`, checks }
        }
        return { ok: true, identity: dep.github.login, summary: `Connected as ${dep.github.login} with push access to ${dep.repository}`, checks }
      }
      // Account-only pre-save check (before a repository has been picked in the wizard).
      const { cli, baseUrl } = await resolveGithubCliForDraft(host, accounts)
      if (baseUrl) {
        const text = await probe([cli, 'api', 'user'])
        const parsed = JSON.parse(text) as { login?: string; username?: string }
        const login = parsed.login ?? parsed.username ?? ''
        if (!login) throw new Error('Could not read account login from repository host')
        checks.push({ id: 'auth', ok: true, label: 'Account verified', detail: `${login} (${baseUrl})` })
        return { ok: true, identity: login, summary: `Connected as ${login}`, checks }
      }
      const text = await probe([cli, 'api', 'user'])
      const parsed = JSON.parse(text) as { login?: string }
      if (!parsed.login) throw new Error('Could not read GitHub login')
      checks.push({ id: 'auth', ok: true, label: 'GitHub account verified', detail: parsed.login })
      return { ok: true, identity: parsed.login, summary: `Connected to GitHub as ${parsed.login}`, checks }
    }

    if (sourceId === 'discord') {
      const bot = await resolveDiscordBot(rawConfig, combinedSignal, host.credentials)
      if (!bot) return { ok: false, summary: 'No Discord bot credential configured', checks: [{ id: 'auth', ok: false, label: 'Bot credential missing' }] }
      checks.push({ id: 'auth', ok: true, label: 'Discord bot verified', detail: `${bot.name} (${bot.botId})` })
      if (bot.proxyUrl) checks.push({ id: 'proxy', ok: true, label: 'Proxy reachable', detail: bot.proxyUrl })
      return { ok: true, identity: bot.name, summary: `Connected as Discord bot ${bot.name}`, checks }
    }

    if (sourceId === 'wecom') {
      const bot = await resolveWecomBot(rawConfig, host.credentials)
      if (!bot) return { ok: false, summary: 'No WeCom robot credential configured', checks: [{ id: 'auth', ok: false, label: 'WeCom credential missing' }] }
      checks.push({ id: 'secret', ok: true, label: 'Robot credentials valid', detail: bot.botId })
      const transport = wecomTransport({ botId: bot.botId, secretFile: bot.secretFile, ...(bot.wsUrl ? { wsUrl: bot.wsUrl } : {}), connectTimeoutMs: 10_000 })
      try {
        await transport.connect()
        checks.push({ id: 'ws', ok: true, label: 'WebSocket authenticated', detail: bot.wsUrl || 'wss://openws.work.weixin.qq.com' })
        return { ok: true, identity: bot.botId, summary: `WeCom robot ${bot.botId} authenticated`, checks }
      } catch (error) {
        const detail = msg(error, host.credentials)
        checks.push({ id: 'ws', ok: false, label: 'WebSocket authentication failed', detail })
        return { ok: false, identity: bot.botId, summary: detail, checks }
      }
    }

    if (sourceId === 'feishu') {
      const parsed = FeishuBotSchema.parse(rawConfig ?? {})
      if (parsed.credentialId) {
        const secret = await host.credentials.readFeishuSecret(parsed.credentialId)
        const base = secret.brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
        const tokenRes = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ app_id: secret.appId, app_secret: secret.appSecret }),
          signal: combinedSignal,
        })
        const tokenJson = await tokenRes.json() as { code?: number; msg?: string; tenant_access_token?: string }
        if (!tokenRes.ok || tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
          throw new Error(`Feishu auth failed: ${tokenJson.msg ?? `HTTP ${tokenRes.status}`}`)
        }
        const botRes = await fetch(`${base}/open-apis/bot/v3/info`, {
          headers: { Authorization: `Bearer ${tokenJson.tenant_access_token}` },
          signal: combinedSignal,
        })
        const botJson = await botRes.json() as { code?: number; bot?: { open_id?: string; app_name?: string } }
        if (!botRes.ok || botJson.code !== 0 || !botJson.bot?.open_id) {
          throw new Error('Could not read Feishu bot info; verify bot capability is enabled')
        }
        const identity = botJson.bot.app_name || botJson.bot.open_id
        checks.push({ id: 'auth', ok: true, label: 'Feishu app credential verified', detail: `${identity} (${secret.appId})` })
        if (!parsed.cli) {
          const detail = 'Feishu runtime requires a bot-mode lark-cli executable configured in Advanced settings'
          checks.push({ id: 'cli', ok: false, label: 'Feishu lark-cli missing', detail })
          return { ok: false, identity, summary: detail, checks }
        }
        const bot = await resolveFeishuBot(host.machine, rawConfig, host.probe(), undefined, host.credentials)
        checks.push({ id: 'cli', ok: true, label: 'Feishu lark-cli matched', detail: `${bot?.cli} (${bot?.appId})` })
        return { ok: true, identity, summary: `Connected as Feishu bot ${identity}`, checks }
      }
      const bot = await resolveFeishuBot(host.machine, rawConfig, host.probe(), undefined, host.credentials)
      if (!bot) return { ok: false, summary: 'No Feishu credential or lark-cli configured', checks: [{ id: 'auth', ok: false, label: 'Feishu not configured' }] }
      checks.push({ id: 'auth', ok: true, label: 'Feishu bot verified', detail: `${bot.name || bot.appId} (${bot.botId})` })
      return { ok: true, identity: bot.name || bot.botId, summary: `Connected as Feishu bot ${bot.name || bot.botId}`, checks }
    }

    return { ok: false, summary: `Unsupported source kind: ${sourceId}`, checks: [] }
  } catch (error) {
    const detail = msg(error, host.credentials)
    return { ok: false, summary: detail, checks: [...checks, { id: 'error', ok: false, label: 'Verification failed', detail }] }
  }
}

/** Discovers pushable repositories, Discord channels, or Feishu chats for `sourceId` with multi-repo conflict annotations. */
export async function discoverSource(host: SourceProbeHost, sourceId: string, rawConfig: unknown, signal?: AbortSignal): Promise<SourceDiscoverResult> {
  const combinedSignal = signal ? AbortSignal.any([host.lifetime, signal]) : host.lifetime
  const peers = host.peers()
  try {
    if (sourceId === 'github') {
      const { accounts, cli, baseUrl } = await resolveGithubCliForDraft(host, rawConfig)
      const probe = host.probe()
      const items: DiscoveredResource[] = []
      if (accounts.provider === 'github') {
        const raw = await probe([cli, 'api', 'user/repos?per_page=100&sort=updated'])
        const repos = z.array(z.object({
          full_name: z.string(),
          archived: z.boolean().optional(),
          permissions: z.object({ push: z.boolean().optional() }).optional(),
        })).parse(JSON.parse(raw))
        for (const repo of repos) {
          if (repo.archived || repo.permissions?.push !== true) continue
          const conflict = peerRepoConflict(peers, 'github', '', repo.full_name)
          items.push({
            id: repo.full_name, name: repo.full_name, kind: 'repository', pushable: true,
            ...(conflict ? { conflictRepoId: conflict, conflictReason: `Bound to ${conflict}` } : {}),
          })
        }
      } else if (accounts.provider === 'gitea') {
        const raw = await probe([cli, 'api', 'user/repos'])
        const repos = z.array(z.object({
          full_name: z.string(),
          archived: z.boolean().optional(),
          permissions: z.object({ push: z.boolean().optional() }).optional(),
        })).parse(JSON.parse(raw))
        for (const repo of repos) {
          if (repo.archived || repo.permissions?.push !== true) continue
          const conflict = peerRepoConflict(peers, 'gitea', baseUrl ?? '', repo.full_name)
          items.push({
            id: repo.full_name, name: repo.full_name, kind: 'repository', pushable: true,
            ...(conflict ? { conflictRepoId: conflict, conflictReason: `Bound to ${conflict}` } : {}),
          })
        }
      } else {
        const raw = await probe([cli, 'api', 'projects?membership=true&min_access_level=30&per_page=100'])
        const projects = z.array(z.object({
          path_with_namespace: z.string(),
          archived: z.boolean().optional(),
        })).parse(JSON.parse(raw))
        for (const project of projects) {
          if (project.archived) continue
          const conflict = peerRepoConflict(peers, 'gitlab', baseUrl ?? '', project.path_with_namespace)
          items.push({
            id: project.path_with_namespace, name: project.path_with_namespace, kind: 'repository', pushable: true,
            ...(conflict ? { conflictRepoId: conflict, conflictReason: `Bound to ${conflict}` } : {}),
          })
        }
      }
      return { ok: true, items }
    }

    if (sourceId === 'discord') {
      const parsed = DiscordBotSchema.parse(rawConfig ?? {})
      let tokenFile = parsed.tokenFile
      let proxyUrl = parsed.proxyUrl
      if (parsed.credentialId) {
        const resolved = await host.credentials.resolveSecretFile(parsed.credentialId, 'discord')
        tokenFile = resolved.file
        if (!proxyUrl && resolved.meta.proxyUrl) proxyUrl = resolved.meta.proxyUrl
      }
      if (!tokenFile) return { ok: false, items: [], detail: 'Configure a Discord bot credential first' }
      const api = new DiscordApi(tokenFile)
      try {
        const guilds = await api.request(z.array(DiscordGuild), 'users/@me/guilds?limit=50', combinedSignal, undefined, { proxyUrl })
        const items: DiscoveredResource[] = []
        for (const guild of guilds.slice(0, 10)) {
          const channels = await api.request(z.array(DiscordChannel), `guilds/${guild.id}/channels`, combinedSignal, undefined, { proxyUrl }).catch(() => [])
          for (const ch of channels) {
            if (![0, 5, 15].includes(ch.type)) continue
            const conflict = peerChatConflict(peers, 'discord', 'channelId', ch.id)
            items.push({
              id: ch.id, name: ch.name ? `#${ch.name}` : ch.id, group: guild.name, kind: 'channel',
              ...(conflict ? { conflictRepoId: conflict, conflictReason: `Bound to ${conflict}` } : {}),
            })
          }
        }
        return { ok: true, items }
      } finally {
        await api.destroy()
      }
    }

    if (sourceId === 'feishu') {
      const parsed = FeishuBotSchema.parse(rawConfig ?? {})
      const items: DiscoveredResource[] = []
      if (parsed.credentialId) {
        const secret = await host.credentials.readFeishuSecret(parsed.credentialId)
        const base = secret.brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
        const tokenRes = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ app_id: secret.appId, app_secret: secret.appSecret }),
          signal: combinedSignal,
        })
        const tokenJson = await tokenRes.json() as { code?: number; tenant_access_token?: string }
        if (!tokenRes.ok || tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
          throw new Error('Could not authenticate Feishu app credential')
        }
        const res = await fetch(`${base}/open-apis/im/v1/chats?page_size=100`, {
          headers: { Authorization: `Bearer ${tokenJson.tenant_access_token}` },
          signal: combinedSignal,
        })
        const json = await res.json() as { code?: number; data?: { items?: { chat_id: string; name?: string }[] } }
        for (const chat of json.data?.items ?? []) {
          const conflict = peerChatConflict(peers, 'feishu', 'chatId', chat.chat_id)
          items.push({
            id: chat.chat_id, name: chat.name || chat.chat_id, kind: 'chat',
            ...(conflict ? { conflictRepoId: conflict, conflictReason: `Bound to ${conflict}` } : {}),
          })
        }
        return { ok: true, items }
      }
      if (parsed.cli) {
        const cli = executable(parsed.cli, process.env.PATH ?? '', workerBin(host.machine.stateDir))
        const raw = await host.probe()(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, 'api', 'GET', '/open-apis/im/v1/chats?page_size=100', '--as', 'bot', '--format', 'json'])
        const parsedJson = JSON.parse(raw) as { items?: { chat_id: string; name?: string }[] }
        for (const chat of parsedJson.items ?? []) {
          const conflict = peerChatConflict(peers, 'feishu', 'chatId', chat.chat_id)
          items.push({
            id: chat.chat_id, name: chat.name || chat.chat_id, kind: 'chat',
            ...(conflict ? { conflictRepoId: conflict, conflictReason: `Bound to ${conflict}` } : {}),
          })
        }
        return { ok: true, items }
      }
      return { ok: false, items: [], detail: 'Configure a Feishu credential or lark-cli first' }
    }

    if (sourceId === 'wecom') {
      const config = WecomBotSchema.parse(rawConfig ?? {})
      const boundChats = Array.isArray((rawConfig as Record<string, unknown> | undefined)?.chats)
        ? ((rawConfig as Record<string, unknown>).chats as { chatId?: string; name?: string }[])
        : []
      const items: DiscoveredResource[] = boundChats
        .filter((chat): chat is { chatId: string; name?: string } => typeof chat?.chatId === 'string' && chat.chatId.length > 0)
        .map(chat => ({ id: chat.chatId, name: chat.name || chat.chatId, kind: 'chat' }))
      return {
        ok: Boolean(config.credentialId || config.secretFile),
        items,
        pairingSupported: true,
        detail: 'WeCom does not provide a group list API; use live pairing (permit_join) to capture a chat and sender.',
      }
    }

    return { ok: false, items: [], detail: `Unsupported source kind: ${sourceId}` }
  } catch (error) {
    return { ok: false, items: [], detail: msg(error, host.credentials) }
  }
}
