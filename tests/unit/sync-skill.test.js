import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readStores, syncSkill, unpack } from '../../scripts/sync-skill.mjs'

const directories = []
const temporary = () => { const path = mkdtempSync(join(tmpdir(), 'cloudq-sync-')); directories.push(path); return path }
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })

const now = Date.parse('2026-12-31T00:00:00Z')
const day = 24 * 60 * 60 * 1000
const skill = (version, body = '正文\n') => `---\nname: CloudQ\nversion: ${version}\nmetadata: {"openclaw": {}}\n---\n${body}`

function zip(files) {
  const path = join(temporary(), 'a.zip')
  execFileSync('python3', ['-c', 'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w") as z:\n for k,v in json.load(sys.stdin).items(): z.writestr(k,v)', path], { input: JSON.stringify(files) })
  return readFileSync(path)
}

/** Both stores, backed by { version: files }. */
function stores({ clawhub, skillhub, scan = 'benign', handle = '1ncludesteven', verdict = 'suspicious', namespace = '@tencent-adm/cloudq', publisher = {}, blocked = null }) {
  const newest = versions => Object.keys(versions).at(-1)
  const list = versions => Object.keys(versions).toReversed().map(version => ({
    version, createdAt: now - 2 * day, changelog: `- **功能${version}** — 说明`, securityReports: { keen: { status: scan }, sanbu: { status: 'benign' } },
  }))
  return async (url) => {
    const { hostname, pathname, searchParams } = new URL(url)
    const versions = hostname === 'clawhub.ai' ? clawhub : skillhub
    if (hostname === blocked) return new Response('', { status: 403 })
    if (!versions) throw new Error('offline')
    if (pathname.endsWith('/download')) {
      const files = versions[searchParams.get('version')]
      return files ? new Response(zip(files)) : new Response('', { status: 404 })
    }
    if (pathname.endsWith('/versions')) return Response.json(hostname === 'clawhub.ai' ? { items: list(versions) } : { versions: list(versions) })
    if (pathname.endsWith('/security-verdicts')) return Response.json({ items: [{ version: newest(versions), security: { status: verdict } }] })
    return Response.json(hostname === 'clawhub.ai'
      ? { owner: { handle }, latestVersion: { version: newest(versions) } }
      : { namespace: { canonicalName: namespace }, publisher: { orgId: 'org-bv6b8qcb', verified: true, ...publisher } })
  }
}

function repository(local) {
  const root = temporary()
  mkdirSync(join(root, '.changes'))
  for (const [path, text] of Object.entries(local)) {
    mkdirSync(join(root, 'skills/cloudq', path, '..'), { recursive: true })
    writeFileSync(join(root, 'skills/cloudq', path), text)
  }
  return { root, read: path => readFileSync(join(root, path), 'utf8') }
}

const old = { 'SKILL.md': skill('1.0.0'), 'scripts/a.py': 'a = 1\n\n\n\nb = 1\n' }
const next = { 'SKILL.md': skill('1.1.0', '新正文\n'), 'scripts/a.py': 'a = 1\n\n\n\nb = 2\n', '_meta.json': '{}' }
const local = { ...old, 'scripts/a.py': 'a = "dsh"\n\n\n\nb = 1\n', 'tests/test_a.py': 'pass\n' }

describe('store clients', () => {
  it('reads versions, publishers and scans from both stores', async () => {
    const result = await readStores(stores({ clawhub: { '1.0.0': old, '1.1.0': next }, skillhub: { '1.0.0': old, '1.1.0': next } }))
    expect(result.clawhub).toMatchObject({ version: '1.1.0', trusted: true, scan: 'suspicious' })
    expect(result.skillhub).toMatchObject({ version: '1.1.0', trusted: true, scan: 'safe' })
  })

  it('treats one failing store as unreachable and notices a new publisher', async () => {
    const result = await readStores(stores({ clawhub: { '1.1.0': next }, handle: 'someone-else' }))
    expect(result.skillhub).toBeNull()
    expect(result.clawhub.trusted).toBe(false)
  })

  it.each([['clean', 'safe'], ['suspicious', 'suspicious'], ['malicious', 'malicious'], ['something-new', 'pending'], [undefined, 'pending']])('maps the ClawHub status %s', async (verdict, expected) => {
    const answer = stores({ clawhub: { '1.1.0': next }, verdict: verdict ?? null })
    expect((await readStores(answer)).clawhub.scan).toBe(expected)
  })

  it.each([[{ namespace: '@other/cloudq' }], [{ publisher: { orgId: 'other' } }], [{ publisher: { verified: false } }]])('distrusts SkillHub for %j', async (change) => {
    expect((await readStores(stores({ skillhub: { '1.1.0': next }, ...change }))).skillhub.trusted).toBe(false)
  })

  it('tells a removed skill from an outage', async () => {
    expect((await readStores(stores({ skillhub: { '1.1.0': next }, blocked: 'clawhub.ai' }))).withdrawn).toEqual(['clawhub'])
    expect((await readStores(stores({ skillhub: { '1.1.0': next } }))).withdrawn).toEqual([])
  })

  it.each([['queued', 'pending'], ['suspicious', 'suspicious'], ['malicious', 'suspicious']])('maps the SkillHub status %s', async (scan, expected) => {
    expect((await readStores(stores({ skillhub: { '1.1.0': next }, scan }))).skillhub.scan).toBe(expected)
  })
})

describe('archives', () => {
  it('strips the wrapping folder', () => {
    expect(unpack(zip({ 'cloudq/SKILL.md': 'x', 'cloudq/scripts/a.py': 'y' }))).toEqual({ 'SKILL.md': 'x', 'scripts/a.py': 'y' })
  })

  it.each([[{ 'SKILL.md': 'x', '../evil.py': 'y' }], [{ 'SKILL.md': 'x', '/etc/evil': 'y' }], [{ 'readme.md': 'x' }], [{ 'SKILL.md': 'x'.repeat(6 * 1024 * 1024) }]])('rejects unsafe or foreign archives', (files) => {
    expect(() => unpack(zip(files))).toThrow()
  })
})

describe('synchronisation', () => {
  const run = (root, fetchImpl) => syncSkill({ root, fetchImpl, now })

  it('writes the merged skill and its release notes', async () => {
    const { root, read } = repository(local)
    const versions = { '1.0.0': old, '1.1.0': next }
    const result = await run(root, stores({ clawhub: versions, skillhub: versions }))
    expect(result).toMatchObject({ status: 'update', from: '1.0.0', version: '1.1.0', reasons: [], conflicts: [] })
    expect(read('skills/cloudq/SKILL.md')).toBe(next['SKILL.md'])
    expect(read('skills/cloudq/scripts/a.py')).toBe('a = "dsh"\n\n\n\nb = 2\n')
    expect(existsSync(join(root, 'skills/cloudq/_meta.json'))).toBe(false)
    expect(existsSync(join(root, 'skills/cloudq/tests/test_a.py'))).toBe(true)
    expect(JSON.parse(read('.changes/skill-1.1.0.json'))).toEqual({ area: 'skill', bump: 'minor', from: '1.0.0', to: '1.1.0', notes: ['功能1.1.0：说明'] })
  })

  it('does not release a renumbered but identical skill', async () => {
    const { root, read } = repository(local)
    const same = { '1.0.0': old, '1.0.1': { ...old, '_meta.json': '{"version":"1.0.1"}' } }
    expect(await run(root, stores({ clawhub: { '1.0.0': old }, skillhub: same }))).toMatchObject({ status: 'none' })
    expect(read('skills/cloudq/SKILL.md')).toBe(old['SKILL.md'])
  })

  it('asks a person when the stores disagree about one version', async () => {
    const { root } = repository(local)
    const other = { ...next, 'scripts/a.py': 'a = 1\n\n\n\nb = 3\n' }
    const result = await run(root, stores({ clawhub: { '1.0.0': old, '1.1.0': other }, skillhub: { '1.0.0': old, '1.1.0': next } }))
    expect(result.reasons.join()).toContain('内容不同')
  })

  it('calls out new capabilities but only stops on unexpected files', async () => {
    const { root } = repository(local)
    const extended = { ...next, 'scripts/run.sh': 'x', 'scripts/b.py': 'call("DeleteUser")\n' }
    const versions = { '1.0.0': old, '1.1.0': extended }
    const result = await run(root, stores({ clawhub: versions, skillhub: versions }))
    expect(result.remarks.join()).toContain('DeleteUser')
    expect(result.reasons.join()).toContain('scripts/run.sh')
  })

  it('leaves the repository untouched on conflicts', async () => {
    const { root, read } = repository(local)
    const versions = { '1.0.0': old, '1.1.0': { ...next, 'scripts/a.py': 'a = 2\n\n\n\nb = 1\n' } }
    const result = await run(root, stores({ clawhub: versions, skillhub: versions }))
    expect(result.conflicts).toEqual(['scripts/a.py'])
    expect(read('skills/cloudq/SKILL.md')).toBe(old['SKILL.md'])
    expect(existsSync(join(root, '.changes/skill-1.1.0.json'))).toBe(false)
  })

  it('needs the original of the bundled version as merge base', async () => {
    const { root } = repository(local)
    await expect(run(root, stores({ clawhub: { '1.1.0': next }, skillhub: { '1.1.0': next } }))).rejects.toThrow('1.0.0')
  })
})
