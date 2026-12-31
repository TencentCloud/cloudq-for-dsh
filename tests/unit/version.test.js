import { describe, expect, it } from 'vitest'
import { compareVersions } from '../../src/utils/version.js'

describe('release version ordering', () => {
  it.each([
    ['0.7.0', '0.6.0', 1], ['0.10.0', '0.9.9', 1], ['1.0.0', '0.99.0', 1],
    ['0.6.0', '0.6.0', 0], ['0.6.0', '0.6.1', -1],
  ])('compares %s with %s', (left, right, expected) => {
    expect(Math.sign(compareVersions(left, right))).toBe(expected)
  })

  it.each([null, undefined, '', 'latest', '1.2', '1.2.3-rc.1'])('rejects %s, which is not a published release version', (value) => {
    expect(compareVersions(value, '0.6.0')).toBeNaN()
  })
})
