import { describe, expect, it, vi } from 'vitest'
import { finishSync, prepareSync } from '../../scripts/sync-flow.mjs'

const TITLE = 'CloudQ skill 1.11.0 同步需要处理'
const update = (overrides = {}) => ({ status: 'update', from: '1.9.0', version: '1.11.0', stores: ['skillhub'], reasons: [], remarks: [], conflicts: [], ...overrides })

/** Answers by the first matching command prefix and records every call. */
function fake(answers = {}) {
  const calls = []
  const run = vi.fn((...args) => {
    const command = args.join(' ')
    calls.push(command)
    const key = Object.keys(answers).find(prefix => command.startsWith(prefix))
    const answer = key === undefined ? '' : answers[key]
    if (answer instanceof Error) throw answer
    return answer
  })
  return { run, calls, has: prefix => calls.some(command => command.startsWith(prefix)) }
}

describe('preparing a candidate', () => {
  const prepare = (sync, { issues = [], retry = false } = {}) => {
    const gh = fake({ 'issue list': JSON.stringify(issues) })
    const git = fake({ 'rev-parse HEAD': 'abc123' })
    return prepareSync({ sync: async () => sync, gh: gh.run, git: git.run, retry }).then(output => ({ output, gh, git }))
  }

  it('pushes the merged skill to its own branch', async () => {
    const { output, git } = await prepare(update())
    expect(output).toMatchObject({ state: 'candidate', sha: 'abc123', branch: 'skill-sync/1.11.0' })
    expect(git.has('add skills/cloudq .changes')).toBe(true)
    expect(git.calls.at(-1)).toBe('push -q --force origin HEAD:refs/heads/skill-sync/1.11.0')
  })

  it.each([['none'], ['wait']])('stays idle on %s', async (status) => {
    const { output, git } = await prepare({ ...update(), status })
    expect(output.state).toBe('idle')
    expect(git.calls).toEqual([])
  })

  it('does not repeat a version that already waits for a person', async () => {
    expect((await prepare(update(), { issues: [{ title: TITLE }] })).output.state).toBe('idle')
    expect((await prepare(update(), { issues: [{ title: `${TITLE} 旧` }] })).output.state).toBe('candidate')
    expect((await prepare(update(), { issues: [{ title: TITLE }], retry: true })).output.state).toBe('candidate')
  })

  it('hands conflicts over without a branch', async () => {
    const { output, git } = await prepare(update({ conflicts: ['SKILL.md'] }))
    expect(output.state).toBe('conflict')
    expect(git.calls).toEqual([])
  })

  it('fails when no store answers', async () => {
    await expect(prepare({ status: 'unreachable' })).rejects.toThrow('商店')
  })
})

describe('finishing a run', () => {
  const finish = async ({ sync = update(), state = 'candidate', prepared = 'success', verified = 'success', gh: ghAnswers = {}, git: gitAnswers = {} } = {}) => {
    const gh = fake({ 'issue list': '[]', 'issue create': 'https://github.com/o/r/issues/7\n', 'pr create': 'https://github.com/o/r/pull/8\n', ...ghAnswers })
    const git = fake({ 'rev-parse abc123^': 'parent', 'rev-parse FETCH_HEAD': 'parent', ...gitAnswers })
    const notify = vi.fn(async () => {})
    const outcome = await finishSync({
      needs: {
        prepare: { result: prepared, outputs: { state, sha: 'abc123', branch: 'skill-sync/1.11.0', sync: JSON.stringify(sync) } },
        verify: { result: verified, outputs: {} },
      },
      repositoryUrl: 'https://github.com/o/r', runUrl: 'RUN', gh: gh.run, git: git.run, notify,
    })
    return { outcome, gh, git, notify, message: notify.mock.calls[0]?.[0] }
  }

  it('merges a clean update, starts the release and leaves the message to it', async () => {
    const { outcome, gh, git, notify } = await finish()
    expect(outcome).toBe('merged')
    expect(git.has('push -q origin abc123:refs/heads/main')).toBe(true)
    expect(gh.has('workflow run release.yml --ref main')).toBe(true)
    expect(notify).not.toHaveBeenCalled()
  })

  it('opens a pull request and never merges when a person must decide', async () => {
    const { outcome, gh, git, message } = await finish({ sync: update({ reasons: ['新增能力：云 API X'], remarks: ['ClawHub 可疑'] }) })
    expect(outcome).toBe('review')
    expect(git.has('push')).toBe(false)
    expect(gh.calls.find(call => call.startsWith('issue create'))).toContain(TITLE)
    expect(gh.calls.find(call => call.startsWith('pr create'))).toContain('Closes #7')
    for (const part of ['1.9.0 → 1.11.0', '新增能力：云 API X', 'ClawHub 可疑', 'https://github.com/o/r/pull/8', '自动测试已通过']) expect(message).toContain(part)
  })

  it('links the branch when the organisation forbids automated pull requests', async () => {
    const { message } = await finish({ sync: update({ reasons: ['x'] }), gh: { 'pr create': new Error('forbidden') } })
    expect(message).toContain('https://github.com/o/r/compare/main...skill-sync/1.11.0')
  })

  it.each([
    [{ verified: 'failure' }, '自动测试没有通过'],
    [{ state: 'conflict', verified: 'skipped', sync: update({ conflicts: ['SKILL.md'] }) }, 'SKILL.md'],
  ])('hands over failures', async (options, text) => {
    const { outcome, git, message } = await finish(options)
    expect(outcome).toBe('review')
    expect(git.has('push')).toBe(false)
    expect(message).toContain(text)
    expect(message).not.toContain('自动测试已通过')
  })

  it('tries again later when main moved on', async () => {
    const { outcome, gh, notify } = await finish({ git: { 'push -q origin abc123': new Error('rejected'), 'rev-parse FETCH_HEAD': 'other' } })
    expect(outcome).toBe('retry')
    expect(gh.has('workflow run')).toBe(false)
    expect(notify).not.toHaveBeenCalled()
  })

  it('reports a protected main and a release that did not start', async () => {
    expect((await finish({ git: { 'push -q origin abc123': new Error('protected') } })).message).toContain('无法写入 main')
    expect((await finish({ gh: { 'workflow run': new Error('no') } })).message).toContain('手动运行 Release')
  })

  it('is silent when there was nothing to do', async () => {
    const { outcome, notify } = await finish({ state: 'idle', verified: 'skipped' })
    expect(outcome).toBe('idle')
    expect(notify).not.toHaveBeenCalled()
  })

  it('alerts once after six failed checks in a row and recovers quietly', async () => {
    const runs = (...conclusions) => ({ 'run list': JSON.stringify(conclusions.map(conclusion => ({ conclusion }))) })
    const failed = Array(5).fill('failure')
    expect((await finish({ prepared: 'failure', gh: runs(...failed.slice(1), 'success') })).outcome).toBe('retry')
    expect((await finish({ prepared: 'failure', gh: runs(...failed) })).message).toContain('连续')
    const open = { 'issue list': JSON.stringify([{ number: 3, title: 'CloudQ skill 同步持续失败' }]) }
    expect((await finish({ prepared: 'failure', gh: { ...runs(...failed), ...open } })).notify).not.toHaveBeenCalled()
    expect((await finish({ state: 'idle', gh: open })).gh.has('issue close 3')).toBe(true)
  })
})
