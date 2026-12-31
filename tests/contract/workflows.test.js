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
    // The default queue would silently drop a waiting release.
    expect(release.concurrency.queue).toBe('max')
    expect(release.concurrency['cancel-in-progress']).toBeUndefined()
    expect(release.concurrency.group).toContain('inputs.test_notification')
  })

  it('publishes only after the full CI suite passes', () => {
    expect(ci.on).toHaveProperty('workflow_call')
    expect(ci.on.push).toBeUndefined()
    expect(release.jobs.verify.uses).toBe('./.github/workflows/ci.yml')
    expect(release.jobs.package.needs).toBe('verify')
    expect(release.jobs.publish.needs).toBe('package')
  })

  it('never runs third-party build code with publishing rights', () => {
    const commands = JSON.stringify(release.jobs.publish.steps)
    expect(commands).not.toMatch(/pnpm|npm (?:ci|install)|corepack/)
    expect(release.jobs.package.permissions).toBeUndefined()
    expect(release.jobs.package.steps[0].with['persist-credentials']).toBe(false)
    expect(release.jobs.publish.environment).toBe('npm-release')
  })

  it('pins third-party actions to immutable commits', () => {
    for (const job of Object.values(release.jobs)) {
      for (const step of job.steps ?? []) if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/)
    }
  })

  it('grants write access only to the jobs that need it', () => {
    expect(release.permissions).toEqual({ contents: 'read' })
    expect(release.jobs.publish.permissions).toEqual({ contents: 'write', 'id-token': 'write' })
    expect(release.jobs.notify.permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(JSON.stringify(release)).not.toContain('NPM_TOKEN')
  })

  it('reports successes and failures', () => {
    expect(release.jobs.notify.needs).toEqual(['verify', 'package', 'publish'])
    expect(release.jobs.notify.if).toBe('always()')
    const [plan, message, issue] = release.jobs.notify.steps.slice(-3)
    expect(plan.env.NEEDS).toBe('${{ toJSON(needs) }}')
    expect(message.if).toContain("steps.plan.outputs.status != 'none'")
    expect(issue.if).toContain('always()')
    expect(JSON.stringify(release.jobs.notify)).toContain('secrets.WECOM_WEBHOOK_URL')
  })
})

describe('skill synchronisation workflow', () => {
  const sync = load('sync-skill.yml')

  it('checks hourly, on demand and whenever main changes', () => {
    expect(sync.on.schedule).toEqual([{ cron: '17 * * * *' }])
    expect(sync.on).toHaveProperty('workflow_dispatch')
    expect(sync.on.push.branches).toEqual(['main'])
    expect(sync.concurrency).toEqual({ group: 'sync-skill', queue: 'max' })
  })

  it('runs new skill code only without write access', () => {
    expect(sync.permissions).toEqual({ contents: 'read' })
    expect(load('ci.yml').permissions).toEqual({ contents: 'read' })
    const { prepare, verify, finish } = sync.jobs
    expect(verify).toEqual({
      needs: 'prepare', if: "needs.prepare.outputs.state == 'candidate'", uses: './.github/workflows/ci.yml', with: { ref: '${{ needs.prepare.outputs.sha }}' },
    })
    // Exact lists: any further command in a job with write access needs a deliberate decision.
    const commands = job => job.steps.filter(step => step.run).map(step => step.run)
    const actions = job => job.steps.filter(step => step.uses).map(step => step.uses.split('@')[0])
    expect(commands(prepare)).toEqual(['node scripts/sync-flow.mjs prepare'])
    expect(commands(finish)).toEqual(['node scripts/sync-flow.mjs finish'])
    for (const job of [prepare, finish]) {
      expect(actions(job)).toEqual(['actions/checkout', 'actions/setup-node'])
      expect(job.steps[0].with.ref).toBe('main')
    }
    expect(prepare.permissions).toEqual({ contents: 'write', issues: 'read' })
    expect(finish.permissions).toEqual({ actions: 'write', contents: 'write', issues: 'write', 'pull-requests': 'write' })
    expect(finish.if).toBe('always()')
  })

  it('tests exactly the prepared commit in every CI job', () => {
    for (const job of Object.values(load('ci.yml').jobs)) {
      expect(job.steps[0].with.ref).toBe('${{ inputs.ref }}')
    }
  })

  it('pins third-party actions', () => {
    for (const job of Object.values(sync.jobs)) {
      for (const step of job.steps ?? []) if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/)
    }
  })
})
