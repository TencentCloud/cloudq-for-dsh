import { describe, expect, it } from 'vitest'
import { applyRelease, manifestAffectsUsers, missingChange, nextVersion, skillVersionProblem, validateChange } from '../../scripts/release-notes.mjs'

const plugin = (notes = ['新增提示'], bump = 'patch') => ({ area: 'plugin', bump, notes })
const skill = (from = '1.9.0', to = '1.11.0', notes = ['积分提醒']) => ({ area: 'skill', bump: 'minor', from, to, notes })
const changelog = '# 更新日志\n\n说明。\n\n## [0.6.0] - 2026-12-24\n\n- 旧内容\n'

describe('change files', () => {
  it('accepts plugin and skill changes', () => {
    expect(validateChange(plugin())).toBeNull()
    expect(validateChange(skill())).toBeNull()
  })

  it.each([
    [null, 'JSON'],
    [{ ...plugin(), area: 'docs' }, 'area'],
    [{ ...plugin(), bump: 'major' }, 'bump'],
    [plugin([]), 'notes'],
    [plugin(['a', 'b', 'c', 'd']), 'notes'],
    [plugin(['  ']), 'notes'],
    [plugin(['字'.repeat(61)]), 'notes'],
    [plugin(['第一行\n第二行']), 'notes'],
    [skill('1.9.0', 'latest'), 'from'],
    [skill('1.11.0', '1.9.0'), 'from'],
  ])('rejects %j', (change, field) => {
    expect(validateChange(change)).toContain(field)
  })
})

describe('next version', () => {
  it('uses the largest requested bump', () => {
    expect(nextVersion('0.6.3', [plugin()])).toBe('0.6.4')
    expect(nextVersion('0.6.3', [plugin(), skill()])).toBe('0.7.0')
    expect(nextVersion('0.6.3', [])).toBeNull()
  })
})

describe('release generation', () => {
  const manifest = { name: 'dsh-cloudq', version: '0.6.0', license: 'MIT' }

  it('writes both areas to the manifest and the changelog', () => {
    const release = applyRelease({ manifest, changelog, changes: [plugin(), skill()], skillVersion: '1.11.0', date: '2026-12-30' })
    expect(release.manifest).toEqual({
      ...manifest,
      version: '0.7.0',
      cloudq: {
        skillVersion: '1.11.0',
        releases: [{ version: '0.7.0', skill: { from: '1.9.0', to: '1.11.0', notes: ['积分提醒'] }, plugin: ['新增提示'] }],
      },
    })
    expect(release.changelog).toBe('# 更新日志\n\n说明。\n\n## [0.7.0] - 2026-12-30\n\n### CloudQ skill 1.9.0 → 1.11.0\n\n- 积分提醒\n\n### 插件功能\n\n- 新增提示\n\n## [0.6.0] - 2026-12-24\n\n- 旧内容\n')
    expect(manifest.version).toBe('0.6.0')
  })

  it('omits the area that did not change', () => {
    const release = applyRelease({ manifest, changelog, changes: [plugin()], skillVersion: '1.11.0', date: '2026-12-30' })
    expect(release.manifest.cloudq.releases[0]).toEqual({ version: '0.6.1', plugin: ['新增提示'] })
    expect(release.changelog).not.toContain('### CloudQ skill')
  })

  it('keeps the ten most recent releases', () => {
    const releases = Array.from({ length: 10 }, (_, index) => ({ version: `0.5.${10 - index}`, plugin: ['x'] }))
    const next = applyRelease({ manifest: { ...manifest, cloudq: { releases } }, changelog, changes: [plugin()], skillVersion: '1.11.0', date: '2026-12-30' })
    expect(next.manifest.cloudq.releases).toHaveLength(10)
    expect(next.manifest.cloudq.releases[0].version).toBe('0.6.1')
    expect(next.manifest.cloudq.releases.at(-1).version).toBe('0.5.2')
  })
})

describe('bundled skill version', () => {
  it('must be announced by a pending change or the last release', () => {
    const released = { cloudq: { skillVersion: '1.9.0' } }
    expect(skillVersionProblem(released, [], '1.9.0')).toBeNull()
    expect(skillVersionProblem(released, [skill()], '1.11.0')).toBeNull()
    expect(skillVersionProblem(released, [], '1.11.0')).toContain('1.11.0')
    expect(skillVersionProblem(released, [skill()], '1.12.0')).toContain('1.12.0')
    expect(skillVersionProblem({}, [skill()], '1.11.0')).toBeNull()
  })
})

describe('pull request gate', () => {
  it.each([['src/index.js'], ['skills/cloudq/SKILL.md'], ['assets/cloudq.png'], ['cordis.patch.yml']])('requires a change file for %s', (file) => {
    expect(missingChange({ changed: [file], added: [] })).toBe(true)
    expect(missingChange({ changed: [file], added: ['.changes/fix.json'] })).toBe(false)
  })

  it.each([['README.md'], ['tests/unit/http.test.js'], ['skills/cloudq/tests/test_secure_input.py'], ['.github/workflows/ci.yml'],
    ['assets/demo.gif'], ['assets/screenshots/a.png'], ['docs/plans/x.md'], ['package.json']])('does not require one for %s', (file) => {
    expect(missingChange({ changed: [file], added: [] })).toBe(false)
  })

  it('requires one when package metadata that reaches users changes', () => {
    expect(manifestAffectsUsers({ dependencies: { a: '1' } }, { dependencies: { a: '2' } })).toBe(true)
    expect(manifestAffectsUsers({ engines: { dsh: '1' } }, { engines: { dsh: '2' } })).toBe(true)
    expect(manifestAffectsUsers({ scripts: { a: '1' }, devDependencies: {} }, { scripts: { a: '2' }, devDependencies: { b: '1' } })).toBe(false)
    expect(missingChange({ changed: ['package.json'], added: [], manifestChanged: true })).toBe(true)
  })
})
