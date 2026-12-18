/** A temporary DSH profile with the real config editor, loader, volatile references and settings service. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Settings from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import { Config, type DeploymentConfig } from '../../src/deployment.ts'

export async function settingsProfile(initial: object, apply: (ctx: Context, config: DeploymentConfig) => void | Promise<void> = () => {},
  prepare?: (ctx: Context) => void) {
  const home = mkdtempSync(join(tmpdir(), 'superagent-profile-')), dir = join(home, 'profiles', 'test')
  const bundle = join(dir, 'node_modules', 'test-bundle')
  initProfile(dir, ['test-bundle'])
  writeFileSync(join(dir, 'cordis.yml'), '[]')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'editor', name: 'cordis:editor' }, { id: 'settings', name: 'cordis:settings' },
    { id: 'superagent', name: 'cordis:superagent' },
  ] }]))
  const profile: ProfileContext = { name: 'test', dir, home, startedBundles: ['test-bundle'], patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, overlayPaths: [], telemetryDisabledEnv: undefined }
  writeFileSync(profile.patchPath, JSON.stringify([{ id: 'superagent', config: initial }]))
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), root => {
    root.provide('profileContext', profile)
    root.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    Object.assign(root.loader.builtins, { editor: ConfigEditor, settings: Settings, superagent: { Config, apply } })
    prepare?.(root)
  })
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const entry = ctx.configEditor.entries().find(entry => entry.options.id === 'superagent')!
  const form = () => ctx.settings.describe().find(row => row.ns === 'superagent')!
  const update = (key: string, value: unknown) => ctx.settings.mutate('superagent', [{ op: 'set', path: [key], value }], form().revision)
  return { ctx, entry, form, update }
}
