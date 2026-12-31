import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

let payload = null
const published = { version: '99.0.0', cloudq: { releases: [{ version: '99.0.0', plugin: ['新功能'] }] } }
vi.mock('node:https', () => ({
  get: vi.fn((url, options, callback) => {
    const response = Object.assign(new EventEmitter(), { statusCode: 200, resume() {} })
    queueMicrotask(() => {
      callback(response)
      response.emit('data', payload ?? JSON.stringify(published))
      if (payload === null) response.emit('end')
    })
    return Object.assign(new EventEmitter(), { destroy() {} })
  }),
}))
const runProfileUpdate = vi.hoisted(() => vi.fn())
vi.mock('../../src/utils/profile-update.js', () => ({ runProfileUpdate }))

const { apply } = await import('../../src/index.js')
const installed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
const directory = mkdtempSync(join(tmpdir(), 'cloudq-routes-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

function host() {
  const runtime = join(directory, 'node_modules/@deepseek-ai/dsh-app-boot')
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version: '0.4.0-rc.2' }))
  const routes = new Map()
  const ctx = {
    profileContext: { installAnchor: join(directory, 'package.json'), dir: directory },
    get(name) { return this[name] },
    inject(names, callback) { if (names.every(name => this[name] !== undefined)) callback(this) },
    effect(factory) { factory() },
    webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } },
  }
  apply(ctx)
  return async (path, method = 'GET') => {
    let body = ''
    const response = { statusCode: 200, setHeader() {}, writeHead(status) { this.statusCode = status }, end(chunk) { body += chunk ?? '' } }
    await routes.get(`/api/dsh-cloudq/${path}`)({ method, headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, socket: { remoteAddress: '127.0.0.1' } }, response)
    return { status: response.statusCode, body: JSON.parse(body) }
  }
}

describe('update routes', () => {
  it('answers even when the registry response is unreasonably large', async () => {
    payload = 'x'.repeat(65 * 1024)
    try {
      const call = host()
      expect((await call('version')).body).toMatchObject({ ok: true, latest: null, outdated: false })
      expect(await call('update', 'POST')).toMatchObject({ status: 503, body: { error: { code: 'registry-unavailable' } } })
      expect(runProfileUpdate).not.toHaveBeenCalled()
    } finally {
      payload = null
    }
  }, 1000)

  it('installs the announced version and reports it as waiting for a restart', async () => {
    const call = host()
    const before = await call('version')
    expect(before.body).toMatchObject({ ok: true, current: installed, latest: '99.0.0', outdated: true, pendingRestart: null, notes: { plugin: ['新功能'] } })

    runProfileUpdate.mockRejectedValueOnce(new Error('failed'))
    expect((await call('update', 'POST')).status).toBeGreaterThanOrEqual(500)
    expect((await call('version')).body.pendingRestart).toBeNull()

    const update = await call('update', 'POST')
    expect(runProfileUpdate).toHaveBeenLastCalledWith(expect.anything(), '99.0.0')
    expect(update.body).toEqual({ ok: true, installed: '99.0.0', canRestart: process.platform !== 'win32' })
    expect((await call('version')).body.pendingRestart).toBe('99.0.0')
  })
})
