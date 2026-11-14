# DESIGN — ACP Session Notices（`session/update` 的 `notice`）

- **状态**：已实现
- **日期**：2026-11-14
- **范围**：ACP 客户端能力声明、host 消息转发、webview 渲染
- **实现**：
  - `src/acp/client.ts`（initialize 能力声明）
  - `src/views/chat.ts`（`notice` 会话更新转发）
  - `src/views/webview/types.ts`（`NoticeMessage`）
  - `src/views/webview/block/notice-block.ts`（新增）
  - `src/views/webview/component/message-list.ts`（路由与渲染）
  - `media/main.css`（样式）
- **不影响**：ACP 请求/响应语义、会话历史存储、发给 agent 的内容

---

## 1. 背景

### 1.1 现状

插件已经处理了绝大多数 `session/update` 变体：`agent_message_chunk`、
`user_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、
`session_info_update`、`current_mode_update`、`available_commands_update`、
`plan`、`plan_update`、`plan_removed`、`config_option_update`、
`usage_update`、`compaction_update`、`compaction_summary_chunk`。

ACP SDK 2.6.0 在 stable v1 schema 中新增了 `notice` 会话更新
（RFD: [Session Notices](https://agentclientprotocol.com/rfds/session-notices)），
当前实现有两处缺口：

1. `initialize` 的 `clientCapabilities.session` 没有声明 `notices`，
   规范要求客户端声明 `session.notices: {}` 后 agent 才会发送 `notice`，
   因此目前不会有 notice 到达插件；
2. `ChatViewProvider.handleSessionUpdate` 没有 `sessionUpdate === "notice"`
   分支，webview 也没有对应渲染，即便 agent 发送也会被静默丢弃。

### 1.2 协议语义

`Notice` 载荷（见 ACP schema `$defs.Notice`）：

| 字段          | 必填 | 说明                                             |
| ------------- | ---- | ------------------------------------------------ |
| `severity`    | 是   | `info` \| `warning` \| `error`，允许自定义字符串 |
| `title`       | 是   | 可独立成立的纯文本标题，非空                     |
| `description` | 否   | 纯文本补充说明，`null` 与省略等价                |
| `_meta`       | 否   | 实现扩展元数据                                   |

关键约束：

- **不是会话历史**。notice 是即发即弃的用户提示，agent 不保证客户端收到、
  展示或用户看到；`session/load` 不会重放 notice。
- **能力门控**。agent 只有在客户端声明 `session.notices` 后才应发送 notice；
  否则应改用普通 agent message 承载需要留痕的信息。
- **纯文本**。`title` / `description` 明确为 plain text，不按 Markdown 解析。

### 1.3 目标

1. 声明 `session.notices` 客户端能力，解除 agent 侧的发送限制。
2. 把 `notice` 更新按会话路由到对应标签页，不串会话。
3. 在转录区内以可辨识、可关闭的行内提示呈现，并区分
   `info` / `warning` / `error`。
4. 不把 notice 写入会话历史、不跨重载保留（与协议语义一致）。
5. 对 `title` / `description` 只做纯文本渲染，杜绝 DOM 注入。

### 1.4 非目标

- 不把 notice 转成 VS Code 桌面通知（`DesktopNotificationHandler` 仅处理
  需要用户响应的 permission / elicitation 场景）。
- 不持久化 notice，不在 `session/load` 后回放。
- 不消费 `_meta`（保留给后续实现特定扩展）。
- 不为 notice 增加声音、系统托盘等额外提醒。

---

## 2. 方案选择

### 2.1 采用：行内 `NoticeBlock`（转录区追加）

在 `MessageListComponent` 中新增 `NoticeBlock`，首个 notice 到达时把块追加到
当前会话容器尾部；同一会话的 notice 相互独立，不合并、不覆盖。

理由：

- 与 `CompactionBlock` / `ElicitationBlock` 的既有模式一致，路由、清理、
  会话切换逻辑可直接复用；
- notice 出现在产生它的对话上下文中，用户能看出它来自哪个 agent/会话；
- 纯 DOM 实现，无需新增 host 状态或持久化格式；
- 可访问性容易做（`role="status"` + `aria-live`）。

### 2.2 未采用

| 方案                                   | 放弃原因                                                           |
| -------------------------------------- | ------------------------------------------------------------------ |
| `vscode.window.showInformationMessage` | 全局弹出、与具体会话脱钩，多标签页时容易混淆，且不进入对话上下文   |
| webview 浮层 toast                     | 需要额外的队列/定位/超时管理；多会话并流时容易互相遮挡，测试成本高 |
| 复用 `agent_message_chunk` 渲染        | 会污染会话历史与复制内容，违背「notice 不属于历史」的协议语义      |
| 只写日志不展示                         | 用户看不到，等于未实现                                             |

### 2.3 展示策略

| 项目     | 决策                                                                  |
| -------- | --------------------------------------------------------------------- |
| 位置     | 追加到该会话的 `session-messages-content` 容器尾部（与压缩块一致）    |
| 生命周期 | 一直保留到用户关闭、会话被清空/重载（`sessionClear` 会清空容器）      |
| 关闭交互 | 右上角关闭按钮，点击即从 DOM 移除，并重新计算视图状态                 |
| 数量上限 | 同一会话最多同时保留 5 个，超出时移除最早的一个，避免刷屏             |
| 排序     | 按到达顺序排列，不做去重（重复提示本身可能携带不同上下文）            |
| 滚动     | 非强制滚动：只跟随到底，不重置 auto-scroll，不打断用户翻阅历史        |
| 文本渲染 | `textContent` 赋值，不解析 Markdown、不插入 HTML                      |
| 可访问性 | live region（`role="status"`）只包住 `.notice-body`，关闭按钮在区域外 |

---

## 3. 数据流

```
agent process
  │  session/update  { sessionId, update: { sessionUpdate: "notice",
  │                    severity, title, description } }
  ▼
ACPClient (src/acp/client.ts)
  │  handleSessionUpdate → sessionUpdateListeners
  ▼
ChatViewProvider (src/views/chat.ts)
  │  handleSessionUpdate → postMessage({ type: "notice", ... })
  ▼
webview (src/views/webview)
  │  SessionStore → MessageListComponent.handleMessage
  ▼
NoticeBlock  → 追加到 session.containerEl
```

### 3.1 能力声明

`initialize` 请求中增加：

```jsonc
{
  "clientCapabilities": {
    "session": {
      "compaction": {},
      "configOptions": { "boolean": {} },
      "notices": {},
    },
  },
}
```

`notices: {}` 表示客户端可以展示 notice；省略或 `null` 表示不支持。
这是 ACP 的 opt-in 机制，不会影响不识别该字段的旧 agent。

### 3.2 Host → webview 消息契约

```ts
interface NoticeMessage {
  type: "notice";
  agentId: string;
  sessionId: string;
  /** ACP NoticeSeverity；已知 info / warning / error，允许自定义字符串 */
  severity: string;
  /** 必填纯文本标题 */
  title: string;
  /** 可选纯文本说明 */
  description?: string;
}
```

`sessionId` 必填，沿用现有约定：缺失 `sessionId` 的 `session/update`
属于协议违规，只记 warn 并丢弃，绝不回退到当前激活会话。

### 3.3 渲染结构

```html
<div class="block block-notice notice-info">
  <span class="notice-icon" aria-hidden="true">
    <span class="codicon codicon-info"></span>
  </span>
  <div class="notice-body" role="status" aria-live="polite">
    <div class="notice-title">Rate limit approaching</div>
    <div class="notice-description">
      You have used 90% of the current quota.
    </div>
  </div>
  <button
    class="notice-dismiss"
    type="button"
    aria-label="Dismiss notification"
  >
    <span class="codicon codicon-close"></span>
  </button>
</div>
```

### 3.4 严重级别映射

| `severity`      | 图标              | 强调色                              |
| --------------- | ----------------- | ----------------------------------- |
| `info` / 未知值 | `codicon-info`    | `--vscode-editorInfo-foreground`    |
| `warning`       | `codicon-warning` | `--vscode-editorWarning-foreground` |
| `error`         | `codicon-error`   | `--vscode-editorError-foreground`   |

未知 severity 按 `info` 展示，不丢弃（协议允许实现自定义值）。

---

## 4. 实现要点

### 4.1 `src/acp/client.ts`

在 `doConnect()` 的 `clientCapabilities.session` 中新增 `notices: {}`。
无需其他改动：`handleSessionUpdate` 已把全部 `SessionNotification` 原样分发给
监听器，notice 自然进入 `ChatViewProvider`。

### 4.2 `src/views/chat.ts`

在 `handleSessionUpdate` 的 `sessionUpdate` 分支链中新增：

```ts
} else if (update.sessionUpdate === "notice") {
  this.postMessage({
    type: "notice",
    agentId,
    sessionId,
    severity: update.severity,
    title: update.title,
    description: update.description ?? undefined,
  });
}
```

不修改 `sessionMetadata`、`openSessions` 或任何会话状态——notice 不参与历史。

### 4.3 webview

- `types.ts`：新增 `NoticeMessage` 并加入 `ExtensionMessage` 联合类型；
  `NoticeBlock` 的载荷用 `Pick<NoticeMessage, "severity" | "title" |
"description">` 复用，协议字段只维护一处。
- `block/notice-block.ts`：纯展示组件。构造时只建骨架
  （`aria-hidden` 图标、空 live region、关闭按钮），插入 DOM 并确认容器可见后，
  再由 `setContent({ severity, title, description })` 填入内容：先显示空区域
  再更新文本，读屏器播报更可靠，也避免 live region 内嵌可聚焦按钮。
  不依赖 `BlockWidget` 抽象（notice 无流式内容）。
- `component/message-list.ts`：注册 `"notice"` 消息，并在 `handleMessage`
  的 switch 中调用 `handleNotice`；`handleNotice` 负责数量上限、追加位置、
  视图状态刷新与关闭后的状态回收。
- `media/main.css`：`.block-notice` 基础布局、三级 severity 配色、
  `.notice-description` 使用 `white-space: pre-wrap` 保留换行。

### 4.4 边界情况

| 场景                                 | 处理                                                  |
| ------------------------------------ | ----------------------------------------------------- |
| `sessionId` 缺失                     | 通用前置校验已丢弃并 warn，notice 分支不重复处理      |
| `title` 为空                         | 仍展示块，标题回退为 `Notice`，避免空白块             |
| `description` 为 `null` / 空字符串   | 不渲染描述节点                                        |
| 未知 `severity`                      | 按 info 渲染                                          |
| 首个内容就是 notice                  | 先 `updateViewState()` 再填内容，避免落在隐藏容器里   |
| 关闭唯一一条 notice                  | 关闭回调重算视图状态，恢复欢迎页                      |
| 用户上翻阅读历史时收到 notice        | 非强制滚动，不重新开启 auto-scroll                    |
| 同一会话 notice 超过 5 条            | 移除最早的块，保持 DOM 规模可控                       |
| 会话切换                             | notice 留在各自会话容器中，切换标签页时随容器显隐     |
| Fork（`sessionCopy`）                | 克隆转录 DOM 时跳过 `.block-notice`，新会话不继承提示 |
| `sessionClear` / `session/load` 重建 | 容器被清空，notice 一并消失（符合「非历史」语义）     |
| 不支持 notices 的旧 agent            | 不发送 notice，行为完全不变                           |
| agent 忽略能力门控仍然发送 notice    | 客户端照常渲染，保持向前兼容                          |

---

## 5. 测试

### 5.1 单元 / 集成测试

| 文件                       | 用例                                                             |
| -------------------------- | ---------------------------------------------------------------- |
| `src/test/client.test.ts`  | `initialize` 请求的 `clientCapabilities.session.notices` 为 `{}` |
| `src/test/chat.test.ts`    | `notice` 更新被转发为 `{ type: "notice", severity, title, ... }` |
| `src/test/chat.test.ts`    | `description: null` 归一化为 `undefined`                         |
| `src/test/webview.test.ts` | info / warning / error 渲染对应图标与样式类                      |
| `src/test/webview.test.ts` | `title` / `description` 中的 HTML 作为纯文本显示（无注入）       |
| `src/test/webview.test.ts` | 点击关闭按钮移除对应块；超过 5 条时最早的块被移除                |
| `src/test/webview.test.ts` | 自定义 severity 回退 info；fork 不复制 notice                    |
| `src/test/webview.test.ts` | notice 流入非激活会话；`sessionClear` 后不残留                   |
| `src/test/webview.test.ts` | 首个 notice 显示转录区，关闭最后一条后恢复欢迎页                 |
| `src/test/webview.test.ts` | live region 不包含关闭按钮                                       |

### 5.2 验证命令

```bash
npm run lint
npm run check-types
npm run check-types:webview
npm test
```

---

## 6. 风险与后续

- **风险：notice 被当作历史**。如果后续有人把 notice 写入
  `sessionMetadata` 或 `session/load` 回放，会违反协议语义。文档与注释中已明确
  「live event, not history」，新增持久化逻辑时应避开 notice。
- **风险：块堆积**。已用 5 条上限兜底；若 agent 高频发送短提示，可后续增加
  「相同 title+description 合并计数」策略。
- **后续可选**：
  - 读取 `_meta`，支持可控的 action 链接或分组；
  - 将 `error` 级 notice 同时映射到桌面通知；
  - 为 notice 增加复制/跳转等 block actions（当前刻意不做，避免与历史消息混淆）。
