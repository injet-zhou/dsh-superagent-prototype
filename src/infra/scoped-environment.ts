/** Per-tool execution environments for local repositories sharing one DSH process. */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Sandbox } from './worker-sandbox.ts'

const environments = new AsyncLocalStorage<{ env: NodeJS.ProcessEnv; sandbox?: Sandbox }>()
interface Owner { managedSession(id: string): boolean; isolationRequired(): boolean }
const installed = new WeakMap<SubprocessRuntime, { owners: Set<Owner>; restore: () => void }>()

/** Async descendants, including background launches, inherit this tool's environment. */
export function withExecutionEnvironment<T>(env: NodeJS.ProcessEnv, work: () => T, sandbox?: Sandbox): T {
  return environments.run({ env, sandbox }, work)
}

/** Install once on the host seam; unrelated DSH Sessions retain their original behavior. */
export function installScopedEnvironment(subprocess: SubprocessRuntime, managedSession: (id: string) => boolean = () => false,
  isolationRequired: () => boolean = () => false): () => void {
  let installation = installed.get(subprocess)
  if (!installation) {
    const { spawn, resolveExecutable, spawnTerminal } = subprocess
    const owners = new Set<Owner>()
    subprocess.spawn = function (spec) {
      const scope = environments.getStore()
      const sessionId = spec.env?.DSH_SESSION_ID
      if (sessionId && !scope?.sandbox && [...owners].some(owner => owner.isolationRequired() && owner.managedSession(sessionId))) {
        throw new Error('Managed session cannot launch a process outside its worker sandbox')
      }
      const merged = scope ? { ...spec, env: { ...spec.env, ...scope.env } } : spec
      return spawn.call(this, scope?.sandbox ? scope.sandbox(merged) : merged)
    }
    subprocess.resolveExecutable = function (command, env, signal) {
      const scoped = environments.getStore()?.env
      const merged = scoped ? Object.fromEntries(Object.entries({ ...env, ...scoped }).filter((entry): entry is [string, string] => entry[1] !== undefined)) : env
      return resolveExecutable.call(this, command, merged, signal)
    }
    subprocess.spawnTerminal = function (spec) {
      const sessionId = spec.env?.DSH_SESSION_ID
      if (environments.getStore() || (sessionId && [...owners].some(owner => owner.managedSession(sessionId)))) throw new Error('Interactive terminals are not supported in multi-repository Sessions; use bash or pwsh')
      return spawnTerminal.call(this, spec)
    }
    installation = { owners, restore: () => { subprocess.spawn = spawn; subprocess.resolveExecutable = resolveExecutable; subprocess.spawnTerminal = spawnTerminal } }
    installed.set(subprocess, installation)
  }
  const owner = { managedSession, isolationRequired }
  installation.owners.add(owner)
  let released = false
  return () => {
    if (released) return
    released = true
    installation.owners.delete(owner)
    if (!installation.owners.size) { installation.restore(); installed.delete(subprocess) }
  }
}
