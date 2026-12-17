/**
 * Write-only managed credential store under `<rootStateDir>/credentials/`.
 * Stores secret payloads in mode-0600 files separated from metadata (`index.json`) so secrets never enter SQLite,
 * settings history, HTTP responses, worker `env`, or worker `argv`.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { packagePath } from './paths.ts'

export type CredentialKind = 'github' | 'gitea' | 'gitlab' | 'discord' | 'wecom' | 'feishu'

export const CredentialIdSchema = z.string().regex(/^cred_[a-f0-9]{16}$/, 'Invalid managed credential ID')

export const CredentialKindSchema = z.enum(['github', 'gitea', 'gitlab', 'discord', 'wecom', 'feishu'])

/** Safe non-secret metadata persisted in `index.json` and returned over the management HTTP API. */
export interface CredentialMeta {
  id: string
  kind: CredentialKind
  label: string
  baseUrl?: string
  botId?: string
  wsUrl?: string
  proxyUrl?: string
  appId?: string
  brand?: 'feishu' | 'lark'
  createdAt: string
  updatedAt: string
}

const BaseInput = {
  id: CredentialIdSchema.optional(),
  label: z.string().trim().min(1).max(120),
}

function isSafeProxyUrl(value: string): boolean {
  if (!value) return true
  if (!z.url({ protocol: /^https?$/ }).safeParse(value).success) return false
  try {
    const parsed = new URL(value)
    return !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/** Write-only input schema accepted when creating or rotating a managed credential. */
export const CredentialSaveSchema = z.discriminatedUnion('kind', [
  z.object({ ...BaseInput, kind: z.literal('github'), token: z.string().trim().min(1).max(4096) }),
  z.object({ ...BaseInput, kind: z.literal('gitea'), baseUrl: z.string().trim().min(1), token: z.string().trim().min(1).max(4096) }),
  z.object({ ...BaseInput, kind: z.literal('gitlab'), baseUrl: z.string().trim().min(1), token: z.string().trim().min(1).max(4096) }),
  z.object({
    ...BaseInput,
    kind: z.literal('discord'),
    token: z.string().trim().min(1).max(4096).regex(/^[A-Za-z0-9_.-]+$/),
    proxyUrl: z.string().trim().refine(isSafeProxyUrl, 'Expected an http:// or https:// proxy URL without embedded credentials').optional(),
  }),
  z.object({
    ...BaseInput,
    kind: z.literal('wecom'),
    botId: z.string().trim().min(1).max(256),
    secret: z.string().trim().min(1).max(512),
    wsUrl: z.string().trim().refine(v => !v || /^wss:\/\/\S+$/.test(v), 'Expected a wss:// URL').optional(),
  }),
  z.object({
    ...BaseInput,
    kind: z.literal('feishu'),
    appId: z.string().trim().regex(/^cli_[A-Za-z0-9]+$/, 'Expected a Feishu app ID starting with cli_'),
    appSecret: z.string().trim().min(1).max(512),
    brand: z.enum(['feishu', 'lark']).default('feishu'),
  }),
])

export type CredentialSaveInput = z.infer<typeof CredentialSaveSchema>

export interface FeishuAppSecret {
  appId: string
  appSecret: string
  brand: 'feishu' | 'lark'
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const yamlQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`

/** Resolves the bundled helper script (`dsh-gitea` or `dsh-gitlab`) shipped with `dsh-superagent`. */
export function bundledRepoScript(provider: 'gitea' | 'gitlab'): string {
  return packagePath('scripts', provider === 'gitea' ? 'dsh-gitea' : 'dsh-gitlab')
}

async function atomicWrite(file: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, content, { mode })
  if (process.platform !== 'win32') await chmod(temp, mode).catch(() => {})
  await rename(temp, file)
}

const isEnoent = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT'

const isEexist = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'EEXIST'

/**
 * Global per-deployment managed credential store shared across repositories.
 * All secret material stays inside `<rootStateDir>/credentials/` in `0600` files and generated `0700` CLI wrappers.
 */
export class CredentialStore {
  readonly dir: string
  private isolated: boolean
  private legacyWorkerStarted = false
  private readonly indexPath: string
  private readonly indexLockPath: string
  private readonly binDir: string
  /** Serializes in-process index mutations so concurrent saves/removals never lose entries. */
  private writeQueue: Promise<unknown> = Promise.resolve()
  /** In-memory set of secret strings ever written or loaded by this store, used only for redacting diagnostics. */
  private readonly knownSecrets = new Set<string>()
  private loadedSecrets = false

  constructor(rootStateDir: string, private readonly verifyIsolation?: () => Promise<void>) {
    this.dir = join(rootStateDir, 'credentials')
    this.isolated = existsSync(this.dir)
    this.indexPath = join(this.dir, 'index.json')
    this.indexLockPath = join(this.dir, 'index.json.lock')
    this.binDir = join(this.dir, 'bin')
  }

  /** Once enabled this applies to all repositories, including those without a credential of their own. */
  get isolationRequired(): boolean { return this.isolated }

  workerStarted(): void {
    if (!this.isolated) this.legacyWorkerStarted = true
  }

  /** Lists all managed credentials as safe metadata (never returns secret values). */
  async list(kind?: CredentialKind): Promise<CredentialMeta[]> {
    const items = await this.readIndex()
    return kind ? items.filter(item => item.kind === kind) : items
  }

  /** Returns safe metadata for one managed credential, or undefined if not found. */
  async get(id: string): Promise<CredentialMeta | undefined> {
    if (!CredentialIdSchema.safeParse(id).success) return undefined
    const items = await this.readIndex()
    return items.find(item => item.id === id)
  }

  /** Synchronous metadata lookup used by synchronous repository-isolation validation. */
  getSync(id: string): CredentialMeta | undefined {
    if (!CredentialIdSchema.safeParse(id).success) return undefined
    try {
      const parsed = JSON.parse(readFileSync(this.indexPath, 'utf8')) as unknown
      if (!Array.isArray(parsed)) return undefined
      return (parsed as CredentialMeta[]).find(item => item.id === id)
    } catch (error) {
      if (isEnoent(error)) return undefined
      throw error
    }
  }

  /** Returns the absolute path to the private mode-0600 secret JSON file for a credential ID. */
  secretFile(id: string): string {
    const valid = CredentialIdSchema.parse(id)
    return join(this.dir, `${valid}.secret.json`)
  }

  /** Returns the absolute path to the generated mode-0700 CLI wrapper for a repository credential. */
  wrapperPath(id: string, kind: 'github' | 'gitea' | 'gitlab'): string {
    const valid = CredentialIdSchema.parse(id)
    return join(this.binDir, `${kind}-${valid}`)
  }

  /** Returns the private `GH_CONFIG_DIR` path for a managed GitHub credential. */
  ghConfigDir(id: string): string {
    const valid = CredentialIdSchema.parse(id)
    return join(this.dir, `gh-${valid}`)
  }

  /**
   * Creates or updates a managed credential, writing its secret payload to a mode-0600 file and generating any
   * required CLI wrapper scripts. Returns only non-secret `CredentialMeta`.
   */
  async save(raw: unknown): Promise<CredentialMeta> {
    const input = CredentialSaveSchema.parse(raw)
    await this.verifyIsolation?.().catch(() => {
      throw new CredentialIsolationError('Managed credentials require /usr/bin/bwrap and permission to create Linux user and network namespaces.')
    })
    // A previously launched shell may still have unrestricted background descendants.
    this.isolated = true
    if (this.legacyWorkerStarted) {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      throw new CredentialIsolationError('Restart the service before adding the first managed credential to a deployment that has run unsandboxed workers.')
    }
    return this.withWriteLock(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') await chmod(this.dir, 0o700).catch(() => {})

      const items = await this.readIndex()
      const now = new Date().toISOString()
      const existing = input.id ? items.find(item => item.id === input.id) : undefined
      if (input.id && existing && existing.kind !== input.kind) {
        throw new Error(`Credential ${input.id} is of kind ${existing.kind}, not ${input.kind}`)
      }
      const id = existing?.id ?? input.id ?? `cred_${randomBytes(8).toString('hex')}`
      const secretPath = this.secretFile(id)

      let meta: CredentialMeta
      if (input.kind === 'github') {
        this.trackSecret(input.token)
        await atomicWrite(secretPath, JSON.stringify({ token: input.token }) + '\n', 0o600)
        await this.writeGhConfig(id, input.token)
        await this.writeGhWrapper(id)
        meta = { id, kind: 'github', label: input.label, createdAt: existing?.createdAt ?? now, updatedAt: now }
      } else if (input.kind === 'gitea' || input.kind === 'gitlab') {
        this.trackSecret(input.token)
        const normalizedBase = input.baseUrl.replace(/\/$/, '')
        await atomicWrite(secretPath, JSON.stringify({ baseUrl: normalizedBase, token: input.token }) + '\n', 0o600)
        await this.writeSelfHostedWrapper(id, input.kind, secretPath)
        meta = { id, kind: input.kind, label: input.label, baseUrl: normalizedBase, createdAt: existing?.createdAt ?? now, updatedAt: now }
      } else if (input.kind === 'discord') {
        this.trackSecret(input.token)
        await atomicWrite(secretPath, JSON.stringify({ token: input.token }) + '\n', 0o600)
        meta = {
          id, kind: 'discord', label: input.label,
          ...(input.proxyUrl ? { proxyUrl: input.proxyUrl } : {}),
          createdAt: existing?.createdAt ?? now, updatedAt: now,
        }
      } else if (input.kind === 'wecom') {
        this.trackSecret(input.secret)
        await atomicWrite(secretPath, JSON.stringify({ botId: input.botId, secret: input.secret }) + '\n', 0o600)
        meta = {
          id, kind: 'wecom', label: input.label, botId: input.botId,
          ...(input.wsUrl ? { wsUrl: input.wsUrl } : {}),
          createdAt: existing?.createdAt ?? now, updatedAt: now,
        }
      } else {
        this.trackSecret(input.appSecret)
        await atomicWrite(secretPath, JSON.stringify({ appId: input.appId, appSecret: input.appSecret, brand: input.brand }) + '\n', 0o600)
        meta = {
          id, kind: 'feishu', label: input.label, appId: input.appId, brand: input.brand,
          createdAt: existing?.createdAt ?? now, updatedAt: now,
        }
      }

      const next = existing ? items.map(item => item.id === id ? meta : item) : [...items, meta]
      await atomicWrite(this.indexPath, JSON.stringify(next, null, 2) + '\n', 0o600)
      return meta
    })
  }

  /** Deletes a managed credential and all of its secret files and generated wrappers. */
  async remove(id: string): Promise<boolean> {
    if (!CredentialIdSchema.safeParse(id).success) return false
    return this.withWriteLock(async () => {
      const items = await this.readIndex()
      const target = items.find(item => item.id === id)
      if (!target) return false
      const next = items.filter(item => item.id !== id)
      await atomicWrite(this.indexPath, JSON.stringify(next, null, 2) + '\n', 0o600)
      await unlink(this.secretFile(id)).catch(() => {})
      if (target.kind === 'github') {
        await rm(this.ghConfigDir(id), { recursive: true, force: true }).catch(() => {})
        await unlink(this.wrapperPath(id, 'github')).catch(() => {})
      } else if (target.kind === 'gitea' || target.kind === 'gitlab') {
        await unlink(this.wrapperPath(id, target.kind)).catch(() => {})
      }
      return true
    })
  }

  /** Resolves a managed GitHub/Gitea/GitLab credential into an executable CLI wrapper path. */
  async resolveRepositoryCli(id: string, provider: 'github' | 'gitea' | 'gitlab'): Promise<{ cli: string; baseUrl?: string }> {
    const meta = await this.get(id)
    if (!meta || meta.kind !== provider) throw new Error(`Managed ${provider} credential not found: ${id}`)
    const wrapper = this.wrapperPath(id, provider)
    try {
      const info = await stat(wrapper)
      if (!info.isFile()) throw new Error('missing')
    } catch {
      const secretPath = this.secretFile(id)
      if (provider === 'github') {
        const raw = JSON.parse(await readFile(secretPath, 'utf8')) as { token?: string }
        if (!raw.token) throw new Error('Managed GitHub credential is missing its token')
        this.trackSecret(raw.token)
        await this.writeGhConfig(id, raw.token)
        await this.writeGhWrapper(id)
      } else {
        await this.writeSelfHostedWrapper(id, provider, secretPath)
      }
    }
    return { cli: wrapper, ...(meta.baseUrl ? { baseUrl: meta.baseUrl } : {}) }
  }

  /** Resolves a managed Discord or WeCom credential to its mode-0600 secret file path. */
  async resolveSecretFile(id: string, expectedKind: 'discord' | 'wecom'): Promise<{ file: string; meta: CredentialMeta }> {
    const meta = await this.get(id)
    if (!meta || meta.kind !== expectedKind) throw new Error(`Managed ${expectedKind} credential not found: ${id}`)
    const file = this.secretFile(id)
    const info = await stat(file).catch(() => undefined)
    if (!info?.isFile()) throw new Error(`Managed ${expectedKind} credential file is missing`)
    return { file, meta }
  }

  /** Reads a managed Feishu app credential internally for server-side check/discover API calls. */
  async readFeishuSecret(id: string): Promise<FeishuAppSecret> {
    const meta = await this.get(id)
    if (!meta || meta.kind !== 'feishu') throw new Error(`Managed feishu credential not found: ${id}`)
    const raw = JSON.parse(await readFile(this.secretFile(id), 'utf8')) as Partial<FeishuAppSecret>
    if (!raw.appId || !raw.appSecret) throw new Error('Managed Feishu credential is incomplete')
    this.trackSecret(raw.appSecret)
    return { appId: raw.appId, appSecret: raw.appSecret, brand: raw.brand === 'lark' ? 'lark' : 'feishu' }
  }

  /** Scrubs all known managed secret strings from a diagnostic or error message. */
  async redact(text: string): Promise<string> {
    if (!text) return text
    if (!this.loadedSecrets) await this.preloadSecrets()
    let safe = text
    for (const secret of this.knownSecrets) {
      if (secret.length >= 6 && safe.includes(secret)) safe = safe.split(secret).join('[REDACTED]')
    }
    return safe
  }

  /** Synchronous best-effort redaction using already-tracked secrets. */
  redactSync(text: string): string {
    if (!text) return text
    let safe = text
    for (const secret of this.knownSecrets) {
      if (secret.length >= 6 && safe.includes(secret)) safe = safe.split(secret).join('[REDACTED]')
    }
    return safe
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      const release = await this.acquireFileLock()
      try { return await fn() }
      finally { await release() }
    })
    this.writeQueue = run.catch(() => {})
    return run
  }

  private async acquireFileLock(): Promise<() => Promise<void>> {
    const deadline = Date.now() + 5_000
    while (true) {
      try {
        const handle = await open(this.indexLockPath, 'wx', 0o600)
        await handle.writeFile(`${process.pid}\n`)
        await handle.close()
        return async () => { await unlink(this.indexLockPath).catch(() => {}) }
      } catch (error) {
        if (!isEexist(error)) throw error
        const info = await stat(this.indexLockPath).catch(() => undefined)
        if (info && Date.now() - info.mtimeMs > 30_000) {
          await unlink(this.indexLockPath).catch(() => {})
          continue
        }
        if (Date.now() >= deadline) throw new Error('Timed out waiting for credential store lock')
        await new Promise(resolve => setTimeout(resolve, 15))
      }
    }
  }

  private trackSecret(secret: string): void {
    if (secret && secret.length >= 6) this.knownSecrets.add(secret)
  }

  private async preloadSecrets(): Promise<void> {
    this.loadedSecrets = true
    const items = await this.readIndex()
    for (const item of items) {
      try {
        const raw = JSON.parse(await readFile(this.secretFile(item.id), 'utf8')) as Record<string, unknown>
        for (const key of ['token', 'secret', 'appSecret']) {
          if (typeof raw[key] === 'string') this.trackSecret(raw[key])
        }
      } catch { /* Ignore unreadable or deleted secret files. */ }
    }
  }

  private async writeGhConfig(id: string, token: string): Promise<void> {
    const dir = this.ghConfigDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') await chmod(dir, 0o700).catch(() => {})
    const hosts = [
      'github.com:',
      `  oauth_token: ${yamlQuote(token)}`,
      '  git_protocol: https',
      '',
    ].join('\n')
    await atomicWrite(join(dir, 'hosts.yml'), hosts, 0o600)
  }

  private async writeGhWrapper(id: string): Promise<void> {
    const dir = this.ghConfigDir(id)
    const script = [
      '#!/bin/sh',
      '# Managed by dsh-superagent CredentialStore; do not edit.',
      `GH_CONFIG_DIR=${shellQuote(dir)}`,
      'export GH_CONFIG_DIR',
      'unset GH_TOKEN GITHUB_TOKEN',
      'exec gh "$@"',
      '',
    ].join('\n')
    await atomicWrite(this.wrapperPath(id, 'github'), script, 0o700)
  }

  private async writeSelfHostedWrapper(id: string, provider: 'gitea' | 'gitlab', secretPath: string): Promise<void> {
    const envVar = provider === 'gitea' ? 'DSH_GITEA_CONFIG' : 'DSH_GITLAB_CONFIG'
    const scriptPath = bundledRepoScript(provider)
    const script = [
      '#!/bin/sh',
      '# Managed by dsh-superagent CredentialStore; do not edit.',
      `${envVar}=${shellQuote(secretPath)}`,
      `export ${envVar}`,
      `exec python3 ${shellQuote(scriptPath)} "$@"`,
      '',
    ].join('\n')
    await atomicWrite(this.wrapperPath(id, provider), script, 0o700)
  }

  private async readIndex(): Promise<CredentialMeta[]> {
    try {
      const text = await readFile(this.indexPath, 'utf8')
      const parsed = JSON.parse(text) as unknown
      if (!Array.isArray(parsed)) throw new Error('Credential index is corrupted: expected a JSON array')
      return parsed as CredentialMeta[]
    } catch (error) {
      if (isEnoent(error)) return []
      throw error
    }
  }
}

/** An operator action needed before credentials can safely be accepted. */
export class CredentialIsolationError extends Error {}
