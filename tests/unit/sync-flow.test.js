import { describe, expect, it, vi } from 'vitest'
import { finishSync, prepareSync } from '../../scripts/sync-flow.mjs'

const TITLE = 'CloudQ skill 1.11.0 同步需要处理'
const update = (overrides = {}) => ({ status: 'update', from: '1.9.0', version: '1.11.0', stores: ['skillhub'], reasons: [], remarks: [], conflicts: [], ...overrides })

/** Answers by the longest matching command prefix and records every call. */
function fake(answers = {}) {
  const calls = []
  const run = vi.fn((...args) => {
    const command = args.join(' ')
    calls.push(command)
    const key = Object.keys(answers).filter(prefix => command.startsWith(prefix)).toSorted((a, b) => b.length - a.length)[0]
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
    expect(git.calls.at(-1)).toBe('push -q --force origin HEAD:refs/heads/skill-sync/1.11.0')
  })

  it.each([['none'], ['wait']])('stays idle on %s', async (status) => {
    const { output, git } = await prepare({ ...update(), status })
    expect(output.state).toBe('idle')
    expect(git.calls).toEqual([])
  })

  it('includes files that the repository would normally ignore', async () => {
    expect((await prepare(update())).git.has('add -f ')).toBe(true)
  })

  it('asks again when the first message never arrived', async () => {
    expect((await prepare(update(), { issues: [{ title: TITLE, state: 'OPEN', comments: [] }] })).output.state).toBe('candidate')
    // A closed issue is a person's decision; it has to be part of the search.
    const closed = await prepare(update(), { issues: [{ title: TITLE, state: 'CLOSED', comments: [] }] })
    expect(closed.output.state).toBe('idle')
    expect(closed.gh.has('issue list --state all')).toBe(true)
  })

  it('does not repeat a version that already waits for a person', async () => {
    expect((await prepare(update(), { issues: [{ title: TITLE, state: 'OPEN', comments: [{ body: '已通知' }] }] })).output.state).toBe('idle')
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
  const finish = async ({ sync = update(), state = 'candidate', prepared = 'success', verified = 'success', gh: ghAnswers = {}, git: gitAnswers = {}, notifyError = null, seen = [] } = {}) => {
    const gh = fake({ 'issue list': '[]', 'pr list': '[]', 'run list': '[]', 'issue create': 'https://github.com/o/r/issues/7\n', 'pr create': 'https://github.com/o/r/pull/8\n', ...ghAnswers })
    const git = fake({ 'rev-parse abc123^': 'parent', 'rev-parse FETCH_HEAD': 'parent', 'rev-parse HEAD': 'head1', ...gitAnswers })
    seen.push(gh)
    const notify = vi.fn(async () => { if (notifyError) throw notifyError })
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
    expect(git.calls.at(-1)).toBe('push -q origin --delete skill-sync/1.11.0')
  })

  it('closes the question once a retry merged the version', async () => {
    const { gh } = await finish({ gh: { 'issue list': JSON.stringify([{ number: 7, title: TITLE, state: 'OPEN', comments: [] }]) } })
    expect(gh.has('issue close 7')).toBe(true)
  })

  it('opens a pull request and never merges when a person must decide', async () => {
    const { outcome, gh, git, message } = await finish({ sync: update({ reasons: ['新增能力：云 API X'], remarks: ['ClawHub 可疑'] }) })
    expect(outcome).toBe('review')
    expect(git.has('push')).toBe(false)
    expect(gh.calls.find(call => call.startsWith('issue create'))).toContain(TITLE)
    expect(gh.calls.find(call => call.startsWith('pr create'))).toContain('Closes #7')
    for (const part of ['1.9.0 → 1.11.0', '新增能力：云 API X', 'ClawHub 可疑', 'https://github.com/o/r/pull/8', '自动测试已通过']) expect(message).toContain(part)
  })

  it('keeps the reasons out of the public repository', async () => {
    const sync = update({ reasons: ['新增能力：云 API X'], remarks: ['ClawHub 可疑'] })
    for (const options of [{ sync }, { sync, verified: 'failure' }, { sync: { ...sync, conflicts: ['SKILL.md'] }, state: 'conflict', verified: 'skipped' }]) {
      const { gh, message } = await finish(options)
      const published = gh.calls.filter(call => /^(?:issue (?:create|comment|close)|pr create)/.test(call)).join('\n')
      expect(published).toContain('需要确认')
      expect(published).not.toMatch(/云 API X|ClawHub|可疑|冲突|测试没有通过/)
      expect(message).toContain('云 API X')
    }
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

  it.each([['cancelled'], ['skipped']])('does not blame the tests when they were %s', async (verified) => {
    const { outcome, git, gh, notify } = await finish({ verified })
    expect(outcome).toBe('retry')
    expect(git.has('push')).toBe(false)
    expect(gh.has('issue create')).toBe(false)
    expect(notify).not.toHaveBeenCalled()
  })

  it('marks a version as announced only after the message arrived', async () => {
    expect((await finish({ sync: update({ reasons: ['x'] }) })).gh.has('issue comment 7')).toBe(true)
    const seen = []
    await expect(finish({ sync: update({ reasons: ['x'] }), notifyError: new Error('wecom'), seen })).rejects.toThrow('wecom')
    expect(seen[0].has('issue create')).toBe(true)
    expect(seen[0].has('issue comment')).toBe(false)
  })

  it('reuses the pull request of an earlier attempt', async () => {
    const { gh, message } = await finish({ sync: update({ reasons: ['x'] }), gh: { 'pr list': JSON.stringify([{ url: 'https://github.com/o/r/pull/5' }]) } })
    expect(gh.has('pr create')).toBe(false)
    expect(message).toContain('/pull/5')
  })

  it('treats a lost push response as success', async () => {
    const { outcome, gh } = await finish({ git: { 'push -q origin abc123': new Error('timeout'), 'rev-parse FETCH_HEAD': 'abc123' } })
    expect(outcome).toBe('merged')
    expect(gh.has('workflow run release.yml')).toBe(true)
  })

  it('starts a release that an interrupted run left behind, but only once', async () => {
    const waiting = { 'ls-tree': '.changes/README.md\n.changes/skill-1.11.0.json' }
    const idle = { state: 'idle', verified: 'skipped' }
    expect((await finish({ ...idle, git: waiting })).gh.has('workflow run release.yml')).toBe(true)
    expect((await finish({ ...idle, git: waiting, gh: { 'run list --workflow release.yml': JSON.stringify([{ headSha: 'head1' }]) } })).gh.has('workflow run')).toBe(false)
    expect((await finish({ ...idle, git: { 'ls-tree': '.changes/README.md' } })).gh.has('workflow run')).toBe(false)
  })

  it('tries again later when main moved on', async () => {
    const { outcome, gh, notify } = await finish({ git: { 'push -q origin abc123': new Error('rejected'), 'rev-parse FETCH_HEAD': 'other' } })
    expect(outcome).toBe('retry')
    expect(gh.has('workflow run')).toBe(false)
    expect(notify).not.toHaveBeenCalled()
  })

  it('reports a protected main and fails when the release cannot start', async () => {
    expect((await finish({ git: { 'push -q origin abc123': new Error('protected') } })).message).toContain('无法写入 main')
    // A red run; the next hour starts the release that is still missing.
    await expect(finish({ gh: { 'workflow run': new Error('no') } })).rejects.toThrow('no')
  })

  it('is silent when there was nothing to do', async () => {
    const { outcome, notify } = await finish({ state: 'idle', verified: 'skipped' })
    expect(outcome).toBe('idle')
    expect(notify).not.toHaveBeenCalled()
  })

  it('alerts once after six failed checks in a row and recovers quietly', async () => {
    const runs = (...conclusions) => ({ 'run list --workflow sync-skill.yml': JSON.stringify(conclusions.map(conclusion => ({ conclusion }))) })
    const failed = Array(5).fill('failure')
    expect((await finish({ prepared: 'failure', gh: runs(...failed.slice(1), 'success') })).outcome).toBe('retry')
    expect((await finish({ prepared: 'failure', gh: runs(...failed) })).message).toContain('连续')
    expect((await finish({ prepared: 'failure', gh: runs('failure', 'cancelled', ...failed.slice(1)) })).message).toContain('连续')
    // Trouble in the last job counts as well.
    const stuck = fake()
    const alerted = vi.fn(async () => {})
    await expect(finishSync({
      needs: { prepare: { result: 'success', outputs: { state: 'candidate', sha: 'abc123', branch: 'b', sync: JSON.stringify(update()) } }, verify: { result: 'success' } },
      repositoryUrl: 'R', runUrl: 'RUN', notify: alerted, git: fake({ 'rev-parse': 'x' }).run,
      gh: (...args) => { if (args[0] === 'workflow') throw new Error('no'); return args[1] === 'list' ? (args.includes('sync-skill.yml') ? runs(...failed)['run list --workflow sync-skill.yml'] : '[]') : stuck.run(...args) },
    })).rejects.toThrow('no')
    expect(alerted.mock.calls[0][0]).toContain('连续')
    const open = { 'issue list': JSON.stringify([{ number: 3, title: 'CloudQ skill 同步持续失败', state: 'OPEN', comments: [{ body: '已通知' }] }]) }
    expect((await finish({ prepared: 'failure', gh: { ...runs(...failed), ...open } })).notify).not.toHaveBeenCalled()
    expect((await finish({ state: 'idle', gh: open })).gh.has('issue close 3')).toBe(true)
  })
})
