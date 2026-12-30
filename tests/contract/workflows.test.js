import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

const load = name => yaml.load(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'))

describe('automated release workflow', () => {
  const release = load('release.yml')
  const ci = load('ci.yml')

  it('releases what lands on main and never runs two releases at once', () => {
    expect(release.on.push.branches).toEqual(['main'])
    expect(release.on).toHaveProperty('workflow_dispatch')
    expect(release.concurrency).toEqual({ group: 'release', 'cancel-in-progress': false })
  })

  it('publishes only after the full CI suite passes', () => {
    expect(ci.on).toHaveProperty('workflow_call')
    expect(ci.on.push).toBeUndefined()
    expect(release.jobs.verify.uses).toBe('./.github/workflows/ci.yml')
    expect(release.jobs.publish.needs).toBe('verify')
  })

  it('grants write access only to the jobs that need it', () => {
    expect(release.permissions).toEqual({ contents: 'read' })
    expect(release.jobs.publish.permissions).toEqual({ contents: 'write', 'id-token': 'write' })
    expect(release.jobs.notify.permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(JSON.stringify(release)).not.toContain('NPM_TOKEN')
  })

  it('reports successes and failures', () => {
    expect(release.jobs.notify.needs).toEqual(['verify', 'publish'])
    expect(release.jobs.notify.if).toContain('always()')
    expect(JSON.stringify(release.jobs.notify)).toContain('secrets.WECOM_WEBHOOK_URL')
  })
})
