import { afterEach, describe, expect, it, vi } from 'vitest'
import { pathToFileURL } from 'node:url'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { getDshCompatibility, getProfileBaseUrl, isSupportedDshVersion } from '../../src/utils/dsh-compatibility.js'

vi.mock('@deepseek-ai/dsh-app-boot', () => ({ getDshRuntimeVersion: vi.fn() }))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('DSH 0.2/0.3 series boundary', () => {
  it.each([
    '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.1', '0.2.1-alpha.5',
    '0.2.1-rc.1', '0.2.1-rc.5', '0.2.2-alpha.2', '0.2.2-alpha.3',
    '0.2.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.3', '0.2.0', '0.2.99+build.123',
    '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.1-rc.2',
  ])('accepts %s, including prereleases', (version) => {
    expect(isSupportedDshVersion(version)).toBe(true)
  })

  it.each([null, undefined, '', '0.1.9', '0.4.0-alpha.1', '1.2.0', '0.2.x', '0.2', 'v0.2.2', '0.2.01', '0.2.1-rc.01', '0.2.1-'])('rejects invalid or out-of-series version %s', (version) => {
    expect(isSupportedDshVersion(version)).toBe(false)
  })

  it('resolves the running version through the official runtime API', () => {
    getDshRuntimeVersion.mockReturnValue('0.3.0-rc.4')
    expect(getDshCompatibility({})).toEqual({ supported: true, version: '0.3.0-rc.4', reason: null, range: '0.2.x, 0.3.x' })
  })

  it('reports an unsupported runtime version', () => {
    getDshRuntimeVersion.mockReturnValue('0.1.1-rc.2')
    expect(getDshCompatibility({})).toMatchObject({ supported: false, version: '0.1.1-rc.2', reason: 'unsupported-dsh-version' })
  })

  it('fails closed when the official runtime API throws', () => {
    getDshRuntimeVersion.mockImplementation(() => { throw new Error('boom') })
    expect(getDshCompatibility({})).toMatchObject({ supported: false, version: null, reason: 'unknown-dsh-version' })
  })

  it('resolves the profile base URL from the profile directory', () => {
    const dir = '/tmp/profile-dir'
    const ctx = { baseUrl: 'http://fallback', profileContext: { dir } }
    expect(getProfileBaseUrl(ctx)).toBe(pathToFileURL(`${dir}/`).href)
    expect(getProfileBaseUrl({ baseUrl: 'http://fallback' })).toBe('http://fallback')
  })
})
