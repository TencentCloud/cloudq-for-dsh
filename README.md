# dsh-cloudq

[![npm version](https://img.shields.io/npm/v/dsh-cloudq)](https://www.npmjs.com/package/dsh-cloudq)
[![npm downloads](https://img.shields.io/npm/dt/dsh-cloudq)](https://www.npmjs.com/package/dsh-cloudq)
[![node](https://img.shields.io/node/v/dsh-cloudq)](https://www.npmjs.com/package/dsh-cloudq)
[![license](https://img.shields.io/github/license/TencentCloud/cloudq-for-dsh)](LICENSE)

English | [简体中文](https://github.com/TencentCloud/cloudq-for-dsh/blob/main/README-zh.md)

CloudQ integration for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It adds a CloudQ mode to the Web profile, bundles the `cloudq` skill, and provides CloudQ usage and architecture views, local credential setup, and plugin management.

## Features

- **CloudQ conversations**: ask cloud operations questions through the bundled skill using the native DSH composer.
- **Welcome suggestions**: browse categorized prompts and fill your draft with a click; configure credentials from the welcome page or plugin settings.
- **Plans and usage**: view subscription quotas, active credit packs and paginated usage details, with links to official purchase pages.
- **Artifacts**: browse and download conversation artifacts; the list refreshes silently after CloudQ replies complete.
- **Read-only architecture viewer**: explore saved diagrams in-page with 2D/3D, zoom, fit and fullscreen controls, or open them in Cloud Advisor.
- **Integrated workspace**: light/dark themes, a collapsible side panel, plugin management and update notifications.

For version history, see the [changelog](https://github.com/TencentCloud/cloudq-for-dsh/blob/main/CHANGELOG.md).

## Demo

![dsh-cloudq demo](https://raw.githubusercontent.com/TencentCloud/cloudq-for-dsh/main/assets/demo.gif)

Explore categorized suggestions, plans and usage, artifacts, and the read-only architecture viewer.

## Requirements

- Node.js `>=22.19.0` for the plugin, plus the runtime requirements of the selected DSH release. DSH `0.2.0` / `0.2.1` prereleases declare `^22.19.0 || >=24.0.0`; `0.2.2` prereleases and `0.2.3-alpha.1` require `>=24.9.0`; `0.2.3-alpha.2` and later, `0.3.x`, and `0.4.x` require `^24.22.3 || >=26.13.1`.
- **From plugin `0.7.0`, supported DSH versions are `0.2.x`, `0.3.x`, and `0.4.x`, including RC and alpha releases.** Versions below `0.2` require an upgrade; `0.1.x` and `0.5.x` or later are not supported.
- `pnpm` available to the `dsh plugin` command
- macOS, Linux, or Windows
- The conversation mode requires Python 3 available as `python3`. Credential setup, welcome suggestions, plans and usage, artifacts, and the architecture viewer do not require Python.
- The architecture viewer requires WebGPU or WebGL2. The bundled Tessera runtime prefers WebGPU and falls back to WebGL2; if neither is available, use the Cloud Advisor link.

**Verified versions (baseline recorded on 2026-11-29):** `0.2.0-rc.1`, `0.2.0-rc.2`, `0.2.1-alpha.1`, and `0.2.2-rc.5` were started under real DSH and received positive user acceptance feedback on the build tested. The other 18 releases in the recorded 22-release inventory still require runtime verification.

For this compatibility update, the final regression run passed **151 JS tests and 5 Python tests**. The final candidate package passed real Web authentication, local API checks, Skill registration, and disable/restore lifecycle checks on DSH `0.2.2-rc.5`; users also confirmed the latest feature acceptance. These checks do not constitute automated acceptance of real paid Tencent Cloud APIs, nor runtime verification of all 22 DSH releases.

The support scope is not a claim that every prerelease has passed end-to-end testing, and prior results do not validate subsequent changes. Alpha and RC APIs and runtime requirements can change; see the [development guide](https://github.com/TencentCloud/cloudq-for-dsh/blob/main/DEVELOPMENT.md#dsh-版本兼容维护) for the dated release baseline and verification policy.

## Install

```sh
dsh plugin --profile web add dsh-cloudq
```

Restart the Web profile after installation:

```sh
dsh --profile web
```

Open the URL printed by DSH. The conversation input area and sidebar will expose the CloudQ entry. You can also invoke the bundled skill explicitly with `/cloudq`.

## Upgrade and remove

**Upgrading to plugin `0.7.0`:** plugin `0.7.0` supports DSH `0.2.x`, `0.3.x`, and `0.4.x`. On DSH `0.4.x`, plugin `0.6.0` and earlier are skipped by the host, so update the plugin with the command below. If you use DSH `0.1.x`, first upgrade DSH to a supported release and satisfy its Node.js requirements, then update the plugin. If you cannot upgrade DSH yet, stay on plugin `0.5.0`; that older combination is outside this maintenance scope.

```sh
dsh plugin --profile web update dsh-cloudq
dsh plugin --profile web remove dsh-cloudq
```

Restart the Web profile after changing the installed package set.

## Usage

1. Open **Settings** and find the **CloudQ** section, then expand the credential card.
2. Enter your Tencent Cloud `SecretId` and `SecretKey` (available from the [CAM console](https://console.cloud.tencent.com/cam/capi)).
3. Click **测试连接** to validate the pair, then **保存配置**. The card shows **AKSK有效** once the credential is active.
4. Open a CloudQ conversation from the sidebar, or explicitly invoke `/cloudq`. On the welcome page, unconfigured users can also click **配置 AK/SK** and complete setup in the quick dialog.
5. Choose a suggestion category and click a card to fill the draft; review it and send with the native DSH composer.
6. Use the handle at the right edge to open **Usage / Artifacts / Architecture**. Usage shows plans and credits; architecture cards open an in-page read-only viewer with 2D/3D, fit, zoom and fullscreen controls. **在云顾问查看** opens the corresponding console page.

## How it works

```mermaid
flowchart LR
  U["User"] --> W["DSH Web Profile"]
  W --> P["dsh-cloudq plugin"]
  P --> CL["client end<br/>sidebar / panels / settings"]
  P --> HOST["host end (Node)<br/>credentials / usage / artifacts / architecture / self-update"]
  CL -- "/api/dsh-cloudq/*" --> HOST
  HOST -- "TC3-HMAC-SHA256 signing<br/>in-process, no external runtime" --> TC["Tencent Cloud Advisor API"]
  P --> SK["bundled cloudq skill"]
  SK -- "CloudQ conversation mode<br/>agent executes" --> PY["Python helpers"]
  PY --> TC
  style HOST fill:#ddf4ff
  style SK fill:#dafbe1
  style TC fill:#fff1e5
```

## Credentials

The settings card accepts a Tencent Cloud `SecretId`/`SecretKey` pair.

- Credentials are stored in plaintext at `~/.tencent-cloudq/credential.json`, not in an encrypted vault. Unix uses directory mode 700 and file mode 600; Windows access control depends on the user directory ACL. Protect the local OS account.
- Panel APIs sign and call Tencent Cloud in-process (native Node implementation); secrets never pass through any subprocess or appear in process lists.
- Browser APIs return only credential state and masked identifiers; local credential paths and secret values are not returned.
- Use the logout action to remove the stored credential.

Follow least-privilege: grant only the permissions required for the CloudQ operations you intend to run. The bundled skill can invoke read and write cloud-management operations; review each action before approving it.

## Security model

- Host APIs accept only loopback, same-origin requests.
- JSON request bodies are limited to 64 KiB.
- Unexpected internal errors are not returned to the browser.
- Remote values are inserted with DOM text nodes rather than HTML injection.
- Download links require HTTPS.
- No credentials, tokens, or local environment files are included in the npm package.

Report security issues through [GitHub Issues](https://github.com/TencentCloud/cloudq-for-dsh/issues) without including live credentials.

## FAQ

**Can't install or update to the latest version?**

Check the version status on npm first: **Validating** means automated review is pending and the version is not publicly available yet. Pinning a version cannot bypass this review.

For a published version, pnpm 11's default 24-hour release-age policy may delay installation. Wait for the cooldown, or explicitly select a reviewed version with `dsh-cloudq@<version>`, subject to your local security policy.

**Does it work on Windows? Do I need Python?**

Yes. The settings, usage, inspiration, artifact, and architecture panels are a native Node implementation and need **no Python** on any of macOS / Linux / Windows. Only **CloudQ conversation mode** is driven by the bundled skill and requires `python3`.

**Where is my AK/SK stored? Is it safe?**

At `~/.tencent-cloudq/credential.json`. See [Credentials](#credentials) for storage and permission details. The **退出登录** action removes the local credential.

**Why does 测试连接 fail?**

Check that the local DSH service is running and can reach Tencent Cloud, then check the returned error for key validity, permissions and CloudQ activation. Connection testing does not require Python.

## Development

Use Node.js `24.22.3` for the current source development/build environment, matching CI. The plugin's minimum runtime version is not the source dependency tree's requirement. See the [development guide](https://github.com/TencentCloud/cloudq-for-dsh/blob/main/DEVELOPMENT.md) for the `checkJs: false` type-checking boundary and runtime verification steps.

```sh
pnpm install
pnpm run lint
pnpm run typecheck
pnpm run test:all
pnpm run build
pnpm run check:client
npm pack --dry-run --registry=https://registry.npmjs.org/
```

The npm package ships prebuilt Host and Web client artifacts, the bundle patch, the runtime logo, and the bundled skill. Registry installation runs no build scripts.

## Repository layout

```text
src/                         Host and Web client source
skills/cloudq/               Bundled CloudQ skill and Python helpers
assets/cloudq.png            Runtime logo served by the Host
scripts/                     Build and release checks
tests/                       Unit, integration, and package-contract tests
cordis.patch.yml             DSH bundle layer
```

## Release

Source is reviewed and versioned in [TencentCloud/cloudq-for-dsh](https://github.com/TencentCloud/cloudq-for-dsh). An npm version is published to the official registry only after the repository checks and the package-install smoke test pass.

## More documentation

- Changelog: [`CHANGELOG.md`](https://github.com/TencentCloud/cloudq-for-dsh/blob/main/CHANGELOG.md)
- Development & maintenance guide: [`DEVELOPMENT.md`](https://github.com/TencentCloud/cloudq-for-dsh/blob/main/DEVELOPMENT.md)

## License

The plugin is licensed under MIT. See [`LICENSE`](LICENSE). The bundled Tessera runtime and its third-party dependencies have separate notices and license texts in [`assets/tessera/NOTICE`](assets/tessera/NOTICE).
