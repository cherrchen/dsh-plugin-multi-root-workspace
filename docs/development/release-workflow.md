# 发版流程（Release Workflow）

本文档描述从版本号变更到 npm 发布与 GitHub Release 的完整流程。构建、测试与冒烟的细节见 [plugin-development-workflow.md](./plugin-development-workflow.md)，本文不重复。

[English](./release-workflow.en.md)

## 发版模型

[Release Policy](../../scripts/release-policy.mjs) 的 `activeLines` 只启用时期 A。仅 main 的 `0.1.x` 正式版可更新 npm `latest` 和 GitHub 正式 Release。develop 禁发。版本号、环境变量、分支合并均不能切换时期。维护者须通过专门审查的代码变更批准转换。未知组合或匹配多条规则时拒绝发布。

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

## 版本号变更与单 tag 推送

在干净、同步的 main 上提交准备工作，核对中英文条目后执行。以下命令仅供实际发版使用。

```bash
pnpm release patch --tag
tag="v$(node -p "require('./package.json').version")"
GITHUB_REF="refs/tags/$tag" node scripts/release-channel.mjs
node scripts/release-notes.mjs "$tag"
git push --no-follow-tags origin main
git rev-parse HEAD
```

确认输出为 main、latest、prerelease=false。等待上述 SHA 的 main push CI 和最终 gate 全绿，再单独执行以下命令。提前推 tag 可能耗尽 90 分钟等待窗口。禁止批量推 tag。

```bash
git push --no-follow-tags origin "refs/tags/$tag"
```

也可指定更高的精确版本。省略 `--tag` 时只改 package.json，需自行提交并用 `git tag -a "$tag" -m "$tag"` 标记最终提交。若通过 PR 准备版本，须在合并后按实际 main SHA 创建 annotated tag。

## 发布门禁和版本历史

1. [release.yml](../../.github/workflows/release.yml) 响应 v* tag，恢复 annotated 对象，核对内部名称、直接目标、事件 SHA、HEAD 和 package.json。只读验证阶段从策略得到分支。[CI 验证器](../../scripts/verify-release-ci.mjs) 只接受该分支同 SHA 的 ci.yml push，要求运行成功、同一 run 和 attempt 的唯一 gate 成功，并复查运行。PR 或手动 CI 无效。
2. publish 检出已验证 SHA，复核策略并先生成 Release Notes。完整历史中按版本顺序取同线、低于当前版本、指向严格祖先提交且内部名称一致的 annotated tag。首次 v0.1.0 明确使用全部历史。缺少所需基线则停止。按 Conventional Commits 分类并附比较链接。
3. 冻结安装、构建、licenses:check、打包和 check-pack 通过后，用 OIDC 和 provenance 显式指定 npm 渠道。GitHub Release 校验 tag 并附上 tarball。核对 [npm](https://www.npmjs.com/package/@dsh-electron/dsh-plugin-multi-root-workspace) 的 latest 和 GitHub 正文、附件。限制发布 tag 的创建与移动权限，旧提交仍携带旧工作流。

## 预发布（prerelease）

- **时期 B / RE-2，未启用**。Stage 6 验收后另审临时 develop 规则，限定 0.2.x-beta.N、beta、GitHub prerelease 且 latest=false。定义首个版本、已批准祖先基线、patch 与 N 的排序及首次跨线 bump。接入 develop push CI 和同等 gate，核对两条线的工作流、tag 保护与 OIDC 身份，补测双线隔离及 latest 不变。main 继续时期 A。
- **时期 C / Stable Promotion，未启用**。Beta 正式验收后通过 PR 合入 main，另行批准替换 activeLines，仅 main 的 0.2.x 正式版更新 latest。将首版 first 的 baseline 固定为上一个已发布的 0.1.x 稳定 tag，确认其为祖先。按稳定版间完整差异汇总双语 CHANGELOG，核对所有 Beta 的用户可见变更，尤其是压缩合并时。保留历史条目和 tag。旧线维护另议。

## 验证

本机运行 `pnpm compat:check`、`pnpm docs:check`、`pnpm registry:probe --required`、`pnpm verify:all` 和 `pnpm test:panel-browser`。离线演练用 `pnpm exec vitest run tests/release-policy.spec.ts tests/workflows.spec.ts`，临时 Git 仓库演练和模拟 Actions API 不验证真实 OIDC 或远端发布。
