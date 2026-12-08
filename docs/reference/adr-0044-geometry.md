---
schema: 1
id: ref-adr-0044-geometry
type: reference
status: historical
lang: zh
date: 2026-11-16
---

# ADR-0044 几何证据与行配方（历史参考）

## 范围与适用版本

本附录保留 [ADR-0044](../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md) 的几何实测、槽位证据与 D2 行几何配方原文；决策、边界与备选以 ADR 正文为准。适用于 24 个受支持发布（`0.1.5-rc.2` … `0.2.2-rc.3`），两代行几何分界为 `0.2.2-alpha.2`，rail 圆角独立分界为 `0.1.6-alpha.2`。

迁移前的状态行为：Accepted（2026-11-16 决策定案；同日外部技术评审后修正 rail 圆角史（F1）；同日实施期 GUI 复核后追加按钮高度规则（A，见 [修订二](../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md#修订二2026-11-16实施期-gui-复核-a按钮高度跟随设置行-occupant)），实施与验收见计划）。

## 技术参考

### 实施期几何证据（原 Investigation）


以下证据均于 2026-11-16 在本机取得；上游事实用受支持 tag 的源码核对，几何数值用一次性
Chromium headless 复刻宿主 CSS 实测（不引入浏览器测试依赖，仅作为计划证据）。

#### 宿主两代行配方（逐值）

| 属性 | 旧几何（19 个版本） | 新几何（5 个版本） |
| --- | --- | --- |
| 侧栏列 inline padding | 12px（`--dsh-sidebar-inline-padding`） | 8px（同名 token，值变） |
| 行包装 | `width: calc(100% + 4px); margin: 4px -2px` | `width: 100%; margin: 4px 0` |
| 按钮 padding | `0 10px 0 8px` | `0 calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset))`（= 9px）+ `border-inline: 3px solid transparent` |
| 按钮 gap | 8px | `var(--dsh-sidebar-label-gap)`（= 6px） |
| 按钮圆角 | 12px | `var(--dsw-radius-md)`（= 12px） |
| rail 尺寸/边框 | 36×36；0.2.2-alpha.2 之前无 `border-inline` | 36×36；`border-inline: 0`、`background-clip: border-box`（随 `86fb01a613` 新增） |

来源：`dsh-v0.1.5-rc.2` 至 `dsh-v0.2.1-rc.5` 的
`packages/client/ui-settings-general/src/client/SettingsRoot.module.css`（旧值）与
`dsh-v0.2.2-alpha.2` 起的同一文件（新值）。**参照行统一取设置触发行**（`.triggerRow /
.trigger`）：新几何下账号 launcher（`packages/client/ui-settings-account/src/client/AccountMenu.module.css`，
自 `0.2.2-alpha.2` 起）与它使用同一 token 配方，截图里那一行正是账号 launcher；旧几何下账号
launcher 自己的 padding 不同（`6px`；未登录形态 `6px 2px 6px 6px`），不作参照。因此
"与下方行对齐"等价于"复刻 `.triggerRow` / `.trigger`"。

#### rail 圆角与行包装属性的独立分界

rail 圆角不属于两代行几何，它有一条更早的分界（commit `c6b81a75fd`，首个 tag `dsh-v0.1.6-alpha.2`）：

| 属性 | `0.1.5-rc.2`、`0.1.6-alpha.1`（2 个版本） | `0.1.6-alpha.2` … `0.2.2-rc.3`（22 个版本） |
| --- | --- | --- |
| `.trigger.rail` 圆角 | `border-radius: 50%` + `corner-shape: round` | 无覆盖，继承 `.trigger` 的 12px |
| `.triggerRow` 定位 | 无 `position` | `position: relative` |

本配方在 rail 上采纳 `border-radius: var(--dsw-radius-md, 12px)`：与执行该分界之后的 22 个版本逐像素
一致，最老 2 个版本（宿主圆形）出现已记录的圆角偏差（无 ink/布局影响）。曾考虑的
`max(12px, 50% - 2 * inset)` 在 5 个新几何版本上为 12px、在 19 个旧几何版本上为 18px，只在
5 + 2 个版本上与宿主一致、其余 17 个不符，否决。不存在能区分 `0.1.6-alpha.2` 的 CSS-only 探针
（`--dsh-sidebar-inline-padding` 在所有旧版本都是 12px，`--dsw-*` 族出现得更晚），因此接受这 2 个
最老版本的偏差。

`@media (hover: hover)` 只存在于 `0.2.2-alpha.2` 起的 5 个版本；旧 19 个版本的 `.trigger:hover`
没有 media 包装。本配方保持不包装（见 D2 的取舍说明）。

#### 设置行可见 occupant 的按钮高度分界 `0.2.0-rc.1`（A 修订依据）

行几何之外还有一条**按钮高度**的分界，与 D2 初稿的 42px 固定高度冲突：侧栏设置行（`.settingsArea`）的可见 occupant 在 `dsh-v0.2.0-rc.1` 前后是两个不同组件。

| 版本 | 设置行 occupant | 可见触发器高度 |
| --- | --- | --- |
| `0.1.5-rc.2` … `0.1.7-rc.2`（7 个版本） | `ui-settings-general` 的设置触发行（`.triggerRow` / `.trigger`） | 42px |
| `0.2.0-rc.1` … `0.2.2-rc.3`（17 个版本） | `ui-settings-account` 的账号 launcher：未登录 `[data-signed-out='true']` 32px、已登录 44px、`[data-collapsed='true']`（rail）36px | 32 / 44px |

本插件固定 42px 时，hover 药丸在 7 个最老版本上与下方一致，在 17 个账号 launcher 版本上不一致：未登录矮 10px（42 vs 32），已登录只差 2px（42 vs 44）。2026-11-16 在隔离 web 组合（`0.2.2-rc.3`、未登录）实测：本行按钮盒 264×42（x 8..272）、下方 More 按钮盒 264×32（x 8..272），hover 背景、圆角、x 范围相同，**只有高度差 10px**。用户据此要求在 A 修订中让按钮高度跟随可见行（见 [修订二](../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md#修订二2026-11-16实施期-gui-复核-a按钮高度跟随设置行-occupant)）。

#### 几何实测（288px 宽侧栏，相对侧栏左缘的 CSS px）

（数值为对应元素盒的左缘：图标取 `svg` 元素盒、文字取 label 元素盒。宿主字形在 16/14px
方形内还有约 1-2px 的墨迹内缩，两侧都用同一取法，故 Δ 不受影响。参考行：新几何取账号 launcher 的未
登录形态（截图中的 "⋯ 更多"），旧几何取设置触发行。）

| 场景 | 本行图标左缘 | 参考行图标左缘 | Δ | 本行文字左缘 | 参考行文字左缘 | Δ |
| --- | --- | --- | --- | --- | --- | --- |
| 新几何 + 当前样式 | 14 | 20 | **-6** | 38 | 42 | **-4** |
| 新几何 + 拟议样式 | 20 | 20 | 0 | 42 | 42 | 0 |
| 旧几何 + 当前样式 | 18 | 18 | 0 | 42 | 42 | 0 |
| 旧几何 + 拟议样式 | 18 | 18 | 0 | 42 | 42 | 0 |

按钮盒：新几何拟议 `left 8 / right 280 / padding-inline 9 / border 3 / gap 6 / radius 12`，
与参考行逐值相同；旧几何拟议 `left 10 / right 278 / padding 8 / 10 / border 0 / gap 8 / radius 12`，
与旧宿主 `.trigger` 逐值相同。

rail（折叠态 56px 列，角点命中测试在 (3,3)/(4,4) 处区分 12px 与 50%）：当前样式的 50% 圆形只与最老
2 个版本一致；`0.1.6-alpha.2` 起的 22 个版本宿主都是 12px，当前样式在 (3,3)/(4,4) 处与宿主不同。
拟议的 `var(--dsw-radius-md, 12px)` 在这 22 个版本上命中 12px、与宿主一致；最老 2 个版本命中 12px
而宿主是 50%，属已记录的已知偏差（见上节）。

#### 同槽争抢实测（同一复刻）

- 仅本行：left 8、宽 272、icon 20、label 42，与下方设置行一致。
- 再渲染一条 Cordis 样式的全宽行（order 0，在前）：本行 left 280、right 552——整行被推出 288px
  列，不可见。
- 拟议共存规则下：Cordis 行与本行各占一整行（left 8、宽 272），icon/label 仍为 20/42；rail 下
  两个 36px 入口在 x = 10 纵向排列；只有本行时，列布局与现状逐像素相同。

#### 图标现状

| 入口 | 图标 | 位置 |
| --- | --- | --- |
| 侧栏 footer 行 | `IconSettings`（齿轮） | `WorkspaceFoldersAction.tsx:338` |
| 新会话 Hero 行 | `IconWorkspaceTree` | `HeroWorkspaceEntry.tsx:100` |
| 工作区 `...` 菜单项 | `IconWorkspaceTree` | `workspace-menu.ts:161` |
| Files 根切换器 trigger | `IconFolderClose` | `RootSwitcher.tsx:329` |
| 宿主设置触发行 | `IconSettingsOutlineMedium` | `ui-settings-general/src/client/chrome.tsx` |

`IconWorkspaceTree` 的兼容探针为
`selectIconOr(['IconWorkspaceTreeOutlineRegular'], IconFolderOpen)`：Regular 字族自
`0.1.7-alpha.1` 起存在，更早版本回退 folder 字形（`src/compat/client-icons.ts:110-113`）。
尺寸沿用宿主设置行的 `wide ? 16 : 18` 惯例。


### 槽位机制与生态抽样（原背景证据）

宿主没有 slot 级的"择一/让位/优先级接管"机制：`priority` 只对**同一个 cell** 生效，而 list 槽的
cell 键是 `id`——不同 id 的注册全部共存并全部渲染；宿主自带的"让位"只存在于装载期 `!!js` 行守卫
（better-sidebar 的双挂载互斥）、右侧栏 tab kind 的 band 接管（`priority: 'extension'` 盖住
builtin，卸载即恢复）与渲染崩溃的 `abdicate`，都与本槽无关
（`docs/subsystems/slots.md:60-69`；`ui-slots/src/index.ts:1266-1386,1410-1446`）。生态插件处理同槽
几何冲突的实际做法是 **CSS/DOM 布局修补**，不是隐藏自己：`dsh-balance-simple` 在本卡挂载期间用
`:has()` 把 `[data-slot="sidebar.footer.action"]` 变成纵向列；`dsh-vt-quote-bar` 与
`dsh-plugin-crypto-ticker` 在宿主 flex 容器上加换行；`dsh-sidebar-organizer` 只枚举
`entriesOfSlot` 做重排；`dsh-ego-browser` 按另一插件的服务是否存在选择另一条集成面。抽样中
**没有任何插件"同槽有人注册就静默隐藏"**。

还必须记录一个否决前提：`ctx.slots.entries / entriesOfSlot / subscribe / getVersion` 在全部 24 个
受支持版本上都是公开 API（`ui-renderer/src/client/registry.ts:403-473`），但槽账本只能回答"谁
注册了"，回答不了"谁渲染了"。"有他人注册就让位"的朴素判据（如
`entriesOfSlot('sidebar.footer.action').length > 1`）会让本入口在**所有标准安装**里永久消失
（`cordis-panel` 永远注册、通常不渲染）；"渲染可见"只能靠 DOM 观测，且两个插件都实现这种让位时
会互隐/抖动，`return null` 让位又会让"让位者"仍占着 ledger cell、无法组合。2026-11-16 产品决策：
**选择共存，不做让位/隐藏**。


### D2 行几何：一份配方 + 宿主 token fallback，两代逐像素（rail 圆角独立分界）

`src/client/styles.ts` 的 footer 规则改写为：

```css
/* 宿主在 0.2.2-alpha.2 把侧栏行从"2px 外扩 + 12px 列内边距"改成 paint-inset token
 * 配方（row-padding 12 / paint-inset 3 / label-gap 6，列内边距 8）。旧宿主没有
 * --dsh-sidebar-* 自定义属性：下面的 fallback 就是旧值，因此一份声明在两代上都与
 * 宿主 .triggerRow / .trigger 逐像素一致。 */
.mrfw-triggerRow {
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  width: calc(100% + 4px - min(4px, 2 * var(--dsh-sidebar-paint-inset, 0px)));
  margin: 4px calc(-2px + min(2px, var(--dsh-sidebar-paint-inset, 0px)));
}

.mrfw-triggerRow.mrfw-railRow {
  width: 36px;
  margin: 8px 0 10px;
}

.mrfw-trigger {
  box-sizing: border-box;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--dsh-sidebar-label-gap, 8px);
  width: auto;
  height: 42px;
  margin: 0;
  padding-block: 0;
  padding-inline:
    calc(var(--dsh-sidebar-row-padding, 8px) - var(--dsh-sidebar-paint-inset, 0px))
    calc(var(--dsh-sidebar-row-padding, 8px) - var(--dsh-sidebar-paint-inset, 0px)
      + max(0px, 2px - var(--dsh-sidebar-paint-inset, 0px)));
  border: none;
  border-inline: var(--dsh-sidebar-paint-inset, 0px) solid transparent;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
  background-clip: padding-box;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.mrfw-triggerRail {
  flex: none;
  width: 36px;
  height: 36px;
  margin: 0;
  padding: 0;
  gap: 0;
  justify-content: center;
  border-inline: 0;
  background-clip: border-box;
  border-radius: var(--dsw-radius-md, 12px);
}

/* 设置行的可见 occupant 分界（[修订二](../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md#修订二2026-11-16实施期-gui-复核-a按钮高度跟随设置行-occupant)）：0.1.7-rc.2 及以前是 42px 的设置触发行，
   0.2.0-rc.1 起是账号 launcher（未登录 32px / 已登录 44px / rail 36px）。按钮高度
   跟随它，让 footer 两行的 hover 药丸同尺寸；没有该标记的宿主保持上面的 42px，
   rail 保持自己的 36px。 */
[data-slot='sidebar']:has(button[data-signed-out='true']) .mrfw-trigger:not(.mrfw-triggerRail) {
  height: 32px;
}

[data-slot='sidebar']:has(button[data-signed-out='false']) .mrfw-trigger:not(.mrfw-triggerRail) {
  height: 44px;
}
```

推导（`inset = var(--dsh-sidebar-paint-inset)`）：

- 旧宿主 `inset` 未定义 → 0：行包装宽 `100% + 4px - min(4px, 0) = +4px`、
  `margin-inline = -2px + min(2px, 0) = -2px`；按钮 `padding-left = 8px`、border 0、
  `padding-right = 8px + max(0px, 2px) = 10px`、gap 8px、圆角 12px——与旧宿主逐值相同。
- 新宿主 `inset = 3px`：行包装宽 `100%`、`margin-inline = 0`；按钮 `padding-left = 12 - 3 = 9px`、
  border 3px、内容缩进 12px，`padding-right = 9 + max(0px, -1px) = 9px`、gap 6px、圆角 12px——
  与新宿主逐值相同。
- 右 padding 的 `max(0px, 2px - inset)` 只服务旧宿主：旧配方左右不对称（左 8 / 右 10），补上
  2px 才能让长 label 的省略阈值与 hover 底色右缘也逐像素一致；新宿主该补偿为 0。
- rail 圆角走自己的分界（见《实施期几何证据（原 Investigation）》）：`0.1.6-alpha.2` 起 22 个版本宿主为 12px，只有最老 2 个
  版本是 50%；`var(--dsw-radius-md, 12px)` 与这 22 个版本逐像素一致，最老 2 个版本接受 12px 的已知
  偏差（旧公式 `max(12px, 50% - 2 * inset)` 会在这 22 个版本上错成 18px，否决）。
- rail 其余（36×36、margin、padding、gap）两代相同；`.mrfw-triggerRow` 补 `position: relative` 与
  `0.1.6-alpha.2` 起的宿主一致（最老 2 个版本没有该声明；本行无定位后代，不影响布局）。
- 高度规则（[修订二](../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md#修订二2026-11-16实施期-gui-复核-a按钮高度跟随设置行-occupant)）只改高度（32 / 44），左内边距、gap、圆角与 hover token 不变，因此 icon/label
  左缘仍为 20 / 42；`:not(.mrfw-triggerRail)` 让 rail 保持 36px；宿主重命名 `data-signed-out` 时
  规则不匹配，静默回退 42px（即今天的尺寸）。
- `@media (hover: hover)` 包装只在 5 个新几何版本存在；本配方保持不包装：与 19 个旧版本一致，
  触屏上与 5 个新版本存在"有无 hover 反馈"的差异（桌面指针设备无差异）。刻意取舍：不改变旧版本
  行为，且差异只在无 hover 能力的设备上可见。hover 填充用 `background-color` 长写（[修订三](../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md#修订三2026-11-16hover-药丸宽度填充必须用-background-color-长写)），
  保留基础规则的 `background-clip: padding-box`，绘制宽度与宿主行一致。
- 按钮高度跟随设置行可见 occupant（见 《实施期几何证据（原 Investigation）》的高度分界与[修订二](../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md#修订二2026-11-16实施期-gui-复核-a按钮高度跟随设置行-occupant)）：账号 launcher 宿主未登录 32px、已登录 44px；`0.1.7-rc.2` 及以前命中上面的 42px 回退；rail 保持 36px。14/22 字号、hover token、transition 不变；宽/rail 两种形态的 icon 尺寸仍为 16 / 18。
- 不引入 JS 代际探测、不比较版本字符串：CSS fallback 本身就是结构探测（ADR-0009 的原则在这里
  不需要额外机制）。


## 来源与验证

- 上游事实用受支持 tag 的源码核对（`ui-sidebar`、`ui-settings-general`、`ui-settings-account`、`ui-renderer`）。
- 几何数值于 2026-11-16 用一次性 Chromium headless 复刻宿主 CSS 实测，未引入浏览器测试依赖。

## 限制

- 计数（24/22/5/7-24 等）是 2026-11-16 决策与实施时的集合，后续版本修订见 ADR 正文的修订三至修订五。
- 实测为隔离 Web 组合与复刻，不是上游发布包的逐像素保证。
