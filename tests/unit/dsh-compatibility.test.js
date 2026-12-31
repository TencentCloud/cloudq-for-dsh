import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getDshCompatibility, getProfileBaseUrl, isSupportedDshVersion } from '../../src/utils/dsh-compatibility.js'

const directories = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function runtime(version) {
  const directory = mkdtempSync(join(tmpdir(), 'cloudq-version-'))
  directories.push(directory)
  const packageDirectory = join(directory, 'node_modules/@deepseek-ai/dsh-app-boot')
  mkdirSync(packageDirectory, { recursive: true })
  writeFileSync(join(packageDirectory, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version }))
  return directory
}

describe('DSH 0.2/0.3/0.4 series boundary', () => {
  it.each([
    '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.1', '0.2.1-alpha.5',
    '0.2.1-rc.1', '0.2.1-rc.5', '0.2.2-alpha.2', '0.2.2-alpha.3',
    '0.2.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.3', '0.2.0', '0.2.99+build.123',
    '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.1-rc.2',
    '0.4.0-alpha.1', '0.4.0-rc.2', '0.4.1-alpha.1',
  ])('accepts %s, including prereleases', (version) => {
    expect(isSupportedDshVersion(version)).toBe(true)
  })

  it.each([null, undefined, '', '0.1.9', '0.5.0-alpha.1', '1.4.0', '0.2.x', '0.2', 'v0.2.2', '0.2.01', '0.2.1-rc.01', '0.2.1-'])('rejects invalid or out-of-series version %s', (version) => {
    expect(isSupportedDshVersion(version)).toBe(false)
  })

  it('uses the launch anchor, not an outdated profile shadow runtime', () => {
    const host = runtime('0.2.0-rc.1')
    const shadow = runtime('0.1.1-rc.2')
    const ctx = { baseUrl: pathToFileURL(`${shadow}/`).href, profileContext: { installAnchor: join(host, 'package.json'), dir: shadow } }
    expect(getDshCompatibility(ctx)).toEqual({ supported: true, version: '0.2.0-rc.1', reason: null, range: '0.2.x, 0.3.x, 0.4.x' })
    expect(getProfileBaseUrl(ctx)).toBe(pathToFileURL(`${shadow}/`).href)
  })

  it('does not fall back to a misleading profile when the launch anchor is invalid', () => {
    const shadow = runtime('0.2.2-rc.5')
    const ctx = { baseUrl: pathToFileURL(`${shadow}/`).href, profileContext: { installAnchor: 'https://invalid.example/package.json', dir: shadow } }
    expect(getDshCompatibility(ctx)).toMatchObject({ supported: false, version: null, reason: 'unknown-dsh-version' })
  })

  it('can identify an older runtime from the profile anchor to explain upgrade requirements', () => {
    const directory = runtime('0.1.1-rc.2')
    expect(getDshCompatibility({ baseUrl: pathToFileURL(`${directory}/`).href })).toMatchObject({ supported: false, version: '0.1.1-rc.2', reason: 'unsupported-dsh-version' })
  })

  it('fails closed instead of reading this plugin development installation', () => {
    expect(getDshCompatibility({})).toMatchObject({ supported: false, version: null, reason: 'unknown-dsh-version' })
  })
})
