import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createUpdateStore, renderUpdateNotice, updateStatusText } from '../../src/client/update-notice.js'

const source = readFileSync(new URL('../../src/client/index.js', import.meta.url), 'utf8')

class Element {
  dataset = {}
  style = {}
  attributes = {}
  children = []
  events = new Map()
  isConnected = true
  classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() }
  setAttribute(key, value) { this.attributes[key] = value }
  append(...nodes) {
    for (const node of nodes) {
      node.remove()
      this.children.push(node)
      node.parentElement = this
      node.isConnected = this.isConnected
    }
  }
  appendChild(node) { this.append(node) }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this)
    this.parentElement = null
    this.isConnected = false
  }
  addEventListener(name, callback) { this.events.set(name, callback) }
  removeEventListener(name) { this.events.delete(name) }
  insertAdjacentElement(_, node) {
    node.remove()
    const index = this.parentElement.children.indexOf(this)
    this.parentElement.children.splice(index + 1, 0, node)
    node.parentElement = this.parentElement
    node.isConnected = true
  }
  get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] }
}

function observable(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: vi.fn(listener => { listeners.add(listener); return () => listeners.delete(listener) }),
    set(next) { value = next; for (const listener of [...listeners]) listener() },
    listeners,
  }
}

function loadClient() {
  const events = new Map()
  const effects = []
  const refs = []
  let refIndex = 0
  const react = {
    useRef(value) { const index = refIndex++; return refs[index] ??= { current: value } },
    useEffect: callback => effects.push(callback),
    useSyncExternalStore: (_, getSnapshot) => getSnapshot(),
  }
  const window = {
    localStorage: { getItem: vi.fn(() => null), setItem: vi.fn() },
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: callback => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout,
    addEventListener(name, callback) { const bucket = events.get(name) ?? new Set(); bucket.add(callback); events.set(name, bucket) },
    removeEventListener(name, callback) { events.get(name)?.delete(callback) },
    dispatchEvent(event) { for (const callback of [...(events.get(event.type) ?? [])]) callback(event) },
  }
  const body = new Element()
  const observers = []
  let nativeButton = null
  let legacyHero = null
  const document = {
    body,
    createElement: () => new Element(),
    getElementById: id => body.children.find(node => node.id === id) ?? null,
    querySelector: selector => selector.includes('newSession') ? nativeButton : selector.includes('composerHero') ? legacyHero : null,
  }
  class Observer {
    disconnect = vi.fn()
    observe = vi.fn()
    constructor(callback) { this.callback = callback; observers.push(this) }
  }
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ supported: true, version: '0.2.2-rc.5' }) }))
  const exports = {}
  runInNewContext(`${source}\nObject.assign(exports, {
    currentSessionFromSnapshot, readCurrentSessionId, startCloudqSession, subscribeTurnCompletions,
    cloudqWorkspaceTarget, subscribeCloudqSubmission, beginCloudqHistorySync, syncCloudqStorage, reconcileCloudqSessionsFromHost,
    CloudQButton, CloudQBridge, CloudQSessionBadge, CloudQHeroFrame, compatibilityMessage,
    CloudQUpdateNotice, installVersionBadge, setUpdates(value) { cloudqUpdates = value },
    installSidebarButton, findHeroRoot, markCloudqSession, unmarkCloudqSession, isCloudqSession,
    setContext(value) { cloudqCtx = value; lastMainSessionId = undefined },
    setFooter(value) { sidebarFooterHost = value },
    setPublicHero(available, mount) { publicHeroAvailable = available; publicHeroMount = mount },
    stopStart() { cloudqStartOperation += 1; cloudqStartCleanup?.() },
  })`, {
    exports, window, document, fetch, AbortController, MutationObserver: Observer,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail } },
    require(name) {
      if (name === 'react') return react
      if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }) }
      if (name === './update-notice.js') return { createUpdateStore, renderUpdateNotice, updateStatusText }
      return {}
    },
  })
  return {
    api: exports, window, document, body, fetch, effects, observers,
    render(component, props) { refIndex = 0; return component(props) },
    setNative: value => { nativeButton = value }, setLegacyHero: value => { legacyHero = value },
  }
}

const settle = async () => { for (let index = 0; index < 12; index++) await Promise.resolve() }
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('0.2.x public client contracts', () => {
  it('does not wait on removed services or runtime packages', () => {
    const env = loadClient()
    expect(Array.from(env.api.inject)).toEqual(['slots'])
    expect(source).not.toContain('remote.commands')
    expect(source).not.toContain('settings.plugin.item')
    expect(source).not.toContain('__reactFiber$')
    expect(source).not.toContain('require.resolve')
    expect(source).not.toContain('workspaces.startSession')
  })

  it('derives main selection without list.current and survives overlapping references', () => {
    const { api } = loadClient()
    const list = { byId: {
      old: { id: 'old', retainedBy: { mainView: 1 } },
      next: { id: 'next', retainedBy: { mainView: 1 } },
      background: { id: 'background', retainedBy: { inspector: 1 } },
    } }
    expect(api.currentSessionFromSnapshot(list, 'old')).toBe('old')
    expect(api.currentSessionFromSnapshot(list, 'next')).toBe('next')
    list.byId.old.retainedBy.mainView = 0
    expect(api.currentSessionFromSnapshot(list, 'old')).toBe('next')
    list.byId.next.retainedBy.mainView = 0
    expect(api.currentSessionFromSnapshot(list, 'next')).toBeUndefined()
  })

  it('marks the exact retained target, not an unrelated selected blank', async () => {
    const { api } = loadClient()
    const list = observable({ byId: { old: { id: 'old', retainedBy: { mainView: 1 } } } })
    const workspaces = observable({ items: [{ workspaceId: 'work-a', sessionIds: ['old'] }] })
    let beforeOpen
    let finish
    const opening = new Promise(resolve => { finish = resolve })
    const openWorkspace = vi.fn((workspace, callback) => { beforeOpen = callback; return opening })
    api.setContext({ sessions: { list }, workspaces: { list: workspaces }, uiWorkspace: { openWorkspace } })
    const started = api.startCloudqSession()
    await settle()
    expect(openWorkspace).toHaveBeenCalledWith('work-a', expect.any(Function))
    list.set({ byId: { other: { id: 'other', blank: true, retainedBy: { mainView: 1 } } } })
    expect(api.isCloudqSession('other')).toBe(false)
    beforeOpen('actual-target')
    expect(api.isCloudqSession('actual-target')).toBe(true)
    expect(api.isCloudqSession('old')).toBe(false)
    finish()
    await started
    expect(list.subscribe).not.toHaveBeenCalled()
  })

  it('handles blank reuse and prevents a cancelled late navigation callback', async () => {
    const { api } = loadClient()
    const list = observable({ byId: { blank: { id: 'blank', retainedBy: { mainView: 1 } } } })
    const workspaces = observable({ items: [{ workspaceId: 'work-a', sessionIds: ['blank'] }] })
    let callback
    const openWorkspace = vi.fn((workspace, beforeOpen) => { callback = beforeOpen; beforeOpen('blank'); return Promise.resolve() })
    api.setContext({ sessions: { list }, workspaces: { list: workspaces }, uiWorkspace: { openWorkspace } })
    await api.startCloudqSession()
    expect(api.isCloudqSession('blank')).toBe(true)
    openWorkspace.mockImplementation((workspace, beforeOpen) => { callback = beforeOpen; return new Promise(() => {}) })
    api.startCloudqSession()
    await settle()
    api.stopStart()
    expect(() => callback('late')).toThrow('cancelled')
    expect(api.isCloudqSession('late')).toBe(false)
    expect(list.subscribe).not.toHaveBeenCalled()
  })

  it('does not mark any session when the host supersedes an opening', async () => {
    const { api } = loadClient()
    const list = observable({ byId: { old: { id: 'old', retainedBy: { mainView: 1 } } } })
    const workspaces = observable({ items: [{ workspaceId: 'work-a', sessionIds: ['old'] }] })
    const openWorkspace = vi.fn(async () => {
      list.set({ byId: { unrelated: { id: 'unrelated', blank: true, retainedBy: { mainView: 1 } } } })
    })
    api.setContext({ sessions: { list }, workspaces: { list: workspaces }, uiWorkspace: { openWorkspace } })
    await api.startCloudqSession()
    expect(api.isCloudqSession('unrelated')).toBe(false)
  })

  it('matches the host recent-workspace policy when no main Session exists', () => {
    const { api } = loadClient()
    const ctx = {
      sessions: { list: observable({ phase: 'ready', byId: { prior: { updatedAt: 200 } } }) },
      workspaces: { list: observable({ phase: 'ready', items: [
        { workspaceId: 'older', sessionIds: ['prior'], createdAt: '1970-01-01T00:00:00.000Z' },
        { workspaceId: 'recent', sessionIds: [], createdAt: '1970-01-01T00:00:01.000Z' },
      ] }) },
    }
    expect(api.cloudqWorkspaceTarget(ctx, undefined)).toBe('recent')
  })

  it('primes selector-hook drafts after commit and does not replace edited text', () => {
    const env = loadClient()
    env.api.markCloudqSession('session-a')
    const setDraft = vi.fn()
    const props = { sessionId: 'session-a', useInput: selector => selector({ draft: '' }), inputActions: { setDraft } }
    env.render(env.api.CloudQButton, props)
    expect(setDraft).not.toHaveBeenCalled()
    env.effects.pop()()
    expect(setDraft).toHaveBeenCalledWith('/cloudq ')
    env.render(env.api.CloudQButton, { ...props, useInput: selector => selector({ draft: 'edited' }) })
    env.effects.pop()()
    expect(setDraft).toHaveBeenCalledOnce()
  })

  it('marks a public submit transition synchronously without reading the editor DOM', () => {
    const env = loadClient()
    const state = observable({ phase: 'plain', draft: '/cloudq question' })
    const scoped = { get: () => ({ input: { for: () => ({ state }) } }) }
    const ctx = { sessions: { scope: vi.fn(() => scoped) } }
    const dispose = env.api.subscribeCloudqSubmission(ctx, 'typed')
    expect(ctx.sessions.scope).toHaveBeenCalledWith('typed')
    expect(env.api.isCloudqSession('typed')).toBe(false)
    state.set({ phase: 'adjudicating', draft: '/cloudq question' })
    expect(env.api.isCloudqSession('typed')).toBe(true)
    state.set({ phase: 'plain', draft: '' })
    dispose()
    env.api.unmarkCloudqSession('typed')
    state.set({ phase: 'sending', draft: '/cloudq ignored after disposal' })
    expect(env.api.isCloudqSession('typed')).toBe(false)
    expect(state.listeners.size).toBe(0)
    expect(source).not.toContain('HTMLTextAreaElement')
    expect(source).not.toContain('textarea[class*=input]')
  })

  it('distinguishes a selected command chip from its actual submission', () => {
    const { api } = loadClient()
    const state = observable({ phase: 'claimed', draft: 'args', claim: { name: 'cloudq' } })
    const scoped = { get: () => ({ input: { for: () => ({ state }) } }) }
    const dispose = api.subscribeCloudqSubmission({ sessions: { scope: () => scoped } }, 'chip')
    expect(api.isCloudqSession('chip')).toBe(false)
    state.set({ phase: 'submitting', draft: 'args', claim: { name: 'cloudq' } })
    expect(api.isCloudqSession('chip')).toBe(true)
    dispose()
  })

  it('bridges public input actions only into the selected composer and releases listeners', () => {
    const env = loadClient()
    const list = observable({ byId: { main: { id: 'main', retainedBy: { mainView: 1 } } } })
    env.api.setContext({ sessions: { list } })
    const setDraft = vi.fn()
    const props = { sessionId: 'main', useInput: selector => selector({ draft: '/cloudq ' }), inputActions: { setDraft } }
    env.render(env.api.CloudQBridge, props)
    const dispose = env.effects.pop()()
    env.window.dispatchEvent({ type: 'dsh-cloudq:draft', detail: '/cloudq question' })
    expect(setDraft).toHaveBeenCalledWith('/cloudq question')
    env.window.dispatchEvent({ type: 'dsh-cloudq:clear-draft', detail: 'other' })
    expect(setDraft).toHaveBeenCalledOnce()
    env.window.dispatchEvent({ type: 'dsh-cloudq:clear-draft', detail: 'main' })
    expect(setDraft).toHaveBeenLastCalledWith('')
    list.set({ byId: { other: { id: 'other', retainedBy: { mainView: 1 } } } })
    env.window.dispatchEvent({ type: 'dsh-cloudq:draft', detail: '/cloudq elsewhere' })
    expect(setDraft).toHaveBeenCalledTimes(2)
    dispose()
    env.window.dispatchEvent({ type: 'dsh-cloudq:clear-draft', detail: 'main' })
    expect(setDraft).toHaveBeenCalledTimes(2)
  })

  it('primes running state, refreshes completion once, and never treats disappearance as completion', () => {
    const { api } = loadClient()
    const list = observable({ byId: { cq: { running: true }, normal: { running: true } } })
    const complete = vi.fn()
    const dispose = api.subscribeTurnCompletions(list, id => id === 'cq', complete)
    list.set({ byId: { cq: { running: false }, normal: { running: false } } })
    expect(complete).toHaveBeenCalledOnce()
    list.set({ byId: { cq: { running: false } } })
    list.set({ byId: { cq: { running: true } } })
    list.set({ byId: {} })
    list.set({ byId: { cq: { running: false } } })
    expect(complete).toHaveBeenCalledOnce()
    dispose()
    expect(list.listeners.size).toBe(0)
  })

  it('renders row badges by slot sessionId rather than duplicate titles', () => {
    const env = loadClient()
    env.api.markCloudqSession('cq')
    expect(env.render(env.api.CloudQSessionBadge, { sessionId: 'cq' }).props['data-cloudq-session-id']).toBe('cq')
    expect(env.render(env.api.CloudQSessionBadge, { sessionId: 'namesake' })).toBeNull()
  })

  it('uses a public hero mount without querying internal classes when the slot exists', () => {
    const env = loadClient()
    const legacy = new Element()
    const publicRoot = new Element()
    env.setLegacyHero(legacy)
    env.api.setPublicHero(false, null)
    expect(env.api.findHeroRoot()).toBe(legacy)
    env.api.setPublicHero(true, null)
    expect(env.api.findHeroRoot()).toBeNull()
    env.api.setPublicHero(true, { root: publicRoot })
    expect(env.api.findHeroRoot()).toBe(publicRoot)
    const children = {}
    const tree = env.render(env.api.CloudQHeroFrame, { hero: false, useSessions: selector => selector({ byId: {} }), children })
    expect(tree.props.children[1]).toBe(children)
  })

  it('keeps one sidebar entry in its original position and moves it to the public fallback only when needed', async () => {
    vi.useFakeTimers()
    const env = loadClient()
    const native = new Element()
    env.body.append(native)
    env.setNative(native)
    const footer = new Element()
    env.body.append(footer)
    env.api.setFooter(footer)
    const dispose = env.api.installSidebarButton()
    const entry = native.nextElementSibling
    expect(entry.id).toBe('dsh-cloudq-sidebar-entry')
    env.setNative(null)
    env.observers[0].callback()
    await vi.runOnlyPendingTimersAsync()
    expect(footer.children).toEqual([entry])
    env.setNative(native)
    env.observers[0].callback()
    await vi.runOnlyPendingTimersAsync()
    expect(native.nextElementSibling).toBe(entry)
    expect(footer.children).toHaveLength(0)
    dispose()
    expect(entry.isConnected).toBe(false)
    expect(env.observers[0].disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('durable history scan lifetime and local mutations', () => {
  function fixture() {
    vi.useFakeTimers()
    const env = loadClient()
    const list = observable({ phase: 'ready', ids: ['old'], byId: { old: { id: 'old' } } })
    const stop = env.api.beginCloudqHistorySync({ sessions: { list } })
    let release
    env.fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    return { ...env, list, stop, finish: data => release({ ok: true, json: async () => data }) }
  }

  it('preserves a new local mark against a scan started before it existed', async () => {
    const env = fixture()
    const request = env.api.reconcileCloudqSessionsFromHost()
    env.api.markCloudqSession('new')
    env.finish({ knownIds: ['old'], sessionIds: [] })
    await request
    expect(env.api.isCloudqSession('new')).toBe(true)
    env.stop()
  })

  it('preserves a live blank Session even without a durable log', async () => {
    const env = fixture()
    env.list.set({ phase: 'ready', ids: ['old', 'blank'], byId: { blank: { id: 'blank', blank: true } } })
    env.api.markCloudqSession('blank')
    env.api.markCloudqSession('deleted')
    const request = env.api.reconcileCloudqSessionsFromHost()
    env.finish({ knownIds: ['old'], sessionIds: [] })
    await request
    expect(env.api.isCloudqSession('blank')).toBe(true)
    expect(env.api.isCloudqSession('deleted')).toBe(false)
    env.stop()
  })

  it('does not resurrect an explicit local unmark from stale host evidence', async () => {
    const env = fixture()
    env.api.markCloudqSession('old')
    const request = env.api.reconcileCloudqSessionsFromHost()
    env.api.unmarkCloudqSession('old')
    env.finish({ knownIds: ['old'], sessionIds: ['old'] })
    await request
    expect(env.api.isCloudqSession('old')).toBe(false)
    env.stop()
  })

  it('protects cross-tab changes made while a scan is pending', async () => {
    const env = fixture()
    env.api.markCloudqSession('old')
    const request = env.api.reconcileCloudqSessionsFromHost()
    env.window.localStorage.getItem.mockReturnValue('["new"]')
    env.api.syncCloudqStorage()
    env.finish({ knownIds: ['old'], sessionIds: ['old'] })
    await request
    expect(env.api.isCloudqSession('new')).toBe(true)
    expect(env.api.isCloudqSession('old')).toBe(false)
    env.stop()
  })

  it('aborts on disposal and prevents late storage writes or queued follow-up requests', async () => {
    const env = fixture()
    const request = env.api.reconcileCloudqSessionsFromHost()
    expect(env.api.reconcileCloudqSessionsFromHost()).toBe(request)
    env.stop()
    expect(env.fetch.mock.calls[0][1].signal.aborted).toBe(true)
    env.finish({ knownIds: ['old'], sessionIds: ['old'] })
    await request
    await settle()
    expect(env.window.localStorage.setItem).not.toHaveBeenCalled()
    expect(env.fetch).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not let a replaced owner commit its pending response', async () => {
    const env = fixture()
    const old = env.api.reconcileCloudqSessionsFromHost()
    const nextStop = env.api.beginCloudqHistorySync({ sessions: { list: env.list } })
    const next = env.api.reconcileCloudqSessionsFromHost()
    await next
    const writes = env.window.localStorage.setItem.mock.calls.length
    env.finish({ knownIds: ['old'], sessionIds: ['old'] })
    await old
    expect(env.api.isCloudqSession('old')).toBe(false)
    expect(env.window.localStorage.setItem).toHaveBeenCalledTimes(writes)
    nextStop()
    env.stop()
    expect(env.fetch).toHaveBeenCalledTimes(2)
  })
})

describe('plugin update entry points', () => {
  const info = { current: '0.6.0', latest: '0.7.0', outdated: true, notes: { skill: null, plugin: ['新增提示'] } }

  async function withUpdate() {
    const env = loadClient()
    const store = createUpdateStore({ request: async () => info, window: env.window })
    env.api.setUpdates(store)
    await store.check()
    return { env, store }
  }

  it('shows the notice only in CloudQ conversations', async () => {
    const { env } = await withUpdate()
    env.api.markCloudqSession('cloudq-session')
    expect(env.render(env.api.CloudQUpdateNotice, { sessionId: 'other' })).toBeNull()
    expect(env.render(env.api.CloudQUpdateNotice, { sessionId: 'cloudq-session' }).props['data-testid']).toBe('cloudq-update-notice')
  })

  it('keeps the sidebar badge in step with the same update flow', async () => {
    const { env, store } = await withUpdate()
    const button = new Element()
    button.id = 'dsh-cloudq-sidebar-entry'
    env.body.append(button)
    const dispose = env.api.installVersionBadge()
    const [badge] = button.children
    const click = (detail = 1) => badge.events.get('click')({ detail, preventDefault() {}, stopPropagation() {} })
    expect(badge.children[0].textContent).toBe('当前版本 0.6.0，最新版本 0.7.0，点击更新')
    click()
    expect(store.getSnapshot().status).toBe('confirming')
    expect(badge.children[0].textContent).toContain('再次点击确认')
    // The second half of a double click is not a confirmation.
    click(2)
    expect(store.getSnapshot().status).toBe('confirming')
    store.cancel()
    store.snooze()
    expect(button.children).toEqual([badge])
    dispose()
    expect(button.children).toEqual([])
  })
})

describe('client compatibility gate', () => {
  it('shows an upgrade notice on 0.1 without waiting for any version-specific service', async () => {
    const env = loadClient()
    env.fetch.mockResolvedValue({ ok: true, json: async () => ({ supported: false, version: '0.1.1-rc.2', reason: 'unsupported' }) })
    let dispose
    const ctx = { effect: callback => { dispose = callback() }, inject: vi.fn() }
    env.api.apply(ctx)
    await settle()
    expect(ctx.inject).not.toHaveBeenCalled()
    expect(env.body.children[0].textContent).toContain('Upgrade DSH 0.1.1-rc.2 to 0.2.x, 0.3.x or 0.4.x')
    expect(env.body.children[0].attributes.role).toBe('status')
    dispose()
    expect(env.body.children).toHaveLength(0)
  })

  it('does not install a late supported response after disposal', async () => {
    const env = loadClient()
    let resolve
    env.fetch.mockReturnValue(new Promise(done => { resolve = done }))
    let dispose
    const ctx = { effect: callback => { dispose = callback() }, inject: vi.fn() }
    env.api.apply(ctx)
    const requestSignal = env.fetch.mock.calls[0][1].signal
    dispose()
    expect(requestSignal.aborted).toBe(true)
    resolve({ ok: true, json: async () => ({ supported: true, version: '0.2.0-rc.1' }) })
    await settle()
    expect(ctx.inject).not.toHaveBeenCalled()
    expect(env.body.children).toHaveLength(0)
  })

  it('aborts an in-flight compatibility request and releases its timeout on unload', async () => {
    vi.useFakeTimers()
    const env = loadClient()
    env.fetch.mockImplementation((_, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    let dispose
    const ctx = { effect: callback => { dispose = callback() }, inject: vi.fn() }
    env.api.apply(ctx)
    dispose()
    await settle()
    expect(ctx.inject).not.toHaveBeenCalled()
    expect(env.body.children).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['0.2.0-rc.1', false],
    ['0.2.1-rc.5', false],
    ['0.2.2-rc.5', true],
    ['0.2.3-alpha.3', true],
    ['0.3.0-rc.4', true],
    ['0.4.0-rc.2', true],
  ])('registers settings cards on the version-appropriate slot for %s', async (version, hasSection) => {
    const env = loadClient()
    env.fetch.mockResolvedValue({ ok: true, json: async () => ({ supported: true, version }) })
    const entries = []
    const cleanup = []
    const selectedEffects = /client context|input-bar|draft-event|settings card|plugin manager card|sidebar fallback seat|public session identity badge|public hero frame|conversation update notice/
    const settingsSlot = hasSection ? 'settings.section' : 'settings.plugins.tab'
    const declared = new Set(['conversation.input.left', 'conversation.input.dock', settingsSlot, 'sidebar.footer.action', 'sidebar.session.row.leading'])
    const hasFrame = /^0\.(2\.[23]|[34])/.test(version)
    if (hasFrame) declared.add('conversation.hero.frame')
    const child = {
      sessions: { list: observable({ byId: {} }) }, workspaces: {}, uiWorkspace: {},
      effect(callback, label) { if (selectedEffects.test(label)) { const stop = callback(); if (stop) cleanup.push(stop) } },
      slots: {
        specDynamic: name => (name === 'settings.section' && hasSection) ? { kind: 'list', scope: 'root' } : undefined,
        subscribeDeclaration: vi.fn(() => vi.fn()),
        inject: (name, callback) => declared.has(name) ? callback() : () => {},
        register: (options, component) => { entries.push({ options, component }); return vi.fn() },
      },
    }
    let dispose
    const fiber = { dispose: vi.fn(), then: vi.fn() }
    const ctx = { effect: callback => { dispose = callback() }, inject: vi.fn((_, callback) => { callback(child); return fiber }) }
    env.api.apply(ctx)
    await settle()
    expect(Array.from(ctx.inject.mock.calls[0][0])).toEqual(['sessions', 'workspaces', 'uiWorkspace'])
    const cards = entries.filter(entry => entry.options.name === settingsSlot)
    expect(cards.map(entry => entry.options.label)).toEqual(['CloudQ', 'CloudQ plugin manager'])
    expect(entries.some(entry => entry.options.name === (hasSection ? 'settings.plugins.tab' : 'settings.section'))).toBe(false)
    expect(entries.some(entry => entry.options.name === 'sidebar.session.row.leading')).toBe(true)
    expect(entries.some(entry => entry.options.name === 'conversation.hero.frame')).toBe(hasFrame)
    expect(entries.filter(entry => entry.options.name === 'conversation.input.dock').map(entry => entry.options.id)).toEqual(['dsh-cloudq.update'])
    expect(env.body.children).toHaveLength(0)
    expect(() => dispose()).not.toThrow()
    expect(fiber.dispose).not.toHaveBeenCalled()
    // Model the parent Fiber's automatic child-effect teardown separately.
    for (const stop of cleanup.reverse()) stop()
  })

  it('re-evaluates to settings.section when it is declared late', async () => {
    const env = loadClient()
    env.fetch.mockResolvedValue({ ok: true, json: async () => ({ supported: true, version: '0.3.0-rc.4' }) })
    const entries = []
    const cleanup = []
    const selectedEffects = /client context|input-bar|draft-event|settings card|plugin manager card|sidebar fallback seat|public session identity badge|public hero frame/
    const declared = new Set(['conversation.input.left', 'settings.plugins.tab', 'sidebar.footer.action', 'sidebar.session.row.leading', 'conversation.hero.frame'])
    let sectionDeclared = false
    const declarationListeners = []
    const child = {
      sessions: { list: observable({ byId: {} }) }, workspaces: {}, uiWorkspace: {},
      effect(callback, label) { if (selectedEffects.test(label)) { const stop = callback(); if (stop) cleanup.push(stop) } },
      slots: {
        specDynamic: name => (name === 'settings.section' && sectionDeclared) ? { kind: 'list', scope: 'root' } : undefined,
        subscribeDeclaration: (_, callback) => { declarationListeners.push(callback); return vi.fn() },
        inject: (name, callback) => declared.has(name) ? callback() : () => {},
        register: (options, component) => { entries.push({ options, component }); return vi.fn() },
      },
    }
    let dispose
    const fiber = { dispose: vi.fn(), then: vi.fn() }
    const ctx = { effect: callback => { dispose = callback() }, inject: vi.fn((_, callback) => { callback(child); return fiber }) }
    env.api.apply(ctx)
    await settle()
    expect(entries.filter(entry => entry.options.name === 'settings.plugins.tab').map(entry => entry.options.label))
      .toEqual(['CloudQ', 'CloudQ plugin manager'])
    // The settings shell mounts later: the declaration listener re-evaluates.
    sectionDeclared = true
    declared.add('settings.section')
    for (const listener of declarationListeners) listener()
    await settle()
    expect(entries.filter(entry => entry.options.name === 'settings.section').map(entry => entry.options.label))
      .toEqual(['CloudQ', 'CloudQ plugin manager'])
    expect(() => dispose()).not.toThrow()
    for (const stop of cleanup.reverse()) stop()
  })
})
