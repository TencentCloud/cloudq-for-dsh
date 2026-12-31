#!/usr/bin/env node
// Zero-install real-runtime smoke. Install/build are deliberately owned by CI/caller.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const api = '/api/dsh-cloudq'
const probePath = '/__cloudq_compat_probe__/state'
// Published @deepseek-ai/dsh 0.2.x, 0.3.x and 0.4.x versions verified from npm on 2026-12-30.
// This inventory is not a claim that every version has been runtime-tested.
export const RELEASE_MATRIX = [
  '0.2.0-rc.1', '0.2.0-rc.2',
  '0.2.1-alpha.1', '0.2.1-alpha.2', '0.2.1-alpha.3', '0.2.1-alpha.4', '0.2.1-alpha.5',
  '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5',
  '0.2.2-alpha.2', '0.2.2-alpha.3',
  '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5',
  '0.2.3-alpha.1', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4',
  '0.3.0-alpha.1',
  '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5',
  '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3',
  '0.4.0-rc.1', '0.4.0-rc.2',
  '0.4.1-alpha.1',
]

// Published releases whose own defects fail this smoke with any CloudQ build.
// They stay in RELEASE_MATRIX but must not block CI or automated releases.
export const KNOWN_BROKEN_RELEASES = Object.freeze({
  '0.2.2-alpha.2': 'Host plugin toggling throws "entry.parent.tree.commit is not a function"',
  '0.2.3-alpha.1': 'Host cannot start: cordis-plugin-loader does not export EntryValidationError',
})

export function parseOptions(args) {
  const options = { pluginRoot: projectRoot, workRoot: projectRoot, node: process.execPath, timeout: 90000 }
  const names = { '--runtime-root': 'runtimeRoot', '--expected-version': 'expectedVersion',
    '--plugin-root': 'pluginRoot', '--work-root': 'workRoot', '--node': 'node', '--timeout': 'timeout' }
  for (let index = 0; index < args.length; index += 2) {
    const key = names[args[index]]
    const value = args[index + 1]
    if (!key || !value || value.startsWith('--')) throw new Error(`Invalid option: ${args[index]}`)
    options[key] = value
  }
  if (!options.runtimeRoot || !options.expectedVersion) {
    throw new Error('Usage: node scripts/check-dsh-compatibility.mjs --runtime-root <installed tree> --expected-version <exact DSH version> [--node <Node24 binary>] [--plugin-root <built/installed CloudQ package>] [--work-root <existing scratch parent>] [--timeout <milliseconds>]')
  }
  if (!/^0\.[234]\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(options.expectedVersion)) {
    throw new Error('Real-runtime smoke expects an exact supported 0.2.x, 0.3.x or 0.4.x version, not a range or dist-tag')
  }
  options.timeout = Number(options.timeout)
  if (!Number.isSafeInteger(options.timeout) || options.timeout < 1000 || options.timeout > 600000) {
    throw new Error('--timeout must be between 1000 and 600000 milliseconds')
  }
  for (const key of ['runtimeRoot', 'pluginRoot', 'workRoot']) options[key] = resolve(options[key])
  return options
}

// Parse data only: never execute the HTML/inline bootstrap scripts in Node.
export function readBootGraph(html) {
  const match = html.match(/(?:globalThis|window)\["__DSH_BOOT__"\]\s*=\s*([^]*?)<\/script>/)
    ?? html.match(/(?:globalThis|window)\.__DSH_BOOT__\s*=\s*([^]*?)<\/script>/)
  if (!match) throw new Error('The real host index did not contain __DSH_BOOT__')
  return JSON.parse(match[1].trim().replace(/;$/, ''))
}

export function redactSecrets(value, secrets = []) {
  let text = String(value)
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join('[REDACTED]')
  }
  return text
    .replace(/((?:[?&]|&amp;|%3f|%26)(?:t|%74)(?:o|%6f)(?:k|%6b)(?:e|%65)(?:n|%6e)(?:=|%3d))[^\s"'<>;&]*/gi, '$1[REDACTED]')
    .replace(/((?:set-cookie|cookie|authorization)\s*:)\s*[^\r\n]*/gi, '$1 [REDACTED]')
    .replace(/(\bdsh-auth-[\w-]+=)[^;\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/(["'](?:token|cookie|set-cookie|authorization)["']\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,}]+)/gi, '$1"[REDACTED]"')
}

export function safeError(error, secrets = []) {
  // Do not attach the original error/cause: assertions and fetch failures may
  // retain a request URL, Cookie header, or echoed credential in their fields.
  return new Error(redactSecrets(error instanceof Error ? error.message : String(error), secrets))
}

export function createProcessLog(origin, secrets = new Set()) {
  let tail = ''
  let pending = ''
  let loginUrl = null
  const inspect = line => {
    for (const match of line.matchAll(/https?:\/\/[^\s"'<>\u001b]+/g)) {
      try {
        const url = new URL(match[0])
        const token = url.searchParams.get('token')
        if (token) secrets.add(token)
        if (url.origin === origin && url.pathname === '/' && !url.username && !url.password
          && url.searchParams.getAll('token').length === 1 && token) loginUrl = url.href
      } catch { /* An incomplete or decorated log URL is not an authentication input. */ }
    }
  }
  return {
    push(data) {
      const text = data.toString()
      tail = (tail + text).slice(-65536)
      pending += text
      const end = pending.lastIndexOf('\n')
      if (end !== -1) {
        inspect(pending.slice(0, end + 1))
        pending = pending.slice(end + 1)
      }
      pending = pending.slice(-65536)
    },
    loginUrl: () => loginUrl,
    addSecret: value => { if (value) secrets.add(value) },
    redact: value => redactSecrets(value, secrets),
    text: () => redactSecrets(tail, secrets),
    error: error => safeError(error, secrets),
  }
}

export function createAuthenticatedClient(origin, { fetchImpl = fetch, deadline = Infinity, addSecret = () => {} } = {}) {
  const cookies = new Map()
  const secrets = new Set()
  const remember = value => { secrets.add(value); addSecret(value) }
  const sameOrigin = path => {
    const url = new URL(path, origin)
    if (url.origin !== origin || url.username || url.password) throw new Error('Compatibility requests must stay on their isolated host origin')
    return url
  }
  const request = async (path, init = {}, anonymous = false) => {
    try {
      const url = sameOrigin(path)
      const headers = new Headers(init.headers)
      if (headers.has('cookie') || headers.has('authorization')) throw new Error('Caller-supplied authentication is not permitted')
      if (!anonymous && cookies.size) headers.set('Cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '))
      const response = await fetchImpl(url, { ...init, headers, redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Math.min(4000, deadline - Date.now()))) })
      const text = await response.text()
      let body
      try { body = JSON.parse(text) } catch { body = text }
      return { status: response.status, body, text, headers: response.headers }
    } catch (error) { throw safeError(error, secrets) }
  }
  return {
    get: (path, init) => request(path, init),
    getAnonymous: (path, init) => request(path, init, true),
    async authenticate(loginUrl) {
      try {
        const url = sameOrigin(loginUrl)
        const token = url.searchParams.get('token')
        assert.ok(url.pathname === '/' && url.searchParams.getAll('token').length === 1 && token, 'Expected this isolated host\'s root launch-token URL')
        remember(token)
        const result = await request(url)
        assert.equal(result.status, 303, 'Launch-token exchange must return a manual 303 redirect')
        const location = result.headers.get('location')
        assert.ok(location, 'Launch-token exchange did not return a redirect')
        const clean = sameOrigin(new URL(location, url))
        assert.equal(clean.pathname, '/', 'Login redirect must stay at the isolated host root')
        assert.equal(clean.searchParams.has('token'), false, 'Login redirect must remove the launch token')
        const setCookies = typeof result.headers.getSetCookie === 'function'
          ? result.headers.getSetCookie() : [result.headers.get('set-cookie')].filter(Boolean)
        for (const header of setCookies) {
          remember(header)
          const pair = header.split(';', 1)[0]
          const at = pair.indexOf('=')
          const name = pair.slice(0, at).trim()
          const value = pair.slice(at + 1).trim()
          if (at <= 0 || !/^dsh-auth-[\w-]+$/.test(name) || !value) continue
          remember(value)
          cookies.set(name, value)
        }
        assert.ok(cookies.size > 0, 'Launch-token exchange did not mint a DSH browser-session cookie')
        return clean.pathname + clean.search
      } catch (error) { throw safeError(error, secrets) }
    },
  }
}

export function assertDisposedRoutes(compatibility, credential, state) {
  // A 401 from Connection's fallback is not evidence that CloudQ unloaded.
  // Authenticated 404s plus the real Loader state and absent skill are.
  assert.equal(compatibility.status, 404, 'Authenticated compatibility route must be absent, not unauthorized')
  assert.equal(credential.status, 404, 'Authenticated credential route must be absent, not unauthorized')
  assert.equal(state.cloudqCount, 0, 'CloudQ skill was not disposed')
  assert.equal(state.entries.find(entry => entry.name === 'dsh-cloudq')?.disabled, true, 'Real CloudQ Loader entry was not disabled')
}

export function isolatedEnvironment(root) {
  const env = {}
  // Do not inherit API keys, DSH env overrides, NODE_OPTIONS or real HOME config.
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return { ...env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
    DSH_HOME: join(root, 'dsh-home'), XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'),
    TMPDIR: join(root, 'tmp'), TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'),
    DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1' }
}

async function reservePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
  return port
}

/** Status seen by a page whose own domain was re-pointed at the local host. */
function reboundStatus(port, path) {
  const authority = `rebound.invalid:${port}`
  return new Promise((resolveStatus, reject) => {
    httpRequest({ host: '127.0.0.1', port, path, headers: { Host: authority, Origin: `http://${authority}` } }, (response) => {
      response.resume()
      resolveStatus(response.statusCode)
    }).on('error', reject).end()
  })
}

async function stopChild(child, exited) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const kill = signal => {
    try {
      if (process.platform === 'win32') child.kill(signal)
      else process.kill(-child.pid, signal)
    } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  kill('SIGTERM')
  let timer
  const graceful = await Promise.race([exited.then(() => true), new Promise(resolveStop => {
    timer = setTimeout(() => resolveStop(false), 8000)
  })])
  clearTimeout(timer)
  if (!graceful) {
    kill('SIGKILL')
    await exited
  }
}

export async function runSmoke(options) {
  const secrets = new Set()
  try {
    return await runSmokeInternal(options, secrets)
  } catch (error) {
    throw safeError(error, secrets)
  }
}

async function runSmokeInternal(options, secrets) {
  const runtimeRequire = createRequire(join(options.runtimeRoot, 'package.json'))
  const manifestFile = runtimeRequire.resolve('@deepseek-ai/dsh/package.json')
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
  assert.equal(manifest.version, options.expectedVersion, 'Runtime installation is not the requested fixed release')
  const runtimeDir = dirname(manifestFile)
  const appBootFile = createRequire(manifestFile).resolve('@deepseek-ai/dsh-app-boot/package.json')
  assert.equal(JSON.parse(await readFile(appBootFile, 'utf8')).version, options.expectedVersion, 'Mixed app-boot release')
  const pluginManifest = JSON.parse(await readFile(join(options.pluginRoot, 'package.json'), 'utf8'))
  assert.equal(pluginManifest.name, 'dsh-cloudq')
  await access(join(options.pluginRoot, 'lib/index.js'))
  await access(join(options.pluginRoot, 'lib/client.js'))
  await access(options.workRoot)
  const root = await mkdtemp(join(options.workRoot, '.dsh-compat-'))
  const env = isolatedEnvironment(root)
  let child
  let exited
  let childExit
  let processLog
  const startedAt = Date.now()
  const deadline = startedAt + options.timeout
  try {
    for (const path of new Set([env.HOME, env.DSH_HOME, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME,
      env.XDG_DATA_HOME, env.TMPDIR, join(root, 'workspace')])) await mkdir(path, { recursive: true })
    const profile = join(env.DSH_HOME, 'profiles/cloudq-compat')
    const probeDir = join(root, 'probe')
    await mkdir(join(profile, 'node_modules'), { recursive: true })
    await mkdir(probeDir)
    await writeFile(join(probeDir, 'package.json'), JSON.stringify({ name: 'cloudq-compat-probe', version: '1.0.0', type: 'module', exports: './index.mjs' }))
    await writeFile(join(probeDir, 'index.mjs'), await readFile(new URL('../tests/compatibility/runtime-probe.mjs', import.meta.url), 'utf8'))
    await symlink(options.pluginRoot, join(profile, 'node_modules/dsh-cloudq'), 'dir')
    await symlink(probeDir, join(profile, 'node_modules/cloudq-compat-probe'), 'dir')
    await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'cloudq-compat-profile', private: true,
      dependencies: { 'dsh-cloudq': `file:${options.pluginRoot}`, 'cloudq-compat-probe': `file:${probeDir}` },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-cloudq'] } } }))
    // CloudQ's shipped bundle contributes its named entry. The test probe is an ordinary Loader entry too.
    await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([{ insert: [
      { id: 'cloudq-compat-probe', name: 'cloudq-compat-probe' },
    ] }]))
    const port = await reservePort()
    const origin = `http://127.0.0.1:${port}`
    processLog = createProcessLog(origin, secrets)
    const bin = join(runtimeDir, typeof manifest.bin === 'string' ? manifest.bin : manifest.bin.dsh)
    child = spawn(options.node, [bin, '--profile', 'cloudq-compat', '--no-open', '--port', String(port)], {
      cwd: join(root, 'workspace'), env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', processLog.push)
    child.stderr.on('data', processLog.push)
    exited = new Promise(resolveExit => {
      child.once('exit', (code, signal) => { childExit = { code, signal }; resolveExit(childExit) })
      child.once('error', error => { childExit = { error: processLog.redact(String(error)) }; resolveExit(childExit) })
    })
    const client = createAuthenticatedClient(origin, { deadline, addSecret: processLog.addSecret })
    const get = client.get
    const until = async (label, check) => {
      let lastError
      while (Date.now() < deadline) {
        if (childExit) throw new Error(`DSH exited before ${label}: ${JSON.stringify(childExit)}`)
        try { const result = await check(); if (result) return result } catch (error) { lastError = error }
        await delay(150)
      }
      throw new Error(`Timeout awaiting ${label}${lastError ? `: ${lastError.message}` : ''}`)
    }
    const loginUrl = await until('isolated DSH launch-token URL', () => processLog.loginUrl())
    // Never borrow a cookie from the user's running browser/server. Exchange
    // only the launch token captured from this child process's own output.
    const cleanRoot = await until('isolated DSH browser-session login', async () => client.authenticate(loginUrl))
    const compatibility = await until('CloudQ compatibility API', async () => {
      const result = await get(`${api}/compatibility`)
      return result.status === 200 && result.body.supported === true ? result.body : null
    })
    assert.equal(compatibility.version, options.expectedVersion, 'CloudQ incorrectly resolved its own devDependencies instead of the actual host')
    assert.equal(compatibility.range, '0.2.x, 0.3.x, 0.4.x')
    const credential = await get(`${api}/credential`)
    assert.equal(credential.status, 200)
    assert.equal(credential.body.ok, true)
    assert.equal(credential.body.status.logged_in, false, 'Isolated profile unexpectedly read credentials')
    assert.equal(credential.headers.get('cache-control'), 'no-store')
    const sessions = await get(`${api}/sessions`)
    assert.equal(sessions.status, 200)
    assert.equal(sessions.body.ok, true)
    assert.deepEqual(sessions.body.sessionIds, [])
    assert.equal(await reboundStatus(port, `${api}/credential`), 403, 'A DNS-rebound page must not reach CloudQ routes')
    assert.equal((await client.getAnonymous(`${api}/credential`)).status, 401, 'CloudQ routes must require the DSH login')
    const unsafe = await get(`${api}/credential`, { headers: { Origin: 'https://cross-origin.invalid' } })
    assert.equal(unsafe.status, 403)
    // DSH 0.2.x routes the request to the plugin fence, which returns a JSON
    // code; 0.3.x rejects cross-site requests at the host layer with a plain
    // "forbidden" body before the plugin route ever runs.
    assert.ok(
      (typeof unsafe.body === 'object' && unsafe.body?.error?.code === 'forbidden-origin')
      || unsafe.body === 'forbidden',
      `Unexpected cross-origin body: ${JSON.stringify(unsafe.body)}`,
    )
    assert.equal((await get(`${api}/credential`, { method: 'POST' })).status, 405)
    assert.equal((await get(`${api}/logo.png`)).status, 200)
    assert.equal((await get(`${api}/welcome.png`)).status, 200)
    const state = () => get(probePath)
    const ready = await until('real skill registration', async () => {
      const result = await state()
      return result.status === 200 && result.body.cloudqCount === 1 ? result.body : null
    })
    assert.equal(ready.profile.dir, profile)
    assert.equal(ready.profile.home, env.DSH_HOME)
    assert.equal(ready.skill.source, 'bundled')
    assert.ok(ready.skill.content.length > 100)
    assert.deepEqual(ready.skill.invocation, { modelInvocable: true, userInvocable: true })
    assert.equal(ready.skill.resourceBase.kind, 'directory')
    await access(join(ready.skill.resourceBase.path, 'SKILL.md'))

    const boot = await until('authenticated CloudQ public client roster', async () => {
      const result = await get(cleanRoot)
      if (result.status !== 200) return null
      const graph = readBootGraph(result.text)
      return graph.entries?.some(row => row.id === 'dsh-cloudq') ? graph : null
    })
    const cloudqRow = boot.entries.find(row => row.id === 'dsh-cloudq')
    for (const dependency of cloudqRow.inject ?? []) {
      assert.ok(boot.entries.some(row => row.id === dependency), `Missing real client roster dependency ${dependency}`)
    }
    const bundle = await get(cloudqRow.url)
    assert.equal(bundle.status, 200)
    assert.match(bundle.text, /dsh-cloudq/)
    assert.match(bundle.text, /__ModuleLoader__/)
    assert.doesNotMatch(bundle.text, /from\s*["']node:/)

    const toggle = async (target, disabled) => {
      const result = await get(`${probePath}?target=${target}&disabled=${disabled}`, { method: 'POST' })
      assert.equal(result.status, 200, `Real Loader toggle failed: ${JSON.stringify(result.body)}`)
    }
    await toggle('skills', true)
    await until('skills service removal', async () => (await state()).body.skillsPresent === false)
    assert.equal((await get(`${api}/credential`)).status, 200, 'Missing optional skills must not disable CloudQ APIs')
    assert.equal((await get(`${api}/compatibility`)).body.supported, true)
    await toggle('skills', false)
    await until('skill service replacement', async () => (await state()).body.cloudqCount === 1)
    await toggle('cloudq', true)
    await until('authenticated CloudQ route and real Loader/skill disposal', async () => {
      const [compatibilityRoute, credentialRoute, loaderState] = await Promise.all([
        get(`${api}/compatibility`), get(`${api}/credential`), state(),
      ])
      assert.equal(loaderState.status, 200, 'Independent Loader probe must remain active')
      assertDisposedRoutes(compatibilityRoute, credentialRoute, loaderState.body)
      return true
    })
    const anonymousFallback = await client.getAnonymous(`${api}/credential`)
    assert.ok([401, 404].includes(anonymousFallback.status), 'Unexpected unauthenticated fallback after CloudQ unload')
    // 401 is a host authentication rejection for an anonymous request; only
    // the authenticated 404 checks above prove that the routes disappeared.
    await toggle('cloudq', false)
    await until('CloudQ re-enable without duplicate skills/routes', async () => {
      const [credentialRoute, compatibilityRoute, loaderState] = await Promise.all([
        get(`${api}/credential`), get(`${api}/compatibility`), state(),
      ])
      return credentialRoute.status === 200 && credentialRoute.body.ok === true
        && compatibilityRoute.status === 200 && compatibilityRoute.body.supported === true
        && compatibilityRoute.body.version === options.expectedVersion && loaderState.status === 200
        && loaderState.body.cloudqCount === 1
        && loaderState.body.entries.find(entry => entry.name === 'dsh-cloudq')?.disabled === false
    })
    return { version: options.expectedVersion, runtimeRoot: options.runtimeRoot, pluginRoot: options.pluginRoot,
      elapsedMs: Date.now() - startedAt,
      disposal: { authenticatedCompatibility: 404, authenticatedCredential: 404, anonymousCredential: anonymousFallback.status },
      checks: ['real CLI/profile/Loader', 'isolated launch-token/cookie login', 'actual host version', 'credential isolation', 'sessions',
        'HTTP origin/method fence', 'DNS rebinding and anonymous access', 'static assets', 'real skill list/get', 'authenticated public client roster/bundle GET',
        'skills service removal/replacement', 'authenticated CloudQ disable/dispose/re-enable'],
      notCovered: ['browser rendering/slot interactions', 'authorized cloud API requests', '0.1.x runtime rejection'] }
  } catch (error) {
    throw safeError(`${error.message}\nDSH ${options.expectedVersion} bounded process log:\n${processLog?.text() ?? ''}`, secrets)
  } finally {
    try { if (child && exited) await stopChild(child, exited) } finally { await rm(root, { recursive: true, force: true }) }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await runSmoke(parseOptions(process.argv.slice(2)))
    console.log(redactSecrets(JSON.stringify({ ok: true, ...result }, null, 2)))
  } catch (error) {
    console.error(redactSecrets(error.message))
    process.exitCode = 1
  }
}
