/** Self-update through the running Harness's public, transactional package API. */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HttpError } from '../http.js'
import { getDshCompatibility } from './dsh-compatibility.js'
import { isReleaseVersion } from './version.js'

export const UPDATE_TIMEOUT_MS = 120_000

/** Resolve from the launcher, never from CloudQ's own dependency tree. */
export async function loadProfileOperations(profile) {
  try {
    const require = createRequire(profile.installAnchor)
    const path = require.resolve('@deepseek-ai/dsh-plugin-manager/operations')
    const operations = await import(pathToFileURL(path).href)
    if (typeof operations.runPluginCommand !== 'function') throw new Error('Missing package operation')
    return operations
  } catch {
    throw new HttpError(503, 'update-unavailable', 'The running DSH package-management API is unavailable. Use the DSH plugin CLI to update CloudQ.')
  }
}

async function installedVersion(profile) {
  try {
    return JSON.parse(await readFile(join(profile.dir, 'node_modules/dsh-cloudq/package.json'), 'utf8')).version
  } catch {
    return null
  }
}

/**
 * Keep target-version preflight, write locking and rollback owned by DSH.
 * The exact version matters: with `@latest`, pnpm silently installs an older
 * release while the newest one is inside its minimumReleaseAge window.
 */
export async function runProfileUpdate(ctx, version, { loadOperations = loadProfileOperations } = {}) {
  if (!isReleaseVersion(version)) {
    throw new HttpError(409, 'update-not-available', '没有可安装的新版本。')
  }
  const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : ctx.profileContext
  if (!profile || typeof profile.name !== 'string' || !profile.name
    || typeof profile.dir !== 'string' || !isAbsolute(profile.dir)
    || typeof profile.installAnchor !== 'string' || !isAbsolute(profile.installAnchor)) {
    throw new HttpError(503, 'profile-unavailable', 'The active DSH profile is unavailable.')
  }
  if (!getDshCompatibility(ctx).supported) {
    throw new HttpError(409, 'update-incompatible-runtime', 'Update CloudQ from a supported DSH 0.2.x, 0.3.x or 0.4.x profile.')
  }

  const controller = new AbortController()
  let timedOut = false
  let timer
  const stopLifetime = ctx.effect(() => () => controller.abort(), 'dsh-cloudq: cancel profile update on unload')
  const timeoutError = () => new HttpError(504, 'update-timeout', 'CloudQ update timed out. Check the DSH package-manager diagnostics before retrying.')
  try {
    const operation = (async () => {
      const operations = await loadOperations(profile)
      // A timed-out import must not start package management later.
      controller.signal.throwIfAborted()
      return operations.runPluginCommand({
        profile: profile.name,
        dir: profile.dir,
        installAnchor: profile.installAnchor,
        cwd: profile.cwd ?? profile.dir,
        home: profile.home,
      }, ['add', `dsh-cloudq@${version}`, '--registry=https://registry.npmjs.org/'], {
        ...(profile.packageManager ?? {}),
        execution: 'service',
        signal: controller.signal,
        outputBytes: 64 * 1024,
        activateNewBundles: false,
        lockWaitMs: UPDATE_TIMEOUT_MS,
        lookupTimeoutMs: 8000,
        idleTimeoutMs: UPDATE_TIMEOUT_MS,
      })
    })()
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(timeoutError())
      }, UPDATE_TIMEOUT_MS)
    })
    const result = await Promise.race([operation, deadline])
    if (controller.signal.aborted) throw new Error('Update cancelled')
    if (result?.timedOut) throw timeoutError()
    if (Array.isArray(result?.incompatible) && result.incompatible.length > 0) {
      throw new HttpError(409, 'update-incompatible', 'DSH rejected the CloudQ update as incompatible. Check the DSH package-manager diagnostics before retrying.')
    }
    if (result?.exitCode !== 0 && String(result?.output).includes('ERR_PNPM_NO_MATURE_MATCHING_VERSION')) {
      throw new HttpError(409, 'update-too-new', '新版本刚发布，当前 pnpm 设置暂不允许安装，请稍后再试。')
    }
    if (result?.exitCode !== 0) {
      throw new HttpError(502, 'update-failed', 'CloudQ update failed. Review the DSH package-manager diagnostics or use the DSH plugin CLI.')
    }
    if (await installedVersion(profile) !== version) {
      throw new HttpError(502, 'update-not-applied', '新版本没有安装成功，当前版本不受影响，请稍后再试。')
    }
  } catch (error) {
    if (timedOut) throw timeoutError()
    if (error instanceof HttpError) throw error
    if (controller.signal.aborted) {
      throw new HttpError(503, 'update-cancelled', 'CloudQ update was cancelled because its DSH plugin was unloaded.')
    }
    throw new HttpError(502, 'update-failed', 'CloudQ update failed. Review the DSH package-manager diagnostics or use the DSH plugin CLI.')
  } finally {
    clearTimeout(timer)
    stopLifetime()
  }
}
