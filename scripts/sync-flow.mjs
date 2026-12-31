#!/usr/bin/env node
/** Branch, merge and hand-over steps around a skill update. Never runs skill code. */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sendMessage } from './notify-wecom.mjs'
import { syncSkill } from './sync-skill.mjs'

const BOT = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com']
const UNHEALTHY = 'CloudQ skill 同步持续失败'
// This run plus the five before it: about six hours without a working check.
const EARLIER_FAILURES = 5
const ANNOUNCED = '已通知'

const reviewTitle = version => `CloudQ skill ${version} 同步需要处理`
const list = (gh, ...args) => JSON.parse(gh(...args))

function findIssue(gh, title, state) {
  return list(gh, 'issue', 'list', '--state', state, '--app', 'github-actions', '--search', `"${title}" in:title`,
    '--json', 'number,title,state,comments').find(issue => issue.title === title)
}

// An issue whose message never reached the team does not count as announced.
const wasAnnounced = issue => issue !== undefined
  && (issue.state === 'CLOSED' || issue.comments.some(comment => comment.body.startsWith(ANNOUNCED)))

/** Creates or reuses the issue, sends the message, then records that it arrived. */
async function announce({ gh, notify, title, body, message }) {
  const known = findIssue(gh, title, 'open')
  const issue = known?.number ?? gh('issue', 'create', '--title', title, '--body', body).trim().split('/').at(-1)
  await notify(message(issue))
  gh('issue', 'comment', String(issue), '--body', `${ANNOUNCED}\n\n${body}`)
}

export async function prepareSync({ sync, gh, git, retry }) {
  const result = await sync()
  if (result.status === 'unreachable') throw new Error('两个商店都无法访问')
  const output = state => ({ state, sync: JSON.stringify(result) })
  if (result.status !== 'update') return output('idle')
  if (!retry && wasAnnounced(findIssue(gh, reviewTitle(result.version), 'all'))) return output('idle')
  if (result.conflicts.length > 0) return output('conflict')
  const branch = `skill-sync/${result.version}`
  // Ignore rules must not silently drop files that were selected on purpose.
  git('add', '-f', 'skills/cloudq', '.changes')
  git('commit', '-q', '-m', `feat: bundle CloudQ skill ${result.version}`)
  const sha = git('rev-parse', 'HEAD')
  git('push', '-q', '--force', 'origin', `HEAD:refs/heads/${branch}`)
  return { ...output('candidate'), sha, branch }
}

/** Fast-forwards main to the tested commit. */
function mergeCandidate({ sha, git }) {
  try {
    git('push', '-q', 'origin', `${sha}:refs/heads/main`)
    return 'merged'
  } catch {
    git('fetch', '-q', 'origin', 'main')
    const main = git('rev-parse', 'FETCH_HEAD')
    // The push can succeed even though its answer was lost.
    if (main === sha) return 'merged'
    return main === git('rev-parse', `${sha}^`) ? 'refused' : 'retry'
  }
}

// Pushes made with the workflow token do not start other workflows.
const startRelease = gh => gh('workflow', 'run', 'release.yml', '--ref', 'main')

/** Starts the release that an interrupted run left behind. A failed release is reported by its own workflow. */
function resumeRelease({ gh, git }) {
  const waiting = git('ls-tree', '--name-only', 'HEAD', '.changes/').split('\n').some(path => path.endsWith('.json'))
  if (!waiting) return
  const head = git('rev-parse', 'HEAD')
  const runs = list(gh, 'run', 'list', '--workflow', 'release.yml', '--limit', '20', '--json', 'headSha')
  if (!runs.some(run => run.headSha === head)) startRelease(gh)
}

function pullRequest({ gh, branch, title, body, fallback }) {
  const [known] = list(gh, 'pr', 'list', '--head', branch, '--state', 'open', '--json', 'url')
  if (known) return known.url
  try {
    return gh('pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', body).trim()
  } catch {
    console.log('没能自动创建 PR，改为提供分支对比链接')
    return fallback
  }
}

/** Issues and pull requests are public: only the chat message explains why a person is needed. */
async function handOver({ result, reasons, branch, tested, repositoryUrl, runUrl, gh, notify }) {
  const items = [...reasons, ...result.remarks]
  const heading = `CloudQ skill ${result.from} → ${result.version}`
  const summary = `${heading}，合入前需要确认。`
  const compareUrl = `${repositoryUrl}/compare/main...${branch}`
  const next = (issue) => {
    if (!branch) return '需要人工处理'
    const link = pullRequest({
      gh, branch, title: `feat: bundle CloudQ skill ${result.version}`, body: `${summary}\n\nCloses #${issue}`, fallback: compareUrl,
    })
    return `${tested ? '自动测试已通过。确认后合入 main 即自动发布' : '需要人工处理'}：[查看改动](${link})`
  }
  await announce({
    gh, notify,
    title: reviewTitle(result.version),
    body: `${summary}\n\n${branch ? `改动：${compareUrl}\n` : ''}运行日志：${runUrl}`,
    message: issue => `⚠️ **${heading} 需要确认**\n${items.map(text => `> ${text}`).join('\n')}\n${next(issue)}\n[查看日志](${runUrl})`,
  })
  return 'review'
}

async function handleCandidate({ needs, repositoryUrl, runUrl, gh, git, notify }) {
  const { state, sha, branch } = needs.prepare.outputs
  if (state === 'idle') {
    resumeRelease({ gh, git })
    return 'idle'
  }
  const result = JSON.parse(needs.prepare.outputs.sync)
  const shared = { result, repositoryUrl, runUrl, gh, notify }
  if (state === 'conflict') {
    const reasons = [...result.reasons, `与 DSH 适配冲突，无法自动合并：${result.conflicts.join('、')}`]
    return handOver({ ...shared, reasons, branch: null, tested: false })
  }
  const verified = needs.verify.result
  if (verified !== 'success' && verified !== 'failure') return 'retry'
  const tested = verified === 'success'
  const reasons = tested ? result.reasons : [...result.reasons, '自动测试没有通过']
  if (reasons.length > 0) return handOver({ ...shared, reasons, branch, tested })

  const outcome = mergeCandidate({ sha, git })
  if (outcome === 'refused') return handOver({ ...shared, reasons: ['无法写入 main，请检查分支保护设置'], branch, tested })
  if (outcome === 'retry') return outcome
  startRelease(gh)
  const question = findIssue(gh, reviewTitle(result.version), 'open')
  if (question) gh('issue', 'close', String(question.number), '--comment', `已自动合入：${runUrl}`)
  try {
    git('push', '-q', 'origin', '--delete', branch)
  } catch {
    console.log(`分支 ${branch} 没有删除，不影响发布`)
  }
  return outcome
}

async function alertWhenStuck({ gh, notify, runUrl }) {
  const runs = list(gh, 'run', 'list', '--workflow', 'sync-skill.yml', '--status', 'completed', '--limit', '20', '--json', 'conclusion')
    .filter(run => run.conclusion !== 'cancelled').slice(0, EARLIER_FAILURES)
  if (runs.length < EARLIER_FAILURES || runs.some(run => run.conclusion !== 'failure')) return 'retry'
  if (wasAnnounced(findIssue(gh, UNHEALTHY, 'open'))) return 'retry'
  await announce({
    gh, notify, title: UNHEALTHY, body: `运行日志：${runUrl}`,
    message: () => `❌ **CloudQ skill 检查连续 ${EARLIER_FAILURES + 1} 次失败**\n新版本暂时不会自动同步，已安装的用户不受影响\n[查看日志](${runUrl})`,
  })
  return 'unhealthy'
}

export async function finishSync(context) {
  const { needs, runUrl, gh } = context
  if (needs.prepare.result === 'cancelled') return 'retry'
  if (needs.prepare.result !== 'success') return alertWhenStuck(context)
  let outcome
  try {
    outcome = await handleCandidate(context)
  } catch (error) {
    await alertWhenStuck(context)
    throw error
  }
  const recovered = findIssue(gh, UNHEALTHY, 'open')
  if (recovered) gh('issue', 'close', String(recovered.number), '--comment', `已恢复：${runUrl}`)
  return outcome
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
    const notify = async (content) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await sendMessage(content, { webhook: WECOM_WEBHOOK_URL })
        } catch (error) {
          if (attempt === 3) throw error
          await delay(10_000)
        }
      }
    }
    console.log(await finishSync({ needs: JSON.parse(NEEDS), repositoryUrl: REPOSITORY_URL, runUrl: RUN_URL, gh, git, notify }))
  }
}
