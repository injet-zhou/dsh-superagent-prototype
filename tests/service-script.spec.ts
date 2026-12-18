/** Tests for scripts/dsh-superagent using a temporary checkout path with spaces and stubbed ps, tmux, and dsh binaries. */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync }
  from 'node:fs'
import { createServer, type Server } from 'node:http'
import { WebSocketServer } from 'ws'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let root: string
let server: Server | undefined
let sleepers: ChildProcess[] = []
let environmentUrl = ''
const control = (profile: string) => join(root, '.artifacts', 'control', 'profiles', profile)
const program = (name: string, body: string) => writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
/** Spawn a dummy process whose PID can be listed by the fake ps binary; ignoreInterrupt simulates a hung graceful stop. */
function sleeper(ignoreInterrupt = false): number {
  const [program, args] = ignoreInterrupt ? ['sh', ['-c', 'trap "" INT; exec sleep 60']] as const : ['sleep', ['60']] as const
  const child = spawn(program, [...args], { stdio: 'ignore' })
  sleepers.push(child)
  return child.pid!
}
const service = (pid: number, profile = 'superagent') => `${pid} node node /opt/my tools/dsh --profile ${profile} --no-open`
/** Write active process lines (`pid ucomm args`) for the fake ps binary. Entries prefixed with `after:<pid> ` appear only after that PID exits. */
const processes = (...lines: string[]) => writeFileSync(join(root, 'ps.txt'), lines.map(line => `${line}\n`).join(''))
const started = (...lines: string[]) => writeFileSync(join(root, 'ps-started.txt'), lines.map(line => `${line}\n`).join(''))
beforeEach(() => {
  environmentUrl = ''
  root = mkdtempSync(join(tmpdir(), 'service script '))
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'bin'))
  copyFileSync(join(import.meta.dirname, '..', 'scripts', 'dsh-superagent'), join(root, 'scripts', 'dsh-superagent'))
  processes()
  program('ps', `list='${root}/ps.txt'; [ -f '${root}/launched' ] && [ -f '${root}/ps-started.txt' ] && list='${root}/ps-started.txt'
want=; while [ $# -gt 0 ]; do [ "$1" = -p ] && want=$2; shift; done
while IFS= read -r line; do
  case "$line" in after:*) dep=\${line#after:}; dep=\${dep%% *}; kill -0 "$dep" 2>/dev/null && continue; line=\${line#after:$dep };; esac
  pid=\${line%% *}; kill -0 "$pid" 2>/dev/null || continue
  if [ -z "$want" ] || [ "$pid" = "$want" ]; then printf '%s\\n' "$line"; fi
done < "$list"`)
  // Log tmux invocations and simulate session creation by outputting the pane PID.
  program('tmux', `for a in "$@"; do printf '%s\\n' "$a"; done >> '${root}/tmux.log'; echo --- >> '${root}/tmux.log'\n`
    + `case "$1" in has-session) exit 1;; new-*) touch '${root}/launched'
if [ -f '${root}/published-url' ]; then
  for log in '${root}'/.artifacts/dsh-superagent-*.log; do
    printf 'dsh web: %s\\n' "$(cat '${root}/published-url')" >> "$log"
  done
fi
cat '${root}/pane';; esac`)
  program('dsh', 'exit 0')
})
afterEach(() => {
  server?.close(); server = undefined
  for (const child of sleepers) child.kill()
  sleepers = []
  rmSync(root, { recursive: true, force: true })
})
function run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => execFile('python3', [join(root, 'scripts', 'dsh-superagent'), ...args],
    { env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, DSH_SUPERAGENT_PROFILE: '', DSH_SUPERAGENT_URL: environmentUrl },
      timeout: 20_000 },
    (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })))
}
const READY = { health: { runtime: { state: 'ready', detail: '' } }, setup: { problem: null, feishuProblem: null } }
/** Start a mock HTTP server that returns 503 until tmux launches the service (unless always is true). */
async function answering(state: unknown = READY, always = false): Promise<string> {
  server = createServer((request, response) => {
    if (request.url !== '/orchestrator/api/state' || request.headers['x-orchestrator-request'] !== '1') {
      response.writeHead(404).end(); return
    }
    if (!always && !existsSync(join(root, 'launched'))) { response.writeHead(503).end(); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state))
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}
const status = async (profile: string, url = 'http://127.0.0.1:9') =>
  JSON.parse((await run('status', '--profile', profile, '--url', url)).stdout) as { pids: number[]; manually_stopped: boolean }

/** Prepare a local origin/main with one new commit; no test fetches from the network. */
function upgrade() {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '--initial-branch=main')
  git('config', 'user.name', 'Service Test'); git('config', 'user.email', 'test@example.test')
  writeFileSync(join(root, '.gitignore'), '*\n!.gitignore\n!scripts/\n!scripts/dsh-superagent\n!release.txt\n!untracked.txt\n')
  writeFileSync(join(root, 'release.txt'), 'old\n')
  git('add', '.'); git('commit', '-m', 'Initial version')
  const previous = git('rev-parse', 'HEAD')
  writeFileSync(join(root, 'release.txt'), 'new\n')
  git('commit', '-am', 'New version')
  const revision = git('rev-parse', 'HEAD')
  git('clone', '--bare', '.', join(root, 'origin.git'))
  git('remote', 'add', 'origin', join(root, 'origin.git'))
  git('reset', '--hard', previous)
  program('pnpm', `printf '%s\\n' "$*" >> '${root}/pnpm.log'`)
  return { git, previous, revision }
}

it('checks healthy and manually stopped services silently without launching anything', async () => {
  const url = await answering(READY, true)
  processes(service(sleeper()))
  expect(await run('check', '--url', url)).toEqual({ code: 0, stdout: '', stderr: '' })
  processes()
  writeFileSync(join(control('superagent'), 'manually-stopped'), 'paused')
  expect(await run('check')).toEqual({ code: 0, stdout: '', stderr: '' })
  expect(existsSync(join(root, 'tmux.log'))).toBe(false)
})

it('recovers a missing service without printing the browser login URL', async () => {
  const url = await answering()
  const pid = sleeper()
  started(service(pid))
  writeFileSync(join(root, 'pane'), String(pid))
  writeFileSync(join(root, 'published-url'), url + '/?token=private')
  expect(await run('check', '--url', url, '--timeout', '3')).toEqual({ code: 0, stdout: '', stderr: '' })
  expect(existsSync(join(root, 'launched'))).toBe(true)
})

it.each([2, 3])('leaves a running service with exit %s alone during an unattended check', async code => {
  const url = await answering({ health: { ...READY.health, github: { state: 'error' } },
    setup: { problem: code === 3 ? { detail: 'setup required' } : null } }, true)
  processes(service(sleeper()))
  expect(await run('check', '--url', url)).toMatchObject({ code, stdout: '', stderr: expect.stringContaining('status') })
  expect(existsSync(join(root, 'tmux.log'))).toBe(false)
})

it('prints the authenticated URL only for an explicit url command', async () => {
  const url = await answering()
  const published = 'https://agent.example.test/?token=fixture-launch-token'
  writeFileSync(join(root, 'published-url'), published)
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  const result = await run('start', '--url', url)
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining('URL: https://agent.example.test\n') })
  expect(JSON.stringify(result)).not.toContain('fixture-launch-token')
  expect(JSON.parse((await run('status', '--url', url)).stdout).url).toBe('https://agent.example.test')
  expect(await run('url')).toMatchObject({ code: 0, stdout: `${published}\n` })
  expect((await run('start', '--url', url)).stdout).not.toContain('fixture-launch-token')
})

function recordInstance(link: string) {
  const pid = sleeper()
  processes(service(pid))
  const log = join(root, 'existing.log')
  writeFileSync(log, `dsh web: ${link}\n`)
  mkdirSync(control('superagent'), { recursive: true })
  writeFileSync(join(control('superagent'), 'service.log'), JSON.stringify({ pid, path: log }))
  return pid
}

it('uses a passive operator for one authenticated health read and closes its lifecycle socket', async () => {
  const requests: string[] = []
  let active = 0
  server = createServer((request, response) => {
    requests.push(request.url!)
    if (request.url === '/connect?token=launch-secret&interactions=none') {
      response.writeHead(302, { location: './api/remote.mux', 'set-cookie': 'dsh=api-secret; HttpOnly; SameSite=Strict' }).end()
    } else if (request.url !== '/orchestrator/api/state' || request.headers['x-orchestrator-request'] !== '1') {
      response.writeHead(404).end()
    } else if (request.headers.cookie === 'dsh=api-secret' && active === 1) response.end(JSON.stringify(READY))
    else response.writeHead(401).end()
  })
  const sockets = new WebSocketServer({ server, path: '/api/remote.mux' })
  const closed = Promise.withResolvers<void>()
  sockets.on('connection', (socket, request) => {
    if (request.headers.cookie === 'dsh=api-secret') active++
    socket.once('close', () => { active--; closed.resolve() })
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  recordInstance(url + '/?token=launch-secret#fragment')
  try {
    const result = await run('status', '--url', url)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ url, health_url: url, health: { runtime: 'ready' } })
    expect(JSON.stringify(result)).not.toMatch(/launch-secret|api-secret|fragment/)
    expect(requests).toEqual(['/orchestrator/api/state', '/connect?token=launch-secret&interactions=none', '/orchestrator/api/state'])
    await closed.promise
    expect(active).toBe(0)
  } finally { sockets.close() }
})

it.each(['missing', 'expired', 'forbidden', 'redirect', 'other-port'])('leaves a live service alone after denied authentication (%s)', async mode => {
  const requests: string[] = []
  server = createServer((request, response) => {
    requests.push(request.url!)
    if (mode === 'redirect' && request.url?.startsWith('/connect?')) {
      response.writeHead(302, { location: '/wrong', 'set-cookie': 'dsh=api-secret' }).end()
    } else response.writeHead(mode === 'forbidden' ? 403 : 401).end()
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const login = mode === 'other-port' ? 'http://127.0.0.1:9' : url
  const pid = recordInstance(login + (mode === 'missing' ? '/' : '/?token=invalid-secret'))
  const result = await run('check', '--url', url)
  expect(result).toMatchObject({ code: 2, stdout: '', stderr: expect.stringMatching(/authenticat/i) })
  expect(JSON.stringify(result)).not.toContain('secret')
  expect(requests).not.toContain('/wrong')
  if (mode === 'other-port' || mode === 'missing' || mode === 'forbidden') expect(requests).toEqual(['/orchestrator/api/state'])
  expect(existsSync(join(root, 'tmux.log'))).toBe(false)
  expect(() => process.kill(pid, 0)).not.toThrow()
  const checked = await run('status', '--url', url)
  expect(checked.code).toBe(2)
  expect(JSON.parse(checked.stdout).errors.authentication).toMatch(/authentication failed/)
  expect(JSON.stringify(checked)).not.toContain('secret')
})

it.each(['start', 'restart', 'update'])('checks the actual port after %s without a URL override', async action => {
  if (action === 'update') upgrade()
  const url = await answering()
  const published = `${url}/?token=actual-port#browser-fragment`
  writeFileSync(join(root, 'published-url'), published)
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  const result = await run(action, '--timeout', '3')
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining(`URL: ${url}\n`) })
  expect(JSON.stringify(result)).not.toMatch(/actual-port|browser-fragment/)
  const checked = await run('status')
  expect(checked.code).toBe(0)
  expect(JSON.parse(checked.stdout)).toMatchObject({ url, health_url: url, health: { runtime: 'ready' } })
}, 20_000)

it('keeps component errors visible when checking an existing instance on its actual port', async () => {
  const url = await answering({ health: { runtime: { state: 'ready' }, memory: { state: 'error', detail: 'memory_evidence_unavailable' } } }, true)
  const log = join(root, 'existing.log')
  writeFileSync(log, `dsh web: ${url}/?token=existing-instance\n`)
  const pid = sleeper()
  processes(service(pid))
  mkdirSync(control('superagent'), { recursive: true })
  writeFileSync(join(control('superagent'), 'service.log'), JSON.stringify({ pid, path: log }))
  const checked = await run('status')
  expect(checked.code).toBe(2)
  expect(JSON.parse(checked.stdout)).toMatchObject({ health_url: url, health: { runtime: 'ready' }, errors: { memory: 'memory_evidence_unavailable' } })
})

it('prefers an environment URL over the log and an explicit URL over the environment', async () => {
  const url = await answering(READY, true)
  const log = join(root, 'existing.log')
  writeFileSync(log, 'dsh web: http://127.0.0.1:9/?token=browser-only\n')
  const pid = sleeper()
  processes(service(pid))
  mkdirSync(control('superagent'), { recursive: true })
  writeFileSync(join(control('superagent'), 'service.log'), JSON.stringify({ pid, path: log }))
  environmentUrl = url
  expect(await run('status')).toMatchObject({ code: 0 })
  environmentUrl = 'http://127.0.0.1:9'
  expect(await run('status', '--url', url)).toMatchObject({ code: 0 })
})

it('finds the launch URL in an existing process log without control metadata on Linux', async () => {
  if (process.platform !== 'linux') return
  const log = join(root, 'existing.log')
  const published = 'http://127.0.0.1:3082/?token=existing-instance'
  writeFileSync(log, `Startup message\ndsh web: ${published}\ndsh web: opening the default browser\n`)
  const output = openSync(log, 'a')
  const child = spawn('sleep', ['60'], { stdio: ['ignore', output, 'ignore'] })
  closeSync(output); sleepers.push(child)
  processes(service(child.pid!))
  expect(await run('url')).toMatchObject({ code: 0, stdout: `${published}\n` })
})

it('falls back to the configured URL without a launch log and refuses stopped or duplicate instances', async () => {
  expect(await run('url')).toMatchObject({ code: 1 })
  const pid = sleeper()
  processes(service(pid))
  mkdirSync(control('superagent'), { recursive: true })
  const stale = join(root, 'stale.log')
  writeFileSync(stale, 'dsh web: http://localhost:3082/?token=stale\n')
  writeFileSync(join(control('superagent'), 'service.log'), JSON.stringify({ pid: pid + 1, path: stale }))
  expect(await run('url', '--url', 'http://localhost:9090')).toMatchObject({ code: 0, stdout: 'http://localhost:9090\n' })
  processes(service(pid), service(sleeper()))
  expect(await run('url')).toMatchObject({ code: 1 })
})

it('updates from origin/main, stops before changing files, rebuilds, and prints the new URL', async () => {
  const { git, revision } = upgrade()
  const url = await answering()
  const old = sleeper(), pid = sleeper()
  processes(service(old)); started(service(pid))
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  const published = `${url}/?token=updated-instance`
  writeFileSync(join(root, 'published-url'), published)
  program('pnpm', `kill -0 ${old} 2>/dev/null && exit 91
[ "$(cat release.txt)" = new ] || exit 92
printf '%s\\n' "$*" >> '${root}/pnpm.log'`)
  const result = await run('update', '--url', url, '--stop-timeout', '5')
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining(`URL: ${url}\n`) })
  expect(JSON.stringify(result)).not.toContain('updated-instance')
  expect(git('rev-parse', 'HEAD')).toBe(revision)
  expect(git('branch', '--show-current')).toBe('main')
  expect(readFileSync(join(root, 'pnpm.log'), 'utf8')).toBe('install --frozen-lockfile\nbuild\n')
  expect(await status('superagent', url)).toMatchObject({ pids: [pid], manually_stopped: false })
}, 20_000)

it.each(['branch', 'detached', 'modified', 'staged', 'untracked', 'ahead', 'diverged', 'fetch failure'])
('refuses an update with %s before stopping the service', async reason => {
  const { git, previous, revision } = upgrade()
  const pid = sleeper()
  processes(service(pid))
  if (reason === 'branch') git('switch', '-c', 'feature')
  if (reason === 'detached') git('checkout', '--detach')
  if (reason === 'modified' || reason === 'staged') writeFileSync(join(root, 'release.txt'), 'local edit\n')
  if (reason === 'staged') git('add', 'release.txt')
  if (reason === 'untracked') writeFileSync(join(root, 'untracked.txt'), 'local file\n')
  if (reason === 'ahead') git('merge', '--ff-only', revision)
  if (reason === 'ahead' || reason === 'diverged') { writeFileSync(join(root, 'release.txt'), 'local commit\n'); git('commit', '-am', 'Local commit') }
  if (reason === 'fetch failure') git('remote', 'set-url', 'origin', join(root, 'missing-origin'))
  const head = git('rev-parse', 'HEAD')
  const result = await run('update')
  expect(result.code).toBe(1)
  expect(result.stderr).toBeTruthy()
  expect(git('rev-parse', 'HEAD')).toBe(head)
  if (reason === 'fetch failure') expect(head).toBe(previous)
  expect(() => process.kill(pid, 0)).not.toThrow()
  expect(existsSync(join(control('superagent'), 'manually-stopped'))).toBe(false)
  expect(existsSync(join(root, 'pnpm.log'))).toBe(false)
  expect(existsSync(join(root, 'tmux.log'))).toBe(false)
})

it.each(['install', 'build'])('keeps recovery paused when update %s fails', async step => {
  upgrade()
  processes(service(sleeper()))
  program('pnpm', `[ "$1" = '${step}' ] && exit 17\nexit 0`)
  expect(await run('update', '--stop-timeout', '5')).toMatchObject({ code: 1 })
  expect(await status('superagent')).toMatchObject({ pids: [], manually_stopped: true })
  expect(existsSync(join(root, 'tmux.log'))).toBe(false)
  expect(await run('--respect-stop', 'restart')).toMatchObject({ code: 0, stdout: expect.stringContaining('Intentional stop is active') })
}, 20_000)

it('respects a stop marker before fetching an update and leaves files unchanged if shutdown times out', async () => {
  const { git, previous } = upgrade()
  await run('stop')
  expect(await run('--respect-stop', 'update')).toMatchObject({ code: 0, stdout: expect.stringContaining('Intentional stop is active') })
  expect(existsSync(join(root, '.git', 'FETCH_HEAD'))).toBe(false)
  processes(service(sleeper(true)))
  expect(await run('update', '--stop-timeout', '1')).toMatchObject({ code: 1, stderr: expect.stringContaining('Graceful stop timed out') })
  expect(git('rev-parse', 'HEAD')).toBe(previous)
  expect(existsSync(join(root, 'pnpm.log'))).toBe(false)
}, 20_000)

it('refuses to stop when two processes serve the profile, before it writes the stop marker', async () => {
  processes(service(sleeper()), `${sleeper()} node node /opt/dsh --profile=superagent`)
  expect(await run('stop')).toMatchObject({ code: 1, stderr: expect.stringContaining('Multiple dsh-superagent processes found') })
  expect(existsSync(join(control('superagent'), 'manually-stopped'))).toBe(false)
})
it('keeps a stop per profile', async () => {
  expect(await run('stop', '--profile', 'one')).toMatchObject({ code: 0, stdout: expect.stringContaining('Automatic recovery is paused') })
  expect(await status('one')).toMatchObject({ manually_stopped: true })
  expect(await status('two')).toMatchObject({ manually_stopped: false })
  const skipped = await run('--respect-stop', 'start', '--profile', 'one')
  expect(skipped).toMatchObject({ code: 0, stdout: expect.stringContaining('Intentional stop is active') })
})
it('takes no `dsh plugin` command of the profile for its service', async () => {
  const service = sleeper()
  processes(`${sleeper()} node node /opt/my tools/dsh plugin --profile superagent add link:/x`,
    `${service} node node /opt/my tools/dsh --profile superagent --no-open`)
  expect(await status('superagent')).toMatchObject({ pids: [service] })
})

it.each(['MainThread', 'node-MainThread'])('recognizes Node services named %s while excluding plugin commands and other profiles', async name => {
  const pid = sleeper()
  processes(`${pid} ${name} node /opt/dsh --profile superagent --no-open`,
    `${sleeper()} ${name} node /opt/dsh plugin --profile superagent add link:/x`,
    `${sleeper()} ${name} node /opt/dsh --profile web --no-open`)
  const url = await answering(READY, true)
  const checked = await run('status', '--url', url)
  expect(checked.code).toBe(0)
  expect(JSON.parse(checked.stdout).pids).toEqual([pid])
  expect(await run('start', '--url', url, '--timeout', '10')).toMatchObject({ code: 0,
    stdout: expect.stringContaining(`already running (PID ${pid})`) })
  expect(await run('stop', '--stop-timeout', '5')).toMatchObject({ code: 0 })
}, 20_000)
it('records the service PID at start, and still refuses a second instance the scan finds', async () => {
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  const start = await run('start', '--url', url, '--timeout', '10')
  expect(start).toMatchObject({ code: 0, stdout: expect.stringContaining(`"pids": [\n    ${pid}\n  ]`) })
  expect(readFileSync(join(control('superagent'), 'service.pid'), 'utf8')).toBe(`${pid}\n`)
  const tmux = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').find(call => call.startsWith('new-session'))!.split('\n')
  // The checkout's path, which has a space, is one argument, and the log path inside it is quoted for the shell.
  const checkout = realpathSync(root)
  expect(tmux).toEqual(expect.arrayContaining(['-P', '-F', '#{pane_pid}', '-c', checkout]))
  const log = new RegExp(`>> '${checkout}/\\.artifacts/dsh-superagent-superagent-\\d{8}-\\d{6}-\\d+\\.log' 2>&1$`)
  expect(tmux.find(word => word.startsWith('umask 077; exec '))).toMatch(log)
  const second = sleeper()
  started(service(pid), `${second} node node /opt/dsh --profile superagent`)
  const again = await run('start', '--url', url, '--timeout', '10')
  expect(again).toMatchObject({ code: 1, stderr: expect.stringContaining('Multiple dsh-superagent processes') })
  expect(await status('superagent')).toMatchObject({ pids: [pid, second] })
}, 20_000)
it('waits only for the process it stopped', async () => {
  const pid = sleeper()
  // Another instance shows up once the stopped one ended.
  processes(service(pid), `after:${pid} ${sleeper()} node node /opt/dsh --profile superagent`)
  expect(await run('stop', '--stop-timeout', '5')).toMatchObject({ code: 0, stdout: expect.stringContaining('dsh-superagent stopped') })
}, 20_000)
it('keeps only the newest logs it wrote for the profile', async () => {
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  mkdirSync(join(root, '.artifacts'), { recursive: true })
  for (const profile of ['superagent', 'other']) for (let index = 0; index < 25; index++) {
    const log = join(root, '.artifacts', `dsh-superagent-${profile}-20260901-0000${String(index).padStart(2, '0')}-1.log`)
    writeFileSync(log, '')
    utimesSync(log, 1_700_000_000 + index, 1_700_000_000 + index)
  }
  writeFileSync(join(root, '.artifacts', 'dsh-superagent-20260901-000000-1.log'), '')
  expect(await run('start', '--url', url, '--timeout', '10')).toMatchObject({ code: 0 })
  const logs = readdirSync(join(root, '.artifacts'))
  const own = logs.filter(name => name.startsWith('dsh-superagent-superagent-')).sort()
  expect(own).toHaveLength(20)
  // The oldest went; the new one stays, with the newest earlier ones. Another profile's logs and older names stay.
  expect(own).not.toContain('dsh-superagent-superagent-20260901-000000-1.log')
  expect(own.filter(name => !name.startsWith('dsh-superagent-superagent-20260901-'))).toHaveLength(1)
  expect(logs.filter(name => name.startsWith('dsh-superagent-other-'))).toHaveLength(25)
  expect(logs).toContain('dsh-superagent-20260901-000000-1.log')
}, 20_000)
it('reports a service whose Feishu bot setup could not check as running, and reads an answer with keys missing', async () => {
  processes(service(sleeper()))
  const feishu = { health: { runtime: { state: 'ready', detail: '' }, feishu: { state: 'paused', detail: '' } },
    setup: { problem: null, feishuProblem: { code: 'feishuNoBot', detail: 'No bot' } } }
  expect(await run('status', '--url', await answering(feishu, true))).toMatchObject({ code: 0 })
  server!.close()
  expect(await run('status', '--url', await answering({ health: { runtime: { state: 'ready' } } }, true))).toMatchObject({ code: 0 })
  server!.close()
  expect(await run('status', '--url', await answering({ health: { runtime: { state: 'error' } } }, true))).toMatchObject({ code: 1 })
})
it('reports a paused Discord setup problem in status and start without classifying it as a part error', async () => {
  processes(service(sleeper()))
  const problem = { code: 'discordBotFailed', detail: 'The Discord bot token file is not private' }
  const url = await answering({ health: { runtime: { state: 'ready' }, discord: { state: 'paused' } },
    setup: { problem: null, discordProblem: problem } }, true)
  const checked = await run('status', '--url', url)
  expect(checked.code).toBe(0)
  expect(JSON.parse(checked.stdout)).toMatchObject({ discord: problem, errors: {} })
  const result = await run('start', '--url', url, '--timeout', '10')
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining('dsh-superagent runs without Discord: ' + problem.detail) })
  expect(result.stdout).toContain('Discord card')
  expect(result.stdout).not.toContain('discord reports an error')
}, 20_000)
it('exits 2 while a part such as a Source reports an error, which a restart does not fix, and prints what it reports', async () => {
  processes(service(sleeper()))
  const github = { health: { runtime: { state: 'ready', detail: '' }, github: { state: 'error', detail: 'bad token' } }, setup: {} }
  const url = await answering(github, true)
  const checked = await run('status', '--url', url)
  expect(checked.code).toBe(2)
  expect(JSON.parse(checked.stdout)).toMatchObject({ errors: { github: 'bad token' } })
  expect(await run('start', '--url', url, '--timeout', '10'))
    .toMatchObject({ code: 2, stdout: expect.stringContaining('github reports an error, which a restart does not fix: bad token') })
}, 20_000)
it('exits 3 while the service waits for setup, from status and from start, which a restart does not fix', async () => {
  processes(service(sleeper()))
  const waiting = { health: { runtime: { state: 'paused', detail: '' } },
    setup: { problem: { code: 'repositoryUnset', detail: 'The GitHub Source names no repository.' }, feishuProblem: null } }
  const url = await answering(waiting, true)
  expect(await run('status', '--url', url)).toMatchObject({ code: 3 })
  expect(await run('start', '--url', url, '--timeout', '10'))
    .toMatchObject({ code: 3, stdout: expect.stringContaining('waiting for setup: The GitHub Source names no repository.') })
}, 20_000)
it('restarts the service, and a restart whose graceful stop timed out does not keep recovery off', async () => {
  const url = await answering()
  const old = sleeper(), pid = sleeper()
  processes(service(old))
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  const restarted = await run('restart', '--url', url, '--timeout', '10', '--stop-timeout', '5')
  expect(restarted).toMatchObject({ code: 0, stdout: expect.stringContaining('dsh-superagent stopped.') })
  expect(restarted.stdout).not.toContain('Automatic recovery is paused')
  expect(existsSync(join(control('superagent'), 'manually-stopped'))).toBe(false)
  expect(readFileSync(join(control('superagent'), 'service.pid'), 'utf8')).toBe(`${pid}\n`)
  // A service that does not stop in time is left running, and the next check may restart it.
  rmSync(join(root, 'launched'))
  processes(service(sleeper(true)))
  expect(await run('restart', '--url', url, '--timeout', '10', '--stop-timeout', '1'))
    .toMatchObject({ code: 1, stderr: expect.stringContaining('Graceful stop timed out') })
  expect(await status('superagent')).toMatchObject({ manually_stopped: false })
}, 20_000)
it('refuses a second control operation while one holds the profile\'s lock', async () => {
  mkdirSync(control('superagent'), { recursive: true })
  const held = join(root, 'held')
  const holder = spawn('python3', ['-c', `import fcntl, pathlib, time
lock = open(${JSON.stringify(join(control('superagent'), 'operation.lock'))}, 'a')
fcntl.flock(lock, fcntl.LOCK_EX)
pathlib.Path(${JSON.stringify(held)}).touch()
time.sleep(30)`], { stdio: 'ignore' })
  sleepers.push(holder)
  while (!existsSync(held)) await new Promise(resolve => setTimeout(resolve, 50))
  expect(await run('status')).toMatchObject({ code: 1,
    stderr: expect.stringContaining('Another dsh-superagent control operation is in progress') })
}, 20_000)
it('refuses to start a service while no process runs it but something answers at its URL', async () => {
  const url = await answering(READY, true)
  expect(await run('start', '--url', url, '--timeout', '5'))
    .toMatchObject({ code: 1, stderr: expect.stringContaining('An existing orchestrator answers at this URL') })
  expect(readFileSync(join(root, 'tmux.log'),
    'utf8').split('---\n').filter(Boolean).map(call => call.split('\n')[0])).toEqual(['has-session'])
}, 20_000)
it('starts the service in a new window of the profile\'s tmux session when the session exists', async () => {
  program('tmux', `for a in "$@"; do printf '%s\\n' "$a"; done >> '${root}/tmux.log'; echo --- >> '${root}/tmux.log'\n`
    + `case "$1" in has-session) exit 0;; new-*) touch '${root}/launched'; cat '${root}/pane';; esac`)
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  expect(await run('start', '--url', url, '--timeout', '10')).toMatchObject({ code: 0 })
  const calls = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').map(call => call.split('\n'))
  expect(calls.find(call => call[0] === 'new-window')).toEqual(expect.arrayContaining(['-t', '=dsh-superagent:']))
  expect(calls.some(call => call[0] === 'new-session')).toBe(false)
}, 20_000)
it('exits 1 when the started service does not answer in time, and leaves its process running', async () => {
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  expect(await run('start', '--url', 'http://127.0.0.1:9', '--timeout', '2'))
    .toMatchObject({ code: 1, stderr: expect.stringContaining('Startup health check timed out') })
  expect(() => process.kill(pid, 0)).not.toThrow()
}, 20_000)
it('does not signal a process that took the recorded service PID, and keeps a stop that timed out', async () => {
  mkdirSync(control('superagent'), { recursive: true })
  const other = sleeper()
  processes(`${other} sleep sleep 60`)
  writeFileSync(join(control('superagent'), 'service.pid'), `${other}\n`)
  expect(await run('stop', '--stop-timeout', '1')).toMatchObject({ code: 0 })
  expect(() => process.kill(other, 0)).not.toThrow()
  // A service that does not stop in time keeps the stop, so recovery does not start it again.
  rmSync(join(control('superagent'), 'manually-stopped'))
  processes(service(sleeper(true)))
  expect(await run('stop', '--stop-timeout', '1')).toMatchObject({ code: 1, stderr: expect.stringContaining('Graceful stop timed out') })
  expect(existsSync(join(control('superagent'), 'manually-stopped'))).toBe(true)
}, 20_000)
