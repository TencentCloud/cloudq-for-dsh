import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUpdateStore, renderUpdateNotice, SNOOZE_KEY } from '../../src/client/update-notice.js'

const HOUR = 60 * 60 * 1000
const info = (latest = '0.7.0', overrides = {}) => ({
  current: '0.6.0', latest, outdated: true,
  notes: { skill: { from: '1.9.0', to: '1.11.0', notes: ['积分提醒'] }, plugin: ['对话提示'] }, ...overrides,
})

function setup(responses) {
  const storage = new Map()
  const window = {
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    location: { reload: vi.fn() },
    setTimeout, setInterval, clearInterval,
  }
  const request = vi.fn(async (url) => {
    const name = url.split('/').at(-1)
    const queue = responses[name]
    const next = Array.isArray(queue) ? (queue.length > 1 ? queue.shift() : queue[0]) : queue
    if (next instanceof Error) throw next
    return next
  })
  return { store: createUpdateStore({ request, window }), window, request, storage }
}

const failure = (message, code) => Object.assign(new Error(message), { code })
const calls = (request, name) => request.mock.calls.filter(([url]) => url.endsWith(name)).length

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-30T00:00:00Z')) })
afterEach(() => { vi.useRealTimers() })

describe('update availability', () => {
  it('shows an available update and stays silent otherwise', async () => {
    const { store } = setup({ version: [info(), { ...info(), outdated: false }, new Error('offline')] })
    expect(store.getSnapshot().visible).toBe(false)
    await store.check()
    expect(store.getSnapshot()).toMatchObject({ status: 'available', visible: true, info: info() })
    await store.check()
    expect(store.getSnapshot().visible).toBe(false)
    await store.check()
    expect(store.getSnapshot().visible).toBe(false)
  })

  it('snoozes one version for 24 hours but announces a newer one', async () => {
    const { store } = setup({ version: [info(), info(), info('0.8.0')] })
    await store.check()
    store.snooze()
    expect(store.getSnapshot().visible).toBe(false)
    vi.advanceTimersByTime(23 * HOUR)
    await store.check()
    expect(store.getSnapshot().visible).toBe(false)
    await store.check()
    expect(store.getSnapshot().visible).toBe(true)
  })

  it('reappears once the snooze expires', async () => {
    const { store } = setup({ version: info() })
    await store.check()
    store.snooze()
    vi.advanceTimersByTime(24 * HOUR + 1)
    await store.check()
    expect(store.getSnapshot().visible).toBe(true)
  })

  it('survives unreadable storage', async () => {
    const { store, storage } = setup({ version: info() })
    storage.set(SNOOZE_KEY, '{broken')
    await store.check()
    expect(store.getSnapshot().visible).toBe(true)
  })

  it('checks hourly while the page stays open and stops on disposal', async () => {
    const { store, request } = setup({ version: info() })
    const stop = store.start()
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(calls(request, 'version')).toBe(3)
    stop()
    await vi.advanceTimersByTimeAsync(5 * HOUR)
    expect(calls(request, 'version')).toBe(3)
  })
})

describe('version answers from other states', () => {
  it('accepts the answer of a host that still runs 0.6.0', async () => {
    const { store } = setup({ version: { ok: true, current: '0.6.0', latest: '0.7.0', outdated: true } })
    await store.check()
    expect(store.getSnapshot().info.notes).toEqual({ skill: null, plugin: [] })
    expect(renderUpdateNotice({ jsx: (type, props) => ({ type, props }), snapshot: store.getSnapshot(), actions: {} })).not.toBeNull()
  })

  it('keeps an announced update when npm cannot be reached', async () => {
    const { store } = setup({ version: [info(), { ...info(), latest: null, outdated: false, pendingRestart: null }] })
    await store.check()
    await store.check()
    expect(store.getSnapshot()).toMatchObject({ status: 'available', visible: true, info: { latest: '0.7.0' } })
  })

  it('keeps asking for a restart when npm cannot be reached', async () => {
    const { store } = setup({ version: { ...info(), latest: null, outdated: false, pendingRestart: '0.7.0' } })
    await store.check()
    expect(store.getSnapshot()).toMatchObject({ status: 'manual-restart', visible: true, info: { latest: '0.7.0' } })
  })
})

describe('update flow', () => {
  it('asks before interrupting conversations', async () => {
    const { store, request } = setup({ version: info() })
    await store.check()
    await store.update()
    expect(calls(request, 'update')).toBe(0)
    store.askConfirm()
    expect(store.getSnapshot().status).toBe('confirming')
    store.cancel()
    expect(store.getSnapshot().status).toBe('available')
  })

  it('reloads only after the new version answers, not while the old process is still up', async () => {
    const { store, window, request } = setup({
      version: [info(), info(), failure('down', 'network-error'), { ...info(), current: '0.7.0', outdated: false }],
      update: { ok: true, installed: '0.7.0', canRestart: true }, restart: { ok: true },
    })
    await store.check()
    store.askConfirm()
    const done = store.update()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSnapshot().status).toBe('restarting')
    expect(window.location.reload).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    await done
    expect(window.location.reload).toHaveBeenCalledOnce()
    expect(calls(request, 'update')).toBe(1)
  })

  it('asks for a manual restart where DSH cannot be restarted automatically', async () => {
    const { store, request, window } = setup({ version: [info(), info('0.7.0', { pendingRestart: '0.7.0' })], update: { ok: true, installed: '0.7.0', canRestart: false } })
    await store.check()
    store.askConfirm()
    await store.update()
    expect(store.getSnapshot().status).toBe('manual-restart')
    expect(calls(request, 'restart')).toBe(0)
    await store.check()
    expect(store.getSnapshot().status).toBe('manual-restart')
    expect(window.location.reload).not.toHaveBeenCalled()
  })

  it('does not offer an update that is already installed and waiting for a restart', async () => {
    const { store } = setup({ version: info('0.7.0', { pendingRestart: '0.7.0' }) })
    await store.check()
    expect(store.getSnapshot()).toMatchObject({ status: 'manual-restart', visible: true })
  })

  it('falls back to a manual restart when the new version never answers', async () => {
    const { store } = setup({ version: info(), update: { ok: true, installed: '0.7.0', canRestart: true }, restart: { ok: true } })
    await store.check()
    store.askConfirm()
    const done = store.update()
    await vi.advanceTimersByTimeAsync(95_000)
    await done
    expect(store.getSnapshot().status).toBe('manual-restart')
  })

  it('shows the reason for a failed update and allows a retry', async () => {
    const { store } = setup({ version: info(), update: failure('新版本刚发布，请稍后再试。', 'update-too-new') })
    await store.check()
    store.askConfirm()
    await store.update()
    expect(store.getSnapshot()).toMatchObject({ status: 'failed', visible: true, message: '新版本刚发布，请稍后再试。' })
    store.askConfirm()
    expect(store.getSnapshot().status).toBe('confirming')
  })
})

describe('notice content', () => {
  const jsx = (type, props) => ({ type, props })
  const text = node => node === null || node === undefined || typeof node === 'boolean' ? ''
    : Array.isArray(node) ? node.map(text).join('|') : typeof node === 'object' ? text(node.props.children) : String(node)
  const snapshot = (overrides = {}) => ({ status: 'available', visible: true, message: '', info: info(), ...overrides })
  const buttons = (node, found = []) => {
    if (Array.isArray(node)) node.forEach(child => buttons(child, found))
    else if (node && typeof node === 'object') { if (node.type === 'button') found.push(text(node)); buttons(node.props.children, found) }
    return found
  }
  const render = value => renderUpdateNotice({ jsx, snapshot: value, actions: {} })

  it('separates skill and plugin changes', () => {
    const content = text(render(snapshot()))
    for (const part of ['CloudQ 插件有新版本 0.7.0', '当前 0.6.0', 'CloudQ skill 1.9.0 → 1.11.0', '积分提醒', '插件功能', '对话提示', '查看完整更新日志']) {
      expect(content).toContain(part)
    }
    expect(buttons(render(snapshot()))).toEqual(['立即更新', '稍后提醒'])
  })

  it('scrolls long notes without hiding the title or the buttons', () => {
    const sections = render(snapshot()).props.children.filter(Boolean)
    const notes = sections.find(node => node.props.className === 'dsh-cloudq-update__notes')
    expect(text(notes)).toContain('积分提醒')
    expect(text(notes)).toContain('对话提示')
    expect(buttons(notes)).toEqual([])
    expect(text(notes)).not.toContain('有新版本 0.7.0')
  })

  it('hides an area without changes', () => {
    expect(text(render(snapshot({ info: info('0.7.0', { notes: { skill: null, plugin: ['修复'] } }) })))).not.toContain('CloudQ skill')
    expect(text(render(snapshot({ info: info('0.7.0', { notes: { skill: null, plugin: [] } }) })))).not.toContain('插件功能')
  })

  it('explains the interruption before updating and offers no actions while busy', () => {
    expect(text(render(snapshot({ status: 'confirming' })))).toContain('会重启 DSH，正在进行的对话会中断')
    expect(buttons(render(snapshot({ status: 'confirming' })))).toEqual(['确认更新', '取消'])
    expect(buttons(render(snapshot({ status: 'updating' })))).toEqual([])
    expect(buttons(render(snapshot({ status: 'restarting' })))).toEqual([])
    expect(text(render(snapshot({ status: 'manual-restart' })))).toContain('重启 DSH 后生效')
    expect(text(render(snapshot({ status: 'failed', message: '原因' })))).toContain('更新失败：原因')
  })

  it('renders nothing when hidden', () => {
    expect(render(snapshot({ visible: false }))).toBeNull()
  })
})
