---
schema: 1
id: note-dsh-compat-operating-rules
type: note
status: current
lang: zh
date: 2026-12-08
---

# DSH 兼容性操作规则（Agent）

[中文](./dsh-compat-operating-rules.md) ｜ [English](./dsh-compat-operating-rules.en.md)

## 适用场景

在修改 `src/compat/`、`SUPPORTED_DSH_RELEASES`、`peerDependencies`、升级车道，或编写会挂载 `multiRootCompat` 门控行的测试之前阅读。当前支持矩阵与逐版本差异以[兼容矩阵](../../docs/reference/compatibility-matrix.md)和[迁移审查](../../docs/reference/dsh-0.2.3-migration.md)为准；旧的 `.agent/note/dsh-compat-contract.md` 是历史测量证据，不再是常规阅读入口。

## 非显然事实

### 1. 支持矩阵只有一个真源

`src/compat/dsh-version.ts` 的 `SUPPORTED_DSH_RELEASES` 是精确版本数组，不是 semver 范围。以下四处必须同时一致，否则 `pnpm compat:check` 失败：

```text
src/compat/dsh-version.ts   SUPPORTED_DSH_RELEASES
package.json                peerDependencies（逐项并集）
package.json                devDependencies（开发 pin）
node_modules                实际解析版本
```

`scripts/check-dsh-compat.mjs` **文本读取**这个数组，不 import。不要把它改成拼接或计算表达式，否则在干净 checkout（还没有 `lib/`）上静态检查会失败。`SUPPORTED_SSH_RELEASES` 必须是普通 allowlist 的非空后缀。

### 2. 共享单例只能是 peer

`cordis`、`schemastery`、`node-addon-system`、`koffi` 等宿主单例不得进入 `dependencies`；插件私带一份会产生第二份实例（`profile-core-mixed` / `profile-core-copy`）。`koffi` 是 optional peer，运行时统一走 `src/compat/koffi.ts` 的 `loadHostKoffi()` / `loadHostKoffiSync()`，按 `DSH_KOFFI_PATH` → `dsh-fs-local` 锚点 → 宿主入口 → Desktop `app.asar` 解析；没有包内回退。

### 3. 门控行与测试

`multi-root-providers`、`multi-root-registry`、`multi-root-instructions`、`multi-root-lsp`、`multi-root-workspace-files`、`multi-root-process-fence` 都 inject `multiRootCompat`。测试挂载它们之前先 `await mountCompat(ctx)`，否则注入服务缺失，行根本不会启动。

`multi-root-fs` 与 `multi-root-sandbox` **刻意不注入门禁**：门禁失败时它们退化为上游 provider。上游 `fs-sandbox` / `sandbox` 已被 patch 禁用，如果把这两个 provider 也门控掉，`ctx.fs` / `ctx.sandbox` 消失会连锁拖垮 `ctx.shell` 与 `permissionPresets`，把 profile 弄死。正确形状是“插件功能缺席、profile 完好”。

### 4. `confine` 的同步/异步形状

不同上游版本的 `ctx.sandbox.confine()` 可能同步返回，也可能返回 Promise。业务代码不要手写签名或统一包成 Promise；统一走 `src/compat/sandbox-confine.ts` 的 `widenConfined()`，它保持上游形状。测试用 `tests/support/confine.ts` 的 `confined()`，smoke 一律 `await ctx.sandbox.confine(...)`。直接读 Promise 的 `.argv` 会得到 `undefined`，错误看起来完全不像版本问题。

### 5. 版本差异只在 `src/compat/`，用结构探测

业务代码不写版本判断。适配器按结构探测（是否 thenable、导出哪个名字、快照有没有 `current`），不比较版本字符串。当前适配面包括 `sandbox-confine`、`agent-instructions`、`client-session`、`llm-message`、`tool-result`、`client-icons`、`process-entrypoints`、`profile-boot` 与 `shell-exec`。新增差异先看[上游集成接缝](../../docs/reference/upstream-integration-seams.md)，再改适配器与测试。

可选 peer（`@deepseek-ai/dsh-agent-instructions`、`@deepseek-ai/dsh-llm` 等）只能按需加载。`src/index.ts` 是 carrier loader 行挂载的模块，它的加载期依赖集合必须等于必需包集合；静态值导入可选 peer 会让最小组合加载失败。

### 6. `DSH_MULTI_ROOT_COMPAT=warn` 只给升级车道

它只放宽 `unsupported`（版本一致但尚未加入 allowlist），`mixed` 与 `incomplete` 在 `enforce` 和 `warn` 下都拒绝。本地遇到门禁拒绝时先跑 `pnpm compat:check`，不要用 `warn` 绕过继续开发。`upgrade.yml` 设置它，主 CI 不设置。

### 7. 升级车道不扩大支持矩阵

`upgrade.yml` 只探测候选版本，不提交、不推送、不改 `SUPPORTED_DSH_RELEASES`。绿灯是证据，不是授权；提升版本是人工动作。候选探测用：

```sh
node scripts/upgrade-dsh.mjs <candidate>
pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0
DSH_MULTI_ROOT_COMPAT=warn pnpm verify:all
git checkout -- package.json pnpm-workspace.yaml pnpm-lock.yaml
pnpm install --frozen-lockfile
```

最后两步会整体回退三个文件，先提交或 stash 未提交修改。候选安装必须加 `--config.minimumReleaseAge=0`，否则 pnpm 会把大量 release-age 豁免写进 workspace。`compat:check` 不在升级车道运行，因为候选按设计还不在 allowlist 上。

### 8. journey smoke 的两套 wire 协议

`scripts/smoke-journey.mjs` 的脚本化模型端点按请求路径选择 chat-completions 或 Messages 协议。判断“这是不是 agent step”要看请求是否提供 tools，**不要**看请求体是否含 title 提示词；某些版本会把整个 session log 随每个请求发送，导致所有请求都被误判为 title。调试用 `DSH_SMOKE_KEEP=1 pnpm smoke:journey`，结束后读 `.dsh-smoke/journey-<pid>/model-requests.json`。

## 验证与来源

- 静态门禁：`pnpm compat:check`、`scripts/check-dsh-compat.mjs`、`tests/compat.spec.ts`、`tests/ssh-compat.spec.ts`、`tests/workflows.spec.ts`。
- 运行时门禁：`tests/compat.spec.ts` 的 `mountCompat` 断言；`tests/optional-peers.spec.ts` 的按需加载断言。
- 结构适配：`src/compat/` 下的适配器与对应测试；升级流程与 CI 车道见[构建测试流程](../../docs/development/build-test-release.md)与[验证门禁](../../docs/development/verification-gates.md)。
- 历史测量：`.agent/note/dsh-compat-contract.md` 记录了 0.1.5 → 0.2.3 的逐版本实测；需要考古时读它，不要把它当当前规则。
- 决策：ADR-0009。

## 相关文档

- [兼容矩阵](../../docs/reference/compatibility-matrix.md)
- [DSH 0.2.3 迁移审查](../../docs/reference/dsh-0.2.3-migration.md)
- [上游集成接缝](../../docs/reference/upstream-integration-seams.md)
- [验证门禁](../../docs/development/verification-gates.md)
- [构建、测试与发版门禁](../../docs/development/build-test-release.md)
