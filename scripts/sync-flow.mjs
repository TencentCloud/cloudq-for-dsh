#!/usr/bin/env node
/** Branch, merge and hand-over steps around a skill update. Never runs skill code. */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sendMessage } from './notify-wecom.mjs'
import { syncSkill } from './sync-skill.mjs'

const BOT = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com']
const UNHEALTHY = 'CloudQ skill 同步持续失败'
// This run plus the five before it: about six hours without a working check.
const EARLIER_FAILURES = 5
const MAX_REASON_LENGTH = 400

const reviewTitle = version => `CloudQ skill ${version} 同步需要处理`

function findIssue(gh, title, state) {
  const found = JSON.parse(gh('issue', 'list', '--state', state, '--app', 'github-actions', '--search', `"${title}" in:title`, '--json', 'number,title'))
  return found.find(issue => issue.title === title)
}

export async function prepareSync({ sync, gh, git, retry }) {
  const result = await sync()
  if (result.status === 'unreachable') throw new Error('两个商店都无法访问')
  const output = state => ({ state, sync: JSON.stringify(result) })
  if (result.status !== 'update') return output('idle')
  // An issue in any state means a person was asked about this version before.
  if (!retry && findIssue(gh, reviewTitle(result.version), 'all')) return output('idle')
  if (result.conflicts.length > 0) return output('conflict')
  const branch = `skill-sync/${result.version}`
  git('add', 'skills/cloudq', '.changes')
  git('commit', '-q', '-m', `feat: bundle CloudQ skill ${result.version}`)
  const sha = git('rev-parse', 'HEAD')
  git('push', '-q', '--force', 'origin', `HEAD:refs/heads/${branch}`)
  return { ...output('candidate'), sha, branch }
}

/** Fast-forwards main to the tested commit. Returns a problem, or null when released or overtaken. */
function mergeAndRelease({ sha, branch, gh, git }) {
  try {
    git('push', '-q', 'origin', `${sha}:refs/heads/main`)
  } catch {
    git('fetch', '-q', 'origin', 'main')
    if (git('rev-parse', 'FETCH_HEAD') !== git('rev-parse', `${sha}^`)) return { outcome: 'retry' }
    return { problem: '无法写入 main，请检查分支保护设置' }
  }
  try {
    // Pushes made with the workflow token do not start other workflows.
    gh('workflow', 'run', 'release.yml', '--ref', 'main')
  } catch {
    return { problem: '已合入 main，但没能启动发布，请手动运行 Release 流水线' }
  }
  try {
    git('push', '-q', 'origin', '--delete', branch)
  } catch {
    console.log(`分支 ${branch} 没有删除，不影响发布`)
  }
  return { outcome: 'merged' }
}

async function handOver({ result, reasons, branch, tested, repositoryUrl, runUrl, gh, notify }) {
  const list = [...reasons, ...result.remarks].map(text => `- ${text.slice(0, MAX_REASON_LENGTH)}`).join('\n')
  const compareUrl = branch ? `${repositoryUrl}/compare/main...${branch}` : null
  const title = reviewTitle(result.version)
  const body = `CloudQ skill ${result.from} → ${result.version}\n\n${list}\n\n${compareUrl ? `改动：${compareUrl}\n` : ''}运行日志：${runUrl}`
  const known = findIssue(gh, title, 'open')
  const issue = known?.number ?? gh('issue', 'create', '--title', title, '--body', body).trim().split('/').at(-1)
  let link = compareUrl
  if (branch) {
    try {
      link = gh('pr', 'create', '--base', 'main', '--head', branch, '--title', `feat: bundle CloudQ skill ${result.version}`,
        '--body', `${list}\n\nCloses #${issue}`).trim()
    } catch {
      console.log('没能自动创建 PR，改为提供分支对比链接')
    }
  }
  const next = tested ? `自动测试已通过。确认后合入 main 即自动发布：[查看改动](${link})` : `需要人工处理${link ? `：[查看改动](${link})` : ''}`
  await notify(`⚠️ **CloudQ skill ${result.from} → ${result.version} 需要确认**\n${list.replaceAll(/^- /gm, '> ')}\n${next}\n[查看日志](${runUrl})`)
  return 'review'
}

export async function finishSync({ needs, repositoryUrl, runUrl, gh, git, notify }) {
  const { prepare, verify } = needs
  const unhealthy = () => findIssue(gh, UNHEALTHY, 'open')
  if (prepare.result !== 'success') {
    const runs = JSON.parse(gh('run', 'list', '--workflow', 'sync-skill.yml', '--status', 'completed', '--limit', String(EARLIER_FAILURES), '--json', 'conclusion'))
    if (runs.length < EARLIER_FAILURES || runs.some(run => run.conclusion !== 'failure') || unhealthy()) return 'retry'
    gh('issue', 'create', '--title', UNHEALTHY, '--body', `运行日志：${runUrl}`)
    await notify(`❌ **CloudQ skill 检查连续 ${EARLIER_FAILURES + 1} 次失败**\n新版本暂时不会自动同步，已安装的用户不受影响\n[查看日志](${runUrl})`)
    return 'unhealthy'
  }
  const recovered = unhealthy()
  if (recovered) gh('issue', 'close', String(recovered.number), '--comment', `已恢复：${runUrl}`)

  const { state, sha, branch } = prepare.outputs
  if (state === 'idle') return 'idle'
  const result = JSON.parse(prepare.outputs.sync)
  const reasons = [...result.reasons]
  const tested = state === 'candidate' && verify.result === 'success'
  if (state === 'conflict') reasons.push(`与 DSH 适配冲突，无法自动合并：${result.conflicts.join('、')}`)
  else if (!tested) reasons.push('自动测试没有通过')
  const shared = { result, repositoryUrl, runUrl, gh, notify }
  if (reasons.length > 0) return handOver({ ...shared, reasons, branch: state === 'candidate' ? branch : null, tested })

  const { outcome, problem } = mergeAndRelease({ sha, branch, gh, git })
  return outcome ?? handOver({ ...shared, reasons: [problem], branch: null, tested: false })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const { NEEDS, RETRY, REPOSITORY_URL, RUN_URL, WECOM_WEBHOOK_URL, GITHUB_OUTPUT } = process.env
  const run = (command, prefix) => (...args) => execFileSync(command, [...prefix, ...args], { cwd: root, encoding: 'utf8' }).trim()
  const gh = run('gh', [])
  const git = run('git', BOT)
  if (process.argv[2] === 'prepare') {
    const sync = () => syncSkill({ root, fetchImpl: fetch, now: Date.now() })
    const output = await prepareSync({ sync, gh, git, retry: RETRY === 'true' })
    console.log(output)
    appendFileSync(GITHUB_OUTPUT, Object.entries(output).map(([key, value]) => `${key}=${value}\n`).join(''))
  } else {
    const notify = content => sendMessage(content, { webhook: WECOM_WEBHOOK_URL })
    console.log(await finishSync({ needs: JSON.parse(NEEDS), repositoryUrl: REPOSITORY_URL, runUrl: RUN_URL, gh, git, notify }))
  }
}
