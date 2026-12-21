# Skills 长轮询占满浏览器连接池（Issue #102）

## 症状

- DSH Web 使用一段时间后整体卡顿，DevTools HAR 中大量 `POST /multi-root-workspace/skillsChanges` 同时挂起。
- 这些请求来自多个不同 `sessionId`，每条在服务端等待约 20 秒；普通接口的服务端 `wait` 只有几毫秒，浏览器侧 `blocked` 却达到数秒到约 20 秒。
- 全局 `multi-root-skills.enabled=false` 时旧版本仍持续轮询，响应通常是相同的 `generation` 与 `enabled:false`。

## 根本原因

`0.1.29` 及更早版本中，每个保留的输入框 Session Controller 都会通过 `subscribeLexicon` 独立启动一条 Skills watch；切换会话不会撤销这些 controller，因此后台会话也各自持有一条 `skillsChanges` 长轮询。服务端在 generation 未变化时把请求挂起约 20 秒，且不因为全局关闭而立即返回。

浏览器对 HTTP/1.1 同源连接的并发数量有限。8 个存活会话同时挂起 8 条长轮询后会占满连接槽位，其他 API 只能在浏览器队列中等待；这不是服务端处理慢，也不是 Issue #24 的 Registry/Skills 失效反馈循环。

## 诊断方法

1. 用 DevTools Network 录制数分钟并筛选 `multi-root-workspace/skillsChanges`。
2. 统计不同 `sessionId` 与最大并发数；如果并发数接近或超过浏览器同源连接上限，检查普通接口的 `timings.blocked`。
3. 对比 `blocked` 与 `wait`：`blocked` 高、`wait` 低说明请求在浏览器连接池排队；`skillsChanges` 自身约 20 秒的 `wait` 是长轮询的正常服务端占用，不应按会话复制多份。

## 已验证的解决方案

当前实现把 Skills watch 绑定到主视图当前活跃会话：

- 非活跃会话仍可持有输入框订阅对象，但不发起网络 watch；侧栏等非活跃输入框读取 Slash candidates 时执行短 `skillsList`，不复用无 watch 的旧快照；
- 会话切换会使旧缓存失效、中断旧 watch，并只为新活跃会话重建一条 watch；快速切回时 replacement 等旧 watch 收尾后注册，避免瞬时并行；
- 全局关闭时客户端不缓存禁用目录、不继续 `skillsChanges` 轮询，服务端对该状态立即返回而不是持有连接 20 秒；
- 重新启用后的下一次显式目录读取会取得新状态并恢复活跃会话 watch；
- 活跃会话订阅必须在 `sessions` 服务完成 Cordis 注入后建立。Web 组合可能先加载本插件、后加载 `sessions`；如果在启动时直接读取一次服务并订阅，捕获到的 `undefined` 会让活跃 Session 永远得不到 watch，只剩显式 `skillsList`。

宿主侧模型 Catalog 的 generation 失效规则不变。设计边界见 [ADR-0023](../decisions/ADR-0023-multi-root-skill-discovery-and-invocation.md) 的 2026-12-21 修订；回归覆盖在 `tests/skills-observation.spec.ts`，包括只轮询活跃会话、切换时放弃旧 watch、全局关闭不轮询以及关闭状态立即应答。
