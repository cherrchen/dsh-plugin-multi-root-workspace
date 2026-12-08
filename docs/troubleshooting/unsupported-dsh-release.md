---
schema: 1
id: ts-unsupported-dsh-release
type: troubleshooting
status: current
lang: zh
date: 2026-12-08
---

# DSH 版本不在支持矩阵上

## 症状

出现下列任意一组：

- 插件装上了，但行为完全等同于未安装：附加根一个都不授予，沙箱只认主根。
- 日志里有一条来自 `multi-root-compat` 的错误，例如 `multi-root workspace: DSH <version> is not a supported release.`、`this installation mixes several DSH releases.` 或 `required DSH packages are not installed.`。
- 在仓库里跑 `pnpm compat:check` 直接失败，指出 allowlist / `peerDependencies` / 开发 pin / 已安装树之间某两者不一致。
- `pnpm install` 出现 `@deepseek-ai/dsh-*` 的 unmet peer dependency 警告。

## 适用范围

所有受支持平台与 profile。该判定在启动时发生，与操作系统和 UI 无关；`unsupported`、`mixed`、`incomplete` 三种 verdict 的处置不同。

## 诊断

1. 读错误信息本身：三种 verdict 都会逐行列出每个被检查包的实际版本与 allowlist，通常已足够定位。
2. 在插件仓库运行 `pnpm compat:check`，复现同样判定，并检查四者一致性。
3. 想知道宿主侧每个包实际解析到什么版本：`node scripts/upgrade-dsh.mjs --print-installed`。
4. 判定表：

| verdict | 含义 | 典型原因 |
| --- | --- | --- |
| `incomplete` | 必需包解析不到 | 宿主组合缺包，或 peer 未被安装 |
| `mixed` | 核心包对不上同一个版本 | 局部升级过某几个 `@deepseek-ai/dsh-*` |
| `unsupported` | 版本统一但不在 allowlist 上 | 宿主比插件新（或旧） |
| `supported` | 正常 | — |

## 原因

本插件替换工作区围栏本身，`src/dialects.ts` 靠观测 `super.confine` 产出的 argv 形状识别内核 sandbox profile，再克隆其 grant 拼法（[ADR-0003](../decisions/ADR-0003-dialect-grant-widening.md)）。上游 `@deepseek-ai/dsh-*` 处于 pre-stable，对这些形状没有 semver 承诺，因此插件维护精确版本 allowlist 并在启动时判定。

`multi-root-compat` 是 patch 的第一行；`multi-root-providers`、`multi-root-registry`、`multi-root-instructions`、`multi-root-lsp`、`multi-root-workspace-files`、`multi-root-process-fence` 都 inject 它。cordis 不启动注入服务缺失的行，所以判定失败时这些行根本不启动：registry 缺席 → scope 永远为空 → 两个 provider（刻意不 inject 门禁）退化为上游 provider。结果是“插件功能缺席、profile 完好”，这是刻意的 fail-closed。

provider 必须继续服务：patch 无条件禁用了上游 `fs-sandbox` / `sandbox`，`ctx.fs` / `ctx.sandbox` 只剩插件替身；若它们也被扣住，`ctx.shell` 与 `permissionPresets` 起不来，profile 会瘫痪。详见 [ADR-0009](../decisions/ADR-0009-dsh-compat-contract.md)。

## 解决方案

### `mixed`：把所有 `@deepseek-ai/dsh*` 对齐到同一版本

这永远是宿主侧问题，不要用放宽开关绕过。把宿主 profile 里所有 `@deepseek-ai/dsh-*` 重装到同一个发布版本。

### `unsupported`：换到 allowlist 上的版本，或走人工提升

- 短期：把宿主降/升到 `SUPPORTED_DSH_RELEASES` 里的某个版本。
- 长期：人工提升，不能靠 CI 自动完成。
  1. `node scripts/upgrade-dsh.mjs <candidate>`，然后 `pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0`。
  2. `DSH_MULTI_ROOT_COMPAT=warn pnpm verify:all` 跑完整矩阵。
  3. 全绿之后才把版本加入 `SUPPORTED_DSH_RELEASES`，并同步 `peerDependencies` 的逐项或。
  4. `pnpm compat:check` 通过后，恢复开发 pin 作为受评审改动提交。

若失败项是上游 API 形状变化，改 `src/compat/`，不要在业务代码里加版本判断。

### `incomplete`：补齐必需包

`REQUIRED_CORE_PACKAGES` 是硬依赖（被继承、被取值、或持有被 inject 的 service key）；在宿主 profile 安装缺失项。可选包缺失合法，不会导致 `incomplete`。

## 验证与回退

- 修复后重启 DSH，确认日志不再出现 `multi-root-compat` 错误，且 `/workspace-folders list` 能列出根。
- `pnpm compat:check` 通过表示四者一致；它不代表该版本已获得支持，提升仍需人工评审。
- `DSH_MULTI_ROOT_COMPAT=warn` 只为升级车道存在；不要在生产部署设置，否则会在未验证的 profile 形状上授予附加根。
