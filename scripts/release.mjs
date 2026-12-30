#!/usr/bin/env node
/**
 * Publishes what is on main. Every step checks what already happened, so a
 * failed run can be repeated without creating a second version.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyRelease, nextVersion, readChanges, readSkillVersion } from './release-notes.mjs'

const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'
const BOT = ['-c', 'user.name=github-actions[bot]', '-c', `user.email=${BOT_EMAIL}`]
const VISIBILITY_ATTEMPTS = 30
const ATTEMPTS_AFTER_ERROR = 6

export function planRelease({ manifest, changes, published, tagged }) {
  const { version } = manifest
  if (changes.length > 0) return { action: 'release', version: nextVersion(version, changes) }
  // Versions released before automation have no metadata and stay untouched.
  const automated = manifest.cloudq?.releases?.[0]?.version === version
  if (automated && !published) return { action: 'publish', version }
  if (automated && !tagged) return { action: 'tag', version }
  return { action: 'none', version }
}

const readManifest = async root => JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

/** Applies pending change files to the working tree and returns the new release entry. */
async function writeRelease({ root, manifest, changes, date }) {
  const changelogPath = join(root, 'CHANGELOG.md')
  const next = applyRelease({
    manifest, changes, date, changelog: await readFile(changelogPath, 'utf8'), skillVersion: await readSkillVersion(root),
  })
  await writeFile(join(root, 'package.json'), `${JSON.stringify(next.manifest, null, 2)}\n`)
  await writeFile(changelogPath, next.changelog)
  const directory = join(root, '.changes')
  for (const name of await readdir(directory)) if (name.endsWith('.json')) await rm(join(directory, name))
  return next.manifest.cloudq.releases[0]
}

/** Builds the package in a job without publishing rights. Never commits or pushes. */
export async function packRelease({ root, date, pack, isPublished }) {
  const manifest = await readManifest(root)
  const changes = await readChanges(root)
  const { action } = planRelease({ manifest, changes, published: await isPublished(manifest.version), tagged: true })
  if (action === 'none') return
  if (action === 'release') await writeRelease({ root, manifest, changes, date })
  await pack()
}

function isOnVerifiedCode(git, manifest, verifiedSha) {
  if (git('rev-parse', 'HEAD') === verifiedSha) return true
  // A repeated run finds the release commit that an earlier attempt pushed.
  return git('log', '-1', '--format=%s|%ae') === `Release ${manifest.version}|${BOT_EMAIL}`
    && git('rev-parse', 'HEAD^') === verifiedSha
}

/** true or false as npm reports it; null when npm never gave an answer. */
async function waitUntilPublished({ version, isPublished, attempts, wait }) {
  let answer = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await wait(10_000)
    try {
      answer = await isPublished(version)
    } catch {
      // Registry errors are temporary; the next attempt decides.
    }
    if (answer) return true
  }
  return answer
}

export async function runRelease({ root, verifiedSha, date, publish, isPublished, report, wait }) {
  const git = (...args) => execFileSync('git', [...BOT, ...args], { cwd: root, encoding: 'utf8' }).trim()

  report('step', '检查待发布内容')
  report('published', 'false')
  const manifest = await readManifest(root)
  if (!isOnVerifiedCode(git, manifest, verifiedSha)) {
    report('result', 'superseded')
    return
  }

  const changes = await readChanges(root)
  const { action, version } = planRelease({
    manifest,
    changes,
    published: await isPublished(manifest.version),
    tagged: git('ls-remote', 'origin', `refs/tags/v${manifest.version}`) !== '',
  })
  if (action === 'none') {
    report('result', 'none')
    return
  }

  if (action === 'release') {
    report('release', JSON.stringify(await writeRelease({ root, manifest, changes, date })))
    report('step', '提交版本号到 main')
    git('add', 'package.json', 'CHANGELOG.md', '.changes')
    git('commit', '-q', '-m', `Release ${version}`)
    try {
      git('push', '-q', 'origin', 'HEAD:refs/heads/main')
    } catch (error) {
      git('fetch', '-q', 'origin', 'main')
      if (git('rev-parse', 'FETCH_HEAD') === git('rev-parse', 'HEAD^')) throw error
      // Newer commits landed meanwhile; their own run releases everything.
      report('result', 'superseded')
      return
    }
  } else {
    report('release', JSON.stringify(manifest.cloudq.releases[0]))
  }

  if (action !== 'tag') {
    report('step', '发布 npm')
    let failure = null
    try {
      await publish(version)
      report('step', '确认 npm 可以安装新版本')
    } catch (error) {
      // The upload may have succeeded even though its response was lost.
      failure = error
    }
    const attempts = failure ? ATTEMPTS_AFTER_ERROR : VISIBILITY_ATTEMPTS
    const visible = await waitUntilPublished({ version, isPublished, attempts, wait })
    if (!visible) {
      report('published', failure && visible === false ? 'false' : 'unknown')
      throw failure ?? new Error(`npm 上仍查不到 ${version}`)
    }
  }
  report('published', 'true')

  report('step', '打标签')
  git('tag', `v${version}`)
  git('push', '-q', 'origin', `refs/tags/v${version}`)
  report('result', 'released')
}

async function isPublishedOnNpm(version) {
  const response = await fetch(`https://registry.npmjs.org/dsh-cloudq/${version}`, { signal: AbortSignal.timeout(20_000) })
  if (response.ok) return true
  if (response.status === 404) return false
  throw new Error(`npm registry 返回 HTTP ${response.status}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const packages = join(root, 'packages')
  const npm = (...args) => { execFileSync('npm', args, { cwd: root, stdio: 'inherit' }) }
  const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
  if (process.argv[2] === 'pack') {
    await mkdir(packages, { recursive: true })
    await packRelease({ root, date, isPublished: isPublishedOnNpm, pack: async () => npm('pack', '--pack-destination', packages) })
  } else {
    await runRelease({
      root,
      verifiedSha: process.env.VERIFIED_SHA,
      date,
      // The archive was built and tested in a job without publishing rights.
      publish: async version => npm('publish', join(packages, `dsh-cloudq-${version}.tgz`), '--ignore-scripts', '--access', 'public'),
      isPublished: isPublishedOnNpm,
      report: (key, value) => {
        console.log(`${key}: ${value}`)
        if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
      },
      wait: ms => new Promise((resolve) => { setTimeout(resolve, ms) }),
    })
  }
}
