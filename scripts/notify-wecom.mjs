#!/usr/bin/env node
/** Reports release results to the team's WeCom group robot. */
import { Buffer } from 'node:buffer'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const MAX_BYTES = 4096
const ROBOT = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key='

function noteLines(release) {
  const section = (title, notes) => [`**${title}**`, ...notes.map(note => `> ${note}`)]
  return [
    ...(release.skill ? section(`CloudQ skill ${release.skill.from} → ${release.skill.to}`, release.skill.notes) : []),
    ...(release.plugin ? section('插件功能', release.plugin) : []),
  ]
}

const IMPACT = {
  true: 'npm 已发布成功，用户可以更新；仅后续步骤未完成',
  unknown: '暂时无法确认 npm 是否已发布，请查看日志',
}
const STEPS = [
  ['verify', () => '自动测试与 DSH 兼容检查'],
  ['package', () => '构建安装包'],
  ['publish', outputs => outputs.step || '准备发布环境'],
]

/** Decides from the finished jobs what to send and how to treat the failure issue. */
export function planNotification({ needs, test }) {
  if (test) return { status: 'test', step: '', issue: 'none' }
  const stopped = STEPS.find(([job]) => needs[job].result !== 'success')
  if (stopped) {
    const [job, describe] = stopped
    const suffix = needs[job].result === 'cancelled' ? '（已取消）' : ''
    return { status: 'failure', step: `${describe(needs[job].outputs)}${suffix}`, issue: 'open' }
  }
  const { result } = needs.publish.outputs
  if (result === 'superseded') return { status: 'none', step: '', issue: 'none' }
  return { status: result === 'released' ? 'success' : 'none', step: '', issue: 'close' }
}

export function buildMessage({ status, release, step, published, runUrl }) {
  const log = `[查看日志](${runUrl})`
  if (status === 'test') return `🔔 **dsh-cloudq 发布通知测试**\n收到这条消息说明通知配置正确。\n${log}`
  if (status !== 'success') {
    const title = release ? `dsh-cloudq ${release.version} 发布失败` : 'dsh-cloudq 发布流水线失败'
    const impact = IMPACT[published] ?? '用户仍使用旧版本，不受影响'
    return `❌ **${title}**\n失败步骤：${step}\n影响：${impact}\n${log}`
  }
  const footer = `[查看 npm](https://www.npmjs.com/package/dsh-cloudq/v/${release.version}) ${log}`
  const body = noteLines(release)
  const render = () => [`✅ **dsh-cloudq ${release.version} 发布成功**`, ...body, footer].join('\n')
  while (Buffer.byteLength(render()) > MAX_BYTES) body.pop()
  return render()
}

export async function sendMessage(content, { webhook, fetchImpl = fetch }) {
  if (!webhook?.startsWith(ROBOT)) throw new Error('WECOM_WEBHOOK_URL 未配置，或不是企业微信群机器人地址')
  let result
  try {
    const response = await fetchImpl(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
      signal: AbortSignal.timeout(15_000),
    })
    result = response.ok ? await response.json() : { errcode: `HTTP ${response.status}` }
  } catch {
    // The original error can contain the robot address, which is a credential.
    throw new Error('无法连接企业微信接口')
  }
  if (result.errcode !== 0) throw new Error(`企业微信拒绝了消息：${result.errcode}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { NEEDS, TEST, STATUS, STEP, RELEASE, PUBLISHED, RUN_URL, WECOM_WEBHOOK_URL, GITHUB_OUTPUT } = process.env
  if (process.argv[2] === 'plan') {
    const plan = planNotification({ needs: JSON.parse(NEEDS), test: TEST === 'true' })
    console.log(plan)
    appendFileSync(GITHUB_OUTPUT, Object.entries(plan).map(([key, value]) => `${key}=${value}\n`).join(''))
  } else {
    await sendMessage(buildMessage({
      status: STATUS, release: RELEASE ? JSON.parse(RELEASE) : null, step: STEP, published: PUBLISHED, runUrl: RUN_URL,
    }), { webhook: WECOM_WEBHOOK_URL })
    console.log('企业微信通知已发送')
  }
}
