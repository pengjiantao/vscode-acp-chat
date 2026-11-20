# DESIGN — 输入框工具栏单行自适应与二级级联设置菜单

- **状态**：待实现（Proposed）
- **日期**：2026-11-20
- **范围**：
  - 宿主 HTML 模板微调（`src/views/chat.ts`）
  - Webview 类型定义（`src/views/webview/types.ts`）
  - 工具栏组件与布局引擎（`src/views/webview/component/session-toolbar.ts`）
  - 浮层描述定位共享工具（`src/views/webview/widget/desc-popover.ts`，新增）
  - 二级级联设置菜单组件（`src/views/webview/widget/session-settings-menu.ts`，新增）
  - 现有下拉框与 Tooltip 适配（`src/views/webview/widget/dropdown.ts`、`src/views/webview/widget/tooltip.ts`）
  - 样式体系（`media/main.css`）
  - 单元与集成测试（`src/test/webview.test.ts` 等）
- **不影响**：ACP 协议格式、Extension ↔ Webview 消息契约、会话持久化与偏好存储逻辑

---

## 1. 背景与目标

### 1.1 现状问题

当前聊天输入区底部的 `#options-bar` 存在以下体验与布局缺陷：

1. **属性多时被迫折行**：`#left-options` 使用 `flex-wrap: wrap`，当 Agent 返回较多配置项（如 `mode`、`model`、`thought_level`、运行环境、布尔开关等）或侧边栏宽度较窄时，下拉框与 `#context-usage-ring` 会折成两行甚至三行，挤压消息阅读高度且视觉凌乱。
2. **属性优先级未归一化**：`src/acp/client.ts` 的 `extractConfigOptions` 会把 `mode` 与 `model` 拆出，其余配置按 Agent 返回顺序存入 `genericConfigOptions`。目前 `SessionToolbarComponent.renderGenericConfigOptions` 直接按原始数组顺序渲染，`thought_level` 可能排在其他自定义项之后，导致窄屏下重要属性位置靠后。
3. **缺少统一紧凑入口**：没有溢出折叠与级联设置菜单，无法在不折行的前提下兼顾“窄屏极简”与“宽屏快捷操作”。

### 1.2 设计目标

1. **单行固定骨架 + 最大化展示属性**：
   - 输入框底部工具栏始终保持**单行不折行**；
   - **固定展示**三类核心控件：选择图片按钮（`#attach-image`）、上下文用量环（`#context-usage-ring`，有数据时展示）、发送/停止按钮（`#send` / `#stop`）；
   - 剩余水平空间按面板宽度尽可能多地直接展示属性下拉框：**最多全部展示**（此时不显示冗余的二级菜单按钮），当无法全部容纳时展示前缀项 + 二级菜单按钮，**最少不展示任何属性下拉框，仅展示一个二级菜单按钮**。
2. **确定性的展示优先级（从左到右）**：
   - 严格按照 `mode` → `model` → `thought-level` → 其余 Agent 返回顺序的配置项排列；
   - 窄屏溢出时从右侧（低优先级）向左侧（高优先级）逐个收起；二级菜单内部也遵循完全一致的顺序。
3. **二级级联菜单与智能防冲突悬浮定位**：
   - 参考“会话设置”级联交互：点击设置按钮弹出**一级属性清单**（图标 + 属性名 + 当前值摘要 + 右箭头 `>`），悬浮/点击/键盘展开**二级选项菜单**（分组标题、勾选态、模型星标），悬浮具体选项时展示**描述悬浮框**；
   - 二级选项菜单与描述悬浮框根据视口**左、右、上、下**的空闲空间智能择向并避开互相遮挡，不超出视口、不与上一级菜单重叠。
4. **保持既有插件视觉与交互风格**：
   - 沿用 VS Code 主题 CSS 变量（`--vscode-*`）、Codicons 图标、现有 `.custom-dropdown` / `.dropdown-popover` / `.acp-dropdown-item-desc-popover` 视觉规范与 `TooltipManager` 互斥规则；
   - UI 文案沿用插件现有的英文体系（如 `"Session Settings"`）。

### 1.3 非目标

- 不修改 ACP 协议能力声明或 `selectMode` / `selectModel` / `selectConfigOption` / `toggleModelStar` 等宿主消息结构；
- 不移除或破坏 `#mode-dropdown`、`#model-dropdown`、`#config-options-container` 的既有 DOM 节点与测试契约（如 `src/test/webview_toolbar_performance.test.ts` 的节点复用要求）；
- 不修改工具栏之外的输入框富文本或 `@`/`/` 补全弹窗行为。

---

## 2. 关键设计决策

| 决策点                   | 采用方案                                                                     | 未采用方案与理由                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 二级菜单内展示的属性范围 | 展示**全部**当前会话属性（含已在栏上可见的项），按统一优先级排序             | 仅展示被折叠的隐藏项：窗口微调时菜单内容会频繁增减，且栏上标签被截断时用户无法查看完整值；展示全部与参考图“会话设置”一致 |
| 二级菜单按钮的显示时机   | 仅当存在至少 1 个属性**且**无法全部展示时显示（`visibleCount < totalCount`） | 始终显示：在宽屏所有属性都已可见时会占用额外 28px 空间，违背“最多全部展示”的紧凑目标                                     |
| 触发按钮图标             | `.codicon-settings`（VS Code 内置三滑块图标）                                | `.codicon-ellipsis`（`...` 已用于 Tab 溢出按钮）或 `.codicon-gear`（易与全局扩展设置混淆）                               |
| 溢出隐藏机制             | 使用 `.is-overflow-hidden` 类控制显隐，保留 DOM 节点                         | 从 DOM 中销毁/重建下拉组件：会破坏节点复用性能（64+ 模型项重建开销）并增加事件监听泄漏风险                               |
| 二级菜单挂载位置         | 挂在 `document.body` 下，使用 `position: fixed` 定位                         | 挂在 `#left-options` 内使用 `position: absolute`：难以在窄侧边栏中向左侧或上下跨区域避让                                 |
| Usage 环位置             | 移入 `#right-options`，紧邻 `#send` / `#stop` 左侧                           | 留在 `#left-options` 尾部：属性增减或折行测量时会影响右侧固定区边界计算                                                  |

---

## 3. DOM 结构与兼容策略

### 3.1 `#options-bar` 布局结构（`src/views/chat.ts`）

```html
<div id="options-bar" role="toolbar" aria-label="Session options">
  <div id="left-options">
    <button
      id="attach-image"
      class="icon-button"
      aria-label="Attach image"
      acp-title="Attach image"
    >
      <span class="dropdown-icon codicon codicon-file-media"></span>
    </button>

    <div class="custom-dropdown" id="mode-dropdown" style="display: none;">
      ...
    </div>
    <div class="custom-dropdown" id="model-dropdown" style="display: none;">
      ...
    </div>
    <div id="config-options-container" class="config-options-container"></div>

    <!-- 新增：二级菜单入口容器（无溢出时保持 display: none） -->
    <div
      id="session-settings-dropdown"
      class="session-settings-dropdown"
      style="display: none;"
    >
      <button
        id="session-settings-btn"
        type="button"
        class="icon-button session-settings-trigger"
        aria-label="Session settings"
        acp-title="Session settings"
        aria-haspopup="menu"
        aria-expanded="false"
      >
        <span class="dropdown-icon codicon codicon-settings"></span>
      </button>
    </div>
  </div>

  <div id="right-options">
    <!-- 从 #left-options 移至 #right-options，与发送按钮一起作为右侧固定锚点 -->
    <div
      id="context-usage-ring"
      class="context-usage"
      hidden
      aria-label="Context usage"
    >
      <svg viewBox="0 0 18 18" width="18" height="18" role="img">
        <circle class="context-usage__bg" cx="9" cy="9" r="7"></circle>
        <circle
          class="context-usage__fg"
          cx="9"
          cy="9"
          r="7"
          transform="rotate(-90 9 9)"
        ></circle>
      </svg>
    </div>
    <button
      id="send"
      class="icon-button"
      aria-label="Send message"
      acp-title="Send (Enter)"
      disabled
    >
      <span class="dropdown-icon codicon codicon-send"></span>
    </button>
    <button
      id="stop"
      class="icon-button"
      aria-label="Stop generation"
      acp-title="Stop"
      style="display: none;"
    >
      <span class="dropdown-icon codicon codicon-debug-stop"></span>
    </button>
  </div>
</div>
```

视觉效果对比：

- **宽面板（全部放下）**：
  `[📷]  [✨ Full Access ▾]  [🤖 DeepSeek-V4.1-Flash ▾]  [💡 On (default) ▾]  [Local Environment ▾]  [Off ▾]      [◔]  [➤]`
- **中面板（部分溢出）**：
  `[📷]  [✨ Full Access ▾]  [🤖 DeepSeek-V4.1-F... ▾]  [💡 On (default) ▾]  [⚙]      [◔]  [➤]`
- **极窄面板（零属性直出）**：
  `[📷]  [⚙]                                                                    [◔]  [➤]`

### 3.2 与既有测试夹具的向后兼容

仓库内有 7 个测试文件（`webview.test.ts`、`webview_toolbar_performance.test.ts`、`fork_session.test.ts`、`new_session_first_message.test.ts`、`session_loading_feedback.test.ts`、`session_metadata_isolation.test.ts`、`session_state_switching.test.ts`）构建了独立 HTML 夹具，可能不包含 `#options-bar` 或 `#session-settings-dropdown`。

因此：

1. `SessionToolbarElements`（`src/views/webview/types.ts`）保留原有 4 个必选字段，新增字段全部设为可选：
   ```ts
   export interface SessionToolbarElements {
     modeDropdown: HTMLElement;
     modelDropdown: HTMLElement;
     configOptionsContainer: HTMLElement;
     contextUsageRing: HTMLDivElement;
     optionsBar?: HTMLElement | null;
     leftOptions?: HTMLElement | null;
     rightOptions?: HTMLElement | null;
     attachImageBtn?: HTMLElement | null;
     sessionSettingsDropdown?: HTMLElement | null;
   }
   ```
2. `SessionToolbarComponent` 构造时对每个字段逐一执行独立回退，而非整体短路 `options?.elements ?? { ... }`（否则 `WebviewRootComponent` 传入 `this.inputPanel.elements.toolbar` 时会跳过可选字段的 DOM 查找）：
   ```ts
   const base = options?.elements;
   this.elements = {
     modeDropdown:
       base?.modeDropdown ?? getRequiredElement(ctx.doc, "mode-dropdown"),
     modelDropdown:
       base?.modelDropdown ?? getRequiredElement(ctx.doc, "model-dropdown"),
     configOptionsContainer:
       base?.configOptionsContainer ??
       getRequiredElement(ctx.doc, "config-options-container"),
     contextUsageRing:
       base?.contextUsageRing ??
       getRequiredElement<HTMLDivElement>(ctx.doc, "context-usage-ring"),
     optionsBar: base?.optionsBar ?? ctx.doc.getElementById("options-bar"),
     leftOptions: base?.leftOptions ?? ctx.doc.getElementById("left-options"),
     rightOptions:
       base?.rightOptions ?? ctx.doc.getElementById("right-options"),
     attachImageBtn:
       base?.attachImageBtn ?? ctx.doc.getElementById("attach-image"),
     sessionSettingsDropdown:
       base?.sessionSettingsDropdown ??
       ctx.doc.getElementById("session-settings-dropdown"),
   };
   ```
   若存在 `leftOptions` 但不存在 `sessionSettingsDropdown`（例如旧夹具），通过 `leftOptions.insertBefore(dropdown, this.elements.configOptionsContainer.nextSibling)` 将其插在 `#config-options-container` 紧后方（确保位于旧夹具尾部 `#context-usage-ring` 的**左侧**）；若连 `optionsBar` / `leftOptions` 都不存在（如 `webview_toolbar_performance.test.ts`），则自动降级跳过溢出布局，仅执行数据更新。
3. 若旧测试夹具中 `#context-usage-ring` 仍在 `#left-options` 内且处于可见态（`!hidden`），布局宽度计算时将其宽度及左侧间隙计入固定占用，保证兼容。

---

## 4. 属性优先级与数据模型

### 4.1 统一属性描述符

在 `src/views/webview/types.ts` 中定义工具栏与二级菜单共享的只读模型：

```ts
export type SessionAttributeKind = "mode" | "model" | "config";

export interface SessionAttributeDescriptor {
  /** 唯一标识："mode" | "model" | `config:${configId}` */
  key: string;
  kind: SessionAttributeKind;
  /** 原始 configId（仅 kind === "config" 时有值） */
  configId?: string;
  /** 一级菜单标题，如 "Mode"、"Model"、"Thought Level" */
  label: string;
  /** 属性级描述（用于悬浮提示或二级菜单副标题） */
  description?: string | null;
  /** 左侧 Codicon 类名，如 "codicon-sparkle" */
  iconClass?: string;
  /** 当前选中项显示文本，如 "Full Access" */
  currentLabel: string;
  /** 当前选中项 id/value */
  currentValue: string;
  /** 选项列表（包含分组 header、divider、普通 option、星标状态） */
  options: DropdownOption[];
  /** 是否支持星标切换（仅 model 为 true） */
  supportsStar?: boolean;
}
```

### 4.2 优先级排序规则与图标/状态同步

在 `SessionToolbarComponent` 中定义统一的 `thought_level` 判定与图标解析函数，确保栏上胶囊与二级菜单图标规则完全一致：

```ts
export function isThoughtLevelOption(opt: GenericConfigOption): boolean {
  return opt.category === "thought_level" || opt.id === "thought_level";
}

export function getConfigOptionIconClass(
  opt: GenericConfigOption
): string | undefined {
  if (isThoughtLevelOption(opt)) return "codicon-lightbulb";
  return opt.category ? CATEGORY_ICONS[opt.category] : undefined;
}
```

属性从左到右（优先级由高到低）固定按如下顺序构建：

1. **Priority 1 — `mode`**：当 `modes && modes.availableModes.length > 0` 时存在。
   - `label`: `modes.name || "Mode"`
   - `iconClass`: `"codicon-sparkle"`
   - `currentValue`: 优先读取 `modeDropdown.getValue()`（回退 `modes.currentModeId`），确保乐观选择后即时一致
   - `currentLabel`: 匹配 `currentValue` 的 `mode.name || mode.id`（未命中则回退 `currentValue`）
2. **Priority 2 — `model`**：当 `models && models.availableModels.length > 0` 时存在。
   - `label`: `models.name || "Model"`
   - `iconClass`: `"codicon-robot"`
   - `currentValue`: 优先读取 `modelDropdown.getValue()`（回退 `models.currentModelId`）
   - `options`: 与 `updateModelDropdown` 共用同一份 `buildModelDropdownOptions(models, starredSet)` 构建逻辑，保证 `Starred` / `All Models` 分组和星标状态完全一致
3. **Priority 3 — `thought-level`**：`genericConfigOptions` 中所有满足 `isThoughtLevelOption(opt)` 的项（保持其在 Agent 返回列表中的相对顺序）。
   - `iconClass`: `getConfigOptionIconClass(opt)`（`"codicon-lightbulb"`）
   - `currentValue`: 优先读取对应 `Dropdown.getValue()`（回退 `opt.currentValue`）
4. **Priority 4+ — 其余通用配置项**：`genericConfigOptions` 中所有不满足 `isThoughtLevelOption(opt)` 的项，**严格保持 Agent 返回的列表顺序**。
   - `iconClass`: `getConfigOptionIconClass(opt)`（栏上胶囊无映射时不渲染 `.dropdown-icon`，与既有测试一致；在二级菜单 Level-1 行中，为保持各行文字左对齐，无映射时渲染占位图标 `.codicon-symbol-property` 或等宽 `16px` 空白占位）。

**乐观选择与双向同步**：

- 在 `Dropdown`（`src/views/webview/widget/dropdown.ts`）中将私有状态字段更名为 `private openState = false;` 并新增 `isOpen(): boolean` 及 `onOpen?: () => void` 回调；
- 当用户直接点击栏上 `Dropdown` 选择新值、点击二级菜单选择新值、或调用 `setModeValue()` / `setModelValue()` 时，除了发送宿主消息或更新控件值，还需立即重建 `SessionAttributeDescriptor[]`（以 `dropdown.getValue()` 为准）并**同步调用 `relayout()`**，确保超长标签变化时工具栏和二级菜单摘要立即保持最新、不闪烁。

### 4.3 `#config-options-container` DOM 保序与零重建

为保证左到右视觉顺序严格为 `thought-level` 在前、其余配置在后，同时满足 `webview_toolbar_performance.test.ts` 不重建已有 `.custom-dropdown` 节点的约束：

1. `renderGenericConfigOptions(rawOptions)` 先构建排序后的数组：
   ```ts
   const orderedOptions = [
     ...rawOptions.filter(isThoughtLevelOption),
     ...rawOptions.filter((o) => !isThoughtLevelOption(o)),
   ];
   ```
2. 按 `orderedOptions` 索引遍历 `i = 0 .. orderedOptions.length - 1`：
   - 复用或创建对应 `[data-config-id="..."]` 的 `wrapper`；
   - 检查 `container.children[i]` 是否已经是该 `wrapper`；若不是，则调用 `container.insertBefore(wrapper, container.children[i] ?? null)` 移动节点位置（不重建内部 `.dropdown-item`）；
   - 更新 `setCustomTitle` 与 `setOptions`（沿用 `Dropdown.setOptions` 的浅比对短路逻辑）。

---

## 5. 单行自适应折叠与宽度分配算法

### 5.1 布局常量

```ts
/** 共享宽度下单个属性下拉框的理想上限，防止超长模型名挤占后续属性 */
const PILL_FIT_CAP_PX = 168;
/** 单个属性下拉框在栏上保持可读的最小宽度（图标 + 间距 + 约 5~6 字符 + 箭头） */
const MIN_READABLE_PILL_PX = 96;
/** 二级菜单入口按钮的默认占位宽度（与 .icon-button 尺寸一致） */
const SETTINGS_BTN_FALLBACK_WIDTH_PX = 24;
/** #left-options / #options-bar 的默认间隙 */
const DEFAULT_BAR_GAP_PX = 4;
```

### 5.2 可用空间计算与无闪烁批量测量

为什么不能直接读当前 `.custom-dropdown` 的 `offsetWidth`？

- 已被折叠隐藏（`.is-overflow-hidden`）的节点 `offsetWidth === 0`；
- 处于 `flex: 0 1 auto` 的节点在窄容器里会被 Flexbox 强制压缩，直接读会得到压缩后宽度而非自然宽度；
- `#left-options` 不能设 `overflow: hidden`，否则会裁切向上弹出的 `.dropdown-popover`（`position: absolute; bottom: 100%`）；
- `vscode.css` 与 `main.css` 均未设置全局 `box-sizing: border-box`，`.custom-dropdown` 带有 `1px` 边框、`.dropdown-trigger` 带有 `padding: 0 4px`。必须在 CSS 中为 `.custom-dropdown`、`.dropdown-trigger` 与 `.session-settings-popover` 显式声明 `box-sizing: border-box`（同时 `.custom-dropdown` 和 `.selected-label` 设 `min-width: 0`），否则设置 `maxWidth = w` 后实际占宽会变为 `w + 2px`，多胶囊叠加加上高 DPI 亚像素取整会导致右侧越界。

因此采用**同帧单次重排（read-after-write batching）**：

1. **前置检查（无布局环境安全回退）**：
   读取 `#options-bar.clientWidth`（扣除左右 `padding`）、`#right-options.offsetWidth`、`#attach-image.offsetWidth`（以及若仍在 `#left-options` 内的可见 `#context-usage-ring.offsetWidth`）。
   - 若 `barInnerWidth <= 0`（如 JSDOM 单元测试未 mock 尺寸或面板隐藏时）：**跳过折叠逻辑**，清除所有活跃项的 `.is-overflow-hidden` 与内联 `maxWidth`，隐藏 `#session-settings-dropdown`，直接返回。这保证了所有既有 JSDOM 测试无需改动即可通过。
2. **计算可分配给属性区域的宽度 `availableWidth`**（对结果执行 `Math.floor` 并预留 `1px` 亚像素安全余量）：
   ```ts
   const barGapCost = rightFixedWidth > 0 ? barGap : 0;
   const attachCost = attachBtnWidth > 0 ? attachBtnWidth + leftGap : 0;
   const legacyUsageCost =
     legacyLeftUsageWidth > 0 ? legacyLeftUsageWidth + leftGap : 0;
   const availableWidth = Math.max(
     0,
     Math.floor(
       barInnerWidth -
         rightFixedWidth -
         barGapCost -
         attachCost -
         legacyUsageCost
     ) - 1
   );
   ```
3. **收集有效属性节点（以组件状态为唯一真相源）**：
   - **禁止**使用 `el.style.display !== "none"` 判断属性是否激活：部分测试夹具中 `#mode-dropdown`、`#model-dropdown` 初始不带内联 `style="display: none;"`，且某项从有效变为无效（如 `modes = null`）时若曾携带 `.is-overflow-hidden`，测量期规则会用 `!important` 把已停用节点拉回占位。
   - 因此由 `SessionToolbarComponent` 内部的有效元数据状态（`hasActiveModes`、`hasActiveModels`、`orderedGenericOptions`）收集有序节点列表 `items`；同时在 `updateModes(null)` / `updateModels(null)` 停用节点或移除通用配置项时，立即关闭其 `Dropdown` 并清除 `.is-overflow-hidden` 与内联 `maxWidth`。
4. **测量各活跃属性的自然宽度 `naturalWidths[i]`**：
   - 若 `items.length === 0`：隐藏 `#session-settings-dropdown`，直接返回；
   - 给 `#left-options` 临时添加 `.toolbar-measuring` 类——CSS 选择器**严格限定在子元素 `.custom-dropdown` 上**（绝不作用于 `#left-options` 本身）：
     - `#left-options.toolbar-measuring .custom-dropdown { flex: 0 0 auto !important; max-width: 320px !important; min-width: 0 !important; }`
     - `#left-options.toolbar-measuring .custom-dropdown.is-overflow-hidden { display: flex !important; }`
       并清空各节点内联 `style.maxWidth`；
   - **一次性批量读取**每个节点的 `Math.ceil(el.getBoundingClientRect().width || el.offsetWidth)`，得到 `naturalWidths[]`；
   - 立即移除 `#left-options.toolbar-measuring` 类；
   - 若测得 `naturalWidths.every((w) => w === 0)`（说明处于未 mock 几何尺寸的测试环境，即使外部 mock 了 `optionsBar.clientWidth`），直接短路走“不溢出清理路径”（清除 `.is-overflow-hidden` 与 `maxWidth`、隐藏 `#session-settings-dropdown`），避免因 `(N - 1) * g > 0` 误触发折叠。
     _(整个过程在同一次 JS 同步执行内完成，浏览器尚未进入绘制阶段，视觉上**零闪烁**。)_

### 5.3 两阶段弹性前缀折叠与宽度分配算法

令 $N = \text{items.length}$，间隙 $g = \text{leftGap}$，按钮宽度 $W_{\text{btn}} = \text{settingsBtnWidth} > 0 \text{ ? } \text{settingsBtnWidth} : 24$。

对每个属性 $i$，定义其**标准拟合宽度**与**可读底限宽度**：
$$W_{\text{fit}}(i) = \min(W_{\text{nat}}(i),\; \text{PILL\_FIT\_CAP\_PX})$$
$$W_{\text{min}}(i) = \min(W_{\text{nat}}(i),\; \text{MIN\_READABLE\_PILL\_PX})$$

#### 统一前缀容纳判定 `fitPrefix(count, budget)`

对于前缀数量 $k$（$1 \le k \le N$）与给定净预算 $B$：

- 前 $k - 1$ 个较高优先级项保持标准拟合宽度，占用：
  $$P_{\text{head}} = \sum_{i=0}^{k-2} W_{\text{fit}}(i) + (k - 1) \cdot g$$
- 留给第 $k$ 个（最后一个纳入的）胶囊的剩余预算为：
  $$R_{\text{last}} = B - P_{\text{head}}$$
- **准入条件**：当且仅当 $R_{\text{last}} \ge W_{\text{min}}(k - 1)$ 时，前 $k$ 个属性可以全部容纳！
  - 第 $k - 1$ 项先取弹性分配值 $\text{alloc}[k-1] = \min(W_{\text{fit}}(k-1),\; R_{\text{last}})$（允许最后一个长标签胶囊在 $[W_{\text{min}}, W_{\text{fit}}]$ 区间弹性收窄，避免出现诸如 `mode(110px) + model(220px)` 在 `260px` 预算下因差 22px 到 168px 而白白留下 `122px` 空白的缺陷）；
  - 前 $k - 2$ 项先取 $\text{alloc}[i] = W_{\text{fit}}(i)$。
- **余量贪心回补（避免无谓截断）**：
  若总预算尚有富余 $S = B - \left(\sum_{i=0}^{k-1} \text{alloc}[i] + (k - 1)\cdot g\right) > 0$，按优先级从左到右（$i = 0 \dots k - 1$）依次把 `alloc[i]` 从当前值向 $W_{\text{nat}}(i)$ 回补：
  $$\Delta_i = \min(S,\; W_{\text{nat}}(i) - \text{alloc}[i]), \quad \text{alloc}[i] \mathrel{+}= \Delta_i, \quad S \mathrel{-}= \Delta_i$$
  保证高优先级项和长标签（如模型名）优先恢复完整显示、吃满富余空间、消除留白。

#### 阶段 1：尝试“最多全部展示”（无二级菜单按钮）

调用 `fitPrefix(N, availableWidth)`：

- 若返回成功：
  - `visibleCount = N`，`showSettingsBtn = false`，应用返回的 `alloc[0..N-1]`。

#### 阶段 2：溢出模式（显示二级菜单按钮）

当 `fitPrefix(N, availableWidth)` 失败时，必须显示 `#session-settings-dropdown`：

- 扣除按钮及其左侧间隙后，留给属性胶囊的净宽度为：
  $$W_{\text{pills}} = \max(0,\; availableWidth - W_{\text{btn}} - g)$$
- 从 $k = N - 1$ 向下递减至 $k = 1$，首个使 `fitPrefix(k, W_pills)` 成功的 $k$ 即为最终 `visibleCount`（使用对应的 `alloc[0..k-1]`）；
- 若所有 $k \ge 1$ 均失败，则 `visibleCount = 0`（**最少不展示任何属性菜单项，仅展示一个二级菜单按钮**）；
- 对 $i \in [0, \text{visibleCount}-1]$ 移除 `.is-overflow-hidden`：
  - **若 `alloc[i] >= W_nat[i]`**：清空内联 `el.style.maxWidth = ""`（回退 CSS 默认 `max-width: 320px`），避免亚像素取整导致本已够宽的胶囊出现多余省略号；
  - **若 `alloc[i] < W_nat[i]`**：设置 `el.style.maxWidth = `${Math.floor(alloc[i])}px``；
- 对 $i \in [\text{visibleCount}, N-1]$ 添加 `.is-overflow-hidden` 并清空内联 `maxWidth`。

#### 应用状态与副作用清理

- 对 `i >= visibleCount` 被折叠的 `Dropdown` 实例：若其 `isOpen()` 为 `true`，立即调用 `dropdown.close()`，防止浮层或描述框滞留；
- 对 `visibleCount < N`：显示 `#session-settings-dropdown`（`style.display = "flex"`），更新 `sessionSettingsMenu.setAttributes(descriptors)`；若二级菜单当前已打开，调用 `sessionSettingsMenu.reposition()` 同步锚点坐标；
- 对 `visibleCount === N`：若二级菜单当前处于打开状态，调用 `sessionSettingsMenu.close()`，随后隐藏 `#session-settings-dropdown`（`style.display = "none"`）。

### 5.4 重排触发策略与生命周期清理

1. **`ResizeObserver` 仅监听 `#options-bar`**：其宽度仅由外层面板宽度决定，不受内部子元素显隐影响，**彻底杜绝 ResizeObserver 反馈死循环**；仅 `ResizeObserver`（及无 `ResizeObserver` 时的 `win.resize` 回退）通过 `requestAnimationFrame` 合并同帧多次回调（`scheduleRelayout()`）。
2. **数据与值变更同步执行 `relayout()`**：`updateMetadata()`、`setModeValue()`、`setModelValue()`、`updateContextUsage()` 以及 `onChange`/`onSelect` 回调在更新 DOM 状态后，**取消挂起的 `rAF` 并同步调用 `relayout()`**。这样既避免了真实 Webview 中首帧先换行/溢出再跳回的单帧闪烁，也彻底消除了 JSDOM 同步断言测试的异步竞态。
3. **订阅与资源回收**：`SessionToolbarComponent` 保存所有 `ctx.sessionStore.watchActive` / `watchSession` / `watch` 返回的取消订阅函数，在 `dispose()` 中统一取消订阅、断开 `ResizeObserver`、清理 `rAF` 句柄并调用各 `Dropdown` 与 `SessionSettingsMenu` 的 `dispose()`。

---

## 6. 二级级联菜单与智能碰撞避让定位

### 6.1 组件职责划分

1. **`src/views/webview/widget/desc-popover.ts`（共享碰撞避让定位器）**：
   - 从 `Dropdown` 抽取 `.acp-dropdown-item-desc-popover` 的 DOM 管理与坐标计算能力，升级为支持**多障碍物矩形（obstacles）**的通用几何定位器 `ItemDescPopover`；
   - `Dropdown` 与 `SessionSettingsMenu` 共用同一份 `ItemDescPopover` 实例（复用 `document.body > .acp-dropdown-item-desc-popover` 节点），消除重复逻辑。
2. **`src/views/webview/widget/session-settings-menu.ts`（二级级联菜单控件）**：
   - 管理触发按钮、`menu1El`（一级属性列表）、`menu2El`（二级选项列表）、鼠标交互、键盘导航、星标切换及与 `ItemDescPopover` 的联动。

### 6.2 菜单 DOM 结构与交互

#### 一级菜单（`menu1El`，挂于 `document.body`）

```html
<div
  class="session-settings-popover session-settings-menu"
  role="menu"
  aria-label="Session settings"
>
  <div class="session-settings-menu-header">Session Settings</div>
  <div class="session-settings-menu-list">
    <!-- 初始打开一级菜单时默认不激活任何二级子菜单（均为 aria-expanded="false"、无 .active） -->
    <div
      class="session-settings-item"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded="false"
      data-attr-key="mode"
      tabindex="-1"
    >
      <span
        class="session-settings-item-icon codicon codicon-sparkle"
        aria-hidden="true"
      ></span>
      <div class="session-settings-item-text">
        <div class="session-settings-item-title">Mode</div>
        <div class="session-settings-item-value">Bypass permissions</div>
      </div>
      <span
        class="session-settings-item-chevron codicon codicon-chevron-right"
        aria-hidden="true"
      ></span>
    </div>
    <!-- Model, Thought Level, 其余配置项... -->
  </div>
</div>
```

#### 二级菜单（`menu2El`，挂于 `document.body`）

```html
<div
  class="session-settings-popover session-settings-submenu"
  role="menu"
  aria-label="Mode"
>
  <!-- 当非钻取模式且属性本身存在 description 时，可在顶部展示简短描述头（可选） -->
  <!-- 当处于极窄极矮视口的钻取模式（drill-down）时，顶部渲染返回按钮：
  <button type="button" class="session-settings-back">
    <span class="codicon codicon-chevron-left"></span>
    <span>Mode</span>
  </button> -->
  <div class="session-settings-submenu-list">
    <!-- 复用与 .dropdown-popover 相同的项结构：.dropdown-header / .dropdown-divider / .dropdown-item -->
    <div
      class="dropdown-item selected"
      role="menuitemradio"
      aria-checked="true"
      data-id="bypassPermissions"
      tabindex="-1"
    >
      <span class="dropdown-item-check codicon codicon-check"></span>
      <span class="dropdown-item-label">Bypass permissions</span>
      <!-- 若支持星标（Model），同 Dropdown 渲染 .dropdown-item-star -->
    </div>
  </div>
</div>
```

#### 交互细节

1. **打开一级菜单**：点击 `#session-settings-btn` 切换开关。
   - **初始状态**：默认仅展开 `menu1El`（所有一级行初始 `aria-expanded="false"`、不带 `.active` 类），不自动弹出 `menu2El`，避免在窄侧边栏中一点击设置按钮就瞬间遮挡大半消息区，也避免破坏钻取模式体验；
   - 打开时自动关闭所有可见栏下拉框，隐藏 `TooltipManager` 活动提示，移除触发按钮 `acp-title` 属性（关闭时恢复），并仅在 `open()` 时挂载 `document` `click` / `keydown` 监听（`close()` / `dispose()` 时立即卸载，确保闭合态监听计数零增量）。
2. **展开二级菜单**：
   - 点击或（在非钻取模式下）`mouseenter` 一级菜单行时，将该行设为 `.active`、`aria-expanded="true"` 并打开对应的二级菜单；
   - **钻取模式禁用 hover 自动展开**：在 Drill-down 模式下，展开二级菜单会隐藏 `menu1El`，若允许 `mouseenter` 触发会导致鼠标经过第一行时菜单瞬间被替换，无法浏览下方其他属性，因此**钻取模式下禁用 `mouseenter` 展开，仅响应点击与键盘 `Enter` / `ArrowRight`**；
   - **按方向区分的防误切护栏**：当二级菜单已展开且 `menu2Placement === "left" || menu2Placement === "right"` 时，若用户在 `menu1El` 内移动鼠标，检测连续两次 `mousemove` 位移矢量是否斜向指向 `menu2El` 边界框（水平分量朝向 `menu2` 且纵坐标投影接近 `menu2` 垂直范围）；若命中斜向意图则启用 `80ms` 延迟切换定时器（鼠标进入 `menu2El` 即取消）；当 `menu2Placement === "above" || menu2Placement === "below"` 时按垂直分量朝向判断或跳过横向三角护栏；若为垂直上下浏览或合成事件（无连续 `mousemove`），则 **0ms 即时切换**，既防误切又不影响测试同步断言。
3. **选择、星标与防误关**：
   - 在 `menu1El` 与 `menu2El` 根节点上调用 `e.stopPropagation()`（同 `Dropdown.popover`），防止内部点击（如点击星标触发原地列表重渲染导致原 `e.target` 脱离文档）冒泡到 `document` 被误判为点击外部关窗；
   - 点击 `.dropdown-item-star`：`e.stopPropagation()`，触发 `onStarToggle(attr, optionId, !isStarred)`，**不关闭**菜单；同时先隐藏过期的 `ItemDescPopover`，待 `SessionMetadataMessage` 更新后原地刷新菜单内容；
   - 点击选项：触发 `onSelect(attr, optionId)`，同步更新对应栏内 `Dropdown.setValue(optionId)`、描述符摘要及栏布局（`relayout()`），并关闭一级、二级菜单及描述悬浮框；
   - 点击菜单外部区域（`!triggerWrapper.contains(target) && !menu1El.contains(target) && !menu2El.contains(target)`）或按 `Escape`：关闭菜单。
4. **键盘导航**：
   - `menu1` 行与 `menu2` `.dropdown-item` 均设置 `tabindex="-1"`，支持 `focus()`；
   - `ArrowDown` / `ArrowUp` 在当前激活层级移动焦点；
   - `ArrowRight` / `Enter`（在一级行上）打开并聚焦二级菜单；
   - `ArrowLeft`（在二级菜单内）收起二级菜单（若为 Drill-down 则恢复 `menu1El`）并焦点退回一级对应行；
   - `Enter`（在二级选项上）确认选择并关闭；
   - `Escape` 优先关闭二级菜单（若仅一级打开则全关并还原焦点到触发按钮）。
5. **惰性 DOM 渲染与滚动清理**：
   - `setAttributes(attrs)` 在菜单**关闭期间**仅更新内存中的 `attributes` 引用，**不触碰 `menu1El` / `menu2El` 的 DOM**（消除每次元数据变更重建 64+ 个隐藏模型节点的开销），直到 `open()` 时按需渲染；
   - 当 `menu2El` 触发 `scroll`、切换展开的属性、或因元数据更新重建选项列表时，必须立即主动调用 `descPopover.hide()`，避免原 hovered DOM 节点移位或被移除后描述悬浮框残留。

### 6.3 三级浮层碰撞避让智能定位算法

设视口尺寸为 $(W, H)$，安全边距 $P = 8\text{px}$，浮层间距 $G = 6\text{px}$，最小防碰缓冲 $B = 4\text{px}$。

#### 第一层：`menu1El` 定位（相对 `triggerRect`）

1. 先设 `visibility: hidden;` 并显示 `.visible` 置 `(-9999, -9999)` 测量固有尺寸 $(w_1, h_1)$（CSS 限定 `min-width: 180px; max-width: min(260px, calc(100vw - 16px))`）。
2. **垂直方向**：
   - `spaceAbove = triggerRect.top - P - G`
   - `spaceBelow = H - triggerRect.bottom - P - G`
   - 若 `spaceAbove >= h_1 || spaceAbove >= spaceBelow`：放置在触发按钮**上方**，`maxHeight = Math.min(360, spaceAbove)`，`top = Math.max(P, triggerRect.top - G - Math.min(h_1, maxHeight))`；
   - 否则放置在触发按钮**下方**，`maxHeight = Math.min(360, spaceBelow)`，`top = triggerRect.bottom + G`。
3. **水平方向（含“中间死区”平移腾挪）**：
   - 基础钳位：`left = clamp(triggerRect.left, P, W - w_1 - P)`；
   - 计算当前位置两侧净空间：`leftSpace = left - P - G`，`rightSpace = W - (left + w_1) - P - G`；
   - **中间死区检查**：在 `400px ~ 480px` 宽度面板中，若 `[⚙]` 被前面可见胶囊推到中间附近，`left` 居中可能导致 `leftSpace < 150` 且 `rightSpace < 150`，但面板总宽实际上足够并排！因此：
     若 `Math.max(leftSpace, rightSpace) < MIN_SUBMENU_SIDE_WIDTH` 且 `W - 2 * P - G - w_1 >= MIN_SUBMENU_SIDE_WIDTH`：
     - 右侧展开二级菜单所需最大 `left`：`candLeftForRight = Math.max(P, Math.min(left, W - P - G - MIN_SUBMENU_SIDE_WIDTH - w_1))`；
     - 左侧展开二级菜单所需最小 `left`：`candLeftForLeft = Math.min(W - w_1 - P, Math.max(left, P + MIN_SUBMENU_SIDE_WIDTH + G))`；
     - 取相对原 `left` 位移 `|cand - left|` 更小者作为最终 `left`（在保持尽量贴近触发按钮的同时，为另一侧腾出 `>= 150px` 侧边级联空间）。

#### 第二层：`menu2El` 定位（相对 `rect1` 与 `rowRect`）

判定并缓存当前 `menu1` 的布局边界 `menu1Bounds`（`left, top, right, bottom, width, height`）及四周净可用空间：

- `rightSpace = W - rect1.right - P - G`
- `leftSpace  = rect1.left - P - G`
- `aboveSpace = rect1.top - P - G`
- `belowSpace = H - rect1.bottom - P - G`

定义侧边最小可用宽度阈值 `MIN_SUBMENU_SIDE_WIDTH = 150` px，垂直最小可用高度阈值 `MIN_SUBMENU_VERT_HEIGHT = 88` px（据此在打开 `menu1El` 时即可同步判定 `isDrilldownCapable = Math.max(leftSpace, rightSpace) < MIN_SUBMENU_SIDE_WIDTH && Math.max(aboveSpace, belowSpace) < MIN_SUBMENU_VERT_HEIGHT`）：

1. **优先侧边级联（`right` / `left`）**：
   - 若 `Math.max(rightSpace, leftSpace) >= MIN_SUBMENU_SIDE_WIDTH`：
     - 选择可用空间更大（或右侧足够理想宽度 $w_2$）的一侧作为 `side`；
     - 约束 `menu2El.style.maxWidth = `${Math.min(260, sideSpace)}px``，`menu2El.style.maxHeight = `${H - 2 * P}px``，重测真实 $(w_2', h_2')$；
     - `left = side === "right" ? rect1.right + G : rect1.left - G - w_2'`；
     - `top = clamp(rowRect.top - 4, P, H - h_2' - P)`（与当前激活的一级行首对齐，触底自动上推）。
2. **窄侧边栏上下智能退避（`above` / `below`，关键！）**：
   - VS Code 侧边栏默认常处于 `280px~340px` 宽度，此时 `menu1El` 占约 `190px`，左右两侧均不足 `150px`，强行左右展开必然与 `menu1El` 重叠或文本严重折行。
   - 此时若 `Math.max(aboveSpace, belowSpace) >= MIN_SUBMENU_VERT_HEIGHT`：
     - 选空间较大的一侧（由于输入栏在底部，通常 `aboveSpace` 充足，选 `"above"`）：
     - `"above"`：`maxHeight = Math.min(320, aboveSpace)`，`maxWidth = Math.min(280, W - 2 * P)`，重测 $(w_2', h_2')$；`top = Math.max(P, rect1.top - G - h_2')`；`left = clamp(rect1.left, P, W - w_2' - P)`；
     - `"below"`：`maxHeight = Math.min(320, belowSpace)`，同理置底 `top = rect1.bottom + G`；
     - 与 `menu1El` 间距严格保持 `>= G`，**零重叠**。
3. **极端双窄双矮兜底（Drill-down 模式）**：
   - 仅当四个方向均不足（`maxSide < 150 && maxVert < 88`）时进入**面板内钻取模式**：
     - **先读取并缓存 `cachedMenu1Bounds = menu1El.getBoundingClientRect()`**（含当时 `maxHeight`），再隐藏 `menu1El`；
     - 基于 `cachedMenu1Bounds`（或直接复算 Layer-1 目标坐标）定位 `menu2El`，并在顶部显示 `← <Attribute Name>` 返回按钮；
     - 点击返回、按 `ArrowLeft`、或动态元数据移除了当前属性而收起 `menu2El` 时，**必须先恢复显示 `menu1El`**，防止两个浮层同时不可见导致死锁。

记录本次 `menu2Placement`（`"right" | "left" | "above" | "below" | "drilldown"`）供第三层描述悬浮框参考。

#### 第三层：`ItemDescPopover` 定位（避让 `menu1El` 与 `menu2El` 双重障碍物）

这是最容易产生冲突的环节：例如当 `menu1` 在左、`menu2` 在右时，若简单只看 `menu2` 距视口左边缘的距离，可能会把描述框放到 `menu2` 左侧，恰好盖住 `menu1`！

> **说明**：现有 `Dropdown`（`src/views/webview/widget/dropdown.ts`）使用的 `MIN_SIDE_AVAIL_PX = 140` 在统一抽取到 `desc-popover.ts` 后调整为 `MIN_DESC_WIDTH_PX = 100`，使窄侧边栏中折行后的选项描述也能顺畅展示。同时经核查：在无真实布局引擎的 JSDOM 测试（如 `src/test/webview.test.ts:4917-4970`，`DOMRect` 均为全 0、`innerWidth >= 800`）中，`"right"` 候选的 `left = 0 + 6 = 6` 与膨胀后的 `0x0` 障碍物 `[-4, 4]` 区间不重叠，因此既有用例将稳定落入 `"right"` 并展示 `.visible`。

统一实现如下算法 `positionDescPopover(popoverEl, itemEl, anchorRect, obstacles, preferredDirs)`：

1. **构建障碍物列表**：
   - 对于普通栏下拉框 `Dropdown`：`obstacles = [dropdownPopoverRect]`；
   - 对于二级菜单 `SessionSettingsMenu`：若处于钻取模式（`menu1El` 已隐藏），`obstacles = [rect2]`；否则 `obstacles = [cachedMenu1Bounds, rect2]`。
2. **动态生成方向优先级 `preferredDirs`**：
   - 根据 `menu2Placement` 确定优先向外展开方向（**背离 `menu1` 的一侧优先**）：
     - `menu2Placement === "right"` → `["right", "above", "below", "left"]`
     - `menu2Placement === "left"` → `["left", "above", "below", "right"]`
     - `menu2Placement === "above"` → `["above", "right", "left", "below"]`
     - `menu2Placement === "below"` → `["below", "right", "left", "above"]`
     - `menu2Placement === "drilldown"` → `["right", "left", "above", "below"]`
3. **逐方向计算非碰撞可行解**：
   对每个候选方向 `dir`：
   - **Step A（评估基础可用宽高）**：
     - `"right"`：主方向净跨度起点 `minX = anchorRect.right + G`，先不因未在当前行纵带内的远端障碍物过早剪裁宽屏空间，取到视口右边界（及与 `itemRect` 纵带直接重叠的障碍物左边界 `obs.left - B`）的 `availW`，`availH = H - 2 * P`；
     - `"left"`：对称取 `maxX = anchorRect.left - G` 到视口左边界（及与 `itemRect` 纵带直接重叠障碍物右边界 `obs.right + B`）的 `availW`，`availH = H - 2 * P`；
     - `"above"`：取 `maxY = anchorRect.top - G` 到视口顶边（及横带重叠障碍物底边界 `obs.bottom + B`）的 `availH`，`availW = min(MAX_DESC_WIDTH_PX, W - 2 * P)`；
     - `"below"`：取 `minY = anchorRect.bottom + G` 到视口底边（及横带重叠障碍物顶边界 `obs.top - B`）的 `availH`，`availW = min(MAX_DESC_WIDTH_PX, W - 2 * P)`；
     - 若 `"left"`/`"right"` 时 `availW < MIN_DESC_WIDTH_PX (100)`，或 `"above"`/`"below"` 时 `availH < 40`，跳过。
   - **Step B（离屏折行测量 + 垂直/水平平移避让）**：
     - 设置 `popoverEl.style.maxWidth = `${Math.min(MAX_DESC_WIDTH_PX, availW)}px``，置于 `(-9999, -9999)` 读取真实宽高 $(w_d, h_d)$；
     - 计算初始坐标并视口钳位到 `[P, W - w_d - P]` × `[P, H - h_d - P]`：
       - `"left"` / `"right"`：纵坐标初始居中对齐 `itemRect`；若生成的矩形在 `[top, top + h_d]` 上撞到了**错位分布的其他障碍物**（例如 `menu2` 在 `menu1` 上方且 `menu2` 更窄，`menu2` 下部某项的描述框居中后下沿撞到下方更宽的 `menu1.top`），则沿垂直方向尝试向上推至 `obs.top - B - h_d` 或向下推至 `obs.bottom + B`（并保持在视口 `[P, H - h_d - P]` 内）；
       - `"above"` / `"below"`：横坐标初始居中对齐 `anchorRect`；若撞到左右侧障碍物，尝试向无障碍一侧平移至 `obs.right + B` 或 `obs.left - B - w_d`（保持在视口 `[P, W - w_d - P]` 内）。
     - 若平移后仍因该方向空间偏大/偏宽而触碰旁侧障碍物，则收缩 `maxWidth` 至对该侧**所有**障碍物全投影裁剪后的严格净宽 `strictAvailW`（若 `>= MIN_DESC_WIDTH_PX`）重测一次 $(w_d', h_d')$。
   - **Step C（严格多障碍物 2D 碰撞检验）**：
     - 检验最终候选矩形 `candidateRect = { left, top, right: left + w_d, bottom: top + h_d }` 是否在视口 `[P, P, W - P, H - P]` 内，且与 `obstacles` 中**全部**膨胀 `B = 4px` 后的矩形均不相交；
     - 首个完全无碰撞且放得下的方向立即采纳！
   - **Step D（安全降级）**：
     - 若四个方向均找不到完全无碰撞的位置，则直接隐藏描述悬浮框（返回 `"none"`），绝不遮挡一/二级菜单的点击交互。

```
示例 A（宽面板，menu2 在右侧）：
  ┌──────────┐  6px  ┌──────────────┐  6px  ┌────────────────────┐
  │  Menu 1  │ ───▶  │    Menu 2    │ ───▶  │ Desc Popover       │
  │ Mode   > │       │ Manual (hov) │       │ Always ask before  │
  │ Model  > │       │ Auto         │       │ making changes     │
  └──────────┘       └──────────────┘       └────────────────────┘

示例 B（中宽面板，右侧空间不足，menu2 自动向左展开；右侧空间归 Desc 或向左）：
  ┌──────────────────┐  6px  ┌──────────────┐  6px  ┌──────────┐
  │   Desc Popover   │ ◀───  │    Menu 2    │ ◀───  │  Menu 1  │
  └──────────────────┘       └──────────────┘       └──────────┘

示例 C（窄侧边栏，左右均 < 150px，menu2 智能退避到上方，Desc 再选上方/右侧无冲突空位）：
  ┌────────────────────┐
  │    Desc Popover    │  ◀── 避开 Menu 1 与 Menu 2
  └────────────────────┘
         ▲ 6px
  ┌────────────────────┐
  │       Menu 2       │
  └────────────────────┘
         ▲ 6px
  ┌────────────────────┐
  │       Menu 1       │
  └────────────────────┘
  [📷] [⚙]        [◔] [➤]
```

### 6.4 Tooltip 互斥与生命周期管理

1. `src/views/webview/widget/tooltip.ts`：
   - 在 `onMouseOver` 阶段一拦截与定时器回调阶段二校验中，补充 `.session-settings-popover`：
     ```ts
     target.closest(".session-settings-popover");
     ```
     确保二级菜单与星标等元素不会同时弹出 `acp-tooltip`；
   - `SessionSettingsMenu.open()` 时调用 `TooltipManager.hideActive(doc)`，并从触发按钮移除 `acp-title`（关闭时还原）。
2. **互斥关闭与事件边界**：
   - `SessionToolbarComponent` 统一协调：任一 `Dropdown` 的 `onOpen` 触发时关闭 `SessionSettingsMenu`；`SessionSettingsMenu` 打开时关闭所有已打开的 `Dropdown`；
   - 切换会话（`watchActive`），或通过 `ctx.messageRouter.registerMany(["sessionClear", "chatCleared"], this)` 收到清除消息且匹配当前激活会话（`!msg.sessionId || msg.sessionId === ctx.sessionStore.getActiveSessionId()`，同时在 `dispose()` 后置 `disposed = true` 早退）时，关闭打开中的菜单；后台会话的 `sessionClear` 绝不打断当前激活会话菜单。
3. **动态同步**：
   - 当菜单关闭期间收到 `sessionMetadata` / `modeUpdate`：只更新内存描述符，不操作隐藏菜单 DOM；
   - 当菜单打开期间收到 `sessionMetadata` / `modeUpdate` 更新时：
     - 先隐藏 `descPopover`（防止行节点重绘后残留）；
     - 刷新 `menu1` 各行的当前值副标题；
     - 若 `menu2` 正在展示的属性依然存在，原地更新其选项与选中打勾/星标状态（不丢失当前打开状态）并重算位置；若该属性已从新元数据中移除，则收起 `menu2`（若处于 Drill-down 模式，同步恢复显示 `menu1El`）。
4. **释放与防泄漏**：
   - `SessionSettingsMenu.dispose()` 移除动态挂载的 `document` `click` / `keydown` 监听与内部定时器，并将 `menu1El`、`menu2El` 从 `document.body` 移除。

---

## 7. 样式规范与视觉一致性（`media/main.css`）

严格使用插件既有 VS Code 主题变量，不引入外部色板，并补全 `box-sizing` 与长文本省略保护：

| 元素                                                            | 关键 CSS 属性与取值                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `#options-bar`                                                  | `gap: 4px; flex-wrap: nowrap;`                                                                                                                                                                                                                                                                                                                                                                   |
| `#left-options`                                                 | `display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; flex: 1; min-width: 0;`                                                                                                                                                                                                                                                                                                        |
| `#right-options`                                                | `display: flex; align-items: center; gap: 4px; flex-shrink: 0;`                                                                                                                                                                                                                                                                                                                                  |
| `#attach-image`                                                 | `flex-shrink: 0;`                                                                                                                                                                                                                                                                                                                                                                                |
| `.context-usage`                                                | `flex-shrink: 0;`（避免右侧固定区域压缩）                                                                                                                                                                                                                                                                                                                                                        |
| `.custom-dropdown`, `.dropdown-trigger`                         | `box-sizing: border-box;`；`.custom-dropdown` 与 `.selected-label` 增加 `min-width: 0;`                                                                                                                                                                                                                                                                                                          |
| `.is-overflow-hidden`                                           | `display: none !important;`                                                                                                                                                                                                                                                                                                                                                                      |
| `#left-options.toolbar-measuring .custom-dropdown`              | `flex: 0 0 auto !important; max-width: 320px !important; min-width: 0 !important;`（叠加 `.is-overflow-hidden { display: flex !important; }`）                                                                                                                                                                                                                                                   |
| `.session-settings-dropdown.open .session-settings-trigger`     | `background: var(--vscode-toolbar-activeBackground, rgba(128, 128, 128, 0.25)) !important; color: var(--vscode-foreground);`                                                                                                                                                                                                                                                                     |
| `.session-settings-popover`                                     | `box-sizing: border-box; position: fixed; background: var(--vscode-menu-background, var(--vscode-dropdown-background)); border: 1px solid var(--vscode-menu-border, var(--vscode-dropdown-border)); border-radius: 6px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28), 0 2px 8px rgba(0, 0, 0, 0.16); padding: 4px 0; display: none; flex-direction: column; overflow-y: auto; overflow-x: hidden;` |
| `.session-settings-popover.visible`                             | `display: flex;`                                                                                                                                                                                                                                                                                                                                                                                 |
| `z-index` 层级                                                  | `.session-settings-menu`: `1000`（与 `.dropdown-popover` 一致）；`.session-settings-submenu`: `1010`；`.acp-dropdown-item-desc-popover`: `2000`；`.acp-tooltip`: `10000`                                                                                                                                                                                                                         |
| `.session-settings-menu-header`                                 | `padding: 6px 12px 4px; font-size: 10px; font-weight: bold; text-transform: uppercase; color: var(--vscode-descriptionForeground); opacity: 0.85;`                                                                                                                                                                                                                                               |
| `.session-settings-item`                                        | `display: flex; align-items: center; gap: 8px; padding: 6px 10px; margin: 1px 4px; border-radius: 4px; cursor: pointer; border: 1px solid transparent;`                                                                                                                                                                                                                                          |
| `.session-settings-item:hover`, `.session-settings-item.active` | `background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground)); color: var(--vscode-menu-selectionForeground, var(--vscode-list-hoverForeground));`（`.active` 可叠加 `border-color: var(--vscode-focusBorder)` 呼应参考图高亮框）                                                                                                                                      |
| `.session-settings-item-text`                                   | `flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;`                                                                                                                                                                                                                                                                                                                        |
| `.session-settings-item-title`                                  | `font-size: 12px; font-weight: 500; line-height: 1.25; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`                                                                                                                                                                                                                                                                          |
| `.session-settings-item-value`                                  | `font-size: 11px; color: var(--vscode-descriptionForeground); line-height: 1.25; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`（悬浮/激活时继承选中态前景色并保持可读透明度）                                                                                                                                                                                                 |
| `.session-settings-submenu .dropdown-item-label`                | `display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`（配合 `.dropdown-item-star { flex-shrink: 0; }`，防止窄菜单下超长模型名将右侧星标按钮挤出容器而被裁切）                                                                                                                                                                                          |

---

## 8. 边界情况处理矩阵

| 场景                                                                     | 预期行为                                                                                                         |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| 无任何属性（`modes=null, models=null, config=[]`）                       | 所有属性下拉框及 `#session-settings-dropdown` 均隐藏，仅显示固定控件                                             |
| 所有属性刚好能全部放入单行（含最后一个项在 `[W_min, W_fit]` 弹性容差内） | 全部属性直出在工具栏上，`#session-settings-dropdown` 隐藏；若此时一级/二级菜单曾打开则自动关闭                   |
| 极窄宽度下连最高优先级项（`mode`）也不足 `96px`                          | 所有属性下拉框隐藏（`visibleCount = 0`），仅显示 `#session-settings-dropdown` 触发按钮                           |
| Agent 返回 `[custom_env, thought_level, bool_opt]` 且含 `mode` / `model` | 渲染顺序强制为 `mode` → `model` → `thought_level` → `custom_env` → `bool_opt`，且胶囊与二级菜单图标规则一致      |
| Agent 返回多个 `thought_level` 类别项                                    | 均排在 `model` 之后、非 `thought_level` 项之前，其内部保持 Agent 返回顺序                                        |
| 选中超长模型名（或乐观点击栏内下拉）导致宽度变化                         | 立即刷新描述符并同步触发 `relayout()`，无首帧闪烁，栏上与二级菜单即时保持一致                                    |
| `#context-usage-ring` 从 `hidden` 变为可见                               | `updateContextUsage` 同步触发 `relayout()`，右侧固定宽增大后左侧即时重新计算折叠数量                             |
| 点击二级菜单中的模型星标（`★`）                                          | `stopPropagation` 防误关并隐藏过期描述框，发送 `toggleModelStar`，菜单保持打开并在元数据到达后原地刷新           |
| 打开二级菜单时拖拽放大或缩小面板                                         | 全部恢复可见时关闭菜单；仍处溢出态时调用 `reposition()` 同步 `menu1`/`menu2` 锚点位置                            |
| 打开某栏内 `Dropdown` 时点击 `#session-settings-btn`（或反之）           | 双方通过 `onOpen` 互斥关闭对方（含各自描述浮层）                                                                 |
| 打开 `SessionSettingsMenu` 期间会话切换或后台收到 `sessionClear`         | 仅当前激活会话切换或清除时关闭打开中的浮层；后台会话 `sessionClear` 不打断当前激活会话菜单                       |
| 菜单在 `400px~480px` 面板中间偏左/偏右触发                               | `menu1` 自动向较近边界小幅平移腾挪，为 `menu2` 腾出 `>= 150px` 侧边级联空间，避免无谓退化为上下堆叠              |
| 菜单处于窄侧边栏底部，左右两侧均 $< 150\text{px}$                        | `menu2` 自动置于 `menu1` 上方；`descPopover` 探测 `menu1` 与 `menu2` 双重障碍物并做垂直/水平微调避让             |
| 极窄极矮视口进入 Drill-down 模式                                         | 禁用 `mouseenter` 自动展开；隐藏 `menu1` 前缓存尺寸；返回或当前属性被元数据移除时必定恢复 `menu1` 显示           |
| 无布局引擎的 JSDOM 测试（`clientWidth === 0` 或子项宽度全 `0`）          | 安全短路退出，不添加 `.is-overflow-hidden`；`ItemDescPopover` 保持向 `"right"` 弹出 `.visible`，兼容全部既有测试 |

---

## 9. 测试计划与验证命令

### 9.1 新增与扩展测试用例

1. **`src/test/webview.test.ts`（扩展工具栏与二级菜单套件）**：
   - **优先级排序与图标一致性**：构造乱序 `genericConfigOptions`（如 `[env, thought_level(category=null), flag]`）+ `modes` + `models`，验证 DOM 顺序为 `mode` → `model` → `thought_level` → `env` → `flag`，且 `thought_level` 栏胶囊与二级菜单均为灯泡图标。
   - **单行自适应折叠与同步重排**：Mock `#options-bar` 与子元素几何宽度，验证：
     - 宽屏：`visibleCount === N`，`#session-settings-dropdown` 隐藏；
     - 弹性末项边界（如 `mode=110px, model=220px, avail=260px`）：两项直接全量展示而不留 `122px` 大块空白；
     - 中屏：展示高优先级前缀 + `#session-settings-dropdown` 显示，被折叠项带 `.is-overflow-hidden`；
     - 极窄屏：`visibleCount === 0`，所有属性带 `.is-overflow-hidden`，仅显示 `#session-settings-dropdown`；
     - 停用之前被折叠的 `mode`/`model` 后再触发 `relayout()`，不会被 `.toolbar-measuring` 规则重新拉回占位；
     - `context-usage-ring` 从 `hidden` 切换为显示后，同步重新触发折叠计算（无需等待 `rAF`）。
   - **二级级联菜单交互**：
     - 点击 `#session-settings-btn` 仅展开 Level-1（默认不自动打开 Level-2）；
     - 悬浮/点击 Level-1 项展开 Level-2 选项列表并高亮当前选中项；
     - 在 Level-2 选择 `mode` / `model` / `configOption` 发送对应 `postMessage` 并关闭菜单、同步栏上 `.selected-label` 与再次打开后的摘要；
     - 在 Level-2 点击 Model 星标发送 `toggleModelStar` 且不关闭菜单，长模型名不会把 `.dropdown-item-star` 挤出容器；
     - `menu2` 滚动及重渲染时自动隐藏 `ItemDescPopover`；
     - Drill-down 模式下禁用 `mouseenter` 展开、点击返回或属性被移除后恢复显示 Level-1；
     - 后台会话 `sessionClear` 不关闭激活会话菜单；与栏内 `Dropdown` 互斥关闭；`open()`/`close()` 动态增删 `document` 监听；`dispose()` 完整清理监听与 DOM。
2. **`src/test/desc_popover_positioning.test.ts`（独立几何定位单元测试）**：
   - Mock 视口与 `getBoundingClientRect`，验证 `menu1`、`menu2` 与 `ItemDescPopover` 在以下象限与障碍物场景下零重叠：
     - `440px` 中等宽度面板中 `menu1` 初始居中死区自动平移以容纳侧边 `menu2`；
     - 宽屏左侧展开 `menu1` → `menu2` 置于右侧 → `desc` 置于 `menu2` 右侧（绝不折返盖住 `menu1`）；
     - 靠右边界展开 `menu1` → `menu2` 自动向左展开 → `desc` 自动向左或上避让；
     - `300px` 窄侧边栏 → `menu2` 自动放置于 `menu1` 上方且较窄时，`desc` 在下部错位撞到 `menu1` 会垂直上推避让或择取无碰撞方向；
     - 极端迷你视口触发 Drill-down 兜底 / 描述框安全隐藏；
     - 无布局全 0 `DOMRect`（JSDOM 默认环境）稳定回落 `"right"` 并可见。
3. **`src/test/webview_toolbar_performance.test.ts`（回归验证）**：
   - 确认重排顺序与新状态同步后，更新值、克隆元数据或更新隐藏二级菜单时依然不重建 `#model-dropdown .dropdown-item` 节点，且关闭菜单与清理会话后不残留 `document` 监听器。

### 9.2 验证命令（与 CI 对齐）

```bash
npm run lint
npm run check-types
npm run check-types:webview
npm test
```
