#!/usr/bin/env node
/** Brings a new CloudQ skill from ClawHub or SkillHub into the working tree. Never runs skill code. */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compareVersions, isReleaseVersion } from '../src/utils/version.js'
import { readSkillVersion } from './release-notes.mjs'
import { decideUpdate, listItems, mergeSkill, newCapabilities, plainText, sameContent, selectFiles, setVersion, summarizeNotes } from './skill-sync.mjs'

const CLAWHUB = 'https://clawhub.ai/api/v1'
const SKILLHUB = 'https://api.skillhub.cn/api/v1'
const DOWNLOAD = { clawhub: `${CLAWHUB}/download`, skillhub: `${SKILLHUB}/download` }
const MAX_ARCHIVE_BYTES = 5 * 1024 * 1024

// Prints { path: text }. Rejects paths outside the archive and oversized content.
const UNZIP = `
import io, json, sys, zipfile
limit = int(sys.argv[1])
archive = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
entries = [e for e in archive.infolist() if not e.is_dir()]
if sum(e.file_size for e in entries) > limit: sys.exit("archive too large")
files = {}
for e in entries:
    parts = e.filename.split("/")
    if e.filename.startswith("/") or "\\\\" in e.filename or ".." in parts: sys.exit("unsafe path")
    files[e.filename] = archive.read(e).decode("utf-8", "replace")
roots = {name.split("/")[0] for name in files}
if "SKILL.md" not in files and len(roots) == 1:
    files = {name.split("/", 1)[1]: text for name, text in files.items() if "/" in name}
if "SKILL.md" not in files: sys.exit("not a skill")
json.dump(files, sys.stdout)
`

export function unpack(archive) {
  return JSON.parse(execFileSync('python3', ['-c', UNZIP, String(MAX_ARCHIVE_BYTES)], {
    input: archive, encoding: 'utf8', maxBuffer: 4 * MAX_ARCHIVE_BYTES, stdio: ['pipe', 'pipe', 'pipe'],
  }))
}

// Answers that mean "not offered (to you) any more" rather than a temporary outage.
const WITHDRAWN = new Set([401, 403, 404, 410, 451])

async function get(fetchImpl, url, init) {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw Object.assign(new Error(`${new URL(url).hostname} 返回 HTTP ${response.status}`), { status: response.status })
  return response
}

const newestFirst = versions => versions.filter(item => isReleaseVersion(item.version))
  .toSorted((left, right) => compareVersions(right.version, left.version))

async function readClawhub(fetchImpl) {
  const json = async (path, init) => (await get(fetchImpl, `${CLAWHUB}${path}`, init)).json()
  const [skill, { items }] = await Promise.all([json('/skills/cloudq'), json('/skills/cloudq/versions?limit=50')])
  const versions = newestFirst(items)
  const { version, createdAt } = versions[0]
  const verdicts = await json('/skills/-/security-verdicts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [{ slug: 'cloudq', version }] }),
  })
  const status = verdicts.items?.[0]?.security?.status
  const scan = { clean: 'safe', suspicious: 'suspicious', malicious: 'malicious' }[status] ?? 'pending'
  return { version, createdAt, versions, trusted: skill.owner?.handle === '1ncludesteven', scan }
}

async function readSkillhub(fetchImpl) {
  const json = async path => (await get(fetchImpl, `${SKILLHUB}${path}`)).json()
  const [skill, list] = await Promise.all([json('/skills/cloudq'), json('/skills/cloudq/versions')])
  const versions = newestFirst(list.versions)
  const { version, createdAt, securityReports } = versions[0]
  const statuses = Object.values(securityReports ?? {}).map(report => report.status)
  const waiting = statuses.length === 0 || statuses.some(status => ['queued', 'pending', 'running', 'scanning'].includes(status))
  const flagged = statuses.some(status => ['suspicious', 'malicious'].includes(status))
  const trusted = skill.namespace?.canonicalName === '@tencent-adm/cloudq' && skill.publisher?.orgId === 'org-bv6b8qcb' && skill.publisher.verified === true
  const settled = statuses.every(status => status === 'benign') ? 'safe' : 'suspicious'
  return { version, createdAt, versions, trusted, scan: flagged || !waiting ? settled : 'pending' }
}

export async function readStores(fetchImpl) {
  const withdrawn = []
  const attempt = async (name, read) => {
    try {
      return await read(fetchImpl)
    } catch (error) {
      console.log(`${name} 不可用：${error.message}`)
      if (WITHDRAWN.has(error.status)) withdrawn.push(name)
      return null
    }
  }
  const [clawhub, skillhub] = await Promise.all([attempt('clawhub', readClawhub), attempt('skillhub', readSkillhub)])
  return { clawhub, skillhub, withdrawn }
}

async function download(fetchImpl, store, version) {
  const response = await get(fetchImpl, `${DOWNLOAD[store]}?slug=cloudq&version=${version}`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (archive.length > MAX_ARCHIVE_BYTES) throw new Error('skill 安装包过大')
  return selectFiles(unpack(archive))
}

async function downloadOriginal(fetchImpl, version) {
  for (const store of ['skillhub', 'clawhub']) {
    try {
      return (await download(fetchImpl, store, version)).files
    } catch (error) {
      console.log(`从 ${store} 下载 ${version} 失败：${error.message}`)
    }
  }
  throw new Error(`两个商店都没有内置版本 ${version} 的原始文件，无法合并`)
}

async function readLocal(directory) {
  const names = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1))
  const entries = await Promise.all(names.map(async name => [name, await readFile(join(directory, name), 'utf8')]))
  return selectFiles(Object.fromEntries(entries)).files
}

async function writeSkill({ root, before, files, change }) {
  const directory = join(root, 'skills/cloudq')
  for (const path of Object.keys(before)) if (!Object.hasOwn(files, path)) await rm(join(directory, path))
  for (const [path, text] of Object.entries(files)) {
    if (before[path] === text) continue
    await mkdir(dirname(join(directory, path)), { recursive: true })
    await writeFile(join(directory, path), text)
  }
  await writeFile(join(root, `.changes/skill-${change.to}.json`), `${JSON.stringify(change, null, 2)}\n`)
}

export async function syncSkill({ root, fetchImpl, now }) {
  const from = await readSkillVersion(root)
  const { withdrawn, ...sources } = await readStores(fetchImpl)
  const decision = decideUpdate({ bundled: from, sources, withdrawn, now })
  if (decision.status !== 'update') return { ...decision, from, conflicts: [] }

  const { version, stores } = decision
  const packages = await Promise.all(stores.map(store => download(fetchImpl, store, version)))
  const base = await downloadOriginal(fetchImpl, from)
  const [{ files: upstream, unknown }] = packages
  if (sameContent(base, upstream)) return { status: 'none', from, version, reasons: [], remarks: [], conflicts: [] }

  const reasons = [...decision.reasons]
  if (packages.some(item => !sameContent(item.files, upstream))) reasons.push('两个商店的同一版本内容不同')
  if (unknown.length > 0) reasons.push(`包含未识别的文件：${listItems(unknown.map(plainText))}`)
  const capabilities = newCapabilities(base, upstream)
  // New capabilities ship automatically; they are only called out in the notice.
  if (capabilities.length > 0) decision.remarks.push(`新增能力：${listItems(capabilities)}`)

  const relabel = files => ({ ...files, 'SKILL.md': setVersion(files['SKILL.md'], version) })
  const local = await readLocal(join(root, 'skills/cloudq'))
  const { files, conflicts } = mergeSkill({ base: relabel(base), upstream: relabel(upstream), local: relabel(local) })
  if (conflicts.length === 0) {
    const [oldMajor, oldMinor] = from.split('.')
    const [major, minor] = version.split('.')
    const changelogs = sources[stores[0]].versions.filter(item => compareVersions(item.version, from) > 0).map(item => item.changelog)
    const change = {
      area: 'skill', bump: major === oldMajor && minor === oldMinor ? 'patch' : 'minor', from, to: version, notes: summarizeNotes(changelogs, version),
    }
    await writeSkill({ root, before: local, files, change })
  }
  return { status: 'update', from, version, stores, reasons, remarks: decision.remarks, conflicts }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await syncSkill({ root: fileURLToPath(new URL('../', import.meta.url)), fetchImpl: fetch, now: Date.now() })
  console.log(JSON.stringify(result, null, 2))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `result=${JSON.stringify(result)}\n`)
}
