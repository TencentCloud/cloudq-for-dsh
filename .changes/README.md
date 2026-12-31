# 更新说明

改动会影响用户时，在这里新增一个 `.json` 文件，与代码放在同一个 PR。合入 `main` 后，发布流水线据此升版本号、生成 `CHANGELOG.md` 和对话中的更新提示，然后删除该文件。

```json
{
  "area": "plugin",
  "bump": "patch",
  "notes": ["修复制品列表偶尔不刷新的问题"]
}
```

- `area`：插件自身改动用 `plugin`；内置 CloudQ skill 更新用 `skill`，并填写 `from`、`to` 两个 skill 版本号。
- `bump`：新功能用 `minor`，修复用 `patch`。
- `notes`：1 到 3 条，每条不超过 60 个字，写用户能感受到的变化。

只改文档、测试或 CI 时不需要，也不会发版。
