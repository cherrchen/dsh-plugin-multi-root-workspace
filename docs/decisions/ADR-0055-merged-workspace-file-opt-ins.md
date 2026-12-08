---
schema: 1
id: ADR-0055
type: adr
status: accepted
lang: zh
date: 2026-11-30
---

# ADR-0055：SSH 绑定把四项 stable-path 断言合并为一个「工作区文件功能」开关

实施于 `feat/ssh-file-select`。**2026-12-08 追溯接受（原 Proposed 2026-11-30）**。同日修订：删除开关下方的合并提示文案与快捷能力菜单的行内警告，开关只保留标签。

## 背景

[ADR-0052](ADR-0052-provider-file-browsing.md)、[ADR-0053](ADR-0053-provider-remote-file-preview.md) 与 [ADR-0054](ADR-0054-remote-file-browsing-parity.md) 把 SSH 远端的浏览、预览、搜索与下载做成四个互相独立的默认关闭 `stable-path` 绑定断言。界面随之提供了四个独立开关：绑定编辑表单里的四节、以及远端行 `…` 菜单快捷能力编辑器里的四行。

这四项对使用者是同一件事——「这个远端根能不能使用工作区文件功能」——四个开关让同一个部署前提被重复声明四次，编辑面也显得零碎。Host 合同不能直接删除：四项断言分别解锁不同端点与预算，绑定摘要与 `withheld` 语义按字段计算；后三项要求 `read` 与 `directoryListing`，浏览本身要求 `read`。

## 决策

1. **界面合并**。`SshWorkspaceBindingsDialog` 内联表单、`AddBindingWizard`、`AddRemoteWizard` 和远端行 `…` 菜单的快捷能力编辑器都使用同一个 **工作区文件功能** 开关。新绑定默认关闭，勾选后同时启用浏览、预览、搜索和下载。开关只显示标签，路径语义在用户指南中说明（2026-11-30 修订）。
2. **草稿一个布尔**：`BindingDraft.workspaceFiles`。序列化在 `read` 成立时一次写入 `directoryListing`/`filePreview`/`fileSearch`/`fileDownload` 四个 `'stable-path'`，否则四项都不写；`workspaceFileAssertions()` 是唯一写入点，编辑表单、两个向导与快捷菜单共用。
3. **回填与归一化**。旧绑定已有 `read` 和 `directoryListing` 时，合并开关显示为开启。保持开关开启并再次保存时，原先只启用部分功能的绑定会写入全部四项断言，即使这次只编辑动作或传输配对。绑定摘要随之改变，已登记的绑定进入 `withheld`，新增能力在重新登记后生效。这是预期的升级行为。
4. **Host 合同不变**：清单校验、摘要计算、`withheld` 流转、端点视图提示与全部预算保持原样；不新增 wire 字段，也不删除四项断言。
5. **远端路径语义**。四项文件功能按配置的 SFTP 路径访问。远端应用在两次操作之间用同路径的真实目录替换原目录时，只要后续操作通过路径和授权校验，就可能访问替换后的目录。这是预期行为。`stable-path` 断言要求每次操作期间相关路径保持稳定。Helper 为 `remote_bash` 和 `remote_copy` 提供的对象身份校验沿用各自的合同。见 [ADR-0052](ADR-0052-provider-file-browsing.md#6-各后端的诚实边界)。

## 备选方案

- **保留四个独立开关**：与需求相反；四项共享同一个部署前提，逐个声明不增加信息。
- **三态开关**（部分开启显示 indeterminate）：可见状态更精确，但需要新的控件语义与文案，而旧的部分组合只在重新保存时出现一次；用户要求的也是一个开关。
- **只合并快捷菜单、保留表单四个开关**：编辑面仍有四个开关，「四合一」不成立。
- **把 Host 清单也合并成一个字段**：需要改协议、改摘要计算并破坏已保存绑定的兼容；四项断言分别解锁不同端点的授权模型也会丢失。

## 后果

- 用户一次操作声明四项部署断言；界面只保留开关标签，不再逐条展示前提（2026-11-30 修订：删除合并提示与快捷能力菜单的行内警告），部署断言的安全说明由用户指南与参考文档承担。
- 四项仍各自 fail closed：未开启的绑定在 Host 清单校验处没有任何断言。
- 测试按合并语义覆盖：草稿序列化、编辑表单、两个向导、快捷能力菜单与旧绑定的归一化回填。

## 相关文档

- [ADR-0052](ADR-0052-provider-file-browsing.md)、[ADR-0053](ADR-0053-provider-remote-file-preview.md)、[ADR-0054](ADR-0054-remote-file-browsing-parity.md)
- [用户指南](../guide/user/ssh-remote-environments.md#在-files-标签页浏览远端目录可选)
- [Provider 浏览架构](../architecture/file-browsing-providers.md)
- [SSH 参考](../reference/ssh-remote-environments.md)
