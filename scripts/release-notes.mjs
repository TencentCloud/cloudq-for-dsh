/** Turns `.changes/*.json` into a version, npm metadata and a changelog section. */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compareVersions, isReleaseVersion } from '../src/utils/version.js'

const MAX_NOTES = 3
const MAX_NOTE_LENGTH = 60
const MAX_RELEASES = 10
const CHANGE_FILE = /^\.changes\/[^/]+\.json$/
const USER_FACING = [/^src\//, /^skills\//, /^assets\//, /^cordis\.patch\.yml$/]
const NOT_SHIPPED = [/^skills\/[^/]+\/tests\//, /^assets\/demo\.gif$/, /^assets\/screenshots\//]
const USER_FACING_FIELDS = ['dependencies', 'peerDependencies', 'engines', 'exports', 'files', 'dsh']

export function validateChange(change) {
  if (change === null || typeof change !== 'object' || Array.isArray(change)) return '内容必须是 JSON 对象'
  if (!['plugin', 'skill'].includes(change.area)) return 'area 必须是 plugin 或 skill'
  if (!['minor', 'patch'].includes(change.bump)) return 'bump 必须是 minor 或 patch'
  const validNote = note => typeof note === 'string' && note.trim() !== ''
    && note.length <= MAX_NOTE_LENGTH && !/[\r\n]/.test(note)
  if (!Array.isArray(change.notes) || change.notes.length < 1 || change.notes.length > MAX_NOTES || !change.notes.every(validNote)) {
    return `notes 必须是 1 到 ${MAX_NOTES} 条单行说明，每条不超过 ${MAX_NOTE_LENGTH} 个字`
  }
  if (change.area === 'skill' && !(compareVersions(change.to, change.from) > 0)) {
    return 'from 和 to 必须是 x.y.z 版本号，且 to 更新'
  }
  return null
}

export async function readChanges(root) {
  const directory = join(root, '.changes')
  const names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort()
  return Promise.all(names.map(async (name) => {
    let change
    try {
      change = JSON.parse(await readFile(join(directory, name), 'utf8'))
    } catch {
      throw new Error(`.changes/${name}: 不是有效的 JSON`)
    }
    const problem = validateChange(change)
    if (problem) throw new Error(`.changes/${name}: ${problem}`)
    return change
  }))
}

export async function readSkillVersion(root) {
  const text = await readFile(join(root, 'skills/cloudq/SKILL.md'), 'utf8')
  const version = /^version: (\S+)$/m.exec(text)?.[1]
  if (!isReleaseVersion(version)) throw new Error('skills/cloudq/SKILL.md 缺少有效的 version')
  return version
}

export function nextVersion(current, changes) {
  if (changes.length === 0) return null
  if (!isReleaseVersion(current)) throw new Error(`无法从 ${current} 计算下一个版本`)
  const [major, minor, patch] = current.split('.').map(Number)
  return changes.some(change => change.bump === 'minor') ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
}

function mergeSkillChanges(changes) {
  if (changes.length === 0) return null
  const sorted = changes.toSorted((a, b) => compareVersions(a.to, b.to))
  return { from: sorted[0].from, to: sorted.at(-1).to, notes: sorted.flatMap(change => change.notes) }
}

function changelogSection({ version, skill, plugin }, date) {
  const list = notes => notes.map(note => `- ${note}`).join('\n')
  return [
    `## [${version}] - ${date}`,
    ...(skill ? [`### CloudQ skill ${skill.from} → ${skill.to}`, list(skill.notes)] : []),
    ...(plugin ? ['### 插件功能', list(plugin)] : []),
  ].join('\n\n')
}

export function applyRelease({ manifest, changelog, changes, skillVersion, date }) {
  const version = nextVersion(manifest.version, changes)
  const skill = mergeSkillChanges(changes.filter(change => change.area === 'skill'))
  const plugin = changes.filter(change => change.area === 'plugin').flatMap(change => change.notes)
  const release = { version, ...(skill && { skill }), ...(plugin.length > 0 && { plugin }) }
  const firstEntry = changelog.search(/^## \[/m)
  const position = firstEntry === -1 ? changelog.length : firstEntry
  return {
    manifest: {
      ...manifest,
      version,
      cloudq: { skillVersion, releases: [release, ...(manifest.cloudq?.releases ?? [])].slice(0, MAX_RELEASES) },
    },
    changelog: `${changelog.slice(0, position)}${changelogSection(release, date)}\n\n${changelog.slice(position)}`,
  }
}

export function skillVersionProblem(manifest, changes, skillVersion) {
  const announced = mergeSkillChanges(changes.filter(change => change.area === 'skill'))?.to ?? manifest.cloudq?.skillVersion
  return announced === skillVersion ? null : `内置 skill 为 ${skillVersion}，但更新说明中是 ${announced ?? '空'}`
}

export function manifestAffectsUsers(before, after) {
  return USER_FACING_FIELDS.some(field => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
}

export function missingChange({ changed, added, manifestChanged = false }) {
  const affectsUsers = manifestChanged || changed.some(file => USER_FACING.some(pattern => pattern.test(file))
    && !NOT_SHIPPED.some(pattern => pattern.test(file)))
  return affectsUsers && !added.some(file => CHANGE_FILE.test(file))
}
