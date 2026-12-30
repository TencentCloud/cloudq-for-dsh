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
    // login.py rejects codes passed as arguments, which would leak into the process list.
    .replaceAll(
      "python3 {baseDir}/scripts/login.py --save '<授权码>'",
      `printf '%s' '{"code":"<授权码>"}' | python3 {baseDir}/scripts/login.py --save --stdin`,
    )
  const section = `### 1.1 版本更新\n\n${UPDATE_RULE}\n`
  return UPDATE_SECTION.test(content)
    ? content.replace(UPDATE_SECTION, () => section)
    : `${content.trimEnd()}\n\n${section}`
}
