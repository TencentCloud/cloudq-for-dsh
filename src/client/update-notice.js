/** Plugin update state and the notice shown above the composer in CloudQ conversations. */

export const SNOOZE_KEY = 'dsh-cloudq.update-snooze'
const API = '/api/dsh-cloudq'
const CHANGELOG_URL = 'https://github.com/TencentCloud/cloudq-for-dsh/blob/main/CHANGELOG.md'
const HOUR_MS = 60 * 60 * 1000
const SNOOZE_MS = 24 * HOUR_MS
const RESTART_WAIT_MS = 90_000
// Version checks may never replace a flow the user has already started.
const CHECKABLE = new Set(['idle', 'available', 'failed', 'manual-restart'])

/** A 0.6.0 host keeps answering this page, without notes, until it restarts. */
function readAnswer(answer) {
  return {
    ...answer,
    latest: answer.latest ?? answer.pendingRestart ?? null,
    notes: answer.notes ?? { skill: null, plugin: [] },
  }
}

export function createUpdateStore({ request, window }) {
  let snapshot = { status: 'idle', visible: false, message: '', info: null }
  const listeners = new Set()

  const isSnoozed = (version) => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(SNOOZE_KEY))
      return saved?.version === version && Date.now() < saved.until
    } catch {
      return false
    }
  }
  const set = (status, { info = snapshot.info, message = '' } = {}) => {
    const visible = status !== 'idle' && !(status === 'available' && isSnoozed(info.latest))
    snapshot = { status, visible, message, info }
    for (const listener of [...listeners]) listener()
  }

  async function check() {
    let info
    try {
      info = readAnswer(await request(`${API}/version`))
    } catch {
      return
    }
    // Without an answer from npm there is nothing to conclude.
    if (!CHECKABLE.has(snapshot.status) || info.latest === null) return
    if (info.pendingRestart) set('manual-restart', { info })
    else if (info.outdated !== true) set('idle', { info: null })
    else if (snapshot.status === 'failed') set('failed', { info, message: snapshot.message })
    else set('available', { info })
  }

  async function waitForVersion(version) {
    const deadline = Date.now() + RESTART_WAIT_MS
    while (Date.now() < deadline) {
      await new Promise((resolve) => { window.setTimeout(resolve, 1000) })
      try {
        // The old process keeps answering until it exits, so compare versions.
        if ((await request(`${API}/version`, undefined, 10_000))?.current === version) return true
      } catch {
        // Expected while the host is restarting.
      }
    }
    return false
  }

  async function update() {
    if (snapshot.status !== 'confirming') return
    set('updating')
    let result
    try {
      result = await request(`${API}/update`, { method: 'POST' }, 150_000)
    } catch (error) {
      set('failed', { message: error.message })
      return
    }
    if (!result.canRestart) {
      set('manual-restart')
      return
    }
    set('restarting')
    try {
      await request(`${API}/restart`, { method: 'POST' }, 5000)
    } catch {
      // The host may exit before its answer arrives.
    }
    if (await waitForVersion(result.installed)) window.location.reload()
    else set('manual-restart')
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    check,
    update,
    askConfirm() {
      if (snapshot.status === 'available' || snapshot.status === 'failed') set('confirming')
    },
    cancel() {
      if (snapshot.status === 'confirming') set('available')
    },
    snooze() {
      if (!snapshot.info) return
      try {
        window.localStorage.setItem(SNOOZE_KEY, JSON.stringify({ version: snapshot.info.latest, until: Date.now() + SNOOZE_MS }))
      } catch {
        // Without storage the notice simply returns on the next check.
      }
      set('available')
    },
    start() {
      void check()
      const timer = window.setInterval(check, HOUR_MS)
      return () => window.clearInterval(timer)
    },
  }
}

export function updateStatusText({ status, message, info }) {
  switch (status) {
    case 'confirming': return '更新会重启 DSH，正在进行的对话会中断。确认现在更新吗？'
    case 'updating': return '正在安装新版本…'
    case 'restarting': return '安装完成，正在重启 DSH，完成后页面会自动刷新…'
    case 'manual-restart': return '新版本已安装，重启 DSH 后生效。如果没有自动重启，请手动重启 DSH 并刷新页面。'
    case 'failed': return `更新失败：${message}`
    default: return `当前版本 ${info.current}，最新版本 ${info.latest}`
  }
}

export function renderUpdateNotice({ jsx, snapshot, actions }) {
  if (!snapshot.visible) return null
  const { status, info } = snapshot
  const { skill, plugin } = info.notes
  const button = (label, onClick, primary = false) => jsx('button', {
    type: 'button', className: primary ? 'is-primary' : undefined, onClick, children: label,
  }, label)
  const group = (title, notes) => jsx('div', {
    className: 'dsh-cloudq-update__group',
    children: [
      jsx('strong', { children: title }, 'title'),
      jsx('ul', { children: notes.map(note => jsx('li', { children: note }, note)) }, 'notes'),
    ],
  }, title)
  const controls = {
    available: () => [button('立即更新', actions.askConfirm, true), button('稍后提醒', actions.snooze)],
    confirming: () => [button('确认更新', actions.update, true), button('取消', actions.cancel)],
    failed: () => [button('重试', actions.askConfirm, true), button('稍后提醒', actions.snooze)],
  }[status]?.() ?? []

  return jsx('section', {
    className: 'dsh-cloudq-update',
    role: 'status',
    'aria-label': 'CloudQ 插件更新',
    'data-testid': 'cloudq-update-notice',
    children: [
      jsx('div', {
        className: 'dsh-cloudq-update__title',
        children: [
          jsx('strong', { children: `CloudQ 插件有新版本 ${info.latest}` }, 'latest'),
          jsx('span', { children: `当前 ${info.current}` }, 'current'),
        ],
      }, 'title'),
      jsx('div', {
        className: 'dsh-cloudq-update__notes',
        children: [
          skill && group(`CloudQ skill ${skill.from} → ${skill.to}`, skill.notes),
          plugin.length > 0 && group('插件功能', plugin),
        ],
      }, 'notes'),
      status !== 'available' && jsx('p', { children: updateStatusText(snapshot) }, 'status'),
      jsx('div', {
        className: 'dsh-cloudq-update__actions',
        children: [
          ...controls,
          jsx('a', { href: CHANGELOG_URL, target: '_blank', rel: 'noreferrer', children: '查看完整更新日志' }, 'changelog'),
        ],
      }, 'actions'),
    ],
  })
}
