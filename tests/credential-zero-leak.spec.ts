/** Secret zero-leakage automated test across CredentialStore, SQLite, settings history, diagnostics, and worker env/argv. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CredentialStore } from '../src/infra/credentials.ts'
import { agentVariables } from '../src/infra/environment.ts'
import { Store } from '../src/app/store.ts'
import { assertRepositoryIsolation } from '../src/app/repository-isolation.ts'
import { SettingsSchema } from '../src/policy.ts'
import { managedMirrorCommand } from '../src/workspace.ts'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cred-leak-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Managed CredentialStore zero-leakage guarantees', () => {
  it('never leaks secrets into metadata, index.json, SQLite, redacted errors, or worker env/argv', async () => {
    const dir = makeDir()
    const creds = new CredentialStore(dir)

    const secrets = [
      'ghp_SUPER_SECRET_GITHUB_TOKEN_987654321',
      'gitea_SUPER_SECRET_TOKEN_11223344',
      'glpat-SUPER_SECRET_GITLAB_55667788',
      'MTIzNDU2Nzg5MDEyMzQ1Njc4.SECRET.DISCORD_TOKEN_ABC',
      'wecom_SUPER_SECRET_BOT_KEY_XYZ999',
      'feishu_SUPER_SECRET_APP_KEY_QWE123',
    ]

    const gh = await creds.save({ kind: 'github', label: 'GH Agent', token: secrets[0]! })
    const gitea = await creds.save({ kind: 'gitea', label: 'Gitea', baseUrl: 'https://git.example.com', token: secrets[1]! })
    const gitlab = await creds.save({ kind: 'gitlab', label: 'GitLab', baseUrl: 'https://gitlab.example.com', token: secrets[2]! })
    const discord = await creds.save({ kind: 'discord', label: 'Discord', token: secrets[3]! })
    const wecom = await creds.save({ kind: 'wecom', label: 'WeCom', botId: 'bot_123', secret: secrets[4]! })
    const feishu = await creds.save({ kind: 'feishu', label: 'Feishu', appId: 'cli_a1b2c3', appSecret: secrets[5]!, brand: 'feishu' })

    // 1. Write-only API responses & list() contain 0 secret occurrences
    const listed = await creds.list()
    const metaDump = JSON.stringify([gh, gitea, gitlab, discord, wecom, feishu, listed])
    for (const secret of secrets) expect(metaDump).not.toContain(secret)

    // 2. index.json contains 0 secret occurrences
    const indexRaw = readFileSync(join(dir, 'credentials', 'index.json'), 'utf8')
    for (const secret of secrets) expect(indexRaw).not.toContain(secret)

    // 3. Redaction scrubs all secrets from diagnostic error strings
    const rawError = `Auth failed for ${secrets.join(' / ')}`
    const safeError = await creds.redact(rawError)
    for (const secret of secrets) expect(safeError).not.toContain(secret)
    expect(safeError).toContain('[REDACTED]')

    // 4. SQLite store saving credentialId references contains 0 secret occurrences in raw DB bytes
    const dbPath = join(dir, 'orchestrator.sqlite')
    const store = new Store(dbPath)
    const current = store.settings()
    store.saveSettings({
      ...current,
      sources: {
        ...current.sources,
        github: { enabled: true, config: { provider: 'github', repository: 'org/repo', credentialId: gh.id } },
        discord: { enabled: true, config: { credentialId: discord.id } },
        wecom: { enabled: true, config: { credentialId: wecom.id } },
      },
    }, { source: 'panel', block: 'source:github', policyVersion: 'v1', policyChanged: false, notified: [] })
    store.close()

    const sqliteBytes = readFileSync(dbPath).toString('latin1')
    for (const secret of secrets) expect(sqliteBytes).not.toContain(secret)

    // 5. Worker environment variables and generated CLI wrapper paths contain 0 secret occurrences
    const workerEnvDump = JSON.stringify(agentVariables(dir))
    const resolvedGh = await creds.resolveRepositoryCli(gh.id, 'github')
    const resolvedGitea = await creds.resolveRepositoryCli(gitea.id, 'gitea')
    const resolvedGitlab = await creds.resolveRepositoryCli(gitlab.id, 'gitlab')
    const argvDump = JSON.stringify([resolvedGh.cli, resolvedGitea.cli, resolvedGitlab.cli])
    for (const secret of secrets) {
      expect(workerEnvDump).not.toContain(secret)
      expect(argvDump).not.toContain(secret)
    }
  })

  it('serializes concurrent save() calls without losing entries and rejects credentials embedded in proxyUrl', async () => {
    const dir = makeDir()
    const creds = new CredentialStore(dir)

    // Embedded proxy credentials must be rejected before entering metadata/index.json
    const badProxy = ['http:', '', 'user:pass@127.0.0.1:7890'].join('/')
    await expect(creds.save({
      kind: 'discord',
      label: 'Bad Proxy',
      token: 'MTIzNDU2Nzg5MDEyMzQ1Njc4.SECRET.DISCORD',
      proxyUrl: badProxy,
    })).rejects.toThrow()

    // Concurrent saves must not overwrite each other in index.json
    const created = await Promise.all(
      Array.from({ length: 6 }, (_, i) => creds.save({ kind: 'github', label: `Agent ${i}`, token: `ghp_CONCURRENT_SECRET_${i}_ABCDEF` })),
    )
    const listed = await creds.list('github')
    expect(listed.length).toBe(6)
    for (const item of created) {
      expect(listed.some(entry => entry.id === item.id)).toBe(true)
    }
  })

  it('enforces WeCom multi-repository isolation for shared managed credentialId and fail-fast managedMirrorCommand', async () => {
    const dir = makeDir()
    const creds = new CredentialStore(dir)
    const wecom = await creds.save({ kind: 'wecom', label: 'Shared Bot', botId: 'bot_shared_01', secret: 'wecom_SHARED_SECRET_123' })

    const makeRepo = (chats: { chatId: string }[], directMessages: boolean) => SettingsSchema.parse({
      sources: {
        wecom: { enabled: true, config: { credentialId: wecom.id, chats, directMessages } },
      },
    })

    // Both repositories enabling DMs on the same managed WeCom credential must be rejected
    expect(() => assertRepositoryIsolation([
      { id: 'default', settings: makeRepo([{ chatId: 'chat_a' }], true) },
      { id: 'backend', settings: makeRepo([{ chatId: 'chat_b' }], true) },
    ], true, creds)).toThrow()

    // Distinct non-overlapping groups with at most one DM receiver must be allowed
    expect(() => assertRepositoryIsolation([
      { id: 'default', settings: makeRepo([{ chatId: 'chat_a' }], true) },
      { id: 'backend', settings: makeRepo([{ chatId: 'chat_b' }], false) },
    ], true, creds)).not.toThrow()

    // managedMirrorCommand must begin with `set -e` so a failed init/remote step never proceeds to fetch/worktree
    const script = managedMirrorCommand('/srv/mirrors/org_repo.git', 'https://github.com/org/repo.git')
    expect(script.split('\n')[0]).toBe('set -e')
  })
})
