import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { describe, expect, it, vi } from 'vitest'
import { assertDisposedRoutes, createAuthenticatedClient, createProcessLog, isolatedEnvironment, KNOWN_BROKEN_RELEASES,
  parseOptions, readBootGraph, redactSecrets, RELEASE_MATRIX, safeError } from '../../scripts/check-dsh-compatibility.mjs'

describe('zero-install DSH compatibility runner', () => {
  it('keeps the verified 35-release inventory distinct from runtime test results', () => {
    expect(RELEASE_MATRIX).toHaveLength(35)
    expect(new Set(RELEASE_MATRIX).size).toBe(35)
    expect(RELEASE_MATRIX).toEqual(expect.arrayContaining(['0.2.0-rc.1', '0.2.1-alpha.1', '0.2.2-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-rc.5', '0.4.0-rc.2', '0.4.1-alpha.1']))
  })

  it('gates CI on the newest working release of each DSH patch series', () => {
    const newest = new Map()
    for (const version of RELEASE_MATRIX) {
      if (!Object.hasOwn(KNOWN_BROKEN_RELEASES, version)) newest.set(version.split('-')[0], version)
    }
    const workflow = yaml.load(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))
    expect(workflow.jobs['dsh-compatibility'].strategy.matrix.dsh).toEqual([...newest.values()])
    expect([...newest.keys()]).toEqual(['0.2.0', '0.2.1', '0.2.2', '0.2.3', '0.3.0', '0.4.0', '0.4.1'])
  })

  it('requires a fixed installation and expected version', () => {
    expect(() => parseOptions([])).toThrow('Usage:')
    expect(() => parseOptions(['--runtime-root', '/tmp/runtime', '--expected-version', 'latest'])).toThrow('exact supported')
    expect(() => parseOptions(['--runtime-root', '/tmp/runtime', '--expected-version', '^0.2.0'])).toThrow('exact supported')
  })

  it.each(RELEASE_MATRIX)('accepts the explicit runtime matrix release %s', version => {
    const options = parseOptions(['--runtime-root', '/tmp/runtime', '--expected-version', version])
    expect(options.expectedVersion).toBe(version)
    expect(options.runtimeRoot).toBe('/tmp/runtime')
  })

  it('rejects unknown options and unreasonable timeout values', () => {
    const base = ['--runtime-root', '/tmp/runtime', '--expected-version', '0.2.2-rc.5']
    expect(() => parseOptions([...base, '--install', 'true'])).toThrow('Invalid option')
    expect(() => parseOptions([...base, '--node'])).toThrow('Invalid option')
    expect(() => parseOptions([...base, '--timeout', 'NaN'])).toThrow('--timeout')
    expect(() => parseOptions([...base, '--timeout', '600001'])).toThrow('--timeout')
  })

  it('parses the official structured boot injection as JSON, without executing scripts', () => {
    const graph = { entries: [{ id: 'dsh-cloudq', url: 'plugins/?resources=dsh-cloudq/client.js&rev=123' }] }
    expect(readBootGraph(`<head><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(graph)}</script></head>`)).toEqual(graph)
    expect(readBootGraph(`<script>window.__DSH_BOOT__ = ${JSON.stringify(graph)};</script>`)).toEqual(graph)
    expect(() => readBootGraph('<script>globalThis["__DSH_BOOT__"] = (() => {})()</script>')).toThrow()
    expect(() => readBootGraph('<html>No boot graph</html>')).toThrow('__DSH_BOOT__')
  })

  it('reads only its own isolated process login URL, including split output chunks', () => {
    const log = createProcessLog('http://127.0.0.1:40001')
    log.push('other http://127.0.0.1:39023/?token=other-process-secret\n')
    expect(log.loginUrl()).toBeNull()
    log.push('Open http://127.0.0.1:40001/?to')
    expect(log.loginUrl()).toBeNull()
    log.push('ken=own-process-')
    expect(log.loginUrl()).toBeNull()
    log.push('secret\nCookie: dsh-auth-host=cookie-secret\n')
    expect(log.loginUrl()).toBe('http://127.0.0.1:40001/?token=own-process-secret')
    expect(log.text()).not.toContain('own-process-secret')
    expect(log.text()).not.toContain('other-process-secret')
    expect(log.text()).not.toContain('cookie-secret')
    log.addSecret('unlabelled-cookie-value')
    expect(log.error(new Error('failed unlabelled-cookie-value')).message).toContain('[REDACTED]')
    log.push('x'.repeat(70000))
    expect(log.text().length).toBeLessThanOrEqual(65536)
  })

  it('redacts query tokens, cookies, JSON credentials, known bare secrets, and drops unsafe error causes', () => {
    const raw = [
      'http://localhost/?token=url-secret&next=1',
      'http://localhost/?TOKEN=uppercase-secret',
      'http://localhost/?%74oken=encoded-key-secret',
      'http://localhost/%3Ftoken%3Dencoded-secret',
      'Cookie: dsh-auth-host=header-secret; another=other-cookie',
      'Set-Cookie: dsh-auth-host=response-secret; Path=/',
      'JSON {"token":"json-secret", "cookie":"json-cookie"}',
      'bare dsh-auth-host=inline-secret',
      'unexpected bare-secret',
    ].join('\n')
    const safe = redactSecrets(raw, ['bare-secret'])
    for (const secret of ['url-secret', 'uppercase-secret', 'encoded-key-secret', 'encoded-secret', 'header-secret',
      'other-cookie', 'response-secret', 'json-secret', 'json-cookie', 'inline-secret', 'bare-secret']) {
      expect(safe).not.toContain(secret)
    }
    const error = new Error('failed http://localhost/?token=error-secret', { cause: new Error('Cookie: cause-secret') })
    error.request = { headers: { Cookie: 'request-secret' } }
    const sanitized = safeError(error)
    expect(sanitized.message).not.toContain('error-secret')
    expect(sanitized.stack).not.toContain('error-secret')
    expect(sanitized).not.toHaveProperty('cause')
    expect(sanitized).not.toHaveProperty('request')
  })

  it('manually exchanges its process token and sends minted cookies to the root, roster and API only', async () => {
    const origin = 'http://127.0.0.1:40001'
    const fetchImpl = vi.fn(async (url, init) => {
      expect(init.redirect).toBe('manual')
      expect(url.origin).toBe(origin)
      if (url.searchParams.has('token')) {
        expect(init.headers.has('cookie')).toBe(false)
        return new Response(null, { status: 303, headers: {
          Location: './', 'Set-Cookie': 'dsh-auth-host=minted-cookie; Path=/; HttpOnly; SameSite=Strict',
        } })
      }
      expect(init.headers.get('cookie')).toBe('dsh-auth-host=minted-cookie')
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const client = createAuthenticatedClient(origin, { fetchImpl })
    expect(await client.authenticate(`${origin}/?token=process-secret`)).toBe('/')
    expect((await client.get('/')).status).toBe(200)
    expect((await client.get('/plugins/?resources=dsh-cloudq/client.js')).status).toBe(200)
    expect((await client.get('/api/dsh-cloudq/compatibility')).body.ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    await expect(client.get('http://127.0.0.1:39023/')).rejects.toThrow('isolated host origin')
    await expect(client.get('/', { headers: { Cookie: 'borrowed-cookie' } })).rejects.toThrow('Caller-supplied')
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('keeps anonymous fallback requests separate from the authenticated cookie session', async () => {
    const origin = 'http://127.0.0.1:40001'
    const fetchImpl = vi.fn(async (url, init) => url.searchParams.has('token')
      ? new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': 'dsh-auth-host=own-cookie; Path=/' } })
      : new Response('missing route', { status: init.headers.has('cookie') ? 404 : 401 }))
    const client = createAuthenticatedClient(origin, { fetchImpl })
    await client.authenticate(`${origin}/?token=own-token`)
    expect((await client.get('/api/dsh-cloudq/credential')).status).toBe(404)
    expect((await client.getAnonymous('/api/dsh-cloudq/credential')).status).toBe(401)
    expect((await client.get('/api/dsh-cloudq/credential')).status).toBe(404)
  })

  it('rejects authentication redirects outside its host and missing cookie exchanges', async () => {
    const origin = 'http://127.0.0.1:40001'
    const foreignFetch = vi.fn()
    const foreign = createAuthenticatedClient(origin, { fetchImpl: foreignFetch })
    await expect(foreign.authenticate('http://127.0.0.1:39023/?token=foreign-token')).rejects.toThrow('isolated host origin')
    expect(foreignFetch).not.toHaveBeenCalled()
    const redirect = createAuthenticatedClient(origin, { fetchImpl: vi.fn(async () => new Response(null, {
      status: 303, headers: { Location: 'https://external.invalid/', 'Set-Cookie': 'dsh-auth-host=secret; Path=/' },
    })) })
    await expect(redirect.authenticate(`${origin}/?token=own-token`)).rejects.toThrow('isolated host origin')
    const missing = createAuthenticatedClient(origin, { fetchImpl: vi.fn(async () => new Response(null, {
      status: 303, headers: { Location: '/' },
    })) })
    await expect(missing.authenticate(`${origin}/?token=own-token`)).rejects.toThrow('did not mint')
  })

  it('sanitizes fetch failures retaining a login token or a minted cookie in their causes', async () => {
    const origin = 'http://127.0.0.1:40001'
    let login = true
    const fetchImpl = vi.fn(async () => {
      if (login) return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': 'dsh-auth-host=bare-cookie-secret; Path=/' } })
      throw new Error('failed bare-cookie-secret', { cause: new Error('deep raw-cookie') })
    })
    const client = createAuthenticatedClient(origin, { fetchImpl })
    await client.authenticate(`${origin}/?token=token-secret`)
    login = false
    try {
      await client.get('/')
      throw new Error('Expected a fetch failure')
    } catch (error) {
      expect(error.message).toContain('[REDACTED]')
      expect(error.stack).not.toContain('bare-cookie-secret')
      expect(error).not.toHaveProperty('cause')
    }
    const broken = createAuthenticatedClient(origin, { fetchImpl: vi.fn(async () => { throw new Error('failed token-secret') }) })
    await expect(broken.authenticate(`${origin}/?token=token-secret`)).rejects.toThrow('[REDACTED]')
  })

  it('requires authenticated 404s and real Loader/skill disposal rather than accepting fallback 401', () => {
    const state = { cloudqCount: 0, entries: [{ name: 'dsh-cloudq', disabled: true }] }
    expect(() => assertDisposedRoutes({ status: 404 }, { status: 404 }, state)).not.toThrow()
    expect(() => assertDisposedRoutes({ status: 401 }, { status: 404 }, state)).toThrow('not unauthorized')
    expect(() => assertDisposedRoutes({ status: 404 }, { status: 401 }, state)).toThrow('not unauthorized')
    expect(() => assertDisposedRoutes({ status: 404 }, { status: 404 }, { ...state, cloudqCount: 1 })).toThrow('skill was not disposed')
    expect(() => assertDisposedRoutes({ status: 404 }, { status: 404 }, { ...state, entries: [] })).toThrow('Loader entry')
  })

  it('does not inherit credentials, home config, or Node injection flags', () => {
    const env = isolatedEnvironment('/tmp/isolated-smoke')
    expect(env.HOME).toBe('/tmp/isolated-smoke/home')
    expect(env.DSH_HOME).toBe('/tmp/isolated-smoke/dsh-home')
    expect(env.XDG_CONFIG_HOME).toBe('/tmp/isolated-smoke/config')
    expect(env.DSH_TELEMETRY_DISABLED).toBe('1')
    expect(env).not.toHaveProperty('DEEPSEEK_API_KEY')
    expect(env).not.toHaveProperty('TENCENTCLOUD_SECRET_KEY')
    expect(env).not.toHaveProperty('NODE_OPTIONS')
  })
})
