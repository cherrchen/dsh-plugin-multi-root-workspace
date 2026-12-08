---
schema: 1
id: arch-remote-file-preview
type: architecture
status: current
lang: zh
date: 2026-12-08
---

# 架构：按 Provider 分派的远端文件预览

## 职责与边界

远端文件预览让 Files 页签里的 SSH 远端普通文件行经插件自有的 Resource 与 Viewer 打开只读内容，并复用同一棵 `FilesPane` 做远端 Navigator。Viewer 的外层视觉与基础交互对齐宿主文档预览，但它是插件独立实现的视觉适配，不是复制或挂载上游 Viewer 内部组件树。

边界：预览只读，不提供编辑、写回、watch、轮询、diff、LSP、下载或 open-in-app；不引入新 transport、凭据或上游修改。授权与失败语义归[Files 浏览合同](../contracts/files-browsing.md)，浏览、搜索与下载归[Files 浏览架构](./file-browsing-providers.md)。

## 组件与依赖

```text
RootSwitcher/FilesPane → SSH WorkspaceFilesProvider.preview
  → opaque Remote Resource router
  → DSH resources/sidebarRightTabs/Tab/Dockkit
  → 插件 Viewer（可选内嵌同一 FilesPane 作 Navigator）
  → RemoteContentProvider.read(resource, signal)
  → RemoteFilesClient.read(request, signal)
  → PANEL_CHANNEL remoteFiles.read
  → RemoteFilesService
  → live Registry 有序准入 + owned SFTP v3
```

| 组件 | 源码 | 职责 |
| --- | --- | --- |
| Provider preview 端口 | `src/client/files-tree/`、`src/remote/files-service.ts` | 仅普通文件行；打开时复核根范围、路径、活 grant 与 Viewer candidates |
| 资源路由 | `src/client/file-preview/` | 不透明 UUID 地址、occurrence pin、失效态 |
| Viewer | `src/client/file-preview/` | 路径头、源码/Markdown 渲染、可选 Navigator |
| 线协议 | `src/remote/files-contract.ts` | 单一严格 `remoteFiles.read` 与 2 MiB 预算 |
| 宿主读取 | `src/remote/files-service.ts` | 单 owned SFTP 通道、三阶段准入、严格 CLOSE |
| 版本门禁 | `src/compat/remote-file-preview.ts` | 直接读取 `SUPPORTED_SSH_RELEASES`，无第二份版本表 |

依赖方向：Viewer → Resource 路由 → `remoteFiles.read` → Host 服务 → Registry/SFTP。资源流只承载元数据与生命周期，不承载内容快照；字节帧绝不经过 `ctx.resources`。

## 数据流与生命周期

**打开。** SSH provider 在行打开时调用 `preview.open`，经 `sidebarRight.openResourceIn` 打开；`replaceTab` 使用真实 tab ID，第四参数为判别化 `FilesPreviewPlacement`（缺省/原位替换、`sidebar`、`float`）。Navigator 记忆以 `session + provider incarnation + PaneId` 键控。

**资源地址。** 地址是内存中的随机 UUID v4：`dsh-resource://mrfw-remote/<uuid>`，不携带会话、环境、根、授权或路径事实。实时条目以逻辑键（identity + path）映射，同一键复用同一 id 以便去重；条目在最后一次 pin 释放、打开失败、失效、替换或 dispose 时移除，总数有界。过期地址仍可渲染显式失效态；无持久化查找，reload 后不可复活。

**读取。** 请求 `{sessionId, environmentId, rootId, relativePath, authorization}`，`relativePath` 非空。Host 返回元数据 + 恰好一个 `bytes` binary attachment；双侧 2 MiB 上限，空文件为零字节附件，超限整次拒绝、绝不截断。

**Host 读取管线。** 整次读取在同一条 owned channel 上完成：初始有序准入 → LSTAT 根/祖先/目标 + canonical 校验 → 只读 OPEN → FSTAT 类型/大小/元数据 → 深度 1 的 128 KiB 串行 READ（含 EOF 确认）→ 发布前 FSTAT + 全祖先链重探针 → 通道内严格 CLOSE → 关闭 channel → drain 通知复核 + 全新最终有序准入 → 返回。取消关闭自有 channel 并持位到清理完成；Registry 临界区内无 SSH I/O。

**生命周期。** 每个 `session/env/root/incarnation` 一份共享引用计数元数据租约，供树/Viewer/Navigator 三方；最后观察者释放，disposal 后不再续租。关闭、卸载或取消释放客户端槽位；无共享文件缓存、Blob 或落盘。

## 失败与安全边界

- `filePreview:'stable-path'` 是独立 opt-in，不随 `read` 或 `directoryListing` 继承；前置条件是二者已成立。绑定摘要包含该字段，保存等价比较也包含它。
- 旧 manifest 不迁移到该权限；预览设置变更走正常绑定摘要重登记/重选语义。
- `RemoteEndpointView.preview?: 'sftp-binary-v1'` 只是发现提示：仅在 `browseAuthorization` 与 Host 服务/transport/标志门禁全部通过后设置；未知或缺失值只丢预览。旧 Host 保持 list-only。
- 仅个人托管（SFTP 直连与带独立 SFTP 路径授予的 Helper）；其余 transport/custody fail closed。
- 文件级失败（permission、not-regular、missing、too-large、changed、invalid-content）不逐出树；授权失效独立；载体/预算/取消语义稳定。
- 拒绝 FIFO/link/device/unknown；SFTP v3 无 inode/fd-bound/ABA 防护，无法证明硬链接来源或防御远端并发恶意改名——`stable-path` 部署断言覆盖探针之外的部分。
- 不记录 Host 原始异常、stderr、路径或授权材料。

## 兼容性与限制

- 客户端要求 RPC 服务与活的 Viewer candidates；宿主版本范围与 SSH 浏览相同，即完整 `SUPPORTED_SSH_RELEASES`。低于 SSH 浏览地板的宿主本来就不能选择远端根。
- `sftp-binary-v1` 由 `src/compat/remote-file-preview.ts` 直接读取 `SUPPORTED_SSH_RELEASES` 签发，没有独立预览 release 表。
- 客户端预算：至多 8 个活资源记录、4 个保留 Viewer 内容、2 个在途读取；满额时原位替换可暂存一个仅含元数据的候选，打开失败时旧标签与内容保持可用。
- Markdown ≤128 KiB / ≤4096 节点，按安全白名单文本 AST 渲染；无图片、HTML、链接、网络或远端内嵌；超限回退源码。PDF/Office/其他二进制只报元数据或不支持。
- 远端行菜单、搜索与下载是独立能力（ADR-0054），不属于 Viewer；Viewer 自身永不获得它们。

## 代码与验证入口

- 实现：`src/client/file-preview/`、`src/client/files-tree/`、`src/remote/files-service.ts`、`src/remote/files-contract.ts`、`src/compat/remote-file-preview.ts`。
- 测试：`tests/remote-file-preview-contract.spec.ts`、`tests/client-remote-file-preview.spec.ts`、`tests/client-remote-preview-viewer.spec.tsx`、`tests/remote-preview-presentation.spec.ts`、`tests/remote-files-service.spec.ts`。
- 门禁：`pnpm test`、`pnpm typecheck`、`pnpm pack:check`、`pnpm docs:check`。

相关文档：[Files 浏览合同](../contracts/files-browsing.md)、[Files 浏览架构](./file-browsing-providers.md)、[SSH 远端架构](./remote-environments.md)、[ADR-0053](../decisions/ADR-0053-provider-remote-file-preview.md)、[ADR-0054](../decisions/ADR-0054-remote-file-browsing-parity.md)。
