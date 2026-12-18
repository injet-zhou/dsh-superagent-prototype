import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Config, type Machine } from '../src/deployment.ts'
import { apply, inject } from '../src/index.ts'
import { settingsProfile } from './fixtures/profile.ts'

// Entry-point tests stub both composition roots; service behavior has integration coverage separately.
vi.mock('../src/app/applications/service.ts', () => ({ Applications: class {
  async start() {}
  async close() {}
  runningIds() { return [] }
  isManaged() { return false }
  hasApplications() { return false }
  assertRepositoriesRetained() {}
  validateRepository() {}
} }))

// Stub Runtime to capture the resolved Machine settings and restart callback.
const runtimes = vi.hoisted(() => [] as { machine: Machine; restart: () => void; options: import('../src/app/runtime.ts').RuntimeOptions; stop: () => Promise<void> }[])
vi.mock('../src/app/runtime.ts', () => ({ Runtime: class {
  ready = Promise.resolve()
  constructor(_ctx: unknown, readonly machine: Machine, readonly restart: () => void, readonly options: import('../src/app/runtime.ts').RuntimeOptions) { runtimes.push(this) }
  configured() { return true }
  async stop() {}
} }))
function provideDependencies(ctx: Context) {
  const subprocess = { spawn: vi.fn(), resolveExecutable: vi.fn(), spawnTerminal: vi.fn() } satisfies Pick<Context['subprocess'], 'spawn' | 'resolveExecutable' | 'spawnTerminal'>
  for (const name of inject) ctx.reflect.provide(name, name === 'subprocess' ? subprocess : {})
}

function context() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  provideDependencies(ctx)
  const describe = vi.fn(() => [])
  ctx.reflect.provide('settings', { configure: () => () => {}, describe })
  vi.spyOn(ctx, 'on')
  vi.spyOn(ctx, 'inject')
  vi.spyOn(ctx, 'isolate')
  return { ctx, describe }
}

const profile = () => settingsProfile({ stateDir: '/srv/state', promptMaxChars: 5000 }, apply, provideDependencies)

it('reads a committed limit without a restart and suppresses the generated settings page', async () => {
  const { entry, form, update } = await profile()
  const { machine } = runtimes.at(-1)!
  const fiber = entry.fiber
  expect(form().autoGenerate).toBe(false)
  expect(machine.promptMaxChars.get()).toBe(5000)
  await update('promptMaxChars', 8000)
  expect(machine.promptMaxChars.get()).toBe(8000)
  expect(entry.fiber === fiber).toBe(true)
})

it('dynamically reconciles repository changes without restarting the plugin and mounts the saved repository list', async () => {
  const { update, form } = await profile()
  const primary = runtimes.at(-1)!
  const stop = vi.spyOn(primary, 'stop')
  for (const repositories of [[{ id: 'backend', name: 'Backend' }], []]) {
    await update('repositories', repositories)
    expect(form().value).toMatchObject({ repositories })
    await vi.waitFor(() => expect(primary.options.repositories!().map(entry => entry.id)).toEqual(['default', ...repositories.map(entry => entry.id)]))
    expect(stop).not.toHaveBeenCalled()
  }
})

it('keeps the DSH settings response available when configuration persistence outlasts one timer turn', async () => {
  const { ctx, form, update } = await profile()
  const edit = ctx.configEditor.edit.bind(ctx.configEditor)
  vi.spyOn(ctx.configEditor, 'edit').mockImplementation(async (...args) => {
    await edit(...args)
    await new Promise(resolve => setTimeout(resolve, 10))
  })
  const primary = runtimes.at(-1)!
  const stop = vi.spyOn(primary, 'stop')
  const repositories = [{ id: 'backend', name: 'Backend' }]
  await update('repositories', repositories)
  expect(form().value).toMatchObject({ repositories })
  expect(primary.options.repositories!().map(entry => entry.id)).toEqual(['default', 'backend'])
  expect(stop).not.toHaveBeenCalled()
})

it('asks DSH to read its settings entry again once a restart it started finished', async () => {
  const { ctx, describe } = context()
  let finish = () => {}
  vi.spyOn(ctx.fiber, 'restart').mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  await apply(ctx, Config({ stateDir: '/srv/state' }))
  // Saving a Source account change restarts dsh-superagent, which re-runs setup and refreshes the settings descriptor.
  runtimes.at(-1)!.restart()
  await Promise.resolve()
  expect(describe).not.toHaveBeenCalled()
  finish()
  await vi.waitFor(() => { expect(describe).toHaveBeenCalledTimes(1) })
})

it('refuses keys of the previous configuration before registering anything', async () => {
  const { ctx } = context()
  const previous = { stateDir: '/srv/state', github: { cli: 'gh' } }
  await expect(apply(ctx, Config(previous))).rejects.toThrow('github (now on the GitHub Source)')
  expect(ctx.on).not.toHaveBeenCalled()
  expect(ctx.inject).not.toHaveBeenCalled()
})

it('adds isolated local repositories without relocating the existing default state', async () => {
  const { ctx } = context()
  const before = runtimes.length
  const { subprocess } = ctx
  const { spawn } = subprocess
  await apply(ctx, Config({ stateDir: '/srv/state', repositories: [{ id: 'backend', name: 'Backend' }] }))
  await vi.waitFor(() => expect(runtimes.length).toBe(before + 2))
  const [primary, backend] = runtimes.slice(before)
  expect(primary!.machine.stateDir).toBe('/srv/state')
  expect(ctx.subprocess.spawn).not.toBe(spawn)
  expect(backend!.machine).toMatchObject({ stateDir: '/srv/state/repositories/backend', repositoryId: 'backend' })
  expect(ctx.isolate).toHaveBeenCalledExactlyOnceWith('orchestrator')
  expect(primary!.options.repositories!().map(entry => entry.id)).toEqual(['default', 'backend'])
  expect(primary!.options.slots).toBe(backend!.options.slots)
  await ctx.fiber.dispose()
  expect(subprocess.spawn).toBe(spawn)
})

it('rejects duplicate and reserved repository IDs before mounting any services', async () => {
  for (const repositories of [[{ id: 'default' }], [{ id: 'backend' }, { id: 'backend' }]]) {
    const { ctx } = context()
    await expect(apply(ctx, Config({ stateDir: '/srv/state', repositories }))).rejects.toThrow('duplicate repository id')
    expect(ctx.inject).not.toHaveBeenCalled()
  }
})
