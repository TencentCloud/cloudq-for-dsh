import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { packRelease, planRelease, runRelease } from '../../scripts/release.mjs'

const directories = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

const change = { area: 'plugin', bump: 'minor', notes: ['新功能'] }

function repository({ changes = { 'a.json': change } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cloudq-release-'))
  directories.push(root)
  const origin = join(root, 'origin.git')
  const work = join(root, 'work')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: work, encoding: 'utf8' }).trim()
  git('checkout', '-q', '-B', 'main')
  mkdirSync(join(work, '.changes'))
  mkdirSync(join(work, 'skills/cloudq'), { recursive: true })
  writeFileSync(join(work, 'skills/cloudq/SKILL.md'), '---\nversion: 1.11.0\n---\n')
  writeFileSync(join(work, 'package.json'), `${JSON.stringify({ name: 'dsh-cloudq', version: '0.6.0' }, null, 2)}\n`)
  writeFileSync(join(work, 'CHANGELOG.md'), '# 更新日志\n\n## [0.6.0] - 2026-12-24\n')
  writeFileSync(join(work, '.changes/README.md'), '说明\n')
  for (const [name, value] of Object.entries(changes)) writeFileSync(join(work, '.changes', name), JSON.stringify(value))
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  git('push', '-q', 'origin', 'main')
  return { work, git, sha: git('rev-parse', 'HEAD') }
}

function release(repo, overrides = {}) {
  const npm = overrides.npm ?? new Set(['0.6.0'])
  const publish = overrides.publish ?? vi.fn(async () => { npm.add(JSON.parse(readFileSync(join(repo.work, 'package.json'), 'utf8')).version) })
  const outputs = {}
  const run = () => runRelease({
    root: repo.work, verifiedSha: repo.sha, date: '2026-12-30', publish,
    isPublished: async version => npm.has(version), report: (key, value) => { outputs[key] = value },
    wait: async () => {}, ...overrides.options,
  })
  return { run, publish, outputs, npm }
}

const manifest = repo => JSON.parse(readFileSync(join(repo.work, 'package.json'), 'utf8'))
const remote = (repo, ref) => repo.git('ls-remote', 'origin', ref).split('\t')[0]

describe('release planning', () => {
  const automated = { version: '0.7.0', cloudq: { releases: [{ version: '0.7.0' }] } }

  it.each([
    ['new changes', { version: '0.6.0' }, [change], true, false, { action: 'release', version: '0.7.0' }],
    ['an unpublished release commit', automated, [], false, false, { action: 'publish', version: '0.7.0' }],
    ['a published but untagged release', automated, [], true, false, { action: 'tag', version: '0.7.0' }],
    ['a finished release', automated, [], true, true, { action: 'none', version: '0.7.0' }],
    ['a release that predates automation', { version: '0.6.0' }, [], true, false, { action: 'none', version: '0.6.0' }],
  ])('handles %s', (_, value, changes, published, tagged, expected) => {
    expect(planRelease({ manifest: value, changes, published, tagged })).toEqual(expected)
  })
})

describe('release execution', () => {
  it('versions, publishes and tags one commit', async () => {
    const repo = repository()
    const { run, publish, outputs } = release(repo)
    await run()
    expect(manifest(repo)).toMatchObject({ version: '0.7.0', cloudq: { skillVersion: '1.11.0' } })
    expect(readFileSync(join(repo.work, 'CHANGELOG.md'), 'utf8')).toContain('## [0.7.0] - 2026-12-30')
    expect(existsSync(join(repo.work, '.changes/a.json'))).toBe(false)
    expect(existsSync(join(repo.work, '.changes/README.md'))).toBe(true)
    expect(publish).toHaveBeenCalledOnce()
    const head = repo.git('rev-parse', 'HEAD')
    expect(remote(repo, 'refs/heads/main')).toBe(head)
    expect(remote(repo, 'refs/tags/v0.7.0')).toBe(head)
    expect(outputs).toMatchObject({ result: 'released', published: 'true' })
    expect(JSON.parse(outputs.release)).toEqual({ version: '0.7.0', plugin: ['新功能'] })
  })

  it('does nothing without changes', async () => {
    const repo = repository({ changes: {} })
    const { run, publish, outputs } = release(repo)
    await run()
    expect(publish).not.toHaveBeenCalled()
    expect(outputs.result).toBe('none')
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.sha)
  })

  it('resumes after npm failed without creating another version', async () => {
    const repo = repository()
    const failing = release(repo, { publish: vi.fn(async () => { throw new Error('npm down') }) })
    await expect(failing.run()).rejects.toThrow('npm down')
    expect(failing.outputs).toMatchObject({ step: '发布 npm', published: 'false' })
    expect(remote(repo, 'refs/tags/v0.7.0')).toBe('')

    const retry = release(repo)
    await retry.run()
    expect(manifest(repo).version).toBe('0.7.0')
    expect(retry.outputs.result).toBe('released')
    expect(remote(repo, 'refs/tags/v0.7.0')).toBe(repo.git('rev-parse', 'HEAD'))
  })

  it('only adds the tag when npm already has the version', async () => {
    const repo = repository()
    await release(repo).run()
    repo.git('push', '-q', '--delete', 'origin', 'v0.7.0')
    repo.git('tag', '-d', 'v0.7.0')
    const retry = release(repo, { npm: new Set(['0.6.0', '0.7.0']) })
    await retry.run()
    expect(retry.publish).not.toHaveBeenCalled()
    expect(remote(repo, 'refs/tags/v0.7.0')).toBe(repo.git('rev-parse', 'HEAD'))
  })

  it('treats a lost npm response as success when the version is visible', async () => {
    const repo = repository()
    const npm = new Set(['0.6.0'])
    const { run, outputs } = release(repo, { npm, publish: vi.fn(async () => { npm.add('0.7.0'); throw new Error('socket closed') }) })
    await run()
    expect(outputs.result).toBe('released')
  })

  it('leaves code that was not verified to the next run', async () => {
    const repo = repository()
    writeFileSync(join(repo.work, 'later.txt'), 'x')
    repo.git('add', '-A')
    repo.git('commit', '-q', '-m', 'later')
    repo.git('push', '-q', 'origin', 'main')
    const { run, publish, outputs } = release(repo)
    await run()
    expect(publish).not.toHaveBeenCalled()
    expect(outputs.result).toBe('superseded')
  })

  it('does not mistake a similar commit title for its own release commit', async () => {
    const repo = repository()
    writeFileSync(join(repo.work, 'later.txt'), 'x')
    repo.git('add', '-A')
    repo.git('commit', '-q', '-m', 'Release 0.6.0')
    repo.git('push', '-q', 'origin', 'main')
    const { run, publish, outputs } = release(repo)
    await run()
    expect(publish).not.toHaveBeenCalled()
    expect(outputs.result).toBe('superseded')
  })

  it('steps aside when main advances before the release commit is pushed', async () => {
    const repo = repository()
    const other = join(repo.work, '../other')
    execFileSync('git', ['clone', '-q', join(repo.work, '../origin.git'), other], { stdio: 'ignore' })
    const git = (...args) => execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@example.com', ...args], { cwd: other, stdio: 'ignore' })
    const { run, publish, outputs } = release(repo, { options: {
      isPublished: async () => {
        git('commit', '-q', '--allow-empty', '-m', 'later')
        git('push', '-q', 'origin', 'HEAD:main')
        return true
      },
    } })
    await run()
    expect(outputs.result).toBe('superseded')
    expect(publish).not.toHaveBeenCalled()
  })

  it('tolerates registry errors while waiting for the new version', async () => {
    const repo = repository()
    const answers = [true, new Error('HTTP 503'), false, true]
    const isPublished = vi.fn(async () => {
      const answer = answers.length > 1 ? answers.shift() : answers[0]
      if (answer instanceof Error) throw answer
      return answer
    })
    const { run, outputs } = release(repo, { publish: vi.fn(async () => {}), options: { isPublished } })
    await run()
    expect(outputs).toMatchObject({ result: 'released', published: 'true' })
  })

  it('does not claim users are unaffected when npm cannot confirm', async () => {
    const repo = repository()
    let first = true
    const isPublished = async () => {
      if (first) { first = false; return true }
      throw new Error('HTTP 503')
    }
    const { run, outputs } = release(repo, { publish: vi.fn(async () => { throw new Error('socket closed') }), options: { isPublished } })
    await expect(run()).rejects.toThrow('socket closed')
    expect(outputs.published).toBe('unknown')
  })

  it('hands the planned version to the publisher', async () => {
    const repo = repository()
    const npm = new Set(['0.6.0'])
    const publish = vi.fn(async (version) => { npm.add(version) })
    await release(repo, { npm, publish }).run()
    expect(publish).toHaveBeenCalledWith('0.7.0')
  })

  it('never publishes when the release commit cannot be pushed', async () => {
    const repo = repository()
    const hooks = join(repo.work, '../origin.git/hooks')
    mkdirSync(hooks, { recursive: true })
    // A developer's global core.hooksPath would otherwise replace this hook.
    execFileSync('git', ['config', '--file', join(hooks, '../config'), 'core.hooksPath', hooks])
    writeFileSync(join(hooks, 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const { run, publish, outputs } = release(repo)
    await expect(run()).rejects.toThrow()
    expect(publish).not.toHaveBeenCalled()
    expect(outputs).toMatchObject({ step: '提交版本号到 main', published: 'false' })
  })
})

describe('release packaging', () => {
  const pack = (repo, npm = new Set(['0.6.0'])) => {
    const packed = vi.fn(async () => {})
    return packRelease({ root: repo.work, date: '2026-12-30', pack: packed, isPublished: async version => npm.has(version) }).then(() => packed)
  }

  it('packs the versioned files without committing or pushing', async () => {
    const repo = repository()
    expect(await pack(repo)).toHaveBeenCalledOnce()
    expect(manifest(repo).version).toBe('0.7.0')
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.sha)
    expect(remote(repo, 'refs/heads/main')).toBe(repo.sha)
  })

  it('repacks an unpublished release and skips finished ones', async () => {
    const repo = repository()
    await expect(release(repo, { publish: async () => { throw new Error('npm down') } }).run()).rejects.toThrow()
    expect(await pack(repo)).toHaveBeenCalledOnce()
    expect(await pack(repo, new Set(['0.7.0']))).not.toHaveBeenCalled()
  })
})
