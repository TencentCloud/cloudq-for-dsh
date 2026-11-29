// Test-only plugin loaded by the real DSH profile; never part of the npm package.
export const name = 'cloudq-compat-probe'
export const inject = ['webServer']

export function apply(ctx) {
  const profile = ctx.get('profileContext')
  if (profile?.name !== 'cloudq-compat') throw new Error('Compatibility probe requires its isolated test profile')

  const entries = () => [...ctx.root.loader.entries()]
  const find = target => entries().find(entry => entry.options.name === (
    target === 'cloudq' ? 'dsh-cloudq' : '@deepseek-ai/dsh-skill'
  ))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/__cloudq_compat_probe__/state',
    async handler(request, response) {
      try {
        const address = request.socket?.remoteAddress
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)
          || request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) {
          response.writeHead(403).end()
          return
        }
        const url = new URL(request.url, 'http://127.0.0.1')
        if (request.method === 'POST') {
          const target = url.searchParams.get('target')
          const disabled = url.searchParams.get('disabled')
          if (!['cloudq', 'skills'].includes(target) || !['true', 'false'].includes(disabled)) {
            response.writeHead(400).end()
            return
          }
          const entry = find(target)
          if (!entry) throw new Error(`Missing real Loader entry: ${target}`)
          await entry.parent.tree.update(entry.options.id, { disabled: disabled === 'true' })
          await ctx.root.loader.await()
        } else if (request.method !== 'GET') {
          response.writeHead(405).end()
          return
        }
        const skills = ctx.get('skills')
        const list = skills ? await skills.list() : []
        const skill = skills ? await skills.get('cloudq') : undefined
        response.setHeader('Content-Type', 'application/json')
        response.setHeader('Cache-Control', 'no-store')
        response.end(JSON.stringify({
          profile: { name: profile.name, dir: profile.dir, home: profile.home, installAnchor: profile.installAnchor },
          skillsPresent: !!skills,
          cloudqCount: list.filter(item => item.name === 'cloudq').length,
          skill: skill ? {
            name: skill.name, source: skill.source, content: skill.content,
            resourceBase: skill.resourceBase, invocation: skill.invocation,
          } : null,
          entries: entries().filter(entry => ['dsh-cloudq', '@deepseek-ai/dsh-skill'].includes(entry.options.name))
            .map(entry => ({ name: entry.options.name, disabled: entry.disabled, state: entry.fiber?.state ?? null })),
        }))
      } catch (error) {
        response.statusCode = 500
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ error: String(error) }))
      }
    },
  }), 'cloudq compatibility: real profile probe')
}
