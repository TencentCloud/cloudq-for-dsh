/** Resolve the running Harness, never the plugin's development dependencies. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DSH_RANGE = '0.2.x, 0.3.x, 0.4.x'
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/

export function isSupportedDshVersion(version) {
  if (typeof version !== 'string') return false
  const match = VERSION.exec(version)
  if (!match || match[1] !== '0' || !['2', '3', '4'].includes(match[2])) return false
  return !match[4]?.split('.').some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))
}

function profileContext(ctx) {
  return typeof ctx.get === 'function' ? ctx.get('profileContext') : ctx.profileContext
}

export function getProfileBaseUrl(ctx) {
  const profile = profileContext(ctx)
  return typeof profile?.dir === 'string'
    ? pathToFileURL(`${profile.dir}/`).href
    : ctx.baseUrl
}

function readRuntimeVersion(anchor) {
  const require = createRequire(anchor)
  // app-boot is the official runtime-version authority, including packaged apps.
  const manifestPath = require.resolve('@deepseek-ai/dsh-app-boot/package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return manifest.name === '@deepseek-ai/dsh-app-boot' && typeof manifest.version === 'string'
    ? manifest.version
    : null
}

export function getDshCompatibility(ctx) {
  const profile = profileContext(ctx)
  let version = null
  try {
    const anchor = typeof profile?.installAnchor === 'string'
      ? profile.installAnchor
      : typeof profile?.dir === 'string'
        ? join(profile.dir, 'package.json')
        : ctx.baseUrl
    if (anchor) version = readRuntimeVersion(anchor)
  } catch {
    // Do not guess from PATH, this plugin's manifest, or a shadow runtime copy.
  }
  const supported = isSupportedDshVersion(version)
  const reason = supported ? null : version === null ? 'unknown-dsh-version' : 'unsupported-dsh-version'
  return { supported, version, reason, range: DSH_RANGE }
}

export function compatibilityMessage(compatibility) {
  if (compatibility.reason === 'unknown-dsh-version') {
    return '[dsh-cloudq] Cannot identify the running DSH version. Launch CloudQ from a DSH 0.2.x, 0.3.x or 0.4.x Web profile.'
  }
  return `[dsh-cloudq] DSH ${compatibility.version} is not supported; CloudQ requires DSH 0.2.x, 0.3.x or 0.4.x. Install a supported release and restart your Web profile.`
}
