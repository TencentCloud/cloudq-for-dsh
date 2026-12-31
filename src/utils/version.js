const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/

export function isReleaseVersion(value) {
  return typeof value === 'string' && RELEASE_VERSION.test(value)
}

/** Positive when `left` is newer; NaN when either side is not a plain x.y.z version. */
export function compareVersions(left, right) {
  if (!isReleaseVersion(left) || !isReleaseVersion(right)) return Number.NaN
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  const index = a.findIndex((part, position) => part !== b[position])
  return index === -1 ? 0 : a[index] - b[index]
}
