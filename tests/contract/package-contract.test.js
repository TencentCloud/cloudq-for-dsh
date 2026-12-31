import { existsSync, readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readChanges, readSkillVersion, skillVersionProblem } from '../../scripts/release-notes.mjs'

const root = new URL('../../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const manifest = JSON.parse(read('package.json'))

describe('npm and DSH package contract', () => {
  it('declares the public package, repository, runtime files, and official registry', () => {
    expect(manifest.name).toBe('dsh-cloudq')
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(manifest.repository.url).toBe('git+https://github.com/TencentCloud/cloudq-for-dsh.git')
    expect(manifest.homepage).toBe('https://github.com/TencentCloud/cloudq-for-dsh#readme')
    expect(manifest.bugs.url).toBe('https://github.com/TencentCloud/cloudq-for-dsh/issues')
    expect(manifest.publishConfig).toEqual({
      access: 'public',
      registry: 'https://registry.npmjs.org/',
    })
    expect(manifest.files).toContain('assets/cloudq.png')
    expect(manifest.dependencies).toMatchObject({
      '@deepseek-ai/schemastery': expect.any(String),
      'js-yaml': expect.any(String),
    })
  })

  it('declares matching Host, client, and bundle entry points', () => {
    expect(manifest.exports['.'].default).toBe('./lib/index.js')
    expect(manifest.exports['./client'].default).toBe('./lib/client.js')
    expect(manifest.dsh.bundle.patch).toBe('./cordis.patch.yml')
    expect(manifest.dsh.client.platform).toBe('web')
    expect(manifest.engines.dsh).toBe('>=0.2.0-0 <0.5.0-0')
    expect(manifest.dsh.client.inject).not.toContain('@deepseek-ai/dsh-client-runtime')
    expect(manifest.dsh.client.inject).not.toContain('@deepseek-ai/dsh-client-ui-slots')
    expect(manifest.dsh.client.inject).not.toContain('@deepseek-ai/dsh-client-ui-settings-plugins')
    expect(manifest.dsh.client.inject).toContain('@deepseek-ai/dsh-client-ui-settings')
    expect(manifest.devDependencies['@deepseek-ai/dsh-client-runtime']).toBeUndefined()
    const patch = yaml.load(read('cordis.patch.yml'))
    expect(patch).toEqual([{ insert: [{ id: 'ui-dsh-cloudq', name: 'dsh-cloudq' }] }])
  })

  it('describes the current version and the bundled skill version', async () => {
    const directory = fileURLToPath(root)
    expect(skillVersionProblem(manifest, await readChanges(directory), await readSkillVersion(directory))).toBeNull()
    expect(read('CHANGELOG.md')).toContain(`## [${manifest.version}] - `)
    const [latest] = manifest.cloudq.releases
    if (latest) expect(latest.version).toBe(manifest.version)
  })

  it('ships required resources and excludes generated Python caches', () => {
    for (const resource of ['assets/cloudq-hello.png', 'assets/tessera/editor.js', 'assets/tessera/LICENSE', 'assets/tessera/NOTICE', 'assets/tessera/UUID-LICENSE', 'assets/tessera/LZ-STRING-LICENSE']) {
      expect(manifest.files).toContain(resource)
      expect(existsSync(new URL(resource, root))).toBe(true)
    }
    expect(existsSync(new URL('assets/cloudq.png', root))).toBe(true)
    expect(existsSync(new URL('skills/cloudq/SKILL.md', root))).toBe(true)
    const npmIgnore = read('.npmignore')
    expect(npmIgnore).toContain('**/__pycache__/')
    expect(npmIgnore).toContain('**/*.py[cod]')
  })

  it('contains no production debug global, innerHTML sink, or credential argv bridge', () => {
    const client = read('src/client/index.js')
    const host = read('src/index.js')
    const tcloud = read('src/tcloud.js')
    expect(client).not.toContain('__cloudqCtx')
    expect(client).not.toContain('innerHTML')
    expect(host).not.toMatch(/\['--(?:test|save)',\s*secretId,\s*secretKey\]/)
    // Panel API calls run in-process on Node — no credential-bearing
    // subprocess is ever spawned (argv would leak into the process list).
    expect(host).not.toContain('save_ak.py')
    expect(host).not.toContain('login.py')
    expect(host).not.toContain('logout.py')
    // The SecretKey never leaves the signing function: it is only an HMAC key.
    expect(tcloud).toContain('credential.secretKey')
    expect(tcloud).not.toContain('console.log')
  })
})
