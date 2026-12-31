# 开发与维护指南

本文面向 dsh-cloudq 的开发者与维护者，覆盖环境准备、日常开发、调试、测试、发版与社区收录更新的完整流程。

## 目录

- [仓库结构](#仓库结构)
- [环境准备](#环境准备)
- [日常开发](#日常开发)
- [调试](#调试)
- [测试](#测试)
- [发布新版本（npm）](#发布新版本npm)
- [更新社区收录（awesome-dsh-plugin）](#更新社区收录awesome-dsh-plugin)
- [常见问题](#常见问题)

## 仓库结构

```text
src/
  index.js            # Host 端：版本诊断、按服务可用性注册 Skill 与 /api/dsh-cloudq/* 路由
  client/index.js     # Web 客户端：输入栏入口、能力面板、设置卡片、插件管理卡片（无构建期 JSX，直接写 DOM/Compiled JSX 调用）
  http.js             # 本机 HTTP 安全工具：回环/同源校验、64KiB 请求体上限、稳定错误信封
  tcloud.js           # Node 原生凭证管理、TC3-HMAC-SHA256 签名与面板 API 调用
  plugin-manager.js   # Profile 插件枚举与 cordis.patch.yml 原子启停写入
  utils/dsh-compatibility.js # 运行宿主版本识别、0.2.x 门槛与 Profile 路径解析
skills/cloudq/        # 内置 CloudQ Skill（SKILL.md + Python 脚本 + API 参考文档）
assets/cloudq.png     # Host 通过 /api/dsh-cloudq/logo.png 提供的运行时图标
assets/screenshots/   # 插件市场展示截图（由 screenshots.json 声明）
scripts/              # 构建、类型复制、客户端契约与密钥扫描脚本
tests/                # Vitest 单元/集成/契约测试
cordis.patch.yml      # DSH bundle 挂载层（ui-dsh-cloudq → dsh-cloudq）
```

关键约束：

- `package.json` 同时声明 `dsh.bundle.patch`（Host）和 `dsh.client`（Web 客户端），两者缺一不可。
- 客户端产物 `lib/client.js` 是 DSH ModuleLoader 的 lazy-CJS factory，由 `tsdown.config.ts` 构建，`scripts/check-client-bundle.mjs` 校验单次注册、无 ESM import、无调试残留。
- Host 产物 `lib/index.js` 为 ESM；`tsdown` 配置里 `fixedExtension: false` 保证输出 `.js` 后缀。

## 环境准备

**当前源码开发 / 构建环境使用 Node.js `24.22.3`**，与 CI 保持一致。仓库开发依赖固定为 DSH `0.2.2-rc.5`，其要求 Node.js `>=24.9.0`；不要把插件运行最低版本 `>=22.19.0` 当作当前开发依赖树的环境要求。

```bash
git clone https://github.com/TencentCloud/cloudq-for-dsh.git
cd cloudq-for-dsh
corepack enable && corepack prepare pnpm@11.7.0 --activate
pnpm install
```

要求：插件自身的 Node.js 下限为 `>=22.19.0`，运行 DSH 时还须满足所选版本的运行时要求（见下方版本维护表）；Python 3（`python3` 可执行）；DSH `0.2.x` CLI（`npm i -g @deepseek-ai/dsh` 或使用 `npx @deepseek-ai/dsh`）。安装方式及本机 `SecretId` / `SecretKey` 凭证格式不因本次兼容适配改变。

`.npmrc` 已锁定官方 registry；`pnpm-workspace.yaml` 中 `allowBuilds` 全部置 `false`（本仓库不依赖任何依赖的构建脚本，请勿打开）。

## 日常开发

```bash
pnpm run lint          # ESLint
pnpm run typecheck     # tsc --noEmit（JS 源码允许参与解析，但 checkJs=false）
pnpm run test          # 全部 Vitest 测试
pnpm run test:unit     # tests/unit（HTTP 安全、凭证、插件管理、客户端与兼容适配）
pnpm run test:integration  # tests/integration（Host 生命周期）
pnpm run test:contract # tests/contract（包契约：manifest/入口/资源/安全约束）
pnpm run test:python   # skills/cloudq/tests（Python 凭证 stdin 回归）
pnpm run build         # 清理并重建 lib/（Host + Client + 类型）
pnpm run check:client  # 校验 lib/client.js 的 ModuleLoader 契约
```

类型检查边界：当前 `tsconfig.json` 为 `allowJs: true`、`checkJs: false`、`skipLibCheck: true`。`tsc --noEmit` 会解析包含的 JS 模块并检查参与的 TypeScript 配置 / 类型使用，但不对 JS 函数体进行完整类型检查，也不全量校验声明文件；不能将其通过等同于 JS 源码类型安全。JS 行为仍须通过 ESLint、单元 / 契约测试与真实宿主验证保障。

典型改动路径：

- **改 Host 路由/凭证逻辑**：`src/index.js` → `pnpm run test` → `pnpm run build`。
- **改界面**：`src/client/index.js`（样式在同文件的 `installStyles` 模板字符串中）→ `pnpm run build` → 在 DSH 中验证。
- **改 Skill 行为**：`skills/cloudq/SKILL.md` 或 `scripts/*.py` → `pnpm run test:python`。

## 调试

### 在干净隔离环境中调试（推荐）

不污染日常使用的 `~/.dsh`：

```bash
# 1. 打包（产物进 lib/，生成 tgz）
npm pack --registry=https://registry.npmjs.org/

# 2. 用独立 DSH_HOME 安装并启动
export DSH_HOME=/tmp/dsh-cloudq-dev
dsh plugin --profile web add /绝对路径/cloudq-for-dsh/dsh-cloudq-<版本>.tgz
dsh --profile web
```

要点：

- **安装/卸载/换包后必须重启 `dsh --profile web`**：bundle 只在启动时加载，页面刷新不会加载新插件。
- 若端口被占用（`EADDRINUSE 3080`），先找到并结束旧进程：`lsof -nP -iTCP:3080 -sTCP:LISTEN`。
- 注意 pnpm 的 `minimumReleaseAge` 策略：刚发布的 npm 版本在短期内不会被裸包名解析到，调试时用 tarball 路径或显式版本号。

### 浏览器侧调试

用 Chrome 远程调试配合 DevTools MCP 或直接 DevTools：

```bash
# 带调试端口启动 Chrome（项目内提供脚本）
# 然后访问 http://127.0.0.1:3080，用 evaluate_script 检查：
# document.querySelector('.dsh-cloudq-settings-card') 等节点与布局
```

常用自检：

```bash
curl -s http://127.0.0.1:3080/api/dsh-cloudq/compatibility  # 实际宿主版本与兼容状态
curl -s http://127.0.0.1:3080/api/dsh-cloudq/credential     # Host 凭证状态
```

端口以实际启动输出为准；如宿主启用 Web 登录，先完成登录并按宿主要求使用已认证的请求，勿将登录凭据或 Cookie 写入文档。客户端资源不能固定请求旧 `/plugins/dsh-cloudq/client.js` 路径：应从实际页面的 `__DSH_BOOT__` graph 中找到 `id === 'dsh-cloudq'` 的条目，使用其广告的 `url`。`scripts/check-dsh-compatibility.mjs` 的 `readBootGraph` 和实际资源请求是对应实现；Node 侧只解析 JSON，不执行页面脚本。

### Host 侧调试

- 插件日志在 `dsh --profile web` 的终端输出中；启动失败会带 `failed to apply loader entry ui-dsh-cloudq` 的完整 cause 链。
- 凭证、用量、制品和架构图面板通过 `tcloud.js` 在 Host 内完成签名与 API 调用；先检查兼容 / 凭证状态，再根据稳定错误码排查网络、权限或 CloudQ 开通状态，不通过 Python 桥诊断面板。
- Python 辅助脚本属于内置 Skill 的对话执行链路，不是 Host 面板 API 的实现。调试 Skill 时单独运行其 Python 测试，不把凭证放入命令行或日志。

## 测试

CI 与本地共用同一组门禁，提交前至少跑：

```bash
pnpm run lint && pnpm run typecheck && pnpm run test:all && pnpm run build && pnpm run check:client
```

- 新增功能必须带测试：HTTP / 凭证 / 插件管理与兼容适配逻辑进 `tests/unit`，Cordis 生命周期进 `tests/integration`，发布约束进 `tests/contract`。
- `npm pack` / `npm publish` 会自动执行 `prepack`（契约测试 + 密钥扫描）与 `prepare`（构建 + 客户端校验），无需手工干预。

### DSH 版本兼容维护

从插件 `0.7.0` 起，DSH 支持范围为 `0.2.x`、`0.3.x` 与 `0.4.x`，包括 RC / alpha 版本；低于 `0.2` 的环境需升级，不支持 `0.1.x`、`0.5.x` 或更高版本。DSH `0.1.x` 用户应先升级宿主再升级插件；如暂不升级 DSH，可暂留插件 `0.5.0`，但该组合不纳入本次维护。版本门槛与能力检测是不同层面的约束：符合版本范围不代表可跳过必需服务、插槽和模块契约检查。

以下是 2026-12-30 从 [npm 官方元数据](https://registry.npmjs.org/%40deepseek-ai%2Fdsh)及[上游官方标签](https://github.com/deepseek-ai/deepseek-harness/tags)核实的发布基线，共 35 个预发布版（19 个 RC、16 个 alpha），没有不带预发布后缀的 `0.2.0` / `0.2.1` / `0.2.2` 正式版，也没有已发布的 `0.2.2-alpha.1`。

| 已发布版本组 | Node.js 要求 | 验收关注点 |
| --- | --- | --- |
| `0.2.0-rc.1`、`0.2.0-rc.2` | `^22.19.0 || >=24.0.0` | 最早支持边界、基础 Host / Client 契约 |
| `0.2.1-alpha.1` 至 `0.2.1-alpha.5` | `^22.19.0 || >=24.0.0` | 草稿持久化、会话创建、插件版本声明变化 |
| `0.2.1-rc.1` 至 `0.2.1-rc.5` | `^22.19.0 || >=24.0.0` | 空白会话复用与原生新会话切换 |
| `0.2.2-alpha.2`、`0.2.2-alpha.3`，`0.2.2-rc.1` 至 `0.2.2-rc.5` | `>=24.9.0` | Node.js 门槛变化、Loader / 插槽契约 |
| `0.2.3-alpha.1` | `>=24.9.0` | alpha 分支独立回归 |
| `0.2.3-alpha.2` 至 `0.2.3-alpha.4` | `^24.22.3 || >=26.13.1` | 更高运行时要求、工作区切换与草稿迁移 |
| `0.3.0-alpha.1`、`0.3.0-rc.1` 至 `0.3.0-rc.5` | `^24.22.3 || >=26.13.1` | settings.section 插槽迁移、官方版本 API |
| `0.4.0-alpha.1` 至 `0.4.0-alpha.3`、`0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.1-alpha.1` | `^24.22.3 || >=26.13.1` | 工作区环境模型变化 |

`0.2.2-alpha.2` 与 `0.2.3-alpha.1` 因上游自身缺陷无法通过真实宿主检查，列在 `KNOWN_BROKEN_RELEASES` 中；原因见 `scripts/check-dsh-compatibility.mjs`。

CI 只测每个小版本（如 `0.2.2`、`0.4.0`）中最新的一个可用版本，`tests/compatibility` 会检查矩阵是否符合这条规则。DSH 发布新版本后，更新 `RELEASE_MATRIX` 和 `ci.yml`；怀疑某个旧版本有问题时，用下文的命令单独验证。

Node.js 要求逐个核实各官方标签的根 `package.json`；`0.2.0` / `0.2.1` 的 npm CLI 元数据未声明 `engines.node`，不能据此推断没有运行时要求。可对照[最早版本源码](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.0-rc.1/package.json)、[当前 latest 源码](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/package.json)与[当前 alpha 源码](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/package.json)。本次核实时 npm `latest` / `next` 为 `0.2.2-rc.5`，`alpha` 为 `0.2.3-alpha.3`；以后维护时重新查询，不能把移动标签当作固定验收版本。

已验证版本基线（2026-11-29）：`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.2-rc.5` 已使用当时的同一 CloudQ 构建产物在真实 DSH 中启动，并获得用户人工体验通过的反馈；其余 18 版仍待实机验证。

本次兼容修正的最终回归记录为 151 个 JS 测试、5 个 Python 测试通过。最终候选安装包在 DSH `0.2.2-rc.5` 中通过真实 Web 认证、本机兼容 / 凭证接口、Skill 注册及停用 / 恢复生命周期验证，并获得用户最新版功能验收通过的反馈。自动验证未对真实收费腾讯云 API 进行业务验收，不能将本机接口和生命周期通过扩大为云端计费 / 功能验收；也不能将 latest 的最终包检查扩大为其余版本均已用最终包重验。

2026-12-30 使用 Node.js `24.22.3` 对除上述两个缺陷版本外的全部 33 个已发布版本运行真实宿主检查，均通过；该检查不含浏览器界面。更新提示条另在 `0.4.0-rc.2` 的浏览器界面中验证，一键更新在 `0.3.0-rc.5` 中从 npm 完整执行过一次。

这些记录不代表每个功能均在每版完成系统性 E2E，也不替代随后修改版本号、代码或安装包后的完整门禁与发布冒烟。

发布前的版本维护要求：

- 对已发布 `0.2.x` / `0.3.x` / `0.4.x` 版本维护静态 / 契约矩阵，并记录精确 DSH 版本、Node.js 版本、验证方式与结果。优先覆盖最早 `0.2.0-rc.1`、`0.2.1` 契约变化段、当前 latest 和当前 alpha；新发布的版本需要补入矩阵。
- Host 回归关注版本识别、Skill 注册、`/api/dsh-cloudq/*` 路由与销毁清理。当前插件不注册 Host 设置命名空间，`Config` 为空，AK/SK 经自定义 Web 设置页和本机凭证接口持久化。上游 `0.2.x` 的展示策略 API 为 `settings.configure`，但本插件不以调用该 API 为前提；不能沿用旧 `settings.register`，也不能以静态 API 存在性代替生命周期验证。
- Client 回归关注 lazy-CJS 单次注册、`dsh.client` 的 `inject` / `external` 声明、标准 Session props 与原生输入动作。`inputActions.setDraft` 是已核实的基础动作；新版本增加的草稿初始化 / 持久化能力须按能力使用，不能无条件要求最早版本具有新方法。
- 手动或浏览器冒烟覆盖 CloudQ 入口、首页灵感填稿、发送 `/cloudq`、设置、套餐用量、制品、架构画布，以及切换原生新会话时不残留 CloudQ 模式、不误覆盖其他会话草稿。单独覆盖 `0.1.x`、`0.5.x` 及无法识别版本的拒绝 / 诊断行为。
- “维护目标”“静态契约核对通过”“fixture 测试通过”“真实 DSH 启动 / 浏览器验证通过”必须分开记录。运行时不满足所选 DSH 的 Node.js 要求时，只能记录为该环境下尚未完成真实验证，不能宣称所有版本已测通过，也不能把环境限制当作插件功能失败。
- 发布验收需确保 `package.json` 与 lockfile 一致，完整门禁通过，并使用构建后的安装包进行真实验证；仅专项测试或源码契约核对通过不等于兼容验收完成。

每个真实验证环境使用已安装且固定版本的 DSH CLI，先确认 Node.js 满足该版本要求，再执行：

```bash
npm view @deepseek-ai/dsh dist-tags versions --registry=https://registry.npmjs.org/
node --version
dsh --version
DSH_HOME=/tmp/dsh-cloudq-verify dsh plugin --profile web add /绝对路径/cloudq-for-dsh/dsh-cloudq-<版本>.tgz
DSH_HOME=/tmp/dsh-cloudq-verify dsh --profile web
```

为每个 DSH 版本使用独立 `DSH_HOME`，打开实际启动输出的 Web 地址，按上面的冒烟清单验证；安装包来自完整门禁后的构建，不复用旧 `lib/` 产物。以上是验证步骤，不是已执行或已通过的声明。

## 发布新版本（npm）

代码合入 `main` 后由 `.github/workflows/release.yml` 自动发布，不需要手工改版本号、写 `CHANGELOG.md` 或执行 `npm publish`。

1. **写更新说明**：改动会影响用户时，在 `.changes/` 新增一个 `.json` 文件，格式见 [`.changes/README.md`](.changes/README.md)。缺少说明时 PR 检查不通过；只改文档、测试或 CI 时不需要，也不会发版。
2. **提 PR 并合入 `main`**：流水线运行完整门禁和 DSH 兼容矩阵，构建安装包，然后提交 `Release x.y.z`、发布 npm、打标签 `vx.y.z`。
3. **看通知**：成功和失败都会推送到企业微信群。失败时还会在仓库建一个 Issue，恢复后自动关闭。

**失败后重试**：在 Actions 页面对 Release 流水线点 **Run workflow**，分支选 `main`。流水线会先检查已经完成的步骤，只补做剩下的部分，不会重复升版本。如果失败后又合入了新的更新说明，会直接发布下一个版本号，跳过未发布的那个；用户在更新提示里仍能看到两版内容。

**只测试通知**：点 **Run workflow** 时勾选 `test_notification`。

构建和测试在没有发布权限的任务里运行；有发布权限的任务只上传已构建好的安装包，不安装依赖。修改流水线时须保持这个边界。

一次性配置：

| 位置 | 配置 |
| --- | --- |
| GitHub Secret | `WECOM_WEBHOOK_URL`：企业微信群机器人地址。不要写进代码，密钥扫描会拦截 |
| GitHub Environment | 新建 `npm-release`，部署分支只允许 `main`，防止其他分支发布 npm |
| GitHub Actions 权限 | 允许工作流写入仓库内容；如果 `main` 有分支保护，需允许 `github-actions[bot]` 推送 |
| npm Trusted Publisher | 仓库 `TencentCloud/cloudq-for-dsh`，工作流 `release.yml`，Environment `npm-release`，允许 `npm publish` |

工作流文件名或 Environment 改名后，必须同步修改 npm 配置，否则发布会失败。

## 自动同步 CloudQ skill

`.github/workflows/sync-skill.yml` 每小时检查 [ClawHub](https://clawhub.ai/1ncludesteven/skills/cloudq) 和 [SkillHub](https://skillhub.cn/skills/tencent-adm/cloudq)，任意一个有新版本就开始同步；合入 `main` 时也会检查一次，还可以在 Actions 页面手动运行。

1. 下载新版本和当前内置版本的原始文件，把两者的差异合并到 `skills/cloudq`，保留 DSH 适配。只改了版本号、内容没变时不发版。
2. 在没有写权限的任务里运行完整 CI。
3. 全部通过后合入 `main` 并启动发布流水线。

以下情况不会自动合入，会建 Issue、提 PR 并推送企业微信，同一版本只提醒一次。Issue 和 PR 是公开的，只写版本和改动链接，具体原因只在企业微信消息和运行日志中。skill 新增云 API、权限声明、访问域名等能力时不再拦截，自动同步后在企业微信消息中注明：

- 与 DSH 适配冲突，或测试不通过
- 新增云 API、权限声明、访问域名、网络或进程调用、命令行操作，或出现未识别的文件。识别规则宁可多问，不会漏掉常见写法
- SkillHub 没有显示安全；ClawHub 判定为恶意；任一商店超过 24 小时没有扫描结果
- 商店发布者变了、不再提供这个 skill，或两个商店的同一版本内容不同

ClawHub 标为“可疑”时不拦截，只在提醒中注明。PR 确认后合入 `main` 即自动发布。处理完想让流水线重新尝试同一版本时，手动运行并勾选 `retry`。

`prepare` 和 `finish` 任务有写权限，不能在其中运行下载的 skill 代码。公开仓库连续 60 天没有活动时 GitHub 会停用定时任务，需要在 Actions 页面重新启用。

## 更新社区收录（awesome-dsh-plugin）

插件已收录于 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)，条目为 `data/plugins/TencentCloud__cloudq-for-dsh.yml`。

- **更新描述/分类**：Fork 社区仓库，只改这一个 yml 文件后提 PR（README 由脚本生成，禁止手改；描述含 `": "` 必须加引号）。
- **换截图**：只需把新图推到自己仓库并更新 `screenshots.json`，社区侧无需 PR，下一次构建自动生效。
- **npm 关联**：自动从 registry 采集，前提是 `package.json` 的 `repository` 字段始终指向 `TencentCloud/cloudq-for-dsh`。
- 规则细节见社区 `contributing.md`（仓库年龄/提交数门槛、PR 最多 3 条、评审标准等）。

## 常见问题

**装完插件页面没有变化？**
bundle 只在启动时加载。安装/更新/卸载后重启 `dsh --profile web`。

**启动报 `EADDRINUSE 127.0.0.1:3080`？**
有旧实例占用端口：`lsof -nP -iTCP:3080 -sTCP:LISTEN` 找到 PID 后结束它。

**刚发布的新版本装不上、装到旧版？**
pnpm 的 `minimumReleaseAge` 会暂时排除刚发布的版本。显式指定版本（`dsh-cloudq@x.y.z`）即可安装；或等版本度过时间窗。

**CI 里 `npm pack --json` 解析失败？**
生命周期脚本会往 stdout 写日志，CI 用 `tar -tzf` 检查包内容而不是解析 JSON（见 `.github/workflows/ci.yml`）。
