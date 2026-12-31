import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { adaptSkillContent } from '../../src/utils/skill-content.js'

const raw = readFileSync(new URL('../../skills/cloudq/SKILL.md', import.meta.url), 'utf8')

describe('bundled skill guidance', () => {
  const adapted = adaptSkillContent(raw)

  it('never sends plugin users to a skill store for updates', () => {
    expect(raw).toContain('SkillHub')
    expect(adapted).not.toContain('SkillHub')
    expect(adapted).not.toContain('有新版本可用')
    expect(adapted).toContain('CloudQ skill 随 `dsh-cloudq` 插件更新')
    expect(adapted).toContain('不要自行下载、合并或修改 skill 文件')
  })

  it('skips the skill-store version check in every environment check command', () => {
    const commands = adapted.match(/python3 \{baseDir\}\/scripts\/check_env\.py[^`\n]*/g)
    expect(commands).toEqual([
      'python3 {baseDir}/scripts/check_env.py --skip-update',
      'python3 {baseDir}/scripts/check_env.py --skip-update --enable-advisor',
    ])
  })

  it('passes OAuth codes through stdin, the only form login.py accepts', () => {
    expect(adapted).not.toMatch(/login\.py --save '/)
    expect(adapted).toContain('| python3 {baseDir}/scripts/login.py --save --stdin')
  })

  it('keeps credit warnings inside the answer', () => {
    // Wording introduced by skill 1.11.0.
    const content = adaptSkillContent('CloudQ剩余积分即将耗尽或耗尽时，请务必通过可用的通知形式通知到客户！')
    expect(content).not.toContain('通知到客户')
    expect(content).toContain('不要通过消息、邮件等其他方式发送')
    expect(adapted).not.toContain('通知到客户')
  })

  it('refuses codes that could break out of the shell quotes', () => {
    expect(adapted).toContain('授权码含单引号、反斜杠、空格或换行时不要执行')
  })

  it('leaves the neighbouring sections untouched', () => {
    const tail = text => text.slice(text.indexOf('### 1.2 '), text.indexOf('### 1.3 '))
    expect(tail(adapted)).toBe(tail(raw))
    expect(tail(raw)).not.toBe('')
  })

  it('adds the update rule even when upstream renames the section', () => {
    const changed = adaptSkillContent('# CloudQ\n\n## 其他\n')
    expect(changed).toContain('# CloudQ\n\n## 其他')
    expect(changed).toContain('不要自行下载、合并或修改 skill 文件')
  })
})
