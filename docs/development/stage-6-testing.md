---
schema: 1
id: dev-stage-6-testing
type: development
status: current
lang: zh
date: 2026-12-14
---

# Stage 6 测试设施

## 用途与前提

本文拥有 Stage 6 的测试设施、平台安全脚手架和同提交证据门禁。基线固定为 DSH `0.2.2-rc.5`；已签名设计提交为 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`，入口提交为其直接子提交 `d7f94f2740ce29b075cd5be1dcaafa8759240038`，冻结目标基线提交为 `b8b6cc95108d5e6431540e040065c4886e457d2d`。工程入口、workspace、导入、覆盖率和证据语义由[Stage 6 工程基座](../reference/stage-6-engineering-foundation.md)拥有。

## 操作流程

### 命令与门禁

`releases` 在同一提交上执行 `acceptance:check`、`acceptance:test`、`acceptance:evidence`、`acceptance:migration`、`acceptance:matrix`、`workspace:check`、`workspace:build` 和 `coverage:check`。每条命令必须先成功退出，随后生成唯一 `ci-foundation-checks` 证据。`gate` 校验每个必需命令的 SHA、平台和成功状态；缺失、失败、重复、额外命令或身份不匹配均拒绝。CI 与 harness 入口统一经 `pnpm ci:platform-lanes`、`pnpm harness:platform-safety` 和 `pnpm ci:platform-evidence` 调用，避免绕过 Task Registry。`platform` 与 `gate` job 都固定安装 pnpm `11.25.0` 和 Node `24.22.3`。

平台安全矩阵只声明 darwin、linux、win32 的源树安全脚手架和对应 POSIX 进程组或 Windows Job Object 后端；制品认证不因源码夹具执行而变为通过。完整认证明确保持 `NOT_RUN`；CI 只运行真实子进程的正常退出、超时回收、crash-point 和 refusal fixture，并上传逐平台证据。身份步骤校验签认设计、入口父提交和到当前提交的祖先关系，不把未配置信任签名人的 `%G?` 状态当作密码学验证。平台证据也由 `gate` 校验，不能用脚手架成功冒充认证通过。

```sh
pnpm exec vitest run tests/workflows.spec.ts tests/engineering/process-harness.spec.ts tests/engineering/port-contract-harness.spec.ts tests/engineering/gate-foundation.spec.ts
node scripts/ci/platform-lanes.mjs
node scripts/harness/platform-safety.mjs
```

### 可复用设施

- `tests/support/process-harness.ts` 通过 `runCommand` / Supervisor 拥有真实子进程，限制 stdout/stderr 内存并处理超时、取消与清理。
- `runCrashPoint` 和 `runRefusalProbe` 执行独立 fixture，要求对应标记和非零拒绝退出码。
- `assertPortContract` 的 fake 模式返回 `NOT_RUN`；real 模式在子进程绑定指定 loopback 端口并校验观测值。
- fixture 位于 `tests/fixtures/`，只验证设施本身，不实现 Authority、Registry 或产品业务。

## 检查与预期结果

- CI 与门禁：`.github/workflows/ci.yml`、`scripts/ci/gate.mjs`、`scripts/ci/platform-lanes.mjs`、`scripts/ci/check-foundation.mjs`、`scripts/ci/check-platform-evidence.mjs`。
- 真实平台 fixture：`scripts/harness/platform-safety.mjs`。
- 设施测试：`tests/engineering/process-harness.spec.ts`、`tests/engineering/port-contract-harness.spec.ts`、`tests/engineering/gate-foundation.spec.ts`。

## 失败处理

本机目标测试只证明当前主机上的设施行为；Windows Job Object 和另外两个平台仍须由对应 CI 实跑。平台矩阵不运行昂贵的完整认证，也不改变产品版本矩阵或覆盖率阈值。
