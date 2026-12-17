/** One repository's Unix socket. Workers can exchange Git packs and call repository APIs, never request credentials. */
import { execFile } from 'node:child_process'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { once } from 'node:events'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'
import { repositoryRemoteUrl } from '../workspace.ts'
import { agentVariables } from './environment.ts'

const apiRequest = z.object({ args: z.array(z.string()).min(1), input: z.string().optional() })

/** Always use the host's executable, working directory and environment. Never forward a worker path or environment. */
function run(deployment: Deployment, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(deployment.github.cli, args, { cwd: deployment.stateDir, timeout: 90_000, maxBuffer: 16 << 20,
      env: { ...process.env, ...agentVariables(deployment.stateDir), GH_PROMPT_DISABLED: '1' } },
    (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

async function api(deployment: Deployment, request: IncomingMessage, response: ServerResponse) {
  const buffers: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1 << 20) throw new Error('Request too large')
    buffers.push(chunk)
  }
  const { args, input } = apiRequest.parse(JSON.parse(Buffer.concat(buffers).toString('utf8')))
  const path = args[0]!
  const root = deployment.github.provider === 'gitlab' ? `projects/${encodeURIComponent(deployment.repository)}` : `repos/${deployment.repository}`
  const resource = path.split('?')[0]!
  // Do not allow encoded separators, dot segments, host overrides, CLI file reads, or credential endpoints.
  const suffix = resource.slice(root.length)
  if (!resource.startsWith(root) || !/^(?:\/[a-zA-Z0-9_.-]+)*$/.test(suffix)
    || suffix.split('/').some(segment => segment === '.' || segment === '..')
    || /[\x00-\x20#\\]/.test(path)) throw new Error('Invalid repository path')
  const flags: string[] = []
  let method = input === undefined ? 'GET' : 'POST'
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!
    if (flag === '--paginate' || flag === '--slurp') flags.push(flag)
    else if (flag === '--method' || flag === '-X') method = args[++i] ?? ''
    else if (flag === '-f' || flag === '-F') {
      const field = args[++i] ?? ''
      if (!/^[\w.-]+=(?!@)/.test(field) || input !== undefined) throw new Error('Invalid field')
      flags.push(flag, field)
      if (method === 'GET') method = 'POST'
    } else throw new Error('Unsupported CLI argument')
  }
  if (method !== 'GET' && (!['POST', 'PATCH', 'PUT'].includes(method)
    || !/^\/(pulls|issues|merge_requests)(\/|$)/.test(suffix))) throw new Error('Invalid write operation')
  if (input !== undefined) flags.push('--input', '-')
  const output = await run(deployment, ['api', path, '--method', method, ...flags], input)
  response.end(output)
}

async function git(deployment: Deployment, request: IncomingMessage, response: ServerResponse) {
  const path = request.url!
  const discovery = request.method === 'GET' && /^\/info\/refs\?service=git-(upload|receive)-pack$/.test(path)
  if (!discovery && !(request.method === 'POST' && /^\/git-(upload|receive)-pack$/.test(path))) {
    response.writeHead(403).end()
    return
  }
  const { github, repository } = deployment
  const remote = new URL(repositoryRemoteUrl(repository, github.provider, github.baseUrl))
  const scope = github.provider && github.provider !== 'github' ? ['--repository', repository] : []
  const credentials = await run(deployment, ['auth', 'git-credential', ...scope, 'get'],
    `protocol=${remote.protocol.slice(0, -1)}\nhost=${remote.host}\npath=${remote.pathname.slice(1)}\n\n`)
  const username = /^username=(.+)$/m.exec(credentials)?.[1], password = /^password=(.+)$/m.exec(credentials)?.[1]
  if (!username || !password) throw new Error('Missing repository credentials')
  const headers: Record<string, string> = { authorization: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') }
  for (const name of ['content-type', 'content-encoding', 'content-length', 'git-protocol']) {
    const value = request.headers[name]
    if (typeof value === 'string') headers[name] = value
  }
  // Stream large packs, pin the destination, and never follow a redirect with the credentials.
  const send = remote.protocol === 'https:' ? httpsRequest : httpRequest
  const upstream = send(remote.href + path, { method: request.method, headers }, result => {
    if (result.statusCode !== 200) {
      result.resume()
      response.writeHead(502).end()
      return
    }
    response.writeHead(200, { 'content-type': result.headers['content-type'] ?? 'application/octet-stream' })
    result.on('error', () => response.destroy()).pipe(response)
  })
  upstream.setTimeout(90_000, () => upstream.destroy())
  upstream.on('error', () => response.destroy())
  response.on('close', () => upstream.destroy())
  request.pipe(upstream)
}

export async function repositoryBroker(deployment: Deployment) {
  const directory = await mkdtemp('/tmp/dsh-repository-')
  const socket = join(directory, 'broker')
  const server = createServer((req, res) => {
    const operation = req.method === 'POST' && req.url === '/api' ? api : git
    void operation(deployment, req, res).catch(() => { res.writeHead(403).end() })
  })
  server.listen(socket)
  try { await once(server, 'listening') }
  catch (error) { await rmdir(directory); throw error }
  server.unref()
  return { socket, close() { server.close(() => { void rmdir(directory).catch(() => {}) }); server.closeAllConnections() } }
}
