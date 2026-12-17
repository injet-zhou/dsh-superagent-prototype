/** Linux isolation for deployments with managed credentials. No host root, home, process tree or network is inherited. */
import { existsSync, realpathSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { repositoryRemoteUrl } from '../workspace.ts'
import { workerBin, workerGitConfig } from './environment.ts'
import { packagePath } from './paths.ts'
import { repositoryBroker } from './repository-broker.ts'

export type Sandbox = (spec: SubprocessSpawnSpec) => SubprocessSpawnSpec
const system = ['/usr', '/bin', '/sbin', '/lib', '/lib64'].filter(path => existsSync(path))
const isolation = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
  ...system.flatMap(path => ['--ro-bind', path, path]), '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']
const contains = (parent: string, child: string) => parent === child || child.startsWith(parent + '/') || parent === '/'

/** Check namespace creation under the service account before accepting secrets from the panel. */
export async function verifyWorkerIsolation(): Promise<void> {
  await promisify(execFile)('/usr/bin/bwrap', [...isolation, '--chdir', '/', '--', '/bin/true'], { timeout: 5_000 })
}

/** Share one repository socket until setup changes or the runtime shuts down. */
export class WorkerSandbox {
  private current?: { identity: string; broker: ReturnType<typeof repositoryBroker> }

  close(): void {
    void this.current?.broker.then(broker => broker.close(), () => {})
    this.current = undefined
  }

  async prepare(deployment: Deployment, work: string): Promise<Sandbox> {
    const { stateDir, repository, github } = deployment
    const mirrors = join(stateDir, 'mirrors'), reviews = join(stateDir, 'reviews')
    for (const path of [work, mirrors, reviews]) await mkdir(path, { recursive: true, mode: 0o700 })
    const credentials = realpathSync(join(deployment.rootStateDir ?? stateDir, 'credentials'))
    const mounts = [...system, work, mirrors, reviews, workerBin(stateDir), workerGitConfig(stateDir)]
    for (const path of mounts) {
      const actual = realpathSync(path)
      if (contains(actual, credentials) || contains(credentials, actual)
        || (!system.includes(path) && actual !== resolve(path))) throw new Error('Unsafe worker mount')
    }
    const identity = JSON.stringify([repository, github])
    if (this.current?.identity !== identity) {
      this.close()
      this.current = { identity, broker: repositoryBroker(deployment) }
    }
    const { socket } = await this.current.broker
    const remote = repositoryRemoteUrl(repository, github.provider, github.baseUrl)
    const command = github.provider && github.provider !== 'github' ? github.provider : 'gh'
    const bin = workerBin(stateDir)
    const base = ['/usr/bin/bwrap', ...isolation,
      '--bind', work, work, '--bind', mirrors, mirrors, '--ro-bind', reviews, reviews,
      '--ro-bind', bin, bin, '--ro-bind', workerGitConfig(stateDir), workerGitConfig(stateDir),
      '--ro-bind', process.execPath, '/run/dsh/node', '--ro-bind', packagePath('scripts', 'dsh-worker'), '/run/dsh/worker',
      '--ro-bind', socket, '/run/dsh/repository', '--symlink', '/run/dsh/worker', '/run/dsh/bin/' + command,
      '--symlink', '/run/dsh/node', '/run/dsh/bin/node',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'PATH', '/run/dsh/bin:' + bin + ':/usr/local/bin:/usr/bin:/bin',
      '--setenv', 'GIT_CONFIG_GLOBAL', workerGitConfig(stateDir), '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
      '--setenv', 'GIT_TERMINAL_PROMPT', '0']
    return spec => {
      const variables = Object.entries(spec.env ?? {}).flatMap(([key, value]) =>
        key.startsWith('DSH_SUPERAGENT_') && value !== undefined ? ['--setenv', key, value] : [])
      return { ...spec, cwd: '/', argv: [...base, ...variables, '--chdir', spec.cwd, '--', '/run/dsh/worker', remote, ...spec.argv] }
    }
  }
}
