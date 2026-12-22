---
schema: 1
id: report-2026-12-22-stage-6-distribution-certification-ci-remediation
type: report
status: recorded
lang: zh
date: 2026-12-22
baseline: 590755a7a88284af1404f60d5cab7baa28b3ac7f
result: blocked
---

# S6-6 首轮同提交 CI 整改报告(工作树候选)

## 范围与结论

首轮同提交 CI([run 51082542528](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51082542528),候选 `590755a7a88284af1404f60d5cab7baa28b3ac7f`)暴露了三类真实问题,本轮在保持 S6-6 为 **BLOCKED** 的前提下完成整改:跨受支持 DSH 版本的声明类型兼容、平台相关工程测试夹具收敛、Windows 独立 npm 消费安装失败诊断与启动修复。**未改变产品语义、公开合同、冻结目标、冻结分母或认证状态;未写入 `accepted`;未发布。**

## 验证环境

- 主机:macOS arm64(Darwin 24.6.0),Node `v24.22.3`,pnpm `11.25.0`;旧版兼容复核使用独立临时检出与 `@deepseek-ai/dsh@0.1.5-rc.2`。
- 首轮同提交 CI:GitHub Actions run `51082542528`,候选 `590755a7a88284af1404f60d5cab7baa28b3ac7f`;整改后的候选身份由下一轮同提交三平台 CI 重新绑定。

## 结果与证据

| 失败面 | 首轮证据 | 根因与整改 |
| --- | --- | --- |
| 精确支持版本 lane | `ubuntu-latest`/`ubuntu-22.04`/`macos-latest`/`windows-latest` 的 `Verify exact releases in isolated checkouts` 在 `prepare` 声明构建阶段失败:`src/fs.ts` 缺少 `FS_ERROR_CODES`、`FsDeleteOutcome`、`FsMoveOutcome`、`FsWriteBytesOutcome`;0.1.x lane 的 `production-composition` 与 OPS 生产测试错误假设 OPS 可在非 0.2.* 上启用 | 这四者是较新 `dsh-fs` 才导出的符号。根适配器改为本地固定错误码集合与结构化 outcome 类型(`WriteBytesOutcomeLike`/`DeleteOutcomeLike`/`MoveOutcomeLike`),`installAdditionalMutations` 继续按实际后端能力安装新方法;保持对官方 allowlist 旧版本的静态、值导入兼容。旧版本测试同步按能力条件调用新增文件方法、按 0.2.* release 门控 OPS 专属断言(包括共享 runtime/OpsFeature 组合测试),并以 `unlinkSync` 替换目录符号链移除。 |
| Node 26/单元测试 | `certification-desktop-cases`、`certification-tui-cases`、`capability-inputs` 在 Linux runner 上失败 | 测试错误假设了宿主平台与本地构建目录:测试改为使用当前目标声明的 backend、测试专用 `plutil`/`ps` 工具目录与真实 clean-checkout 的 manifest 状态;未降低断言或放宽门禁。 |
| `s66 distribution certification (win32)` / Windows exact-release | `smoke-packed-dual` 的独立 `npm install` 在两份 tgz 上均退出 1,日志未保留子进程输出;随后 `smoke-packed-dual:behavior` 的管道读取暴露字符串 chunk 不兼容;`verify-packed-lifecycle` 因 Windows `tmpdir()` 位于用户目录内被隔离断言拒绝;Windows exact-release 单元测试出现路径转义、tool PATH 分隔、`chmod` 模式与过滤 env 泄漏;`packed-consumer` 负向矩阵在 Windows 重命名刚解包的目录时 `EPERM` | `runWindowsJob` 持续读取并返回管道 `stdout`/`stderr`,规范化字符串 chunk 为 Buffer,并由 runner 在启动所属进程前把 PowerShell 进程环境替换为调用者的过滤环境(保留 Windows 必需系统变量),防止已删除凭据经 supervisor 环境泄漏;Windows 独立消费安装优先用当前 Node 自带的 `npm-cli.js` 启动(缺失时回退 `npm.cmd`),错误摘要同时包含 stdout/stderr 尾部;packed lifecycle 选择满足隔离断言的临时基址(Windows CI 使用 `RUNNER_TEMP`),保留 home/repo/`.dsh` 拒绝断言;`findOnPath` 以宿主 PATH 分隔符解析目标平台工具,packed manifest 在 Windows 归一化 POSIX mode 为可写/只读位;测试按 JSON/S-exp 转义与目标平台能力断言;`tar.extractTo` 等待写流 `close` 事件(而非仅 `finish`)后再返回,避免 Windows 上目录仍被打开文件句柄占用而重命名失败;进程追踪记录 PID 的启动时间并用当前进程表启动时间校验,丢弃被 macOS 快速复用的旧 PID,避免把无关进程当作残留或误杀,同时保留真实后代清理失败门禁。修复不绕过实际 packed 消费检查或降低安全断言。 |

### 本地复核证据

- 在独立临时检出中执行 `node scripts/upgrade-dsh.mjs 0.1.5-rc.2`、`pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0` 与 `pnpm typecheck`:通过(旧版本 install 的 `prepare` 声明构建与显式 typecheck 均通过);同一旧版本检出中 `tests/production-*.spec.ts` 为 71 passed / 7 skipped(仅 0.2.* 专属 OPS 断言按版本门控跳过)。
- 受影响专项:`pnpm exec vitest run tests/production-enhanced-fs.spec.ts tests/engineering/artifact-parity.spec.ts tests/engineering/packed-consumer.spec.ts tests/engineering/capability-inputs.spec.ts tests/engineering/certification-desktop-cases.spec.ts tests/engineering/certification-tui-cases.spec.ts`——6 文件、56 测试通过;Windows 兼容整改后另有 7 文件、68 测试通过(覆盖 LSP/Sandbox 路径转义、CLI 隔离根、Desktop/TUI 工具发现、认证执行与 packed lifecycle)。
- `pnpm lint`、`pnpm typecheck` 通过;`pnpm build:artifacts --fresh`、`check:artifact-parity`、`check:production-isolation`、`smoke:packed:dual`、`smoke:packed:dual:behavior`、`verify:packed:lifecycle` 通过。
- 本地产出双制品 key `f7972d43e0ffe99623f2d3fd79ded4267d55948e35f54d20ab9dbf9d53f97c98`:scoped SHA-256 `79d8dd03ba7874f3417fafdff32411c31bd653e82b9cea001bc5b169f24e18d3`,alias SHA-256 `542bc5a2314a958b6a6aa3c5dd45dc0c2f058c7e55fe1ebed5930885fc529ce9`,归一化 557 成员摘要 `39da67e6dbedf49eb95907c1dac8314fa306468bf2f534d7639ece7750feb9d6`。

## 限制与未验证项

- 本轮整改提交后必须重新触发同提交三平台 CI 并下载检查产物;本轮不将首轮失败或本地通过写成最终 CI PASS。
- `S6-6` 仍为 BLOCKED:正式认证 0/19、运行证据 `NOT_RUN` 0/287、能力注册表 0 SUPPORTED / 55 UNVERIFIED;真实 Desktop/TUI/精确 DSH `0.2.2-rc.5` 与 29 版本运行时、Linux/Windows 原生环境、Windows B/C 与 WSL/SSH 宿主仍缺失,TUI `SOURCE_MAPPING_UNVERIFIED` 保持。
- 未修改冻结目标、已接受 ADR、验收分母、历史 `migrationCommit`、发布状态或分支合并状态。
