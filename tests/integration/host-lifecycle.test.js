import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, inject } from '../../src/index.js'

const directories = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function context(version = '0.2.2-rc.5') {
  const directory = mkdtempSync(join(tmpdir(), 'cloudq-runtime-'))
  directories.push(directory)
  const runtimePackage = join(directory, 'node_modules/@deepseek-ai/dsh-app-boot')
  mkdirSync(runtimePackage, { recursive: true })
  writeFileSync(join(runtimePackage, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version }))
  const routes = []
  const disposers = []
  const ctx = {
    baseUrl: new URL(`file://${directory}/`).href,
    profileContext: { installAnchor: join(directory, 'package.json'), dir: directory },
    get(name) { return this[name] },
    inject(names, callback) {
      if (names.every(name => this[name] !== undefined)) callback(this)
    },
    effect(factory, label) {
      const dispose = factory()
      if (typeof dispose !== 'function' && dispose !== undefined && dispose !== null) {
        throw new TypeError(`Invalid effect: ${label}`)
      }
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    skills: { register: vi.fn() },
    webServer: {
      register: vi.fn((route) => {
        routes.push(route)
        return vi.fn()
      }),
    },
  }
  return { ctx, routes, disposers }
}

describe('CloudQ Host lifecycle', () => {
  it.each(['0.2.0-rc.1', '0.2.1-rc.5', '0.2.2-rc.5', '0.2.3-alpha.3', '0.3.0-rc.5', '0.4.0-rc.2'])('registers without legacy settings on %s', (version) => {
    const { ctx, routes, disposers } = context(version)
    expect(() => apply(ctx)).not.toThrow()
    expect(inject).toEqual([])
    expect(ctx.skills.register).toHaveBeenCalledOnce()
    const { content } = ctx.skills.register.mock.calls[0][0]
    expect(content).toContain('/skills/cloudq/scripts/check_env.py --skip-update')
    expect(content).not.toContain('{baseDir}')
    expect(content).not.toContain('SkillHub')
    expect(routes.map(route => route.path)).toEqual(expect.arrayContaining([
      '/api/dsh-cloudq/compatibility', '/api/dsh-cloudq/credential',
      '/api/dsh-cloudq/plugins/toggle', '/api/dsh-cloudq/architecture/list',
    ]))
    for (const dispose of disposers.reverse()) dispose()
    for (const result of ctx.webServer.register.mock.results) expect(result.value).toHaveBeenCalledOnce()
  })

  it('refuses requests that the DSH connection fence rejects on hosts without route authorization', async () => {
    const { ctx, routes } = context('0.2.2-rc.5')
    let rejection = 403
    ctx.connection = { requestRejection: vi.fn(() => rejection) }
    apply(ctx)
    const request = { method: 'GET', headers: { host: 'evil.example:3080', origin: 'http://evil.example:3080' }, socket: { remoteAddress: '127.0.0.1' } }
    const call = async (route) => {
      const response = { setHeader() {}, end(body) { this.body = JSON.parse(body) } }
      await route.handler(request, response)
      return response
    }
    for (const route of routes) {
      expect(await call(route), route.path).toMatchObject({ statusCode: 403, body: { ok: false, error: { code: 'forbidden-origin' } } })
    }
    rejection = 401
    expect(await call(routes[0])).toMatchObject({ statusCode: 401, body: { error: { code: 'unauthenticated' } } })
    rejection = undefined
    expect(await call(routes.find(route => route.path.endsWith('/compatibility')))).toMatchObject({ statusCode: 200 })
    expect(ctx.connection.requestRejection).toHaveBeenLastCalledWith(request)
  })

  it('keeps HTTP features when skills and sessionQuery are unavailable', () => {
    const { ctx, routes } = context()
    delete ctx.skills
    expect(() => apply(ctx)).not.toThrow()
    expect(routes.map(route => route.path)).toContain('/api/dsh-cloudq/credential')
  })

  it.each(['0.1.1-rc.2', '0.5.0-alpha.1', 'not-a-version'])('only registers diagnostics for %s', (version) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, routes } = context(version)
    apply(ctx)
    expect(ctx.skills.register).not.toHaveBeenCalled()
    expect(routes.map(route => route.path)).toEqual(['/api/dsh-cloudq/compatibility'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('DSH 0.2.x, 0.3.x or 0.4.x'))
  })

  it('reports an unsupported runtime even without the web service', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx } = context('0.1.1-rc.2')
    delete ctx.webServer
    expect(() => apply(ctx)).not.toThrow()
    expect(warn).toHaveBeenCalledOnce()
  })
})
