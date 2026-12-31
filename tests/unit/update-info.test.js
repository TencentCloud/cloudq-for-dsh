import { describe, expect, it } from 'vitest'
import { describeUpdate } from '../../src/utils/update-info.js'

const releases = [
  { version: '0.8.0', skill: { from: '1.11.0', to: '1.12.0', notes: ['巡检报告'] } },
  { version: '0.7.1', plugin: ['修复提示'] },
  { version: '0.7.0', skill: { from: '1.9.0', to: '1.11.0', notes: ['积分提醒'] }, plugin: ['对话提示'] },
]
const manifest = { version: '0.8.0', cloudq: { skillVersion: '1.12.0', releases } }

describe('available plugin update', () => {
  it('merges every release after the installed version, newest first', () => {
    expect(describeUpdate(manifest, '0.6.0')).toEqual({
      current: '0.6.0', latest: '0.8.0', outdated: true,
      notes: { skill: { from: '1.9.0', to: '1.12.0', notes: ['巡检报告', '积分提醒'] }, plugin: ['修复提示', '对话提示'] },
    })
  })

  it('leaves out the area that did not change', () => {
    expect(describeUpdate(manifest, '0.7.1').notes).toEqual({ skill: { from: '1.11.0', to: '1.12.0', notes: ['巡检报告'] }, plugin: [] })
    expect(describeUpdate({ ...manifest, version: '0.7.1' }, '0.7.0').notes).toEqual({ skill: null, plugin: ['修复提示'] })
  })

  it.each([[manifest, '0.8.0'], [manifest, '0.9.0'], [null, '0.6.0'], [{ version: 'latest' }, '0.6.0']])('reports nothing to install for %j on %s', (value, current) => {
    expect(describeUpdate(value, current)).toMatchObject({ outdated: false, notes: { skill: null, plugin: [] } })
  })

  it('still offers the update when metadata is missing or malformed', () => {
    for (const cloudq of [undefined, null, 'x', { releases: 'x' }, { releases: [null, 1, { version: '0.8.0', skill: 'x', plugin: [1, {}, ''] }] },
      { releases: [{ version: '0.8.0', skill: { from: '<b>', to: '1.0.0', notes: ['x'] } }] }]) {
      expect(describeUpdate({ version: '0.8.0', cloudq }, '0.6.0')).toEqual({
        current: '0.6.0', latest: '0.8.0', outdated: true, notes: { skill: null, plugin: [] },
      })
    }
  })

  it('bounds the amount of registry text shown in a conversation', () => {
    const many = Array.from({ length: 10 }, (_, index) => ({ version: `0.8.${9 - index}`, plugin: ['长'.repeat(500), 'b', 'c'] }))
    const { plugin } = describeUpdate({ version: '0.8.9', cloudq: { releases: many } }, '0.6.0').notes
    expect(plugin).toHaveLength(5)
    expect(plugin[0]).toHaveLength(60)
  })
})
