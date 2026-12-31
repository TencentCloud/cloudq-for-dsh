/** Decides whether the CloudQ skill has an update and merges it with the DSH adaptations. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareVersions } from '../src/utils/version.js'

const SCAN_WAIT_MS = 24 * 60 * 60 * 1000
const MAX_NOTES = 3
const MAX_NOTE_LENGTH = 60
const STORES = { skillhub: 'SkillHub', clawhub: 'ClawHub' }
const VERSION_LINE = /^version: \S+$/m
const SHIPPED = [/^SKILL\.md$/, /^scripts\/[^/]+\.py$/, /^references\/.+\.md$/]
const STORE_ONLY = [/^_meta\.json$/, /^skill-card\.md$/, /^icons\//]
// Anything quoted like an API action, in code or instructions. Asking a person
// once too often is the safe direction, so only obvious error codes are left out.
const API_NAME = /["'`]([A-Z][a-z]+(?:[A-Z][A-Za-z0-9]*)+)["'`]/g
const ERROR_CODE = /^(?:Missing|Invalid|Need)|(?:Error|Exception|Failed|Failure|NotFound|Expired|Timeout)$/
const URL_AUTHORITY = /https?:\/\/([^\s/"'`<>()?#\\]+)/gi
const API_HOST = /([^\s/"'`<>()]*\.tencentcloudapi\.com)/gi
const QUOTED_HOST = /["'`]((?:[a-z0-9-]+\.)+[a-z]{2,})["'`]/gi
const FILE_NAME = /\.(?:py|json|md|sh|ps1|zip|txt|svg|zshrc|bashrc)$/i
// Lines that reach the network, start processes or run generated code.
const POWERFUL_CODE = /\b(?:subprocess|socket|requests|urllib|httpx|aiohttp|ctypes|importlib|http\.client|HTTPS?Connection|os\.(?:system|popen|exec\w*|spawn\w*)|eval|exec|compile|__import__)\b/
const SHELL_COMMAND = /\b(?:curl|wget|bash|sh|zsh|sudo|npm|npx|pip3?|chmod|tccli|osascript|powershell)\s/
const MAX_LISTED = 8
const MAX_ITEM_LENGTH = 100

/**
 * Stores are null when unreachable. A version found on either store counts,
 * but it ships unattended only once SkillHub has scanned it as safe.
 */
export function decideUpdate({ bundled, sources, withdrawn = [], now }) {
  const reachable = Object.keys(STORES).filter(name => sources[name])
  if (reachable.length === 0) return { status: 'unreachable', reasons: [], remarks: [] }
  const version = reachable.map(name => sources[name].version).toSorted(compareVersions).at(-1)
  if (!(compareVersions(version, bundled) > 0)) return { status: 'none', reasons: [], remarks: [] }

  const stores = reachable.filter(name => sources[name].version === version)
  const reasons = [
    ...withdrawn.map(name => `${STORES[name]} 不再提供这个 skill`),
    ...stores.filter(name => !sources[name].trusted).map(name => `${STORES[name]} 上的发布者变了`),
  ]
  const remarks = []
  const unfinished = []
  const { clawhub, skillhub } = sources
  if (stores.includes('clawhub')) {
    if (clawhub.scan === 'malicious') reasons.push('ClawHub 安全扫描判定为恶意')
    if (clawhub.scan === 'suspicious') remarks.push('ClawHub 安全扫描标为“可疑”')
    if (clawhub.scan === 'pending') unfinished.push('ClawHub 超过 24 小时没有安全扫描结果')
  }
  if (!skillhub) unfinished.push('SkillHub 无法访问，没能核对安全扫描')
  else if (!stores.includes('skillhub')) unfinished.push('SkillHub 超过 24 小时没有上架这个版本')
  else if (skillhub.scan === 'pending') unfinished.push('SkillHub 超过 24 小时没有安全扫描结果')
  else if (skillhub.scan !== 'safe') reasons.push('SkillHub 安全扫描没有显示安全')

  const publishedAt = Math.min(...stores.map(name => sources[name].createdAt))
  if (unfinished.length > 0 && reasons.length === 0 && now - publishedAt < SCAN_WAIT_MS) {
    return { status: 'wait', version, stores, reasons, remarks }
  }
  return { status: 'update', version, stores, reasons: [...reasons, ...unfinished], remarks }
}

export function selectFiles(entries) {
  const matches = patterns => path => patterns.some(pattern => pattern.test(path))
  const paths = Object.keys(entries)
  return {
    files: Object.fromEntries(paths.filter(matches(SHIPPED)).map(path => [path, entries[path]])),
    unknown: paths.filter(path => !matches([...SHIPPED, ...STORE_ONLY])(path)),
  }
}

export function setVersion(text, version) {
  if (!VERSION_LINE.test(text)) throw new Error('SKILL.md 缺少 version')
  return text.replace(VERSION_LINE, `version: ${version}`)
}

/** Stores sometimes publish the same files under different version numbers. */
export function sameContent(left, right) {
  const paths = Object.keys(left)
  const text = (files, path) => path === 'SKILL.md' ? files[path].replace(VERSION_LINE, '') : files[path]
  return paths.length === Object.keys(right).length
    && paths.every(path => Object.hasOwn(right, path) && text(left, path) === text(right, path))
}

function mergeText(local, base, upstream) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-merge-'))
  try {
    const paths = [local, base, upstream].map((text, index) => {
      const path = join(directory, String(index))
      writeFileSync(path, text)
      return path
    })
    const { status, stdout, error } = spawnSync('git', ['merge-file', '-p', ...paths], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    if (error || status === null || status > 127) throw error ?? new Error('git merge-file 执行失败')
    return status === 0 ? stdout : null
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export function mergeSkill({ base, upstream, local }) {
  const files = { ...local }
  const conflicts = []
  for (const path of new Set([...Object.keys(base), ...Object.keys(upstream)])) {
    const [before, after, ours] = [base[path], upstream[path], local[path]]
    if (after === before || after === ours) continue
    if (ours === before) {
      if (after === undefined) delete files[path]
      else files[path] = after
      continue
    }
    const merged = [before, after, ours].includes(undefined) ? null : mergeText(ours, before, after)
    if (merged === null) conflicts.push(path)
    else files[path] = merged
  }
  return { files, conflicts }
}

/** Upstream text ends up in issues and chat messages: one line, no markup, bounded. */
export function plainText(value) {
  const text = value.replace(/\s+/g, ' ').replace(/[@#[\]()<>`|\\]/g, '').trim()
  return text.length > MAX_ITEM_LENGTH ? `${text.slice(0, MAX_ITEM_LENGTH)}…（已截断）` : text
}

export function listItems(items) {
  const shown = items.slice(0, MAX_LISTED).join('、')
  return items.length > MAX_LISTED ? `${shown} 等 ${items.length} 项` : shown
}

const UNREADABLE = 'SKILL.md 的 metadata 无法识别'

function declaredCapabilities(text) {
  const header = /^---\n([^]*?)\n---/.exec(text)?.[1] ?? ''
  const tools = /^allowed-tools:.*$/m.exec(header)?.[0]
  try {
    const { permissions = [], security = {} } = JSON.parse(/^metadata: (.+)$/m.exec(header)[1]).openclaw
    return [...(tools ? [tools] : []), ...[...permissions, ...security.iam_operations ?? []].map(value => `声明的权限 ${value}`)]
  } catch {
    return [UNREADABLE]
  }
}

function capabilities(files) {
  const found = new Set(declaredCapabilities(files['SKILL.md'] ?? ''))
  for (const [path, text] of Object.entries(files)) {
    for (const [, name] of text.matchAll(API_NAME)) if (!ERROR_CODE.test(name)) found.add(`云 API ${name}`)
    for (const pattern of [URL_AUTHORITY, API_HOST, QUOTED_HOST]) {
      for (const [, host] of text.matchAll(pattern)) if (!FILE_NAME.test(host)) found.add(`访问域名 ${host.toLowerCase().replace(/[.,;:，。；：]+$/, '')}`)
    }
    const notable = path.endsWith('.py') ? POWERFUL_CODE : SHELL_COMMAND
    for (const line of text.split('\n')) if (notable.test(line)) found.add(`${path} 中的 ${line.trim()}`)
  }
  return found
}

/** Everything the new version can reach or run that the bundled one could not. */
export function newCapabilities(base, upstream) {
  const known = capabilities(base)
  // An unreadable declaration hides changes, so it always needs a person.
  return [...capabilities(upstream)].filter(item => item === UNREADABLE || !known.has(item)).map(plainText)
}

function readNote(line) {
  const text = line.replace(/^\s*[-*]\s+/, '').replace(/[`]/g, '')
    .replace(/^\*\*(?:§[\d.]+\s*)?(.+?)\*\*\s*(?:[—–:：-]+\s*)?/, '$1：')
    .replaceAll('**', '').replace(/[：。；;\s]+$/, '').trim()
  // Titles without Chinese are API or file names that mean nothing to users.
  if (!/\p{Script=Han}/u.test(text.split('：')[0]) || /SKILL\.md|_meta\.json/.test(text)) return null
  return text.length > MAX_NOTE_LENGTH ? `${text.slice(0, MAX_NOTE_LENGTH - 1)}…` : text
}

/** Turns store changelogs, newest first, into the short notes shown to users. */
export function summarizeNotes(changelogs, version) {
  const features = []
  const others = []
  for (const changelog of changelogs) {
    let target = others
    for (const line of (changelog ?? '').split('\n')) {
      if (/^#+\s/.test(line)) target = /新增|品牌|功能/.test(line) ? features : others
      else if (/^\s*[-*]\s+/.test(line)) {
        const note = readNote(line)
        if (note) target.push(note)
      }
    }
  }
  const notes = (features.length > 0 ? features : others).slice(0, MAX_NOTES)
  return notes.length > 0 ? notes : [`同步 CloudQ skill ${version}`]
}
