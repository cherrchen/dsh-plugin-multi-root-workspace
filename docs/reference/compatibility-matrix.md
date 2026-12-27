---
schema: 1
id: ref-compatibility-matrix
type: reference
status: current
lang: zh
date: 2026-12-08
---

# 兼容矩阵：精确 DSH 发布、开发 pin 与能力子集

## 范围与适用版本

本文记录插件 `0.1.26`（基线 `develop@22c16446`）对上游 DSH 发布的精确支持契约。矩阵的真源是代码：`src/compat/dsh-version.ts` 的 `SUPPORTED_DSH_RELEASES`、`SUPPORTED_SSH_RELEASES`，以及 `src/compat/auto-review-contract.ts` 的 Auto Review 联合集。`package.json` 的 peer 范围、开发 pin 与已安装树由 `pnpm compat:check` 检查；CI 版本轴由 `scripts/ci/plan.mjs` 派生，并由 `tests/workflows.spec.ts` 与 `scripts/ci/gate.mjs` 校验——`compat:check` 本身不读取 CI。

版本事实绑定到具体发布；上游源码引用使用 tag，不按“最新版行为”推断历史版本。开发 pin 与当前 CI 使用的上游源码为 `dsh-v0.2.3-alpha.4`（commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`）。

## 技术参考

### 三层支持范围

| 层 | 真源 | 范围 | 说明 |
| --- | --- | --- | --- |
| 普通本地能力 | `SUPPORTED_DSH_RELEASES` | 29 个精确发布 | 允许启动拓宽授权的行；精确版本，不是 semver 范围 |
| SSH 远端能力 | `SUPPORTED_SSH_RELEASES` | 8 个精确发布，必须是普通列表的非空后缀 | SSH 缺失只让远端能力缺席，不改变本地判定 |
| Auto Review | `AUTO_REVIEW_RELEASES` | 14 个精确发布，是普通列表的子集 | 两个冻结 reviewer 代次；每个代次有自己的编译 pin |

### 普通本地矩阵（29）

| 系列 | 精确发布 | 数量 |
| --- | --- | ---: |
| `0.1.5` | `0.1.5-rc.2` | 1 |
| `0.1.6` | `0.1.6-alpha.1`、`0.1.6-alpha.2` | 2 |
| `0.1.7` | `0.1.7-alpha.1`、`0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2` | 4 |
| `0.2.0` | `0.2.0-rc.1`、`0.2.0-rc.2` | 2 |
| `0.2.1` | `0.2.1-alpha.1`–`alpha.5`、`0.2.1-rc.1`–`rc.5` | 10 |
| `0.2.2` | `0.2.2-alpha.2`、`0.2.2-alpha.3`、`0.2.2-rc.1`–`rc.5` | 7 |
| `0.2.3` | `0.2.3-alpha.2`、`0.2.3-alpha.3`、`0.2.3-alpha.4` | 3 |

排除项：

- **`0.2.3-alpha.1`**：源码已使用 cordis 4.2 根符号与 loader 1.2 导出，但发布包仍 pin 4.1 vendor 线，CLI 因缺少 `EntryValidationError` 导出无法启动。它不在本地、SSH、Auto Review、peer 与 CI 中。
- **`0.2.2-alpha.1`**：上游没有该 tag；`0.2.1-rc.5` 之后直接是 `alpha.2`。
- **`0.1.2-alpha.4`**：退役 peer 范围的下界，但代码从未验证；`tests/compat.spec.ts` 明确判定为 unsupported。
- **未来发布**：升级 smoke 通过只是证据，不是授权；加入 allowlist 与 peers 是人工行为。

### SSH 矩阵（8）

`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5`、`0.2.3-alpha.2`、`0.2.3-alpha.3`、`0.2.3-alpha.4`。

四个可选 peer：`@deepseek-ai/dsh-ssh`、`dsh-fs-ssh`、`dsh-subprocess-ssh`、`dsh-sandbox-ssh`。全部同版本、全部为 optional peer；缺失、版本漂移或私有副本只让 SSH 缺席。`SUPPORTED_SSH_RELEASES` 必须是普通 allowlist 的后缀，由 `compat:check` 强制。

扩展依据（历史记录，不是本轮运行证据）：`rc.4`/`rc.5` 与 `0.2.3-alpha.2` 的四个 SSH 包发布树与前一版本字节一致；`alpha.3` 只增量加入 host 侧 `fs.writeBytes` 转发；`alpha.4` 的 SSH `src` 与 `alpha.3` 字节一致。

### Auto Review 联合集（14）

| 代次 | 发布 | 编译 pin | 加载的冻结实现 |
| --- | --- | --- | --- |
| `0.2.1` legacy | `0.2.1-rc.2`–`rc.5` | `0.2.1-rc.5` | `auto-review-legacy.js` |
| `0.2.2` current | `0.2.2-alpha.2`、`alpha.3`、`rc.1`–`rc.5`、`0.2.3-alpha.2`–`alpha.4` | `0.2.3-alpha.4` | `auto-review-current.js` |

当前代次的冻结源码仍以 `0.2.3-alpha.3` 字节为准；`alpha.4` 的 reviewer `src` 与 `alpha.3` 字节一致。请求身份例外：`0.2.2-alpha.2` 没有 purpose，其余联合发布使用 `session-and-purpose`。

### 依赖与包分类

**必需核心包**（缺失即 `incomplete`）：

```text
@deepseek-ai/dsh-fs
@deepseek-ai/dsh-fs-local
@deepseek-ai/dsh-sandbox
@deepseek-ai/dsh-sandbox-local
@deepseek-ai/dsh-sandbox-policy
@deepseek-ai/dsh-storage-domain
```

**可选核心包**按解析锚点分三类：

| 类别 | 代表包 | 谁作证 |
| --- | --- | --- |
| Runtime optional | `dsh-storage-json`、`dsh-skill`、`dsh-skill-filesystem`、`dsh-agent-instructions`、`dsh-llm`、`dsh-session`、`dsh-typert-protocol` | 本模块解析到的副本；私有副本真的会执行 |
| Host service | `dsh-settings`、`dsh-agent`、`dsh-tools`、`dsh-subprocess`、`dsh-api-workspace-files`、`dsh-client-connection`、`dsh-lsp`、`dsh-lsp-stdio`、`dsh-system-prompt`、`dsh-commands`、`dsh-error`、`dsh-working-directory` 等 | 插件根之外的命中；否则经 `@deepseek-ai/dsh` 宿主锚点；插件树内私有副本报告为 absent |
| Runner anchored | `dsh-sandbox-windows-acl` | 只认 `dsh-sandbox-local` 兄弟位置的解析结果，匹配独立 Windows runner 的加载链 |

`@deepseek-ai/*` 不得进入 `dependencies` 或 `optionalDependencies`；共享单例（`schemastery`、`node-addon-system`、`koffi`）必须经 peer 解析到宿主副本。`koffi` 是 optional peer，开发 pin 必须等于宿主从 `dsh-fs-local` 解析到的副本。

### 开发 pin 与 peer

| 项 | 当前值 |
| --- | --- |
| DSH 开发 pin（非 SSH 与 SSH） | `0.2.3-alpha.4` |
| Cordis | `4.2.0-alpha.3` |
| Schemastery | `3.20.0-alpha.3` |
| `node-addon-system` | `0.1.2` |
| `koffi` | `3.1.1`（宿主解析副本） |
| 插件 `engines.node` | `^22.19.0 || >=24.0.0` |
| 包管理器 | `pnpm@11.25.0` |

每个 `@deepseek-ai/dsh*` peer 必须精确等于 `SUPPORTED_DSH_RELEASES.join(' || ')`；SSH peers 同样使用该范围，但通过 `peerDependenciesMeta` 标为 optional。

### 能力子矩阵

**显式版本门禁：**

| 能力 | 支持范围 | 门禁 |
| --- | --- | --- |
| 本地多根授权 | 全部 29 个发布 | `classifyInstallation()` |
| SSH 远端环境 | 8 个 SSH 发布 | `classifySshCapability()`，独立于本地判定 |
| 远端文件预览传输 | 同 SSH 8 个发布 | `remoteFilePreviewTransport()` 直接读 `SUPPORTED_SSH_RELEASES` |
| OPS 兼容 | 匹配 `^0\.2\.\d+(?:[-+].*)?$` | `opsCompatibilityRelease()`；`0.1.*`、`0.3.*` 强制关闭 |
| Auto Review | 两个代次共 14 个发布 | 联合集 + 精确执行副本检查 |
| 新会话 Hero 槽 | `0.2.1-alpha.3+` | 运行时 `slots.inject` + 公共 `slots.spec` 探测 |
| `writeBytes` mutation 包装 | 后端暴露方法时（`0.2.3-alpha.3` 引入） | 反射 `LocalFileSystem.prototype`，不比较版本字符串 |
| `patchText` / `deleteFile` / `moveFile` | 后端暴露方法时（`0.2.2-alpha.3` 引入） | 同一能力安装路径 |

**结构性能力探测**（文档记录边界，但不是运行时版本比较）：

| 能力 | 观察到的边界 | 探测方式 |
| --- | --- | --- |
| 指令渲染器 | `0.1.5-rc.2` `renderWorkspaceContext`；`0.1.6-alpha.1+` `renderAgentInstructions` | 导出名 |
| `confine` 返回形状 | `0.1.5-rc.2` 同步；`0.1.6-alpha.1+` 异步 | thenable 探测，保留原形状 |
| 客户端当前会话选择 | `0.1.5`–`0.1.6-alpha.1` 的 `list.current`；之后的主视图行 | 结构快照 |
| 工具执行模型 | `0.2.2-alpha.2+` `setExecutor`；`0.2.3-alpha.3+` `setRoot` | 测试适配器结构探测；生产仍用公共 `tools/execute` waterfall |
| `tools.guard` | 可选新 seam | `typeof tools.guard === 'function'` |
| 原生 Files 树 / 行菜单 / viewer | `0.2.2-alpha.3+` | Factory / 可选 registry / service 存在性 |
| Workspace search / highlight / omitted | `0.2.2-rc.2+` | `workspaceSearchOf()` 方法探测 |
| Files 页内建 resolver | `0.1.x`、`0.2.0-rc.1` 缺失 | 有效 `sidebarRightTabs.get('files')` band/id |
| Files header `PathLabel` | `0.1.7-alpha.1+` | 可选组件导出 |
| Shell `start` 入口 | 到 `0.1.6` | `execute` / `run` / `start` 探测 |
| `isMobileDevice` | `0.2.2-alpha.2+` | 可选导出 |
| Skills Settings | legacy `installSection`；modern `configure` + `configForms` | 方法/服务探测 |
| Worktree Settings | 同上两代 | `installSection` 优先，否则 `configure`；**未找到该适配器的直接测试** |
| 工作目录投影 | 至 `0.2.2` stateVersion 1 / `working-directory/change`；`0.2.3` stateVersion 3 / `workspace-root/change` | 公共 projection checkpoint，再以链尾比较兜底 |
| Session 持久化 `stat` | 结构性可选服务，无明确版本下限 | 方法存在性 |
| Cordis 根 API | `0.2.2` `ctx.root`；`0.2.3` `Symbol.for('cordis.root')` | 双结构探测，失败即抛错 |
| Storage zod | `0.2.1-alpha.2` 及之前 `^4.4.3`；`alpha.3+` 精确 `4.4.3` | 结构 schema 适配器 |

### 判定与退化

本地 `classifyInstallation()` 按顺序判定：

```text
必需包缺失            → incomplete
多个解析版本          → mixed
单一版本但不在 allowlist → unsupported
单一 allowlisted 版本 → supported
```

可选包缺失合法；可选包版本不一致是 `mixed`。`DSH_MULTI_ROOT_COMPAT=warn` 只放宽 `unsupported`，`incomplete` 与 `mixed` 始终失败；该模式只供升级 lane 使用。

SSH 判定顺序：平台 deferred → 本地不支持 → 宿主低于 SSH 下限 → 私有副本 → 全部缺失 → 部分缺失 → 版本不一致 → eligible。SSH 缺席从不改变本地 verdict。

安全相关行 inject `multiRootCompat`，判定失败时这些行不启动；两个 provider 行不注入门禁，退化为上游 provider，避免把 `ctx.fs`/`ctx.sandbox`/`permissionPresets` 拖死。

### 静态门禁与 CI

`pnpm compat:check` 强制：

1. allowlist 是非空字符串数组字面量；
2. 每个 DSH peer 范围等于 allowlist 的 ` || ` 连接；
3. 必需包出现在 peers；
4. SSH 下限是普通 allowlist 的非空后缀；
5. peers 中的 SSH 集合等于 `SSH_PEER_PACKAGES`（当前 4 个），全部 optional、全部不在 core；
6. 不发布 `@deepseek-ai/*` dependency；
7. 恰好一个非 SSH DSH 开发 pin，且在 allowlist；
8. SSH 开发包全有或全无，且在 SSH 下限；
9. `koffi` 只作 optional peer，开发 pin 等于宿主解析副本；
10. 单例 peer 范围接受宿主实际版本；
11. 已安装核心树完整、单版本且 allowlisted；
12. Auto Review 联合集是本地支持子集、两基线不重叠、编译 pin 属于各自基线。

CI 版本轴直接来自 allowlist：

| DSH 系列 | CI Node | 发布数 |
| --- | --- | ---: |
| `0.1.*` | `22.19.0` | 7 |
| `0.2.0`、`0.2.1` | `22.19.0` | 12 |
| `0.2.2` | `24.9.0` | 7 |
| `0.2.3+` | `24.22.3` | 3 |

版本组固定使用 `ubuntu-latest`、`ubuntu-22.04`、`macos-latest`。只有仓库变量 `DSH_WINDOWS_CI=1` 时才加入 Windows 版本组。推送或手动运行的目标为 `develop`、或 PR 合入 `develop` 时选用 `windows-2025`，其他目标沿用 `windows-latest`。

完整矩阵按 Node 分组，每组最多四个版本。默认共 24 个 verify 作业、87 个版本结果，启用 Windows 后共 32 个作业、116 个结果。重构矩阵只跑 `0.2.2-rc.5`，每个镜像一组，默认三组，启用 Windows 后四组。`gate` 要求每个计划镜像 × 版本都有成功记录，跳过/取消/缺失都不能通过。

每个版本运行：非开发 pin 先 `repoint`，开发 pin 直接以 `--frozen-lockfile` install → `compat:check` →（full image）typecheck →（full + joint）Auto Review fork gate → build →（dev pin）licenses → registry probe → kernel probe → Vitest → 三个 smoke → `pack:check` → packed smoke →（joint）Auto Review smoke。

### 发布提升与证据

- 升级 workflow 只对候选发布运行 warn 模式 smoke，**从不自动扩大契约**。
- release workflow 由已推送的 annotated `v*` tag 触发；它验证该 tag commit 的主 CI 通过，再发布 npm 包与 GitHub Release，不创建 tag。
- `diag.yml` 是 Windows 单点诊断，不是支持矩阵证据。
- 历史迁移文档中的计数与编译 pin 是当时的快照，不替代当前 29/14 的源码真源。

## 来源与验证

- 真源：`src/compat/dsh-version.ts`、`src/compat/auto-review-contract.ts`、`package.json`。
- 静态门禁：`scripts/check-dsh-compat.mjs`、`scripts/check-auto-review-fork.mjs`、`scripts/build-auto-review.mjs`、`scripts/lib/auto-review-development.mjs`。
- CI：`.github/workflows/{ci,upgrade,release,diag}.yml`、`scripts/ci/{plan,run-group,gate}.mjs`、`scripts/ci/ubuntu-only.json`。
- 测试入口：`tests/compat.spec.ts`、`tests/ssh-compat.spec.ts`、`tests/fs-parity.spec.ts`、`tests/tool-access.spec.ts`、`tests/remote-file-preview-contract.spec.ts`、`tests/client-slot-probe.spec.ts`、`tests/instructions.spec.ts`、`tests/workflows.spec.ts`、`tests/auto-review/**`。
- 上游 tag：`dsh-v0.2.3-alpha.4`（`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`）；其余版本事实以迁移审查与 fork 记录中明确登记的 tag/commit 为准。

本阶段只做源码与工作流核对；没有运行 `compat:check`、测试或 CI。历史绿测不升级为当前 HEAD 证据。

## 限制

- 插件 `engines.node` 是 `^22.19.0 || >=24.0.0`，比 `0.2.3` 行上游 `^24.22.3 || >=26.13.1` 宽；CI 在 `0.2.3` 行使用 24.22.3，并额外以 Node `26.13.1` 开发 pin lane 运行 compat/imports/typecheck/build/test/smoke。不要把包 `engines` 当作已在所有 Node 版本验证的承诺。
- 若干“最低版本”是注释或历史审查结论，不是可执行门禁：Skills、Worktree Settings、`tools.guard`、session persistence 与部分客户端原语属于此类。
- `writeBytes` 等 mutation 测试在安装后端缺少方法时 skip；它们证明可用时的围栏，不独立证明引入版本。
- Windows CI 是仓库变量控制的，不是无条件覆盖。
- SSH 下限扩展依赖发布树字节一致性记录；运行时测试验证 eligibility，不重跑 tarball 比较。
- 支持提升是人工行为；本文件不构成对任何新版本的授权。
