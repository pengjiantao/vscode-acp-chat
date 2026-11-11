# DESIGN — 用户消息 Markdown 渲染

- **状态**：已实现（提交 `86dba8f`）
- **日期**：2026-11-06 (修订：2026-11-11)
- **范围**：webview 渲染层（`src/views/webview/**`、`media/main.css`）
- **实现**：`src/views/webview/user-markdown.ts`、`marked-config.ts`、
  `message-list.ts`、`media/main.css`
- **不影响**：ACP 协议、host 消息内容、发送给 agent 的文本

---

## 1. 背景

### 1.1 现状

聊天区两类消息的渲染路径完全不同：

|              | 用户消息                                  | 助手消息                                  |
| ------------ | ----------------------------------------- | ----------------------------------------- |
| 入口         | `MessageListComponent.renderMessageText`  | `TextBlock.render`                        |
| 实现         | DOM 文本节点 + mention/command chip       | `marked.parse()` → `innerHTML` + 代码高亮 |
| Markdown     | 不支持                                    | GFM（表格、删除线、自动链接等）           |
| 代码高亮     | 无                                        | `highlight.js` + 缓存                     |
| 代码复制按钮 | 无                                        | 有（事件委托在 `#messages` 上）           |
| 样式         | `.message.user` / `.message-content-text` | `.message.assistant` + `.block-text`      |

用户消息在输入面板序列化时已经统一为 `__MENTION_N__` 占位符格式
（`segmentsToMessage`，`src/views/webview/component/input-panel.ts`），
host 侧 `flushUserMessageBuffer` 通过 `extractMentions` 也产出同样的格式。
因此 webview 渲染层只需要处理这一种占位符。

### 1.2 目标

1. 用户消息支持与助手消息一致的 GFM Markdown：标题、列表、引用、代码块、
   表格、链接、加粗/斜体/删除线、`breaks: true` 的单换行。
2. 保留现有 mention chip（文件/目录/选区/终端/图片）与 `/command` chip 的
   外观、tooltip、点击、图片悬浮预览行为。
3. 用户消息中的代码块获得语法高亮与复制按钮。
4. 不改变发送给 agent 的文本，不改变消息协议与历史记录格式。
5. 对用户输入中的原始 HTML 做转义，避免新增 DOM 注入面。

### 1.3 非目标

- 不处理 `UserMessageMessage.images` 的图片墙渲染（现有行为不变）。
- 不修改历史弹窗的一行纯文本预览。
- 不为用户消息增加 block actions（复制到输入框等）。
- 不收紧助手消息当前的 raw HTML 行为（可作为后续独立加固项）。
  注意：markdown 图片/链接的协议过滤放在共享 `sharedRenderer` 中，
  会同时作用于助手消息；这属于安全修复，不涉及 raw HTML 策略。
- 不引入 Markdown 开关设置（见 §11 后续可选）。

---

## 2. 方案选择

### 2.1 采用：方案 A — 完整 GFM Markdown

复用现有 `marked` + `highlight.js` 管线，为用户消息创建**独立的 Marked 实例**，
并通过「占位符保护 → 解析 → 属性清理 → DOM 回填 chip」把 markdown 与
mention/command 结合起来。

优点：

- 与助手消息体验一致；
- 复用代码高亮、复制按钮、链接事件委托；
- 纯 webview 改动，无 host/ACP 变更；
- 用户消息只渲染一次，无流式重解析成本。

### 2.2 未采用

| 方案                             | 原因                                             |
| -------------------------------- | ------------------------------------------------ |
| 仅 `marked.parseInline` 行内格式 | 不支持列表、代码块、表格、引用，与助手消息不一致 |
| 直接复用全局 `marked` 实例       | 无法单独为用户消息转义 raw HTML                  |
| 解析前把占位符替换为 raw HTML    | 依赖 raw HTML 透传，与安全目标冲突               |
| 用反斜杠转义占位符下划线         | 在代码块/行内代码/链接目标中行为不一致，边界多   |

---

## 3. 关键约束与已验证行为

以下行为已用当前安装的 `marked@18.0.11` 实测：

1. `__MENTION_0__` 会被解析为强调：
   `"Check this file __MENTION_0__"` → `<p>Check this file <strong>MENTION_0</strong></p>`。
   **不能**在解析后的 DOM 里直接找原始占位符。
2. raw HTML 默认原样透传：
   `"<b onclick=alert(1)>hi</b>"` → `<p><b onclick=alert(1)>hi</b></p>`。
3. 私有区字符哨兵可安全穿过 marked 和 `innerHTML` 解析：
   `\uE000M0\uE001` 在文本节点中原样保留。
4. `breaks: true` 会把单换行转为 `<br>`，与用户消息当前 `white-space: pre-wrap`
   的视觉行为基本一致。
5. CSP（`src/views/chat.ts` 的 `getHtmlContent`）已限制
   `default-src 'none'`、`script-src` 仅 webview 资源、`img-src` 仅
   webview 资源与 `data:`。CSP 是兜底，不作为唯一防线。
6. `marked` 默认 `image` 渲染器不校验协议：
   `"![test](javascript:alert(1))"` → `<img src="javascript:alert(1)" alt="test">`。
7. 块级输出带尾部换行：`marked.parse("Hello!")` 返回 `<p>Hello!</p>` 加一个
   换行符。直接赋给 `innerHTML` 后，容器的 `textContent` 会多出换行；现有
   `src/test/webview.test.ts` 的 `addMessage` 用例严格断言 `"Hello!"` /
   `"Test"`，实现时必须对解析结果做 `.trim()`。

---

## 4. 详细设计

### 4.1 模块划分

新增一个 webview 模块：

```
src/views/webview/user-markdown.ts
```

职责：

- 保护 `__MENTION_N__` 占位符；
- 调用用户专用 Marked 实例解析并 `.trim()`；
- 清理链接/图片属性中的残留哨兵；
- 在解析结果中回填 mention chip 与 command chip；
- 触发代码高亮。

`marked-config.ts` 负责 Marked 实例与渲染器配置，`message-list.ts` 只负责
选择渲染路径和传入会话上下文。

### 4.2 渲染流水线

```
raw text
  │
  ├─ 1. 替换 __MENTION_n__ → 私有区哨兵 \uE000n\uE001
  ├─ 2. userMarked.parse(...).trim() → HTML
  ├─ 3. innerHTML 写入 .message-content-text.markdown-body
  ├─ 4. 清理 href/src/title/alt/acp-title 等属性中的残留哨兵
  ├─ 5. TreeWalker 回填 mention chip（跳过 pre/code/a）
  ├─ 6. TreeWalker 回填已知 /command chip（跳过 pre/code/a）
  └─ 7. highlightCodeBlocks()
```

与助手消息不同，用户消息文本是完整且静态的，因此不需要
`hasUnclosedFence()` / 每帧重解析，也不需要 `data-raw-content`。

> **尾部换行必须处理**：`marked@18` 的块级输出以换行符结尾，直接写入
> `innerHTML` 会让 `textContent` 多出一个换行，破坏现有 `addMessage` 测试
> （`webview.test.ts` 中严格断言 `"Hello!"` / `"Test"` 的用例）。
> 解析后统一执行 `.trim()`；只修剪 HTML 字符串两端，不会影响代码块内部。

### 4.3 占位符保护

```ts
const SENTINEL_OPEN = "\uE000";
const SENTINEL_CLOSE = "\uE001";
const MENTION_PLACEHOLDER_RE = /__MENTION_(\d+)__/g;
const MENTION_SENTINEL_RE = /\uE000(\d+)\uE001/g;

function protectMentions(raw: string): string {
  return raw.replace(
    MENTION_PLACEHOLDER_RE,
    (_match, index: string) => `${SENTINEL_OPEN}${index}${SENTINEL_CLOSE}`
  );
}
```

设计说明：

- 使用 Unicode Private Use Area 字符，普通用户输入几乎不可能包含；
  即便用户真的输入了相同序列，未匹配到 mention 的哨兵会在回填阶段还原为
  字面量 `__MENTION_n__`，不会造成数据丢失。
- 不使用 HTML 注释或 `<span>` 作为哨兵，避免依赖 raw HTML 透传。
- 不使用反斜杠转义：在代码块、行内代码、链接目标中行为不一致。

### 4.4 mention chip 回填

核心算法：

1. 用 `collectTextNodes(root)`（`TreeWalker` + `SHOW_TEXT`）收集所有文本节点
   （**先收集再修改**，避免边遍历边改变 DOM 结构）。
2. 对每个包含 `\uE000` 的文本节点，用 `matchAll` 拆分出哨兵与普通文本，构造
   `DocumentFragment`。
3. 能解析到 `mentions[index]` 时：
   - 普通上下文 → `chipRenderer.renderMentionChip(mention, true)`；
   - `pre` / `code` / `a` 内 → 纯文本 `getMentionDisplayLabel(mention)`，
     不插入可交互 chip，避免被 `highlightCodeBlocks` 的 `innerHTML` 覆盖，
     也避免链接内嵌套交互元素。
4. 解析不到时 → 还原为字面量 `__MENTION_${index}__`。
5. 只有真正发生替换时才执行 `node.replaceWith(fragment)`，避免空转。
6. 属性中的残留哨兵由 §4.4.1 在 chip 回填前统一清理。

工具函数：

```ts
// NodeFilter.SHOW_TEXT 的数值；避免在部分测试/隔离环境中依赖全局 NodeFilter。
const SHOW_TEXT = 4;

function collectTextNodes(root: HTMLElement): Text[] {
  const walker = root.ownerDocument.createTreeWalker(root, SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  return nodes;
}
```

伪代码：

```ts
function replaceMentionSentinels(
  root: HTMLElement,
  mentions: Mention[] | undefined,
  chipRenderer: ChipRendererComponent
): void {
  const doc = root.ownerDocument;

  for (const node of collectTextNodes(root)) {
    const text = node.nodeValue ?? "";
    if (!text.includes(SENTINEL_OPEN)) continue;

    const skipped = node.parentElement?.closest(SKIP_SELECTOR) != null;
    const fragment = doc.createDocumentFragment();
    let lastIndex = 0;
    let replaced = false;

    for (const match of text.matchAll(MENTION_SENTINEL_RE)) {
      const start = match.index ?? 0;
      if (start > lastIndex) {
        fragment.append(text.slice(lastIndex, start));
      }

      const mention = mentions?.[Number(match[1])];
      if (!mention) {
        fragment.append(`__MENTION_${match[1]}__`);
      } else if (skipped) {
        fragment.append(getMentionDisplayLabel(mention));
      } else {
        fragment.append(chipRenderer.renderMentionChip(mention, true));
      }
      lastIndex = start + match[0].length;
      replaced = true;
    }

    if (!replaced) continue;
    if (lastIndex < text.length) {
      fragment.append(text.slice(lastIndex));
    }
    node.replaceWith(fragment);
  }
}
```

`SKIP_SELECTOR` 统一定义为：

```ts
const SKIP_SELECTOR = "pre, code, a, .mention-chip, .command-chip";
```

#### 4.4.1 属性中的哨兵清理

`SHOW_TEXT` 只覆盖文本节点。如果占位符出现在链接目标或图片地址中：

```md
[查看文件](__MENTION_0__)
![图片](__MENTION_0__)
```

解析后哨兵会留在 `href` / `src` / `title` / `alt` 等属性里，文本遍历无法发现，
点击链接时会把哨兵当作路径发给 host。必须在 `innerHTML` 写入后、chip 回填前
增加属性清理：

```ts
function replaceSentinelAttributes(
  root: HTMLElement,
  mentions: Mention[] | undefined
): void {
  for (const el of Array.from(root.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      if (!attr.value.includes(SENTINEL_OPEN)) continue;

      const next = attr.value.replace(
        MENTION_SENTINEL_RE,
        (_match, index: string) => {
          const mention = mentions?.[Number(index)];
          if (!mention) return "";
          return attributeValueFor(mention, attr.name);
        }
      );

      // 空 href/src 会导致默认导航或错误请求，直接移除属性。
      if (next.trim() === "") {
        el.removeAttribute(attr.name);
      } else {
        el.setAttribute(attr.name, next);
      }
    }
  }
}

function attributeValueFor(mention: Mention, attrName: string): string {
  switch (attrName) {
    case "href":
      return mention.path || mention.name;
    case "src":
      return mention.dataUrl || mention.path || mention.name;
    default:
      // title / alt / acp-title 等展示型属性
      return getMentionDisplayLabel(mention);
  }
}
```

说明：

- 链接文本中的哨兵仍由 §4.4 的文本遍历处理；因为 `<a>` 属于跳过上下文，
  会降级为纯文本 label，不会在链接内嵌套 chip。
- `acp-title` 是 `sharedRenderer.link` 生成的 tooltip 属性，同样可能带哨兵，
  必须一并清理。
- 属性值通过 `setAttribute` 写回，不经过 `innerHTML`，无注入风险。
- 未解析到的哨兵从属性中移除；若属性值因此变为空，则整个属性被移除，避免
  空 `href` 触发 webview 默认导航。

### 4.5 command chip 回填

沿用现有语义：

- 只对用户消息生效；
- 只替换 `availableCommands` 中存在的命令；
- 命令必须整词出现，前后是行首/空白/行尾。

现有实现使用 `/(?<=^|\s)\/[\w-]+(?=\s|$)/g` 在原始文本上匹配。V8/Chromium
支持 lookbehind，仓库中已有稳定使用；解析后仍按文本节点逐个匹配，
`match.index` 直接指向 `/`，无需手动剥离前缀：

```ts
const COMMAND_RE = /(?<=^|\s)\/[\w-]+(?=\s|$)/g;

function replaceCommandTokens(
  root: HTMLElement,
  commands: AvailableCommand[],
  chipRenderer: ChipRendererComponent
): void {
  if (commands.length === 0) return;

  for (const node of collectTextNodes(root)) {
    if (node.parentElement?.closest(SKIP_SELECTOR)) continue;
    const text = node.nodeValue ?? "";
    if (!text.includes("/")) continue;

    const fragment = root.ownerDocument.createDocumentFragment();
    let lastIndex = 0;
    let replaced = false;

    for (const match of text.matchAll(COMMAND_RE)) {
      const token = match[0];
      const command = commands.find((item) => item.name === token.slice(1));
      if (!command) continue;

      const start = match.index ?? 0;
      if (start > lastIndex) {
        fragment.append(text.slice(lastIndex, start));
      }
      fragment.append(
        chipRenderer.renderCommandChip(token, command.description, true)
      );
      lastIndex = start + token.length;
      replaced = true;
    }

    if (!replaced) continue;
    if (lastIndex < text.length) {
      fragment.append(text.slice(lastIndex));
    }
    node.replaceWith(fragment);
  }
}
```

说明：

- 命令前的空白保留在普通文本中，由切片自然携带。
- 未匹配到 `availableCommands` 的 `/foo` 原样保留。
- 第二轮 TreeWalker 会跳过第一轮插入的 `.mention-chip` / `.command-chip`。
- 命令必须整词出现；被内联标签切开的 token 不会命中。注意 `^` 现在按
  文本节点锚定：`**bold**/help` 这类在原始文本中前面是标记字符的命令，会在
  新文本节点开头命中。属于可接受的低风险差异（影响仅限渲染）。

### 4.6 顺序与代码高亮

顺序固定为：属性清理 → mention 回填 → command 回填 →
`highlightCodeBlocks(root)`。

原因：

- 属性清理在 chip 插入前执行，遍历范围只有 marked 生成的元素，不会误改
  chip 的 `data-*` 属性；
- chip 只在非 `pre`/`code` 上下文插入，因此高亮不会覆盖 chip；
- 高亮在 DOM 完整后进行，代码块内容稳定，缓存命中率最高；
- 不需要 `skipLast`，用户消息没有未闭合围栏的中间态。

### 4.7 用户专用 Marked 实例与安全渲染

在 `src/views/webview/marked-config.ts` 中把现有 renderer 抽出为共享对象，
并为用户消息创建独立实例：

```ts
import { marked, Marked } from "marked";
import { escapeHtml } from "./html-utils";

const sharedRenderer = {
  code({ text, lang }: { text: string; lang?: string }) {
    /* 现有实现 */
  },
  link({ href, title, text }: { href: string; title?: string; text: string }) {
    /* 现有实现：过滤 javascript/data/vbscript */
  },
  image({
    href,
    title,
    text,
  }: {
    href: string;
    title?: string | null;
    text: string;
  }) {
    // marked 默认 image 渲染器不校验协议，这里与 link 保持一致。
    if (/^(javascript|vbscript):/i.test(href.trim())) {
      return escapeHtml(text);
    }
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr}>`;
  },
};

// 助手消息：行为保持不变
marked.use({ breaks: true, gfm: true, renderer: sharedRenderer });

// 用户消息：raw HTML 转义，其余与助手一致
export const userMarked = new Marked({
  breaks: true,
  gfm: true,
  renderer: {
    ...sharedRenderer,
    html({ text }: { text: string }) {
      return escapeHtml(text);
    },
  },
});
```

安全要点：

- `renderer.html` 转义后，用户粘贴的 `<img onerror=...>`、`<script>`、`<style>`
  等只会作为文本显示。
- markdown 链接继续走 `sharedRenderer.link`，`javascript:` / `data:` /
  `vbscript:` 协议被降级为纯文本。
- markdown 图片走 `sharedRenderer.image`，同样拒绝 `javascript:` /
  `vbscript:`，降级为 alt 文本；`data:` 图片保留（CSP 仅允许 webview 资源与
  `data:`，且 `<img>` 中的 SVG 不执行脚本）。外部图片受 CSP 限制无法加载。
- 不在 webview 中加入 `sanitize-html` / `DOMPurify` 依赖：转义 raw HTML +
  CSP + 链接/图片协议过滤已覆盖本场景，保持 bundle 体积不变。

> 注意：助手消息仍然允许 raw HTML（现有行为）。本次只收紧用户消息的
> raw HTML；图片/链接协议过滤放在共享 `sharedRenderer` 中，会同时作用于
> 助手消息，属于安全修复。助手侧 raw HTML 的加固可作为后续独立变更。

### 4.8 与 `MessageListComponent` 集成

`renderMessageText` 拆成两条路径：

```ts
private renderMessageText(
  text: string,
  type: MessageType,
  mentions?: Mention[],
  commands: AvailableCommand[] = []
): HTMLElement {
  const textEl = this.ctx.doc.createElement("div");
  textEl.className = "message-content-text";

  if (type === "user") {
    textEl.classList.add("markdown-body");
    renderUserMarkdown(textEl, text, {
      mentions,
      commands,
      chipRenderer: this.chipRenderer,
    });
  } else {
    renderPlainMessageText(textEl, text, mentions);
  }

  return textEl;
}
```

`addMessageToSession` 调用时传入 `session.availableCommands`：

```ts
messageEl.appendChild(
  this.renderMessageText(text, type, mentions, session.availableCommands)
);
```

说明：

- `error` / `system` 保持现有纯文本 + mention chip 路径，避免错误信息里的
  星号、反引号被误解析。
- 现有 `renderMessageText` 中的 mention/command 解析逻辑原样抽成
  `renderPlainMessageText`（仅用于非 user 类型，命令 chip 分支可删除）。
- `availableCommands` 从 `session.availableCommands` 读取，修复后台会话
  用户消息可能使用当前活动会话命令列表的隐性不一致。

### 4.9 提取 mention 显示标签

`renderMentionChip` 内部目前自行计算 `filename` / `range`。为了在
`pre`/`code`/`a` 降级路径复用同一套显示规则，提取：

```ts
// chip-renderer.ts
export function getMentionDisplayLabel(mention: Mention): string {
  const filename = mention.path
    ? mention.path.split(/[/\\]/).pop() || mention.name
    : mention.name.split(/[/\\]/).pop() || mention.name;

  return mention.range
    ? `${filename}:${mention.range.startLine}-${mention.range.endLine}`
    : filename;
}
```

`renderMentionChip` 与 `user-markdown.ts` 都调用该函数，避免两处逻辑漂移。

### 4.10 CSS 设计

原则：**只做加法**，不重构助手消息现有选择器，降低回归风险。

#### 基础

```css
/* flex item 默认 min-width:auto 会被超长代码撑开，必须允许收缩 */
.message.user {
  min-width: 0;
}

/* markdown 输出自带 <br>/块级元素，不再需要 pre-wrap */
.message.user .message-content-text.markdown-body {
  white-space: normal;
  line-height: 1.5;
}

/* 气泡内首尾元素不额外撑高 */
.message.user .markdown-body > :first-child {
  margin-top: 0;
}

.message.user .markdown-body > :last-child {
  margin-bottom: 0;
}
```

> 使用 `white-space: normal` 与助手消息保持一致。`pre-wrap` / `break-spaces`
> 会保留 block 之间的换行文本节点，可能产生额外空行；连续空格被折叠属于
> 本方案的有意取舍（见 §5 边界情况）。

#### 标题

用户气泡窄且右对齐，需要限制标题尺寸，避免 `#` 导致气泡突然占满屏幕：

```css
.message.user .markdown-body h1,
.message.user .markdown-body h2,
.message.user .markdown-body h3,
.message.user .markdown-body h4,
.message.user .markdown-body h5,
.message.user .markdown-body h6 {
  margin: 10px 0 4px;
  font-weight: 600;
  line-height: 1.3;
}

.message.user .markdown-body h1 {
  font-size: 1.15em;
}
.message.user .markdown-body h2 {
  font-size: 1.08em;
}
.message.user .markdown-body h3,
.message.user .markdown-body h4,
.message.user .markdown-body h5,
.message.user .markdown-body h6 {
  font-size: 1em;
}
```

#### 段落、列表、链接、代码、表格

把现有 `.message.assistant` 规则扩展为同时覆盖用户消息，或新增等价规则：

```css
.message.user .markdown-body p {
  margin: 8px 0;
}

.message.user .markdown-body ul,
.message.user .markdown-body ol {
  margin: 8px 0;
  padding-left: 20px;
  list-style: disc;
}

.message.user .markdown-body ol {
  list-style: decimal;
}

.message.user .markdown-body li {
  margin: 4px 0;
}

.message.user .markdown-body ul ul,
.message.user .markdown-body ul ol,
.message.user .markdown-body ol ul,
.message.user .markdown-body ol ol {
  margin: 4px 0 0;
}

/* GFM task list：去掉默认圆点，避免与 checkbox 重叠 */
/* 注：engines.vscode 为 ^1.74.0，老版本 Chromium 若不支持 :has() 会静默降级为带默认圆点的列表，不影响主要交互 */
.message.user .markdown-body li:has(> input[type="checkbox"]) {
  list-style: none;
  margin-left: -1.2em;
}

.message.user .markdown-body a {
  color: var(--vscode-textLink-foreground);
  text-decoration: underline;
}

.message.user .markdown-body a:hover {
  color: var(--vscode-textLink-activeForeground);
}

.message.user .markdown-body code {
  background-color: var(--vscode-textCodeBlock-background);
  padding: 2px 4px;
  border-radius: 4px;
  font-family: var(--vscode-editor-font-family), monospace;
  font-size: 0.9em;
}

.message.user .markdown-body .code-block-wrapper code {
  background: transparent;
  padding: 0;
  border-radius: 0;
}

.message.user .markdown-body table {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0;
}

.message.user .markdown-body th,
.message.user .markdown-body td {
  padding: 4px 8px;
  border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.4));
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.message.user .markdown-body th {
  font-weight: 600;
  background: var(--vscode-sideBarSectionHeader-background, transparent);
}
```

> 嵌套列表与 task list 的 `margin-left` 属于视觉微调，实现时按主题字体验证。

#### 引用、分隔线、图片

```css
.message.user .markdown-body blockquote {
  margin: 8px 0;
  padding-left: 10px;
  border-left: 3px solid
    var(--vscode-textBlockQuote-border, var(--vscode-panel-border));
  color: var(--vscode-descriptionForeground);
}

.message.user .markdown-body hr {
  border: none;
  border-top: 1px solid var(--vscode-panel-border);
  margin: 10px 0;
}

.message.user .markdown-body img {
  max-width: 100%;
  height: auto;
}
```

代码块复制按钮、`pre` 背景、`overflow-x: auto`、`.hljs` 颜色已经由
`media/vscode.css` 的全局规则提供，无需重复。

### 4.11 无障碍

- `aria-label="Your message"` 与 `role="article"` 保持不变。
- mention/command chip 仍是 `contentEditable=false` 的 `span`，行为不变。
- 屏幕阅读器播报使用原始文本（`announceToScreenReader`），本次不改；
  markdown 符号可能被读出，属于可接受的次要问题。
- 用户输入的 `#` 会生成真实 heading，可能造成页面 heading 层级跳跃；
  这是 markdown 的预期行为，不在本次范围内做降级。

### 4.12 性能

- 每条用户消息只解析一次；不参与流式更新。
- 无 mention 时跳过哨兵替换；无 `/` 或命令列表为空时跳过命令扫描。
- TreeWalker 只遍历文本节点，复杂度与消息长度线性相关。
- `highlightCodeBlocks` 复用现有缓存；大段粘贴代码的自动语言识别成本与助手
  消息一致，不新增额外开销。
- `marked` / `highlight.js` 已在 webview bundle 中，无体积增量。

### 4.13 错误处理

- `userMarked.parse` 理论上不抛异常；若未来出现解析异常，回退为纯文本渲染
  （`textContent = raw`），并 `console.error`，保证消息不丢失。
- `mentions` 缺失或索引越界：还原字面量占位符。
- `availableCommands` 为空：不执行命令替换。
- 文本节点父元素为 `null`（极端 DOM 结构）：按普通上下文处理。

---

## 5. 边界情况

| 场景                                     | 行为                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `**__MENTION_0__**` + mention 0          | `<strong>` 内插入 mention chip                                                                                                |
| `__MENTION_0__` 但 `mentions` 为空       | 显示字面量 `__MENTION_0__`                                                                                                    |
| mention 出现在行内代码 / 代码块 / 链接中 | 显示 mention 的纯文本标签，不插入 chip                                                                                        |
| `/command` 出现在代码块或行内代码中      | 不转 chip，保持代码原文                                                                                                       |
| `/unknown` 不在 `availableCommands` 中   | 保持字面量                                                                                                                    |
| 占位符出现在链接/图片目标中              | 属性中的哨兵被替换为 mention path/dataUrl，或移除属性                                                                         |
| `![x](javascript:alert(1))`              | 不生成 `<img>`，降级为纯文本 `x`                                                                                              |
| markdown 输出末尾换行                    | `.trim()` 后写入，纯文本 `textContent` 与输入一致                                                                             |
| 用户输入 `<b onclick=...>`               | 显示为文本，不生成元素                                                                                                        |
| 用户输入 `[x](javascript:alert(1))`      | 链接降级为纯文本 `x`                                                                                                          |
| 用户输入裸 URL                           | GFM 自动链接；点击行为沿用 `setupFileLinkHandler`                                                                             |
| 4 空格 / Tab 缩进行                      | 解析为代码块（markdown 预期行为，属于行为变化）                                                                               |
| `---` / `#` / 表格等                     | 按 GFM 解析（行为变化，见 §9）                                                                                                |
| 缩进列表 `  - item`                      | 按 GFM 列表解析                                                                                                               |
| 连续空格 / 对齐文本                      | 被 `white-space: normal` 折叠；与助手消息一致                                                                                 |
| `**bold**/help`（无空格）                | 可能在文本节点开头命中 command chip（低风险渲染差异）                                                                         |
| 文本包含未识别的 PUA 哨兵字符            | 文本节点中未匹配的 PUA 哨兵还原为字面量；属性场景（如 `href`/`src`）若恰好存在对应索引 mention 会被替换为该 mention 路径/标签 |
| 消息文本包含 `\uE000`/`\uE001`           | 哨兵可能与真实文本冲突；未匹配时还原为占位符，影响可忽略                                                                      |
| 消息被 fork / 历史恢复                   | fork 克隆已渲染 DOM；历史恢复重新走 `userMessage`，渲染结果一致                                                               |
| 大段代码 / 超大消息                      | 单次解析与高亮；`min-width: 0` 允许气泡收缩并触发内部横向滚动                                                                 |

---

## 6. 文件改动清单

| 文件                                           | 改动                                                                                      |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `src/views/webview/marked-config.ts`           | 抽取 `sharedRenderer`（含 `image` 协议过滤）；新增并导出 `userMarked`（raw HTML 转义）    |
| `src/views/webview/user-markdown.ts`           | **新增**：哨兵保护、属性清理、mention/command 回填、代码高亮                              |
| `src/views/webview/component/chip-renderer.ts` | 新增导出 `getMentionDisplayLabel`，`renderMentionChip` 复用之                             |
| `src/views/webview/component/message-list.ts`  | `renderMessageText` 分支；抽出 `renderPlainMessageText`；传入 `session.availableCommands` |
| `media/main.css`                               | 新增 `.message.user .markdown-body` 系列样式                                              |
| `.vscodeignore`                                | 排除 `docs/**`，防止设计文档打包进 VSIX                                                   |
| `src/test/webview.test.ts`                     | 新增用户消息 markdown 测试套件                                                            |

实际代码量（以 `86dba8f` 为准）：非文档部分新增约 **676 行**（`user-markdown.ts` 191 行、`webview.test.ts` 245 行、`media/main.css` 137 行、组件约 103 行）。

---

## 7. 测试计划

测试放在 `src/test/webview.test.ts` 现有 `suite("handleMessage")` 附近，
复用 `establishSession` 与 jsdom 环境。

### 7.1 新增用例

1. **基础 Markdown**
   - 纯文本 `Hello!` → `textContent` 严格等于 `"Hello!"`（无尾部换行）；
   - `**bold**` → `.message.user strong` 存在；
   - `# title` → `h1`；
   - `- a\n- b` → `ul > li`；
   - 三反引号围栏代码块（`ts` 语言标注）→ `pre code` + `.code-copy-btn`。
2. **单换行**
   - `line1\nline2` → 包含 `<br>`，文本内容保持两行。
3. **mention chip 回填**
   - `Check __MENTION_0__` + mention → `.mention-chip`，label 正确；
   - `**__MENTION_0__**` + mention → `strong .mention-chip`；
   - `__MENTION_0__` 无 mention → 文本中保留 `__MENTION_0__`；
   - 行内代码中的 mention → `code` 内不出现 `.mention-chip`；
   - `[x](__MENTION_0__)` + mention → `href` 为 mention path，属性无残留哨兵；
   - `![x](__MENTION_0__)` + image mention → `src` 为 dataUrl，属性无残留哨兵；
   - 未解析的 `[x](__MENTION_0__)` → `href` 属性被移除。
4. **command chip**
   - `/explain this code`（命令存在）→ `.command-chip`；
   - 代码块中的 `/explain` → 不生成 `.command-chip`；
   - `/unknown` → 保持文本。
5. **安全**
   - `<b onclick="alert(1)">hi</b>` → 无 `b` 元素，文本包含原始标签；
   - `[x](javascript:alert(1))` → 无 `a[href^="javascript"]`；
   - `does not decode entity-encoded javascript URLs` → 实体编码（如 `jav&#x61;script:`）不会被二次解码，`href` 保持字面量或由浏览器隔离，不会触发脚本导航；
   - `![x](javascript:alert(1))` → 无 `img` 元素，文本保留 `x`；
   - `<img src=x onerror=alert(1)>` → 无 `img` 元素。
6. **非 user 消息不受影响**
   - `type: "error"` 的 `**x**` 不生成 `strong`，仍为纯文本。
7. **既有行为回归**
   - 现有 `handles userMessage` / mentions / slash commands / image mentions
     用例保持通过。

### 7.2 手动验证

- 发送包含标题、列表、引用、表格、围栏代码块的消息；
- 粘贴带 4 空格缩进的日志/代码；
- 粘贴单行超长代码，确认气泡不撑破侧边栏、内部出现横向滚动；
- mention 与加粗、行内代码、链接/图片目标混排；
- 图片 mention 悬浮预览；
- `/command` chip 的 tooltip；
- 用户消息中的代码复制按钮；
- 用户消息中的文件链接点击 → `openFile`；
- task list 与多级嵌套列表的视觉；
- 纯文本消息末尾没有多余空白行；
- fork 会话与历史恢复后重新渲染；
- 浅色 / 深色主题、窄侧边栏、高 DPI。

### 7.3 命令

按 `AGENTS.md` 的顺序执行：

```bash
npm run lint
npm run check-types
npm run check-types:webview
npm test
npx @vscode/vsce package --out vscode-acp-chat.vsix
```

---

## 8. 实施顺序

1. `marked-config.ts`：抽取 `sharedRenderer`（补 `image` 协议过滤），新增 `userMarked`。
2. `chip-renderer.ts`：提取 `getMentionDisplayLabel`。
3. 新增 `user-markdown.ts`：哨兵、`.trim()`、属性清理、TreeWalker、命令回填、高亮。
4. `message-list.ts`：接入 user markdown 路径，保留 error/system 纯文本。
5. `media/main.css`：补齐用户消息 markdown 样式。
6. `webview.test.ts`：新增测试并跑完整验证。
7. 手动界面检查（浅色/深色/窄宽度）。

---

## 9. 风险与缓解

| 风险                                            | 影响                                | 缓解                                                                     |
| ----------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------ |
| Markdown 符号被意外解释（`#`、`---`、缩进代码） | 用户看到与输入不同的排版            | 文档说明；标题尺寸限制；后续可加设置开关                                 |
| 连续空格被折叠（`white-space: normal`）         | 粘贴对齐日志/ASCII 表格时格式丢失   | 与助手消息一致；如需保留可评估 `white-space-collapse` 并清理块间空白节点 |
| 用户把 markdown 当作普通文本输入                | 显示变化                            | 与主流聊天 UI 一致；必要时提供转义说明或开关                             |
| 哨兵与用户文本冲突                              | 极端情况下占位符显示异常            | 未匹配哨兵还原为字面量；PUA 字符几乎不会出现在正常输入中                 |
| raw HTML 策略与助手消息不一致                   | 用户消息更严格，助手消息仍允许 HTML | 有意为之；后续独立加固助手侧                                             |
| CSS 选择器新增导致助手消息回归                  | 视觉回归                            | 只做加法，不改现有选择器；浅色/深色手动检查                              |
| `marked` 升级导致 renderer API 变化             | 构建失败或渲染差异                  | 测试覆盖 `userMarked` 与 raw HTML 转义；升级时跑完整测试                 |
| 大段代码高亮成本                                | 首次渲染卡顿                        | 与助手消息一致；后续可按代码块大小跳过 `highlightAuto`                   |
| `TreeWalker` 修改 DOM 时遗漏节点                | chip 丢失或重复                     | 先收集文本节点再修改；两轮扫描分别跳过已插入 chip                        |
| `marked` 尾部换行改变 `textContent`             | 既有断言失败                        | 解析结果 `.trim()`；新增严格相等回归测试                                 |
| 占位符落入 `href`/`src` 等属性                  | 链接打开内部哨兵、图片失效          | 解析后属性清理 pass；未解析则移除属性                                    |
| markdown 图片的 `javascript:` URL               | 潜在 XSS / 异常导航                 | `sharedRenderer.image` 协议过滤 + 测试                                   |

---

## 10. 验收标准

- [x] 用户消息支持 GFM Markdown，视觉风格与助手消息一致但不撑破气泡。
- [x] 纯文本用户消息的 `textContent` 与输入完全一致（无尾部换行）。
- [x] mention chip 在普通文本、强调、列表等上下文中正确渲染。
- [x] mention 在代码块/行内代码/链接中降级为纯文本标签，不破坏代码高亮。
- [x] 链接/图片属性中的 mention 被替换为 path/dataUrl 或移除，不残留哨兵。
- [x] `/command` chip 行为与现有实现一致，代码块中的命令不转 chip。
- [x] 用户输入中的 raw HTML 被转义；`javascript:` 链接与图片被降级。
- [x] 用户消息代码块有语法高亮与复制按钮，复制内容为代码原文。
- [x] 超长代码块不撑破气泡，内部出现横向滚动。
- [x] `error` / `system` 消息仍为纯文本。
- [x] 现有 webview 测试全部通过，新增测试覆盖 §7.1。
- [x] `npm run lint`、`npm run check-types`、`npm run check-types:webview`、
      `npm test` 全部通过。
- [x] fork、历史恢复、后台会话切换后渲染一致。
- [x] 不改变发送给 agent 的文本与消息协议。

---

## 11. 后续可选

1. **设置开关** `vscode-acp-chat.renderUserMarkdown`（默认 `true`）：
   需要 host 在 `ready` 流程或新增 `settings` 消息中把配置传给 webview。
2. **助手消息 raw HTML 加固**：为助手 Marked 实例也启用 `html` 转义，
   统一两条路径的安全策略。
3. **用户消息 block actions**：为 `.message.user` 增加复制到输入框/复制原文，
   需要在容器上保存 `data-raw-content`。
4. **更精细的代码高亮策略**：超过阈值的大代码块跳过 `highlightAuto`，
   避免粘贴大文件时首次渲染卡顿。
5. **历史弹窗预览**：如果希望历史列表也显示 markdown 摘要，可在
   `history-popup.ts` 中复用同一渲染器（需限制为单行/纯文本摘要）。
