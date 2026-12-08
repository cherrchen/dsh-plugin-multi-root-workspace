---
schema: 1
id: dev-release-workflow
type: development
status: current
lang: zh
date: 2026-12-08
---

# 发版流程

## 用途与前提

本流程描述从版本号变更到 npm 发布与 GitHub Release 的完整步骤。构建、测试与冒烟的细节见[构建、测试与发版门禁](./build-test-release.md)，本文不重复。前提：仓库有 npm `@dsh-electron` 发布权限，`release.yml` 的 trusted publishing 已登记。

## 操作流程

**手动打 tag 触发**：准备（同步发布状态与 CHANGELOG）→ `scripts/bump-version.mjs` 写版本号 → 打 `v<version>` tag 并推送 → GitHub Actions 的 `release.yml` 完成 verify 与 publish。

```text
# ① 准备：改文档与 CHANGELOG，提交
pnpm release patch --tag   # ② 改版本号 → commit → tag v<version>
git push origin main --follow-tags
        ↓ 触发 .github/workflows/release.yml
verify（查证同一提交的 main CI） → publish（npm publish + GitHub Release）
```

### 发版前的准备

1. **同步发布状态**：把 `docs/roadmap/current.md` 的发布状态改成“随 `vX.Y.Z` 发版”，并同步 README 的支持版本说明、tarball/tag 示例与 `docs/` 下各 README 的版本句。发版后不要再回头补这些句子。
2. **写 CHANGELOG**：在 `CHANGELOG.md` 与 `CHANGELOG.en.md` 新增 `## [X.Y.Z] - YYYY-MM-DD`，按 Added / Changed / Fixed 归类使用者可见变更，不兼容变更单独成段写在最前；末尾比较链接指向新 tag。中英同批更新。
3. **本地完整门禁**：见文末“验证”，全绿后才 bump。

CHANGELOG 是人工整理、跨版本累积的对外记录；GitHub Release 正文由 `scripts/release-notes.mjs` 从 commit 历史生成，两者分工不同。

### 版本号变更

```sh
pnpm release patch                 # 0.1.1 -> 0.1.2
pnpm release minor                 # 0.1.1 -> 0.2.0
pnpm release major                 # 1.0.0
pnpm release 1.2.3                 # 直接指定版本
pnpm release prerelease --pre rc   # 0.2.0 -> 0.2.0-rc.1
```

默认只改写 `package.json` 的 `version`（其余字节不变），打印旧版本 → 新版本。`--tag` 改完后单独提交 `chore(release): v<version>` 并打 annotated tag；工作区若有除 `package.json` 外的改动或 tag 已存在，脚本拒绝执行。

### 预发布

`package.json` 的版本带预发布后缀时，发布链路自动切换预发布模式；判定与取值在 `scripts/release-channel.mjs`，由 `release.yml` 在 publish 前调用。

- npm dist-tag：稳定版 `latest`；预发布用标识符（`0.1.24-beta.1` → `beta`，`0.2.0-rc.2` → `rc`；不可用时回退 `next`），不占用 `latest`。
- GitHub Release：预发布用 `gh release create --prerelease --latest=false`，不成为 latest release。
- tag 仍是 `v<version>`，`release.yml` 校验 tag 与 `package.json` 一致。

本地确认：`node scripts/release-channel.mjs`。

### Release Note

`node scripts/release-notes.mjs v0.1.1` 读取上一 tag 到当前 tag 的 commit，按 conventional commits 分类并附链接；首个版本无上一 tag 时输出全部历史。workflow 的 Release 正文由该脚本生成。

### Tag 与版本一致性

tag 形如 `v0.1.1`，必须等于 `v` + `package.json` 的 `version`；`release.yml` 在 publish 前强制校验。可 `git push origin main --follow-tags`，也可先推 main 等 CI 成功再单独推 annotated tag。

### `release.yml` 流程

1. **verify**：`contents: read` + `actions: read`；解析 annotated tag 得到 commit SHA，通过 Actions API 查找 main push 触发且 `head_sha` 精确匹配的 `ci.yml`。最多等 90 分钟；只有该次运行与唯一最终 `gate` job 都成功才放行。失败、取消、跳过、缺 gate、API 错误或超时都阻断。
2. **publish**：检出 verify 的 commit，校验 tag 与版本；`pnpm install --frozen-lockfile && pnpm build`；`pnpm licenses:check`；`node scripts/check-pack.mjs`；`scripts/release-channel.mjs` 推导 npm 标签与预发布；`pnpm publish --no-git-checks --provenance --tag <标签>`（OIDC trusted publishing）；`gh release create` 创建 Release，正文来自 release-notes，tarball 作为资产，预发布带 `--prerelease --latest=false`。

`publishConfig.access: "public"` 保证 scoped 包公共访问；认证完全依赖 npm 侧登记的仓库与 workflow 和本次运行一致。

### 一次性配置与首次发版

- `@dsh-electron` 组织已注册且有发布权限；npm 的 Trusted publisher 已登记本仓库与 `release.yml`。仓库不保存 npm 凭证。
- 首个版本 `v0.1.0` 已直接用 `git tag -a v0.1.0` 发布；`v0.1.1` 起走常规流程。

## 检查与预期结果

- 发版前 `node scripts/release-channel.mjs` 推导出预期标签（如 `tag=beta`、`prerelease=true`），`latest` 仍指向预期稳定版。
- 本地门禁全绿：`pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm smoke`，外加 `pnpm compat:check`、`pnpm docs:check`、`pnpm licenses:check`。
- 打 tag 前确认 `package.json` 版本、CHANGELOG 中英条目与 tag 三者一致。
- 发版后在 npm 包页面与 GitHub Releases 确认版本、附件与 Release Note。

## 失败处理

- CI verify 找不到同 SHA 的成功 gate：不要绕过；先确认 main CI 的新尝试与 gate 成功，再重推 tag。
- tag 与 `package.json` 不一致：`release.yml` 在 publish 前失败；修正版本/tag 后重来，不发布错位产物。
- npm OIDC 403/404：核对 npm Trusted publisher 登记的仓库与 workflow 是否与本次运行一致。
- 预发布误占 `latest`：检查 `scripts/release-channel.mjs` 的推导与 `publish --tag`；预发布必须带非 `latest` 标签。
- `check-pack` 失败：按缺失成员修正打包/导出/patch 引用，不通过手工改 tarball 绕过。

## 相关文档

- [构建、测试与发版门禁](./build-test-release.md)：命令、冒烟、覆盖率与 CI。
- [详细开发工作流（历史/审计基线）](./plugin-development-workflow.md)：逐版本矩阵与平台细节。
- [当前路线图](../roadmap/current.md)：发布状态与里程碑。
- [CHANGELOG](../../CHANGELOG.md) / [CHANGELOG.en.md](../../CHANGELOG.en.md)：版本内容。
- [产品定义](../requirements/product-definition.md)：支持矩阵与能力分层。
