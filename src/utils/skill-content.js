/**
 * DSH-specific wording for the bundled skill. The files under skills/cloudq
 * stay mergeable with upstream; these rewrites run when the skill registers.
 */

const UPDATE_RULE = `CloudQ skill 随 \`dsh-cloudq\` 插件更新，不单独更新。

- 用户要求更新 CloudQ 或 skill 时，引导其点击输入框上方的「立即更新」；没有提示条说明暂无可安装的新插件。
- 不要自行下载、合并或修改 skill 文件，也不要在回答中附加版本更新提醒。
`

const UPDATE_SECTION = /^### 1\.1 版本更新\n[^]*?(?=^#{2,3} )/m

export function adaptSkillContent(raw) {
  const content = raw
    .replaceAll('python3 {baseDir}/scripts/check_env.py', 'python3 {baseDir}/scripts/check_env.py --skip-update')
    // The DSH build of login.py accepts authorization codes through stdin only.
    .replaceAll(
      "python3 {baseDir}/scripts/login.py --save '<授权码>'",
      `# 授权码含单引号、反斜杠、空格或换行时不要执行，请用户重新获取
printf '%s' '{"code":"<授权码>"}' | python3 {baseDir}/scripts/login.py --save --stdin`,
    )
    // The script already adds the warning; the model must not contact anyone.
    .replace(
      'CloudQ剩余积分即将耗尽或耗尽时，请务必通过可用的通知形式通知到客户！',
      '剩余积分较低时，脚本会在回答顶部附上提醒，原样输出即可。不要通过消息、邮件等其他方式发送。',
    )
  const section = `### 1.1 版本更新\n\n${UPDATE_RULE}\n`
  return UPDATE_SECTION.test(content)
    ? content.replace(UPDATE_SECTION, () => section)
    : `${content.trimEnd()}\n\n${section}`
}
