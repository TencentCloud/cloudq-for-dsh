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
const API_CALL = /["']((?:Add|Assume|Attach|Bind|Cancel|Create|Delete|Describe|Detach|Disable|Enable|Get|Grant|Invoke|List|Modify|Put|Remove|Reset|Revoke|Run|Set|Start|Stop|Terminate|Update)[A-Z][A-Za-z0-9]+)["']/g
const HOST = /https?:\/\/([a-z0-9*.-]+)|["']([a-z0-9-]+(?:\.[a-z0-9-]+)*\.tencentcloudapi\.com)["']/gi

/**
 * Stores are null when unreachable. A version found on either store counts,
 * but it ships unattended only once SkillHub has scanned it as safe.
 */
export function decideUpdate({ bundled, sources, now }) {
  const reachable = Object.keys(STORES).filter(name => sources[name])
  if (reachable.length === 0) return { status: 'unreachable', reasons: [], remarks: [] }
  const version = reachable.map(name => sources[name].version).toSorted(compareVersions).at(-1)
  if (!(compareVersions(version, bundled) > 0)) return { status: 'none', reasons: [], remarks: [] }

  const stores = reachable.filter(name => sources[name].version === version)
  const reasons = stores.filter(name => !sources[name].trusted).map(name => `${STORES[name]} 上的发布者变了`)
  const remarks = []
  const { clawhub } = sources
  if (stores.includes('clawhub')) {
    if (clawhub.scan === 'malicious') reasons.push('ClawHub 安全扫描判定为恶意')
    if (clawhub.scan === 'suspicious') remarks.push('ClawHub 安全扫描标为“可疑”')
  }
  const scan = stores.includes('skillhub') ? sources.skillhub.scan : 'pending'
  if (scan === 'pending') {
    const publishedAt = Math.min(...stores.map(name => sources[name].createdAt))
    if (now - publishedAt < SCAN_WAIT_MS && reasons.length === 0) return { status: 'wait', version, stores, reasons, remarks }
    reasons.push('SkillHub 超过 24 小时仍没有这个版本的安全扫描结果')
  } else if (scan !== 'safe') {
    reasons.push('SkillHub 安全扫描没有显示安全')
  }
  return { status: 'update', version, stores, reasons, remarks }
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

function capabilities(files) {
  const found = new Set()
  const metadata = /^metadata: (.+)$/m.exec(files['SKILL.md'] ?? '')?.[1]
  if (metadata) {
    const { permissions = [], security = {} } = JSON.parse(metadata).openclaw ?? {}
    for (const value of [...permissions, ...security.iam_operations ?? []]) found.add(`声明的权限 ${value}`)
  }
  for (const [path, text] of Object.entries(files)) {
    if (!path.endsWith('.py')) continue
    for (const [, action] of text.matchAll(API_CALL)) found.add(`云 API ${action}`)
    for (const [, url, host] of text.matchAll(HOST)) found.add(`访问域名 ${(url ?? host).toLowerCase()}`)
  }
  return found
}

export function newCapabilities(base, upstream) {
  const known = capabilities(base)
  return [...capabilities(upstream)].filter(item => !known.has(item))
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
