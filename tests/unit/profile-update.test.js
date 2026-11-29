import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadProfileOperations, runProfileUpdate, UPDATE_TIMEOUT_MS } from '../../src/utils/profile-update.js'

const directories = []
afterEach(() => {
  vi.useRealTimers()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function context(version = '0.2.2-rc.5') {
  const root = mkdtempSync(join(tmpdir(), 'cloudq-update-'))
  directories.push(root)
  const runtime = join(root, 'runtime')
  const dir = join(root, 'profile')
  const appBoot = join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot')
  mkdirSync(appBoot, { recursive: true })
  mkdirSync(dir)
  writeFileSync(join(appBoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version }))
  const profile = { name: 'custom-web', dir, installAnchor: join(runtime, 'package.json'), cwd: root, home: join(root, 'home') }
  const unload = new Set()
  const ctx = {
    profileContext: profile,
    get: name => name === 'profileContext' ? profile : undefined,
    effect: vi.fn(factory => {
      const dispose = factory()
      unload.add(dispose)
      return () => { if (unload.delete(dispose)) dispose() }
    }),
  }
  return { ctx, profile, root, unload: () => { for (const dispose of [...unload]) { unload.delete(dispose); dispose() } } }
}

function operationsFixture(directory, marker) {
  const packageDir = join(directory, 'node_modules/@deepseek-ai/dsh-plugin-manager')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-plugin-manager', type: 'module', exports: { './operations': './operations.js' },
  }))
  // No actual package operation is ever executed by this fixture.
  writeFileSync(join(packageDir, 'operations.js'), `export const marker = ${JSON.stringify(marker)}; export async function runPluginCommand() { return { exitCode: 0 }; }`)
}

const settle = async () => { for (let index = 0; index < 12; index++) await Promise.resolve() }

describe('transactional DSH profile self-update', () => {
  it('resolves the public API from the launch runtime rather than a profile shadow', async () => {
    const { profile } = context('0.2.0-rc.1')
    operationsFixture(join(profile.installAnchor, '..'), 'runtime')
    operationsFixture(profile.dir, 'shadow')
    expect((await loadProfileOperations(profile)).marker).toBe('runtime')
  })

  it.each(['0.2.0-rc.1', '0.2.2-rc.5'])('delegates preflight and rollback through the public API on %s', async version => {
    const { ctx, profile } = context(version)
    const runPluginCommand = vi.fn(async () => ({ exitCode: 0 }))
    const loadOperations = vi.fn(async () => ({ runPluginCommand }))
    await runProfileUpdate(ctx, { loadOperations })
    expect(loadOperations).toHaveBeenCalledWith(profile)
    expect(runPluginCommand).toHaveBeenCalledOnce()
    const [locations, args, options] = runPluginCommand.mock.calls[0]
    expect(locations).toEqual({ profile: profile.name, dir: profile.dir, installAnchor: profile.installAnchor, cwd: profile.cwd, home: profile.home })
    expect(args).toEqual(['add', 'dsh-cloudq@latest', '--registry=https://registry.npmjs.org/'])
    expect(options).toMatchObject({ execution: 'service', outputBytes: 65536, activateNewBundles: false,
      lockWaitMs: 120000, lookupTimeoutMs: 8000, idleTimeoutMs: 120000 })
    expect(options.signal).toBeInstanceOf(AbortSignal)
  })

  it('preserves a launcher-owned package-manager invocation', async () => {
    const { ctx, profile } = context()
    profile.packageManager = { command: '/bundled/node', args: ['/bundled/pnpm.cjs'], env: { DSH_PACKAGE_RUNTIME: 'owned' } }
    const runPluginCommand = vi.fn(async () => ({ exitCode: 0 }))
    await runProfileUpdate(ctx, { loadOperations: async () => ({ runPluginCommand }) })
    expect(runPluginCommand.mock.calls[0][2]).toMatchObject(profile.packageManager)
  })

  it('propagates target engines.dsh rejection and never retries via a raw installer', async () => {
    const { ctx } = context()
    const runPluginCommand = vi.fn(async () => ({ exitCode: 1, incompatible: [{
      name: 'dsh-cloudq', version: '0.5.0', runtimeVersion: '0.2.2-rc.5', requirements: { 'engines.dsh': '>=0.3.0' },
    }] }))
    const loadOperations = vi.fn(async () => ({ runPluginCommand }))
    await expect(runProfileUpdate(ctx, { loadOperations })).rejects.toMatchObject({ statusCode: 409, code: 'update-incompatible' })
    expect(runPluginCommand).toHaveBeenCalledOnce()
    expect(loadOperations).toHaveBeenCalledOnce()
  })

  it('fails closed when the official API is missing', async () => {
    const { ctx } = context()
    await expect(runProfileUpdate(ctx)).rejects.toMatchObject({ statusCode: 503, code: 'update-unavailable' })
  })

  it.each(['0.1.1-rc.2', '0.3.0-alpha.1'])('does not invoke an update on unsupported runtime %s', async version => {
    const { ctx } = context(version)
    const loadOperations = vi.fn()
    await expect(runProfileUpdate(ctx, { loadOperations })).rejects.toMatchObject({ statusCode: 409, code: 'update-incompatible-runtime' })
    expect(loadOperations).not.toHaveBeenCalled()
  })

  it('does not update without a trusted active profile', async () => {
    const loadOperations = vi.fn()
    await expect(runProfileUpdate({ get: () => undefined }, { loadOperations })).rejects.toMatchObject({ code: 'profile-unavailable' })
    expect(loadOperations).not.toHaveBeenCalled()
  })

  it('does not expose package-manager output or thrown credential text', async () => {
    const { ctx } = context()
    const secret = 'fake-token'
    const runPluginCommand = vi.fn(async () => ({ exitCode: 1, output: secret }))
    await expect(runProfileUpdate(ctx, { loadOperations: async () => ({ runPluginCommand }) }))
      .rejects.toMatchObject({ code: 'update-failed', message: expect.not.stringContaining(secret) })
    runPluginCommand.mockRejectedValue(new Error(secret))
    await expect(runProfileUpdate(ctx, { loadOperations: async () => ({ runPluginCommand }) }))
      .rejects.toMatchObject({ code: 'update-failed', message: expect.not.stringContaining(secret) })
  })

  it('keeps a hard 120 second bound and cancels the official operation', async () => {
    vi.useFakeTimers()
    const { ctx } = context()
    let signal
    const runPluginCommand = vi.fn(async (_, __, options) => {
      signal = options.signal
      return new Promise(() => {})
    })
    const operation = runProfileUpdate(ctx, { loadOperations: async () => ({ runPluginCommand }) })
    const failure = expect(operation).rejects.toMatchObject({ statusCode: 504, code: 'update-timeout' })
    await settle()
    await vi.advanceTimersByTimeAsync(UPDATE_TIMEOUT_MS)
    await failure
    expect(signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start a late API load after timeout', async () => {
    vi.useFakeTimers()
    const { ctx } = context()
    let resolve
    const runPluginCommand = vi.fn()
    const operation = runProfileUpdate(ctx, { loadOperations: () => new Promise(done => { resolve = done }) })
    const failure = expect(operation).rejects.toMatchObject({ code: 'update-timeout' })
    await vi.advanceTimersByTimeAsync(UPDATE_TIMEOUT_MS)
    await failure
    resolve({ runPluginCommand })
    await settle()
    expect(runPluginCommand).not.toHaveBeenCalled()
  })

  it('cancels on plugin unload and never reports a late result as success', async () => {
    const env = context()
    let resolve
    let signal
    const operation = runProfileUpdate(env.ctx, { loadOperations: async () => ({
      runPluginCommand: async (_, __, options) => { signal = options.signal; return new Promise(done => { resolve = done }) },
    }) })
    await settle()
    env.unload()
    expect(signal.aborted).toBe(true)
    resolve({ exitCode: 0 })
    await expect(operation).rejects.toMatchObject({ statusCode: 503, code: 'update-cancelled' })
  })
})
