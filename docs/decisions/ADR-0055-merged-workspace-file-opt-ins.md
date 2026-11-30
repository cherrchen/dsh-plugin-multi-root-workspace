# ADR-0055：SSH 绑定把四项 stable-path 断言合并为一个「工作区文件功能」开关

## 状态

Proposed，2026-11-30。实施于 `feat/ssh-file-select`；接受与否由维护者决定。同日修订：删除开关下方的合并提示文案与快捷能力菜单的行内警告，开关只保留标签。

## 背景

[ADR-0052](ADR-0052-provider-file-browsing.md)、[ADR-0053](ADR-0053-provider-remote-file-preview.md) 与 [ADR-0054](ADR-0054-remote-file-browsing-parity.md) 把 SSH 远端的浏览、预览、搜索与下载做成四个互相独立的默认关闭 `stable-path` 绑定断言。界面随之提供了四个独立开关：绑定编辑表单里的四节、以及远端行 `…` 菜单快捷能力编辑器里的四行。

这四项对使用者是同一件事——「这个远端根能不能使用工作区文件功能」——四个开关让同一个部署前提被重复声明四次，编辑面也显得零碎。Host 合同不能直接删除：四项断言分别解锁不同端点与预算，绑定摘要与 `withheld` 语义按字段计算；后三项要求 `read` 与 `directoryListing`，浏览本身要求 `read`。

## 决策

1. **界面合并**：所有绑定编辑路径——`SshWorkspaceBindingsDialog` 内联表单、`AddBindingWizard`、`AddRemoteWizard`、远端行 `…` 菜单的快捷能力编辑器——只渲染一个 **工作区文件功能** 开关；四个旧开关及其提示不再渲染。开关不附带前提说明文案，部署断言的安全说明由用户指南与参考文档承担（2026-11-30 修订）。
2. **草稿一个布尔**：`BindingDraft.workspaceFiles`。序列化在 `read` 成立时一次写入 `directoryListing`/`filePreview`/`fileSearch`/`fileDownload` 四个 `'stable-path'`，否则四项都不写；`workspaceFileAssertions()` 是唯一写入点，编辑表单、两个向导与快捷菜单共用。
3. **回填与归一化**：保存过的绑定只要 `read` + `directoryListing` 成立，开关即显示为开。旧版本按功能单独保存的部分组合会在下次保存时归一为四项全开；绑定摘要因此变化，保存后同样进入 `withheld` 并需要重新登记——归一是显式的重新授权步骤，不是静默扩权。
4. **Host 合同不变**：清单校验、摘要计算、`withheld` 流转、端点视图提示与全部预算保持原样；不新增 wire 字段，也不删除四项断言。

## 备选方案（已拒绝）

- **保留四个独立开关**：与需求相反；四项共享同一个部署前提，逐个声明不增加信息。
- **三态开关**（部分开启显示 indeterminate）：可见状态更精确，但需要新的控件语义与文案，而旧的部分组合只在重新保存时出现一次；用户要求的也是一个开关。
- **只合并快捷菜单、保留表单四个开关**：编辑面仍有四个开关，「四合一」不成立。
- **把 Host 清单也合并成一个字段**：需要改协议、改摘要计算并破坏已保存绑定的兼容；四项断言分别解锁不同端点的授权模型也会丢失。

## 后果

- 用户一次操作声明四项部署断言；界面只保留开关标签，不再逐条展示前提（2026-11-30 修订：删除合并提示与快捷能力菜单的行内警告），部署断言的安全说明由用户指南与参考文档承担。
- 旧的部分组合在编辑保存后变为四项全开，且必须重新登记；界面与用户指南都说明这一行为。
- 四项仍各自 fail closed：未开启的绑定在 Host 清单校验处没有任何断言。
- 测试按合并语义覆盖：草稿序列化、编辑表单、两个向导、快捷能力菜单与旧绑定的归一化回填。

## 链接

- [ADR-0052](ADR-0052-provider-file-browsing.md)、[ADR-0053](ADR-0053-provider-remote-file-preview.md)、[ADR-0054](ADR-0054-remote-file-browsing-parity.md)
- [用户指南](../guide/user/ssh-remote-environments.md#在-files-标签页浏览远端目录可选)
- [Provider 浏览架构](../architecture/file-browsing-providers.md)
- [SSH 参考](../reference/ssh-remote-environments.md)
