import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { listPlugins, setPluginDisabled } from '../../src/plugin-manager.js'

const temporaryDirectories = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function fixture() {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-cloudq-profile-'))
  temporaryDirectories.push(profile)
  const packageDir = join(profile, 'node_modules', '@example', 'custom-plugin')
  mkdirSync(join(packageDir, 'config'), { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@example/custom-plugin'] } },
  }))
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: '@example/custom-plugin',
    dsh: { bundle: { patch: './config/plugin.patch.yml' } },
  }))
  writeFileSync(join(packageDir, 'config', 'plugin.patch.yml'), yaml.dump([
    { insert: [{ id: 'example.plugin', name: '@example/custom-plugin' }] },
  ]))
  writeFileSync(join(profile, 'cordis.patch.yml'), [
    '# user overrides',
    '- insert:',
    '    - id: user.extra',
    '      name: user-extra',
    '',
  ].join('\n'))
  return { profile, baseUrl: pathToFileURL(`${profile}/`).href }
}

describe('profile plugin manager', () => {
  it('loads scoped bundles and their declared custom patch path', () => {
    const { baseUrl } = fixture()
    expect(listPlugins(baseUrl)).toEqual([{
      id: 'example.plugin',
      name: '@example/custom-plugin',
      bundle: '@example/custom-plugin',
      disabled: false,
      self: false,
    }])
  })

  it('atomically toggles an override without discarding unrelated patch blocks', () => {
    const { profile, baseUrl } = fixture()
    expect(setPluginDisabled(baseUrl, 'example.plugin', true)).toEqual({
      ok: true,
      id: 'example.plugin',
      disabled: true,
    })

    const patchPath = join(profile, 'cordis.patch.yml')
    const afterDisable = yaml.load(readFileSync(patchPath, 'utf8'))
    expect(afterDisable).toContainEqual({
      insert: [{ id: 'user.extra', name: 'user-extra' }],
    })
    expect(afterDisable).toContainEqual({ id: 'example.plugin', disabled: true })
    expect(listPlugins(baseUrl)[0].disabled).toBe(true)

    setPluginDisabled(baseUrl, 'example.plugin', false)
    const afterEnable = yaml.load(readFileSync(patchPath, 'utf8'))
    expect(afterEnable).toEqual([{
      insert: [{ id: 'user.extra', name: 'user-extra' }],
    }])
  })

  it('loads patch arrays and deduplicates inserted entry ids without treating overrides as entries', () => {
    const { profile, baseUrl } = fixture()
    const packageDir = join(profile, 'node_modules/@example/custom-plugin')
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
      name: '@example/custom-plugin',
      dsh: { bundle: { patch: ['./config/plugin.patch.yml', './config/extra.patch.yml'] } },
    }))
    writeFileSync(join(packageDir, 'config/extra.patch.yml'), yaml.dump([
      { id: 'example.plugin', name: '@example/custom-plugin' },
      { id: 'example.missing', name: '@example/missing' },
      { insert: [{ id: 'example.extra', name: '@example/extra' }] },
    ]))
    expect(listPlugins(baseUrl).map(plugin => plugin.id)).toEqual(['example.plugin', 'example.extra'])
    setPluginDisabled(baseUrl, 'example.extra', true)
    expect(listPlugins(baseUrl).find(plugin => plugin.id === 'example.extra').disabled).toBe(true)
  })

  it('does not grant third-party ownership of core overrides or nonexistent ids', async () => {
    const { profile, baseUrl } = fixture()
    const patchFile = join(profile, 'node_modules/@example/custom-plugin/config/plugin.patch.yml')
    const patches = [
      { insert: [{ id: 'example.plugin', name: '@example/custom-plugin' }] },
      { id: 'webserver', name: '@deepseek-ai/dsh-host-webserver', config: { port: 3080 } },
      { id: 'example.missing', name: '@example/missing' },
    ]
    writeFileSync(patchFile, yaml.dump(patches))

    // Exercise the actual parser used by the installed Harness, not a fixture
    // that incorrectly creates rows from non-insert patches.
    const require = createRequire(import.meta.url)
    const dsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))
    const boot = createRequire(dsh.resolve('@deepseek-ai/dsh-app-boot/package.json'))
    const { applyEntryPatches } = await import(pathToFileURL(boot.resolve('@deepseek-ai/cordis-plugin-include')).href)
    const warnings = []
    const core = { id: 'webserver', name: '@deepseek-ai/dsh-host-webserver' }
    // Make core ownership explicit instead of depending on ambient runtime
    // packages that may differ between isolated Node22 and Node24 test trees.
    const corePackage = join(profile, 'node_modules/@deepseek-ai/dsh-web-app')
    mkdirSync(corePackage, { recursive: true })
    writeFileSync(join(corePackage, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: 'core.yml' } } }))
    writeFileSync(join(corePackage, 'core.yml'), yaml.dump([{ insert: [core] }]))
    const composed = applyEntryPatches([core], patches, (...args) => warnings.push(args))
    expect(composed.map(row => row.id)).toEqual(['webserver', 'example.plugin'])
    expect(composed[0].config).toEqual({ port: 3080 })
    expect(warnings).toContainEqual(['patch: entry %C not found', 'example.missing'])

    expect(listPlugins(baseUrl).map(plugin => plugin.id)).toEqual(['example.plugin'])
    const userPatch = join(profile, 'cordis.patch.yml')
    const before = readFileSync(userPatch, 'utf8')
    for (const [id, expected] of [
      ['webserver', { statusCode: 403, code: 'protected-plugin', message: 'Core DSH entries cannot be managed through CloudQ.' }],
      ['example.missing', { code: 'unknown-plugin', message: 'Unknown plugin entry: example.missing' }],
    ]) {
      let failure
      try { setPluginDisabled(baseUrl, id, true) } catch (error) { failure = error }
      expect(failure).toMatchObject(expected)
      expect(readFileSync(userPatch, 'utf8')).toBe(before)
    }
  })

  it('protects runtime core insert identities including nested groups and patch arrays', () => {
    const { profile, baseUrl } = fixture()
    const runtime = join(profile, 'runtime')
    const installAnchor = join(runtime, 'package.json')
    const base = join(runtime, 'node_modules/@deepseek-ai/dsh-base')
    const web = join(runtime, 'node_modules/@deepseek-ai/dsh-web-app')
    mkdirSync(base, { recursive: true })
    mkdirSync(web, { recursive: true })
    writeFileSync(join(base, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: ['first.yml', 'second.yml'] } } }))
    writeFileSync(join(base, 'first.yml'), yaml.dump([{ insert: [{
      id: 'core-group', name: 'cordis:group', group: true, config: [{
        id: 'core-nested-group', name: 'cordis:group', group: true,
        config: [{ id: 'arbitrary-deep-core-id', name: '@example/core' }],
      }],
    }] }]))
    writeFileSync(join(base, 'second.yml'), yaml.dump([
      { insert: [{ id: 'another-core-id', name: '@example/core-two' }] },
      { id: 'not-inserted-core', name: '@example/not-a-core-row' },
    ]))
    writeFileSync(join(web, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: 'web.yml' } } }))
    writeFileSync(join(web, 'web.yml'), '- insert:\n    - id: webserver\n      name: "@deepseek-ai/dsh-host-webserver"\n      disabled: !!js "throw new Error(\'must never evaluate\')"\n')

    // A stale profile shadow must not replace launch-runtime core identities.
    const shadow = join(profile, 'node_modules/@deepseek-ai/dsh-base')
    mkdirSync(shadow, { recursive: true })
    writeFileSync(join(shadow, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: 'shadow.yml' } } }))
    writeFileSync(join(shadow, 'shadow.yml'), yaml.dump([{ insert: [{ id: 'profile-shadow-only', name: '@example/shadow' }] }]))
    const coreIds = ['webserver', 'core-group', 'core-nested-group', 'arbitrary-deep-core-id', 'another-core-id']
    const optionalIds = ['example.plugin', 'profile-shadow-only', 'not-inserted-core']
    writeFileSync(join(profile, 'node_modules/@example/custom-plugin/config/plugin.patch.yml'), yaml.dump([
      { insert: [...coreIds, ...optionalIds].map(id => ({ id, name: '@example/custom-plugin' })) },
    ]))
    expect(listPlugins(baseUrl, installAnchor).map(plugin => plugin.id)).toEqual(optionalIds)
    const userPatch = join(profile, 'cordis.patch.yml')
    const before = readFileSync(userPatch, 'utf8')
    for (const id of coreIds) {
      for (const disabled of [true, false]) {
        expect(() => setPluginDisabled(baseUrl, id, disabled, installAnchor)).toThrow('Core DSH entries')
        try { setPluginDisabled(baseUrl, id, disabled, installAnchor) } catch (error) {
          expect(error).toMatchObject({ statusCode: 403, code: 'protected-plugin' })
        }
        expect(readFileSync(userPatch, 'utf8')).toBe(before)
      }
    }
    setPluginDisabled(baseUrl, 'example.plugin', true, installAnchor)
    expect(listPlugins(baseUrl, installAnchor).find(plugin => plugin.id === 'example.plugin').disabled).toBe(true)
  })

  it('keeps optional plugin management when core packages cannot be resolved', () => {
    const { profile, baseUrl } = fixture()
    const installAnchor = join(profile, 'missing-runtime/package.json')
    expect(listPlugins(baseUrl, installAnchor).map(plugin => plugin.id)).toEqual(['example.plugin'])
    setPluginDisabled(baseUrl, 'example.plugin', true, installAnchor)
    expect(listPlugins(baseUrl, installAnchor)[0].disabled).toBe(true)
  })

  it('preserves old callers and protects profile-local core ids without an explicit anchor', () => {
    const { profile, baseUrl } = fixture()
    const core = join(profile, 'node_modules/@deepseek-ai/dsh-web-app')
    mkdirSync(core, { recursive: true })
    writeFileSync(join(core, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: 'core.yml' } } }))
    writeFileSync(join(core, 'core.yml'), yaml.dump([{ insert: [{ id: 'webserver', name: '@example/core' }] }]))
    writeFileSync(join(profile, 'node_modules/@example/custom-plugin/config/plugin.patch.yml'), yaml.dump([
      { insert: [{ id: 'example.plugin', name: '@example/custom-plugin' }, { id: 'webserver', name: '@example/collision' }] },
    ]))
    expect(listPlugins(baseUrl).map(plugin => plugin.id)).toEqual(['example.plugin'])
    expect(() => setPluginDisabled(baseUrl, 'webserver', true)).toThrow('Core DSH entries')
  })

  it('rejects unknown plugin ids', () => {
    const { baseUrl } = fixture()
    expect(() => setPluginDisabled(baseUrl, 'missing.plugin', true))
      .toThrow('Unknown plugin entry')
  })
})
