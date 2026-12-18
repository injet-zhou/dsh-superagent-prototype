import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolHostId } from '@deepseek-ai/dsh-tools'
import { toolExecution } from './fixtures/tools.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CredentialStore } from '../src/infra/credentials.ts'
import { writeEnvironment } from '../src/infra/environment.ts'
import { WorkerSandbox, verifyWorkerIsolation } from '../src/infra/worker-sandbox.ts'
import { installScopedEnvironment } from '../src/infra/scoped-environment.ts'
import { feishu, startRuntime } from './fixtures/host.ts'
import { testDeployment } from './fixtures/deployment.ts'

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-isolation-'))
  const credentials = new CredentialStore(stateDir)
  const sandbox = new WorkerSandbox()
  onTestFinished(() => { sandbox.close(); rmSync(stateDir, { recursive: true, force: true }) })
  return { stateDir, credentials, sandbox }
}

it('prevents adding secrets underneath an already unrestricted worker', async () => {
  const { credentials, stateDir } = fixture()
  credentials.workerStarted()
  await expect(credentials.save({ kind: 'github', label: 'Agent', token: 'example-secret' })).rejects.toThrow('Restart')
  expect(await credentials.list()).toEqual([])
  expect(new CredentialStore(stateDir).isolationRequired).toBe(true)
})

it('rejects the first secret before writing anything if isolation is unavailable', async () => {
  const { stateDir } = fixture()
  const store = new CredentialStore(stateDir, async () => { throw new Error('Unavailable') })
  await expect(store.save({ kind: 'github', label: 'Agent', token: 'example-secret' })).rejects.toThrow('bwrap')
  expect(existsSync(store.dir)).toBe(false)
})

it('isolates ticket preparation and session shells even when only a peer uses managed credentials', async () => {
  const h = await startRuntime()
  const spawn = h.subprocess.spawn
  const restore = installScopedEnvironment(h.ctx.subprocess, id => id === h.runtime.masterId, () => h.runtime.credentials.isolationRequired)
  onTestFinished(async () => { restore(); await h.stop() })
  await h.runtime.credentials.save({ kind: 'github', label: 'Peer', token: 'peer-secret' })
  expect(() => h.ctx.subprocess.spawn({ argv: ['bash'], cwd: h.directory, graceMs: 1,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, env: { DSH_SESSION_ID: h.runtime.masterId } })).toThrow('outside its worker sandbox')
  const { sessionId } = await h.acceptedTicket(feishu('1', 'check the project'))
  expect(spawn.mock.calls.some(([spec]) => spec.argv[0] === '/usr/bin/bwrap' && spec.argv.includes('sh'))).toBe(true)
  for (const id of [sessionId, h.runtime.masterId]) {
    const agent = h.ctx.agents.get(SessionId(id))!
    for (const name of ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'read_image']) {
      expect(agent.ctx.tools.checkGuards(toolExecution(name, {}, agent))?.reason).toContain('Bash')
    }
    const bash = toolExecution('bash', { command: 'pwd' }, agent)
    expect(agent.ctx.tools.checkGuards({ ...bash, host: { id: brandString<ToolHostId>('remote') } })?.reason).toContain('local host')
    await agent.ctx.waterfall('tools/execute', bash, async () => {
      h.ctx.subprocess.spawn({ argv: ['bash', '-c', 'pwd'], cwd: h.directory, graceMs: 1, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } })
      return { isError: false, value: {}, content: [] }
    })
    expect(spawn.mock.calls.at(-1)![0].argv[0]).toBe('/usr/bin/bwrap')
  }
})

it('refuses mounts that expose the shared store, including symlinks', async () => {
  const { stateDir, credentials, sandbox } = fixture()
  await credentials.save({ kind: 'github', label: 'Agent', token: 'example-secret' })
  const dep = testDeployment({ stateDir })
  await writeEnvironment(dep, [])
  symlinkSync(credentials.dir, join(stateDir, 'link'))
  for (const work of [stateDir, credentials.dir, join(stateDir, 'link')]) {
    await expect(sandbox.prepare(dep, work)).rejects.toThrow('Unsafe worker mount')
  }
})

it.skipIf(!existsSync('/usr/bin/bwrap'))('isolates the worker shell while serving Git and repository API operations', async () => {
  await verifyWorkerIsolation()
  const { stateDir, credentials, sandbox } = fixture()
  const token = 'sample-repository-token'
  const paths: string[] = []
  const server = createServer((req, res) => {
    paths.push(req.url!)
    if (req.url === '/team/project.git/info/refs?service=git-upload-pack'
      && req.headers.authorization === 'Basic ' + Buffer.from('agent:' + token).toString('base64')) {
      res.setHeader('content-type', 'application/x-git-upload-pack-advertisement')
      res.end('001e# service=git-upload-pack\n00000000')
    } else if (req.headers.authorization === 'token ' + token) {
      res.end(JSON.stringify({ login: 'agent' }))
    } else res.writeHead(403).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => { server.close() })
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const repo = await credentials.save({ kind: 'gitea', label: 'Agent', baseUrl, token })
  const chat = await credentials.save({ kind: 'wecom', label: 'Team', botId: 'chat', secret: 'chat-secret' })
  const { cli } = await credentials.resolveRepositoryCli(repo.id, 'gitea')
  const dep = testDeployment({ stateDir, repository: 'team/project',
    github: { cli, baseUrl, provider: 'gitea', login: 'agent', noreply: 'agent@example.org', credentialId: repo.id } })
  await writeEnvironment(dep, [])
  const cwd = join(stateDir, 'work')
  const isolate = await sandbox.prepare(dep, cwd)
  symlinkSync(credentials.secretFile(chat.id), join(cwd, 'link'))
  const command = isolate({ argv: ['/bin/sh', '-ec', `
    test ! -e "${credentials.dir}"
    test ! -r link
    test ! -r "${credentials.secretFile(repo.id)}"
    test ! -x "${cli}"
    test ! -e "/proc/${process.pid}/root${credentials.dir}"
    test -z "$EXAMPLE_SECRET"
    test "$DSH_SUPERAGENT_NAME" = ticket
    echo change > file
    ! gitea auth git-credential get || exit 1
    ! gitea api repos/other/project || exit 1
    ! gitea api repos/team/project/../other || exit 1
    ! gitea api repos/team/project --hostname other || exit 1
    gitea api repos/team/project
    git ls-remote "${baseUrl}/team/project.git"
  `], cwd, graceMs: 100, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    env: { DSH_SUPERAGENT_NAME: 'ticket', EXAMPLE_SECRET: 'host-secret' } })
  const { stdout, stderr } = await promisify(execFile)(command.argv[0]!, command.argv.slice(1), { cwd: command.cwd, env: command.env, timeout: 20_000 })
  expect(stdout).toContain('agent')
  expect(stdout + stderr).not.toContain(token)
  expect(existsSync(join(cwd, 'file'))).toBe(true)
  expect(paths).toEqual(['/api/v1/repos/team/project', '/api/v1/user', '/team/project.git/info/refs?service=git-upload-pack'])
}, 30_000)
