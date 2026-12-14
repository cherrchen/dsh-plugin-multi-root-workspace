# 发版流程（Release Workflow）

本文档描述从版本号变更到 npm 发布与 GitHub Release 的完整流程。构建、测试与冒烟的细节见 [plugin-development-workflow.md](./plugin-development-workflow.md)，本文不重复。

## 发版模型

**手动打 tag 触发**：准备（同步发布状态文档 + 写 CHANGELOG）→ 版本号由 `scripts/bump-version.mjs` 写入 `package.json` → 打上 `v<version>` 标签并推送 → GitHub Actions 完成其余一切：

```text
# ① 准备：改文档与 CHANGELOG，提交
pnpm release patch --tag   # ② 改版本号 → commit → tag v<version>
git push origin main --follow-tags
        ↓ 触发 .github/workflows/release.yml
verify（查证同一提交的 main CI） → publish（npm publish + GitHub Release）
```

## 发版前的准备

发版由 tag 触发，所以一切准备都发生在打 tag **之前**，并且必须包含在 tag 指向的提交中：

1. **同步发布状态文档**。发布状态的唯一真源是[路线图 §进度总账](../plans/active/2026-09-12-multi-root-workspace.md#进度总账)，先把那里从"未发版"改成"随 `vX.Y.Z` 发版"；README 的支持版本说明、tarball 与 tag 示例，以及 `docs/` 下各 README 的版本句，随之对齐。发版后**不要**再回头补这些句子，否则 tag 指向的树与它自己的文档不一致。
2. **写 CHANGELOG 条目**。在 [`CHANGELOG.md`](../../CHANGELOG.md)（英文对应 [`CHANGELOG.en.md`](../../CHANGELOG.en.md)）中新增 `## [X.Y.Z] - YYYY-MM-DD`，按 Added / Changed / Fixed 归类**使用者可见**的变更，不兼容变更单独成段写在最前；版本行之后直接进入变更小节，不写版本说明段落（`## [X.Y.Z] - YYYY-MM-DD` 的下一行就是 `### Added` / `### Changed` / `### Fixed`，不兼容变更为单独小节）；末尾的比较链接要指向新 tag。中英两份必须同批更新——它们是同一份逻辑文档，中文为准。
3. **本地跑一遍与 CI 相同的完整门禁**（见文末「验证」），全绿之后才进入 bump。

CHANGELOG 与 GitHub Release 正文的分工是刻意的，不要用其中一个替代另一个：CHANGELOG 是人工整理、跨版本累积的对外变更记录，随仓库与 npm 包一起发布；Release 正文由 `scripts/release-notes.mjs` 从 commit 历史生成，是同一版本的原始清单。

## 一次性配置

- **scope 已存在**：`@dsh-electron` 组织必须已在 npm 上注册且你有发布权限。
- **Trusted publishing（OIDC，当前形态）**：包在 npm 上存在后，已在其 Publish settings → Trusted publisher 中登记本仓库与 `release.yml`。此后发布凭 GitHub Actions 的 OIDC 身份完成（`id-token: write` 权限），仓库不保存任何 npm 凭证，也无需配置 Secret。若在 npm 侧登记了 environment 名，还需给 publish job 声明同名 `environment:`。
- （历史）v0.1.0 是通过带 2FA-bypass 的 Granular Access Token（Secret `NPM_TOKEN`）发布的；npm 正逐步淘汰 2FA-bypass token，首个版本发出后即切换为 trusted publishing 并删除了该 Secret。

## 版本号变更：`scripts/bump-version.mjs`

通过 `pnpm release` 调用（等价于 `node scripts/bump-version.mjs`）：

```sh
pnpm release patch                 # 0.1.1 -> 0.1.2
pnpm release minor                 # 0.1.1 -> 0.2.0
pnpm release major                 # 1.0.0
pnpm release 1.2.3                 # 直接指定版本
pnpm release prerelease --pre rc   # 0.2.0 -> 0.2.0-rc.1（再跑一次 rc.2、rc.3…）
```

行为：

- 默认只改写 `package.json` 的 `version`（保持文件其余部分逐字节不变），打印 `旧版本 -> 新版本`；
- `--tag`：改完后把 `package.json` 单独提交（`chore(release): v<version>`）并打 annotated tag `v<version>`。工作区若有**除 `package.json` 之外**的改动或该 tag 已存在，脚本拒绝执行——发版提交不允许夹带无关变更。

## 预发布（prerelease）

`package.json` 的 `version` 带预发布后缀时（例如 `0.1.24-beta.1`），发布链路自动切换到预发布模式；稳定版本的行为不变。判定与取值集中在 `scripts/release-channel.mjs`，由 `release.yml` 在 publish 前调用：

- **npm dist-tag**：稳定版发布到 `latest`；预发布用它的标识符（`0.1.24-beta.1` → `beta`，`0.2.0-rc.2` → `rc`；标识符不能作为 npm tag 时回退 `next`）。因此预发布**不会占用 `latest`**，裸包名安装仍然得到稳定版；安装预发布需显式指定标签或精确版本：`dsh plugin --profile web add <包>@beta`。
- **GitHub Release**：预发布用 `gh release create --prerelease --latest=false` 创建，不成为仓库的 latest release；稳定版仍然正常创建。
- **tag**：仍然是 `v<version>`（例如 `v0.1.24-beta.1`），`release.yml` 继续校验 tag 与 `package.json` 一致。

本地确认一次推导结果：

```sh
node scripts/release-channel.mjs   # 例如 tag=beta、prerelease=true
```

## Release Note：`scripts/release-notes.mjs`

```sh
node scripts/release-notes.mjs v0.1.1   # 本地预览，输出 markdown
```

读取 `git log <上一tag>..<当前tag>`，按 conventional commits 分类（Features / Bug Fixes / Improvements / Documentation / Other Changes），每条附 commit 链接；首个版本无上一 tag 时输出全部历史。发版 tag 必须在本地存在（`--tag` 打出的 tag 天然满足）。workflow 内的 GitHub Release 正文即由该脚本生成。

## Tag 规范与版本一致性

- tag 形如 `v0.1.1`，必须等于 `v` + `package.json` 的 `version`。`release.yml` 在 publish 前强制校验，不一致直接失败——tag 与包内容永不错位。
- 可用 `git push origin main --follow-tags` 同时推送，也可先推 main 等 CI 成功，再单独推 annotated tag。

## `release.yml` 流程

1. **verify** 使用 `contents: read` 与 `actions: read`。解析 annotated tag 得到 commit SHA（`actions/checkout` 检出 tag 时会把该 ref 重指到被检出的提交，所以先从 origin 取回 annotated tag 对象再剥离），通过本仓库的 Actions API 查找由 main 分支 push 触发、`head_sha` 精确匹配的 `ci.yml`。同推 main 和 tag 时，最多等 90 分钟，涵盖 CI 尚未登记和运行中的情况。匹配后在日志及摘要记录 run ID、attempt 和链接。仅当该次尝试的 CI 运行与唯一的最终 `gate` job 都已完成且结论为 `success` 时放行。失败、取消、跳过、缺少 gate、API 查证错误或超时都会阻断发布。若 main CI 需要重跑，先确认它的新尝试和该次 gate 均成功，再重跑 Release 的 verify。PR、手动运行、其他分支或 workflow 的结果不作为发布凭据。
2. **publish**（`needs: verify`，ubuntu-latest）：
   - 检出 verify 查证的 commit，校验 tag 与 `package.json` 版本一致；
   - `pnpm install --frozen-lockfile && pnpm build`（`lib/` 不进 git，tarball 必须现构建；client 制品须在 pack 前就绪）；
   - `pnpm licenses:check` 校验 `THIRD_PARTY_LICENSE` 与 `package.json`、构建产物和 vendored 清单一致；
   - `node scripts/check-pack.mjs` 校验 tarball：必备文件（含 `THIRD_PARTY_LICENSE` 与 `lib/windows-runner.js`——缺后者 Windows 受限多根就不存在）、每个 `exports` 目标、`cordis.patch.yml` 引用的每个模块、传递依赖的共享 chunk 全部在内（见 [client-bundle-not-in-boot-graph](../troubleshooting/client-bundle-not-in-boot-graph.md)）；
   - `scripts/release-channel.mjs` 从 `package.json` 的版本推导 npm 发布标签与是否预发布，写成 `publish` step 的输出；
   - `pnpm publish --no-git-checks --provenance --tag <推导出的标签>` 发布（`--no-git-checks` 是因为 Actions 中处于 detached HEAD）；认证走 npm trusted publishing（OIDC），`package.json` 的 `repository` 字段与 job 的 `id-token: write` 权限是它的前提；预发布因此不会覆盖 `latest`；
   - 用 `gh release create` 创建 GitHub Release：正文来自 release-notes 脚本，tarball 作为 Release 资产；预发布额外传 `--prerelease --latest=false`，不会成为 latest release。

`pnpm publish` 的公共访问由 `package.json` 的 `publishConfig.access: "public"` 保证（scoped 包必需）。认证完全依赖 trusted publishing：npm 侧登记的仓库 + workflow 与本次运行必须一致，否则 OIDC 换取发布凭证会被 registry 拒绝（404/403）。

## 首次发版（`v0.1.0`，已完成）

首个版本直接用当时的 `0.1.0` 打出，无需 bump：

```sh
git tag -a v0.1.0 -m v0.1.0
git push origin v0.1.0
```

`v0.1.1` 起走常规流程：

```sh
# ① 先完成「发版前的准备」并提交
pnpm release <patch|minor|major> --tag
git push origin main --follow-tags
```

## 验证

- 预发布前确认 `node scripts/release-channel.mjs` 推导出预期的标签（例如 `tag=beta`、`prerelease=true`），且 `latest` 仍指向预期的稳定版本。
- 发版前本地跑通与 CI 相同的完整门禁：`pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm smoke`（受本机内核方言影响时见开发流程文档的故障排查），外加 `pnpm compat:check`、`pnpm docs:check` 与 `pnpm licenses:check`。
- 打 tag 前确认：`package.json` 的 `version`、CHANGELOG 的新条目（中英两份）与即将打出的 tag 三者指的是同一个版本。
- 发版完成后到 [npmjs 包页面](https://www.npmjs.com/package/@dsh-electron/dsh-plugin-multi-root-workspace) 与 GitHub Releases 页面确认版本、附件与 Release Note。
