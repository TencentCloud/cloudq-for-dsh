/** Resolve the running Harness through the official runtime-version API. */
import { pathToFileURL } from 'node:url'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'

export const DSH_RANGE = '0.2.x, 0.3.x'
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/

export function isSupportedDshVersion(version) {
  if (typeof version !== 'string') return false
  const match = VERSION.exec(version)
  if (!match || match[1] !== '0' || (match[2] !== '2' && match[2] !== '3')) return false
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

export function getDshCompatibility() {
  let version = null
  try {
    version = getDshRuntimeVersion()
  } catch {
    // Do not guess from PATH, this plugin's manifest, or a shadow runtime copy.
  }
  const supported = isSupportedDshVersion(version)
  const reason = supported ? null : version === null ? 'unknown-dsh-version' : 'unsupported-dsh-version'
  return { supported, version, reason, range: DSH_RANGE }
}

export function compatibilityMessage(compatibility) {
  if (compatibility.reason === 'unknown-dsh-version') {
    return '[dsh-cloudq] Cannot identify the running DSH version. Launch CloudQ from a DSH 0.2.x or 0.3.x Web profile.'
  }
  return `[dsh-cloudq] DSH ${compatibility.version} is not supported; CloudQ requires DSH 0.2.x or 0.3.x. Install a supported release and restart your Web profile.`
}
