#!/usr/bin/env node
/**
 * Publishes what is on main. Every step checks what already happened, so a
 * failed run can be repeated without creating a second version.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyRelease, nextVersion, readChanges, readSkillVersion } from './release-notes.mjs'

const BOT = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com']
const VISIBILITY_ATTEMPTS = 30

export function planRelease({ manifest, changes, published, tagged }) {
  const { version } = manifest
  if (changes.length > 0) return { action: 'release', version: nextVersion(version, changes) }
  // Versions released before automation have no metadata and stay untouched.
  const automated = manifest.cloudq?.releases?.[0]?.version === version
  if (automated && !published) return { action: 'publish', version }
  if (automated && !tagged) return { action: 'tag', version }
  return { action: 'none', version }
}

export async function runRelease({ root, verifiedSha, date, publish, isPublished, report, wait }) {
  const git = (...args) => execFileSync('git', [...BOT, ...args], { cwd: root, encoding: 'utf8' }).trim()
  const readManifest = async () => JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

  report('step', '检查待发布内容')
  report('published', 'false')
  const onVerifiedCode = git('rev-parse', 'HEAD') === verifiedSha
    || (git('log', '-1', '--format=%s').startsWith('Release ') && git('rev-parse', 'HEAD^') === verifiedSha)
  if (!onVerifiedCode) {
    report('result', 'superseded')
    return
  }

  const manifest = await readManifest()
  const changes = await readChanges(root)
  const plan = planRelease({
    manifest,
    changes,
    published: await isPublished(manifest.version),
    tagged: git('ls-remote', 'origin', `refs/tags/v${manifest.version}`) !== '',
  })
  if (plan.action === 'none') {
    report('result', 'none')
    return
  }

  if (plan.action === 'release') {
    const changelogPath = join(root, 'CHANGELOG.md')
    const next = applyRelease({
      manifest, changes, date, changelog: await readFile(changelogPath, 'utf8'), skillVersion: await readSkillVersion(root),
    })
    report('release', JSON.stringify(next.manifest.cloudq.releases[0]))
    report('step', '提交版本号到 main')
    await writeFile(join(root, 'package.json'), `${JSON.stringify(next.manifest, null, 2)}\n`)
    await writeFile(changelogPath, next.changelog)
    const directory = join(root, '.changes')
    for (const name of await readdir(directory)) if (name.endsWith('.json')) await rm(join(directory, name))
    git('add', 'package.json', 'CHANGELOG.md', '.changes')
    git('commit', '-q', '-m', `Release ${plan.version}`)
    git('push', '-q', 'origin', 'HEAD:refs/heads/main')
  } else {
    report('release', JSON.stringify(manifest.cloudq.releases[0]))
  }

  if (plan.action !== 'tag') {
    report('step', '发布 npm')
    try {
      await publish()
    } catch (error) {
      if (!await isPublished(plan.version)) throw error
    }
  }
  report('step', '确认 npm 可以安装新版本')
  for (let attempt = 1; !await isPublished(plan.version); attempt += 1) {
    if (attempt === VISIBILITY_ATTEMPTS) throw new Error(`npm 上仍查不到 ${plan.version}`)
    await wait(10_000)
  }
  report('published', 'true')

  report('step', '打标签')
  git('tag', `v${plan.version}`)
  git('push', '-q', 'origin', `refs/tags/v${plan.version}`)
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
  await runRelease({
    root,
    verifiedSha: process.env.VERIFIED_SHA,
    date: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    publish: async () => { execFileSync('npm', ['publish', '--access', 'public'], { cwd: root, stdio: 'inherit' }) },
    isPublished: isPublishedOnNpm,
    report: (key, value) => {
      console.log(`${key}: ${value}`)
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
    },
    wait: ms => new Promise((resolve) => { setTimeout(resolve, ms) }),
  })
}
