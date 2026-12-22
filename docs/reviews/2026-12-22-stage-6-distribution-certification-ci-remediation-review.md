---
schema: 1
id: review-2026-12-22-stage-6-distribution-certification-ci-remediation-review
type: review
status: recorded
lang: zh
date: 2026-12-22
baseline: 590755a7a88284af1404f60d5cab7baa28b3ac7f
result: blocked
---

# S6-6 首轮同提交 CI 整改自审

## 范围与结论

针对首轮 CI `51082542528` 的失败面进行独立整改复核。结论:**整改可进入下一轮同提交 CI 验证;S6-6 仍为 BLOCKED。**

## 发现

1. **兼容性**:`src/fs.ts` 不再依赖只在较新 `dsh-fs` 存在的 `FS_ERROR_CODES`、`FsDeleteOutcome`、`FsMoveOutcome`、`FsWriteBytesOutcome`;本地结构化类型与错误码集合保持原有 `FsError` 映射;旧版 `0.1.5-rc.2` 临时检出 `pnpm typecheck` 通过。`installAdditionalMutations` 仍只在目标原型存在方法时安装围栏,没有为旧版本伪造方法。
2. **测试真实性**:桌面测试提供测试 `plutil`/`ps` 工具路径而非按宿主跳过;TUI 测试按目标实际声明的 backend 取首个后端并以显式不存在的 backend 做负例;认证门禁测试根据 clean checkout 是否有 dual manifest 断言相应拒绝原因;旧版 DSH 无新增文件方法或非 0.2.* release 时,对应生产测试按能力/版本门控执行,不伪造 API 或放宽安全断言;目录符号链移除使用 `unlinkSync`。没有删除用例或降低适用版本的断言。
3. **Windows 打包消费**:`runWindowsJob` 读取管道输出并随结果返回,规范化可能已被调用方设为字符串编码的 chunk,由 runner 在启动所属进程前将 PowerShell 进程环境替换为过滤 env(保留 Windows 必需系统变量)防止已删除凭据经 supervisor 泄漏;独立 npm 安装优先使用 Node 自带 `npm-cli.js`,仅在缺失时回退 `npm.cmd`;失败摘要包含 stdout/stderr 尾部;packed lifecycle 选择满足隔离断言的临时基址(Windows CI 使用 `RUNNER_TEMP`),不放松 home/repo/`.dsh` 拒绝断言;工具 PATH 使用宿主分隔符,Windows 文件 mode 仅保留只读位语义;`tar.extractTo` 等待写流 `close` 后再返回,消除 Windows 目录重命名的打开句柄竞争;进程追踪记录 PID 启动时间并在清理时校验进程表启动时间,避免 macOS 快速 PID 复用造成的误判/误杀;测试按实际转义/平台能力断言。仍需 Windows/macOS runner 实证闭合,不能以本地 macOS 结果替代。
4. **门禁状态**:本轮本地受影响 56 项测试、lint、typecheck、双制品 fresh 构建、parity/isolation、packed dual/behavior/lifecycle 通过;`S6-6` 认证与真实 Host/platform 验证状态不变。

## 证据与复现

- 旧版兼容:`node scripts/upgrade-dsh.mjs 0.1.5-rc.2 && pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0 && pnpm typecheck`(临时独立检出)。
- 本地受影响测试:`pnpm exec vitest run tests/production-enhanced-fs.spec.ts tests/engineering/artifact-parity.spec.ts tests/engineering/packed-consumer.spec.ts tests/engineering/capability-inputs.spec.ts tests/engineering/certification-desktop-cases.spec.ts tests/engineering/certification-tui-cases.spec.ts`(56 passed)。
- 制品:`pnpm build:artifacts --fresh`、`pnpm check:artifact-parity`、`pnpm check:production-isolation`、`pnpm smoke:packed:dual`、`pnpm smoke:packed:dual:behavior`、`pnpm verify:packed:lifecycle`(全部通过)。

## 限制

- 下一轮 Windows `s66` 与三平台 exact-release lane 结果尚未取得;若仍失败,继续按失败日志整改,不降低门禁或分母。
- 真实 Host、精确 DSH 版本、TUI tarball/PTY、Linux/Windows/SSH 认证环境缺失导致的正式认证阻塞保持不变。

## 处置与复核

整改已应用到本轮工作树候选;等待同提交 CI 复核 Windows 与精确支持版本 lane,未将待运行项写成 PASS。
