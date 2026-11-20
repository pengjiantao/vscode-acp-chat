# DESIGN — 右上角 Fork 按钮按会话可分叉状态动态显隐

- **状态**：已实现（Implemented，2026-11-20）
- **日期**：2026-11-20
- **范围**：
  - 菜单可见性条件（`package.json`）
  - ACP 客户端连接完成态与能力初始化顺序（`src/acp/client.ts`）
  - 会话可分叉状态判定与 VS Code 上下文同步（`src/views/chat.ts`）
  - 扩展生命周期清理与命令入口复核（`src/extension.ts`）
  - 单元与集成测试（`src/test/fork_session.test.ts`、`src/test/client.test.ts`）
- **不影响**：ACP 协议格式、Extension ↔ Webview 消息契约（`ExtensionMessage` / `WebviewMessage`）、Webview 前端组件与 DOM 结构、本地会话持久化存储格式

---

## 1. 背景与目标

### 1.1 现状问题

当前聊天视图右上角工具栏（VS Code `view/title` 菜单）中的 Fork 按钮在 `package.json` 中定义为：

```json
{
  "command": "vscode-acp-chat.forkSession",
  "when": "view == vscode-acp-chat.chatView",
  "group": "navigation@4"
}
```

因为 `when` 条件仅判断了当前视图 ID，导致以下不可分叉场景下 Fork 按钮依然**常驻显示**，用户点击后才会由 `ChatViewProvider.forkSession()` 抛出错误并以信息框提示：

1. **无活跃会话**：例如未安装任何可用 Agent 时停留在 Welcome 引导页，或关闭最后一个标签页等待替换会话创建期间（`activeSessionId === null`）。
2. **当前会话为空（`newSession === true`）**：新建会话尚未发送任何用户消息（以及刚 fork 生成、尚未发送新消息的子会话）。
3. **Agent 不支持分叉**：对应 `ACPClient` 在 `initialize` 阶段未返回 `agentCapabilities.sessionCapabilities.fork`。
4. **会话或连接处于不可操作状态**：正在启动/连接、正在加载历史会话、正在执行 `forkSession`、正在流式生成响应（`generatingSessions`）、历史加载失败（`sessionLoadFailed`），或 Agent 进程已断开/崩溃（`!client.isConnected()`）。

### 1.2 设计目标

1. **准确动态显隐**：仅当**当前激活会话此刻满足全部可分叉前置条件**时，在视图右上角显示 Fork 按钮；否则立即隐藏。
2. **与执行逻辑严格一致**：UI 显隐判定与 `ChatViewProvider.forkSession()` 的前置条件校验共享同一套语义规则，不出现“按钮可见但点击立即因前置校验失败而弹错”的割裂体验。
3. **无闪烁、无竞态、低开销**：
   - 扩展激活及视图解析初期即初始化上下文为 `false`，不在空态/加载态短暂闪现；
   - 仅依赖 Extension Host 内存状态进行**纯同步计算**，避免异步存储查询在快速切换 Tab 时引发旧状态覆盖新状态的竞态；
   - 缓存上次下发的上下文布尔值进行去重，避免流式输出或无关事件触发冗余的 `setContext` 跨进程调用。
4. **零 Webview 改动**：按钮位于 VS Code 原生 `view/title` 区域，完全通过 Extension Host 的 `setContext` 驱动，不修改 Webview 消息协议或 DOM。

### 1.3 非目标

- 不把 Fork 按钮从 VS Code `view/title` 迁移到 Webview 内部（如标签栏）。
- 不修改 ACP `session/fork` 协议语义或本地 `SessionStore` 数据结构。
- 不改变 `forkSession` 现有的前端拷贝（`sessionCopy`）机制。
- 不在本期修改 `newSession` 对“刚 Fork 出的子会话”的业务语义（详见第 3.3 节边界说明）。

---

## 2. 关键设计决策

| 决策点                                 | 采用方案                                                                                                                                                     | 未采用方案与理由                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工具栏显隐控制机制                     | 使用 VS Code 原生上下文键 `vscode-acp-chat.canForkSession` + `view/title` `when` 表达式                                                                      | 将按钮迁入 Webview 标签栏：破坏与 `+` / 清空 / 历史按钮同处 `view/title` 的统一视觉与原生快捷键/提示体系                                                                                                                                                                              |
| 忙碌态（生成中/加载中/分叉中）按钮策略 | **统一隐藏**（与 `forkSession()` 空闲校验一致）                                                                                                              | 仅检查非空与 Agent 能力、生成期间保持显示：VS Code `view/title` 菜单项没有“禁用态（disabled）”，只有显示与隐藏；若生成期间保留显示，点击只会弹出 `"Session is busy, please wait until it is idle"` 提示，与“当前是否能 fork”的直觉不符                                                |
| `commandPalette` 条目策略              | 保持 `"when": "true"`，仅门控 `view/title`                                                                                                                   | 同步加上 `vscode-acp-chat.canForkSession`：会导致面板未聚焦或会话忙碌时命令面板完全搜不到 `ACP: Fork Session`，降低命令可发现性；保留 `"true"` 时手动执行仍可通过 `forkSession()` 返回明确原因                                                                                        |
| 连接态校验                             | 要求 `client` 存在 **且** `client.isConnected()` 为 `true`（`forkSession()` 重连路径额外拦截 `caps === null && !client.isConnected()`）                      | 仅检查 `client` 存在与 `getAgentCapabilities()`：`ACPClient.teardownConnection()` 在进程退出/崩溃时不会清空 `this.agentCapabilities`；而未完成 `initialize` 的失败/连接中客户端 `caps` 为 `null`，若不判 `!caps && !client.isConnected()` 会误报 `"This agent does not support fork"` |
| `ACPClient.doConnect` 时序             | 将 `agentCapabilities`、`authMethods` 与 `await this.reloadMcpServers()` 全部放到 `this.setState("connected")` **之前**                                      | 先 `setState("connected")` 再 `await reloadMcpServers()` 与赋值能力：会导致 `onStateChange("connected")` 监听回调读取到 `null` 能力，且若 `reloadMcpServers()` 异常会产生 `"connecting" → "connected" → "error"` 伪状态跃迁                                                           |
| 测试注入机制                           | 在 `ChatViewProvider` 构造器及 `createForTest` 预留可选 `setContextFn` 回调（默认调用 `vscode.commands.executeCommand("setContext", ...)`）                  | 直接 monkey-patch `vscode.commands.executeCommand`：VS Code Extension Host 导出的模块命名空间属性在部分版本不可重写/不可配置，直接覆盖存在运行期报错风险                                                                                                                              |
| 上下文同步去重与容错                   | 维护 `lastCanForkContext: boolean \| null = null` 与 `isDisposed` 守卫，状态未变或已销毁直接返回；`executeCommand` 经 `Promise.resolve(...).catch(...)` 包装 | 每次状态事件无条件调用 `setContext`：高频消息或无关事件会引发多余 IPC；未捕获 `.catch` 或销毁后异步回调继续修改全局上下文会导致测试污染或未处理拒绝                                                                                                                                   |

---

## 3. 可分叉判定规则与状态机

### 3.1 判定条件（Single Source of Truth）

当前激活会话 `sessionId = this.activeSessionId` 能否执行 Fork，由以下 6 个**按序且全部同步**的条件共同决定：

| 序号 | 判定项                        | 同步条件表达式                                                                                                                                                                                                                                                                         | 失败原因（`forkSession()` 对应错误）                                     |
| ---- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 1    | 存在活跃且已打开的 Tab        | `Boolean(sessionId) && this.openSessions.has(sessionId)`                                                                                                                                                                                                                               | `"No session available to fork"`                                         |
| 2    | 非空 / 非未发送过新消息的会话 | `!isNewSession(tab)`（即 `tab.newSession !== true`）                                                                                                                                                                                                                                   | `"Cannot fork a new session. Please send some messages before forking."` |
| 3    | 非创建/加载/分叉失败的会话    | `!tab.error`                                                                                                                                                                                                                                                                           | `"Cannot fork a session that failed to load"`                            |
| 4    | 会话当前处于空闲态（非忙碌）  | `!this.generatingSessions.has(sessionId) && !this.pendingPromptStarts.has(sessionId) && !tab.isLoading && !this.pendingSessionCreations.has(sessionId) && !this.pendingSessionLoads.has(sessionId) && !this.pendingForks.has(sessionId) && !this.pendingForkPreflights.has(sessionId)` | `"Session is busy, please wait until it is idle"`                        |
| 5    | 对应 Agent 客户端存在且已连接 | `client = this.agentPool.getSessionClientSync(tab.agentId, sessionId)`；`Boolean(client && client.isConnected())`（当 `requireConnected: false` 时，仅允许已初始化的断线客户端透传重连；若 `!caps && !client.isConnected()` 仍按未连接拦截）                                           | `` `Agent "${tab.agentId}" is not connected` ``                          |
| 6    | Agent 声明支持 `session/fork` | `Boolean(client.getAgentCapabilities()?.sessionCapabilities?.fork)`                                                                                                                                                                                                                    | `"This agent does not support fork"`                                     |

> **关键对齐说明**：
>
> - `ChatViewProvider.canForkSession(sessionId = this.activeSessionId)` 使用全部 6 条规则做纯同步求值（`requireConnected: true`）。
> - `ChatViewProvider.forkSession(sessionId)` 在执行前置校验时复用同一个底层检查函数 `getForkPreconditionError()`，并在第 2 步之后保留异步 `await this.sessionManager.findSession(originalSessionId)` 的 `isNewSession(stored)` 兜底检查（与 `src/test/fork_session.test.ts` 现有单测兼容）。为防止 `await findSession` 期间并发触发，入口先执行同步预检并用 `pendingForkPreflights` 占位，且在 `await` 后再次执行校验；同时保留 `forkSession()` 对已初始化客户端断线后按需重连（`requireConnected: false`）的支持，以免影响通过 Command Palette 手动触发后的恢复能力。
> - `pendingPromptStarts` 覆盖 `handleUserMessage()` 中等待 `getSessionClient`、`loadSessionWithAuth` 与 `markSessionUsed` 的异步窗口，防止断线重连发送时出现 `false → true → false` 的短暂闪烁，同时不改变 `generatingSessions` 对 `"stop"` 消息的既有语义。

### 3.2 状态流转图

```mermaid
flowchart LR
  NoSession["无活跃会话 / Welcome 视图\n(canFork = false)"] -->|"createNewSession()"| Creating["新建连接中\n(isLoading=true, newSession=true)\ncanFork = false"]
  Creating -->|"newSession 成功"| EmptyNew["空会话就绪\n(isLoading=false, newSession=true)\ncanFork = false"]
  Creating -->|"连接/创建失败"| FailedTab["失败态\n(tab.error 已设置)\ncanFork = false"]

  EmptyNew -->|"handleUserMessage()\n标记 newSession=false, 加入 generatingSessions"| Generating["生成响应中\n(generatingSessions 含该会话)\ncanFork = false"]

  NoSession -->|"loadHistorySession()"| LoadingHistory["加载历史会话中\n(isLoading=true)\ncanFork = false"]
  LoadingHistory -->|"加载失败"| FailedTab
  LoadingHistory -->|"加载成功 & 支持 fork"| Forkable
  LoadingHistory -->|"加载成功 & 不支持 fork"| NonForkableAgent["不支持 Fork 的会话\n(caps.fork 缺失)\ncanFork = false"]

  Generating -->|"turn 结束 / stop / error\n且支持 fork & 已连接"| Forkable["可分叉就绪态\n(idle, !newSession, connected, caps.fork)\ncanFork = true"]
  Generating -->|"turn 结束 & 不支持 fork"| NonForkableAgent

  Forkable -->|"发送下一条消息\n(pendingPromptStarts → generatingSessions)"| Generating
  Forkable -->|"Agent 进程断开/崩溃"| Disconnected["连接断开/异常\n(!client.isConnected())\ncanFork = false"]
  Disconnected -->|"handleUserMessage()\n自动重连并发送消息\n(pendingPromptStarts 期间保持 false)"| Generating
  Forkable -->|"执行 forkSession()"| Forking["Fork 进行中\n(激活 pending-fork, 源会话入 pendingForks)\ncanFork = false"]
  Forking -->|"Fork 完成\n新 Tab: newSession=true"| EmptyNew
  Forking -->|"切回源 Tab\n(仍在 pendingForks 中)"| BusySource["源会话分叉忙碌态\n(pendingForks 含源会话)\ncanFork = false"]
  BusySource -->|"Fork RPC 结束"| Forkable
```

### 3.3 特殊场景与边界语义说明

1. **刚 Fork 出的子会话（`newSession: true`）**：
   - 在现有设计中（见 `src/acp/session-manager.ts:288` 与 `src/views/chat.ts:1189, 1201`），`forkSession()` 也会将新建的衍生子会话标记为 `newSession: true`，目的是“若用户分叉后未发送任何新消息就关闭该 Tab，不将其保留在历史列表中”。
   - 同时，`forkSession()` 入口（`src/views/chat.ts:1048-1054`）明确拒绝 `isNewSession(tab) === true` 的会话并提示 `"Cannot fork a new session. Please send some messages before forking."`。
   - **设计选择**：遵循“按钮可见 ⇔ 当前可执行”的一致性原则，刚 Fork 出的子会话在发送第一条新消息之前，`canFork` 保持为 `false`（隐藏按钮）；用户在子会话发送一条消息并完成后，`newSession` 变为 `false`，按钮自动显示。
   - _后续演进备忘_：若未来产品希望刚 Fork 出的子会话（视觉上已有继承的聊天记录）能直接被再次分叉，需将 `newSession` 拆分为两个字段（例如 `hasMessages` 控制是否可 fork、`hasUserTurnSinceFork` 控制关闭时是否持久化），并同步修改 `forkSession()` 与 `closeSession()`。
2. **`clearChat` 清空显示后**：
   - `handleClearChat()`（`src/views/chat.ts:2679`）仅向 Webview 发送 `chatCleared` 清理前端显示，既不关闭也不重置后端 ACP 会话，也不将 `tab.newSession` 置回 `true`。因此不会触发隐藏；本设计保持该既有语义不变。
3. **后台标签页状态变化不串扰当前按钮**：
   - 无论触发来自哪个 `sessionId`（例如后台 Tab B 流式输出结束、后台 Tab B 进程崩溃、后台 Tab B 加载完成），`syncForkContext()` **始终只评估 `this.activeSessionId`**。当用户后续通过标签栏或 QuickPick 切回 Tab B 时，再即时切换上下文值。
4. **历史加载失败状态对齐（`loadHistorySession` / `performSessionLoad`）**：
   - 现状中 `createNewSession`（第 979 行）和 `forkSession`（第 1287 行）在 `catch` 块中都会赋值 `tab.error = errorMessage`，而 `loadHistorySession`（第 1543 行）和 `performSessionLoad`（第 1814 行）仅设置 `sessionTab.isLoading = false` 未写入 `sessionTab.error`。
   - 若某历史会话在**已连接的、支持 fork 的**客户端上因会话不存在或不支持 `loadSession` 而加载失败，未标记 `tab.error` 会导致按钮误亮。本设计在两处失败分支补齐 `sessionTab.error = errorMessage` 并在判定条件中检查 `!tab.error`。
5. **1-n 共享模式 vs 1-1 隔离树模式（`AgentPool`）**：
   - 判定函数通过 `this.agentPool.getSessionClientSync(tab.agentId, activeSessionId)` 查找客户端：
     - `shared` 模式返回 `sharedEntries.get(agentId)?.client`；
     - `isolated` 模式通过 `sessionToOwner` 精确返回当前会话树独占的 `ACPClient`。
   - 因此即使同一 Agent 在 `isolated` 模式下同时有多个会话进程（例如一个已断开、一个正常连接），切换 Tab 也能准确反映各自客户端的实时状态。

---

## 4. 详细设计与代码改动

### 4.1 菜单条件定义（`package.json`）

修改 `contributes.menus["view/title"]` 中 `vscode-acp-chat.forkSession` 的 `when` 子句：

```json
{
  "command": "vscode-acp-chat.forkSession",
  "when": "view == vscode-acp-chat.chatView && vscode-acp-chat.canForkSession",
  "group": "navigation@4"
}
```

- `contributes.menus["commandPalette"]` 保持 `"when": "true"`，保证用户仍可通过命令面板检索该命令并在不可用时收到清晰原因提示。

### 4.2 修复 `ACPClient.doConnect` 状态与能力赋值顺序（`src/acp/client.ts`）

当前 `src/acp/client.ts:1035-1043` 顺序如下：

```ts
this.agentCtx = agentCtx;

this.setState("connected");
await this.reloadMcpServers();
this.agentCapabilities = initResponse.agentCapabilities ?? null;
this.authMethods = initResponse.authMethods ?? [];
return initResponse;
```

该顺序会导致注册在 `setOnStateChange` 上的监听器在收到 `"connected"` 时，读到的 `client.getAgentCapabilities()` 仍为 `null`（或者在 `await reloadMcpServers()` 之后才被赋值），且一旦 `reloadMcpServers()` 抛出异常会出现 `"connecting" → "connected" → "error"` 的伪状态跃迁。

调整为：

```ts
this.agentCtx = agentCtx;
// Note: SDK v1 initialize validates outbound requests but passes raw inbound
// responses through without stripping unregistered capabilities like NES (nes.*).
this.agentCapabilities = initResponse.agentCapabilities ?? null;
this.authMethods = initResponse.authMethods ?? [];
await this.reloadMcpServers();

this.setState("connected");
return initResponse;
```

- `reloadMcpServers()` 仅读取工作区配置并更新 `this.mcpServerConfigs`，不依赖 `state === "connected"` 之后的副作用。
- 调整后，任何监听 `client.setOnStateChange` 的模块（含状态栏统计与 `ChatViewProvider.syncForkContext()`）在 `"connected"` 到达瞬间即可认为客户端已 100% 就绪并读取到准确的 `agentCapabilities`。
- 同时注意 `teardownConnection()`（`src/acp/client.ts:1738-1747`）仍只清空 `agentCtx` 与切换 `state = "disconnected"`，因此上层判定**必须同时检查 `client.isConnected()`**。

### 4.3 `ChatViewProvider` 判定、同步与生命周期接入（`src/views/chat.ts`）

#### 4.3.1 常量、状态字段与生命周期清理

```ts
export const CAN_FORK_SESSION_CONTEXT = "vscode-acp-chat.canForkSession";
export type SetContextFn = (
  key: string,
  value: boolean
) => void | Thenable<unknown>;
```

在 `ChatViewProvider` 中新增字段与可选注入参数（`setContextFn` 风格与现有的 `desktopNotifications` 参数保持一致，默认调用 `vscode.commands.executeCommand("setContext", key, value)`，同时透传至 `createForTest` 便于单元测试隔离）：

```ts
private pendingPromptStarts = new Set<string>();
private pendingForkPreflights = new Set<string>();
private lastCanForkContext: boolean | null = null;
private isDisposed = false;
private disposables: vscode.Disposable[] = [];
private viewDisposables: vscode.Disposable[] = [];
```

1. **构造函数资源追踪与初始化**：
   - 将构造函数内创建的全部长生命周期资源纳入 `this.disposables`：`vscode.workspace.registerTextDocumentContentProvider("acp-old-content", this)`、`this.agentPool.onClientCreated(...)`（包装取消订阅函数为 `vscode.Disposable`）、`this.agentPool.onDidChange(() => this.syncForkContext())`、`this.diffManager.onDidChange(...)`，并在 `dispose()` 时一并释放 `this.documentSyncManager.dispose()` 与 `this.diffManager.dispose()`。
   - 构造末尾立即执行一次 `this.syncForkContext()`，将上下文显式初始化为 `false`。
2. **`resolveWebviewView` 可选方法判空与视图重建处理**：
   - 现有测试（如 `src/test/chat.test.ts` 的 `"Zero available agents welcome view"`）会传入仅包含 `webview` 的最小化 `fakeView`（缺少 `onDidChangeVisibility`、`onDidDispose` 和 `visible`）。因此绑定监听时**必须**使用可选链判空并将返回的 `Disposable` 收集进 `this.viewDisposables`：
     ```ts
     this.disposeViewDisposables();

     const msgSub = webviewView.webview.onDidReceiveMessage?.(async (message) => {
       ...
     });
     if (msgSub) this.viewDisposables.push(msgSub);

     const visSub = webviewView.onDidChangeVisibility?.(() => {
       if (webviewView.visible) this.syncForkContext();
     });
     if (visSub) this.viewDisposables.push(visSub);

     const disposeSub = webviewView.onDidDispose?.(() => {
       this.disposeViewDisposables();
       if (this.view === webviewView) {
         this.view = undefined;
       }
     });
     if (disposeSub) this.viewDisposables.push(disposeSub);

     // 若视图被拖拽移动后由 VS Code 重新 resolveWebviewView（openSessions 已存在会话），
     // 首帧直接同步上下文，无需等待 webview 脚本回传 "ready"。
     this.syncForkContext();
     ```
3. **`dispose()` 与销毁后防重入**：
   - `public dispose(): void` 置位 `this.isDisposed = true`，依次调用 `this.disposeViewDisposables()`、释放 `this.disposables`、调用 `this.documentSyncManager.dispose()` 与 `this.diffManager.dispose()`。
   - `syncForkContext()` 开头判断 `if (this.isDisposed) return;`，防止残余异步回调或测试闭包在 Provider 销毁后继续改写全局 `setContext`。

#### 4.3.2 统一前置检查与同步方法

```ts
private getForkPreconditionError(
  sessionId: string | null | undefined,
  options?: { requireConnected?: boolean; skipNewCheck?: boolean }
): string | null {
  if (!sessionId || !this.openSessions.has(sessionId)) {
    return "No session available to fork";
  }

  const tab = this.openSessions.get(sessionId)!;

  if (!options?.skipNewCheck && isNewSession(tab)) {
    return "Cannot fork a new session. Please send some messages before forking.";
  }

  if (tab.error) {
    return "Cannot fork a session that failed to load";
  }

  if (
    this.generatingSessions.has(sessionId) ||
    this.pendingPromptStarts.has(sessionId) ||
    tab.isLoading ||
    this.pendingSessionCreations.has(sessionId) ||
    this.pendingSessionLoads.has(sessionId) ||
    this.pendingForks.has(sessionId) ||
    this.pendingForkPreflights.has(sessionId)
  ) {
    return "Session is busy, please wait until it is idle";
  }

  const client = this.agentPool.getSessionClientSync(tab.agentId, sessionId);
  if (!client || (options?.requireConnected && !client.isConnected())) {
    return `Agent "${tab.agentId}" is not connected`;
  }

  const caps = client.getAgentCapabilities();
  // AgentPool 会在 connect() 完成前预先写入 entry；对于尚未完成 initialize
  // 或首次连接失败（caps === null 且未连接）的客户端，应按未连接报错而非误报不支持 fork。
  if (!caps && !client.isConnected()) {
    return `Agent "${tab.agentId}" is not connected`;
  }
  if (!caps?.sessionCapabilities?.fork) {
    return "This agent does not support fork";
  }

  return null;
}

public canForkSession(sessionId: string | null = this.activeSessionId): boolean {
  return (
    this.getForkPreconditionError(sessionId, { requireConnected: true }) ===
    null
  );
}

private syncForkContext(): void {
  if (this.isDisposed) {
    return;
  }
  const canFork = this.canForkSession();
  if (canFork === this.lastCanForkContext) {
    return;
  }
  this.lastCanForkContext = canFork;
  void Promise.resolve(
    this.setContextFn(CAN_FORK_SESSION_CONTEXT, canFork)
  ).catch((error) => {
    console.warn("[Chat] Failed to update canForkSession context:", error);
  });
}
```

而在 `forkSession(sessionId: string)` 入口，先做同步预检并用 `pendingForkPreflights` 护航 `await findSession` 期间的微任务让出窗口：

```ts
const originalSessionId = sessionId;
const preflightError = this.getForkPreconditionError(originalSessionId, {
  requireConnected: false,
});
if (preflightError) {
  throw new Error(preflightError);
}

const originalTab = this.openSessions.get(originalSessionId)!;
const agentId = originalTab.agentId;

this.pendingForkPreflights.add(originalSessionId);
this.syncForkContext();
let stored: import("../acp/session-manager").StoredSessionRecord | undefined;
try {
  stored = await this.sessionManager.findSession(originalSessionId);
} finally {
  this.pendingForkPreflights.delete(originalSessionId);
}

if (stored && isNewSession(stored)) {
  this.syncForkContext();
  throw new Error(
    "Cannot fork a new session. Please send some messages before forking."
  );
}

const postAwaitError = this.getForkPreconditionError(originalSessionId, {
  requireConnected: false,
});
if (postAwaitError) {
  this.syncForkContext();
  throw new Error(postAwaitError);
}
```

这样既完整保留了 `forkSession()` 对 `stored` 持久化标志的兜底校验和错误文案，又彻底封堵了 `await findSession` 期间并发触发与未初始化断连报错错位的问题。

#### 4.3.3 全量同步触发点与状态切换无抖动顺序

必须在所有会影响 `activeSessionId`、`openSessions`、`newSession`、`isLoading`、`error`、`generatingSessions`、`pending*` 或客户端连接/能力状态的位置调用 `this.syncForkContext()`，并修正以下两处关键顺序：

1. **`handleUserMessage` 防闪烁窗口**：
   在等待完 `pendingSessionCreations` / `pendingSessionLoads` 并校验 `openSessions.has(resolvedSessionId)` 之后、进入 `await this.agentPool.getSessionClient(...)` 之前：
   - 若 `this.generatingSessions.has(resolvedSessionId) || this.pendingPromptStarts.has(resolvedSessionId)` 直接返回（同时防止重连期间重复发送）；
   - 将 `resolvedSessionId` 加入 `this.pendingPromptStarts` 并立即调用 `this.syncForkContext()`；
   - 将后续 `getSessionClient` → `loadSessionWithAuth` → `markSessionUsed` → `generatingSessions.add` → `sendMessage` 包裹在统一的 `try { ... } finally { ... }` 中：进入 `generatingSessions` 后从 `pendingPromptStarts` 移出，并在 `finally` 中同时删除 `pendingPromptStarts` 与 `generatingSessions` 后调用 `this.syncForkContext()`。
   - 这样即使在已加载的历史会话或断线重连场景下，`getSessionClient` 触发 `"connected"` 与 `agentPool.onDidChange` 期间按钮也始终保持隐藏，不会出现 `false → true → false` 的闪现。
2. **`closeSession` / `deleteHistorySession` 关闭 Tab 顺序优化（消除 `isolated` 模式抖动）**：
   当前 `closeSession`（`src/views/chat.ts:1358-1407`）与 `deleteHistorySession`（`src/views/chat.ts:1588-1620`）先调用 `this.agentPool.unregisterSession(agentId, sessionId)`，之后才执行 `this.openSessions.delete(sessionId)` 和 `this.activeSessionId` 切换。在 `isolated` 模式下，`unregisterSession` 会立刻触发 `agentPool.notifyChange()` → `syncForkContext()`，此时 `activeSessionId` 仍指向已注销的 `sessionId`，会先下发一次 `false`，几行后切换到剩余可分叉 Tab 又下发 `true`。
   **修正方式**：在保持 `postMessage`（先 `sessionClosed` 后 `activeSessionChanged`）及 `closeSession` 远端关闭行为完全不变的前提下，先把 `this.openSessions.delete(sessionId)` 与 `this.activeSessionId` / `this.activeAgentId`（若关闭的是当前 Tab，则计算并切向 `next` 或置 `null`）的内存更新提前到 `this.agentPool.unregisterSession(agentId, sessionId)` 之前，再在切换完成处调用 `this.syncForkContext()`。

| 分类           | 位置（`src/views/chat.ts`）                                               | 触发时机与语义                                                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 初始化         | `constructor`                                                             | 初始化 `vscode-acp-chat.canForkSession = false`                                                                                                                                                                                                |
| 视图生命周期   | `resolveWebviewView` 末尾、`ready` 消息处理、以及 `onDidChangeVisibility` | 视图首次解析/拖拽重解析即同步；Webview `ready`（含无 Agent 空状态、恢复已有 Tabs）及面板切回可见时同步                                                                                                                                         |
| 切换 Tab       | `onDidReceiveMessage` → `"switchSession"`                                 | 更新 `activeSessionId` 后立即同步                                                                                                                                                                                                              |
| QuickPick 切换 | `showOpenSessionsQuickPick` → `onDidAccept`                               | 更新 `activeSessionId` 后立即同步                                                                                                                                                                                                              |
| 新建会话       | `createNewSession`                                                        | 1) 激活 `tempSessionTab` 时；2) 替换为 `realSessionTab` 后；3) `catch` 设置 `tab.error` 时；4) `finally` 清理 `pendingSessionCreations` 后                                                                                                     |
| 分叉会话       | `forkSession`                                                             | 1) 加入 `pendingForkPreflights` 时；2) 激活 `tempSessionTab` 并写入 `pendingForks` 时；3) 替换为 `realSessionTab` 后；4) `catch` 设置 `tab.error` 时；5) `finally` 清理 `pendingForks` 后（若用户此时正在查看源 Tab，按钮立刻恢复）            |
| 加载历史       | `loadHistorySession` / `performSessionLoad`                               | 1) 若已打开则激活时；2) 打开新加载中 Tab 时；3) `performSessionLoad` 成功置 `isLoading = false` 后；4) 两者 `catch` 设置 `sessionTab.error`、`isLoading = false` 后；5) `finally` 清理 `pendingSessionLoads` 后                                |
| 发送与停止     | `handleUserMessage`、`onDidReceiveMessage` → `"stop"`                     | 1) `pendingPromptStarts.add` 时（置为 `false`）；2) `handleUserMessage` `finally` 清理 `pendingPromptStarts` / `generatingSessions` 时；3) `"stop"` 删除 `generatingSessions` 并 `await this.agentPool.cancelSession(...)` 发送 `streamEnd` 时 |
| 关闭与删除     | `closeSession`、`deleteHistorySession`                                    | 先更新 `openSessions` 与 `activeSessionId`（切向剩余 Tab 或置 `null`）再调用 `unregisterSession`，随后同步上下文                                                                                                                               |
| 连接与进程池   | `wireClientHandlers` → `client.setOnStateChange`；`agentPool.onDidChange` | 客户端连接/断开/错误变化、进程池增删/销毁时同步                                                                                                                                                                                                |

### 4.4 扩展入口与命令处理复核（`src/extension.ts`）

1. 在 `activate(context)` 中补充对 `chatProvider` 的销毁注册：
   ```ts
   context.subscriptions.push({
     dispose: () => {
       chatProvider?.dispose();
       agentPool?.dispose();
     },
   });
   ```
2. `vscode-acp-chat.forkSession` 命令处理器（`src/extension.ts:358-370`）：
   - 当用户点击右上角 Fork 按钮时，`canForkSession` 必为 `true`，`activeSessionId` 非空且处于就绪态，直接进入 `chatProvider.forkSession(activeSessionId)`。
   - 若用户通过 Command Palette 在无会话时触发，现状为 `if (!activeSessionId) return;`（无报错静默返回），可保持不变或按需改为提示 `"No session available to fork"`（与第 3.1 节及 `forkSession()` 错误文案保持一致）。

---

## 5. 并发、竞态与性能考量

1. **杜绝异步竞态**：
   - `canForkSession()` 完全基于内存中的 `openSessions`、`generatingSessions`、`pendingPromptStarts`、`pending*` 与 `agentPool.getSessionClientSync(...)` 做同步计算，不调用异步的 `sessionManager.findSession()`。即使用户在 50ms 内连续切换多个标签页（`Tab A → Tab B → Tab C`），每次切换都按调用顺序同步产出确定的布尔值并按顺序投递 `setContext`，不会出现异步 I/O 后回填覆盖当前 Tab 状态的问题。
   - `forkSession()` 通过 `pendingForkPreflights` 消除 `await findSession` 微任务期间的并发重入窗口；`handleUserMessage()` 通过 `pendingPromptStarts` 消除连接/恢复阶段的 `false → true → false` 瞬态闪烁；`closeSession()` / `deleteHistorySession()` 通过先切状态再 `unregisterSession` 消除 `isolated` 模式下的 `true → false → true` 瞬态抖动。
   - `handleUserMessage()` 在写入 `pendingPromptStarts` **之前**就用 `generationTokens` 认领 turn：`stop` / `closeSession` 会提前清空 `generatingSessions`，用户随后立即发送的新 turn 可能仍停在 `getSessionClient` 的 dispatch 窗口，被中断的旧 turn 在 `finally` 中比对 token 后不再清理新 turn 的 `pendingPromptStarts` 与 `generating` 标记（否则按钮会在新 turn 生成期间误亮）。
2. **抑制高频 IPC**：
   流式输出阶段 `streamChunk`、`thoughtChunk`、`toolCallStart` 等高频事件**不改变**上述 6 项条件，因此不触发 `syncForkContext()`；即使在 `agentPool.onDidChange` 等可能连续触发的场景下，`lastCanForkContext` 去重也会拦截所有值未翻转的 `setContext` 调用。
3. **测试隔离安全性**：
   通过可选 `setContextFn` 回调注入，单元测试可直接记录每一次上下文切换序列而不必冒险覆盖只读/不可配置的 `vscode.commands.executeCommand`；默认实现走真实的 `vscode.commands.executeCommand("setContext", ...)`，并经 `try { Promise.resolve(...).catch(...) } catch { ... }`（同时兜住同步抛错）与 `isDisposed` 守卫兜底。

---

## 6. 测试与验证计划

### 6.1 新增 / 补充测试用例

1. **`src/test/fork_session.test.ts`**（新增 `Dynamic Fork Button Context` 测试套，通过 `ChatViewProvider.createForTest(..., onSetContext)` 注入记录上下文变化序列，并另设用例验证默认路径调用真实 `vscode.commands.executeCommand("setContext", ...)` 不报错）：
   - **初始化与无会话态**：`ChatViewProvider` 创建后默认设置 `vscode-acp-chat.canForkSession = false`；Welcome 空视图无会话时为 `false`。
   - **空会话生命周期**：`createNewSession` 加载中与创建完成后（`newSession: true`）均保持 `false`；首次 `handleUserMessage` 生成中保持 `false`；生成结束后（Agent 支持 `fork`）翻转为 `true`；对不支持 `sessionCapabilities.fork` 的 Agent 保持 `false`。
   - **忙碌、重连防闪烁与停止**：
     - 已可分叉的会话再次进入 `handleUserMessage` 时立即变为 `false`，完成后恢复 `true`；通过 Webview `"stop"` 消息中断并完成 `cancelSession` 后恢复 `true`；
     - 断线重连或懒加载恢复期间（`getSessionClient` 已连上且进入 `loadSessionWithAuth`，尚未进入 `generatingSessions`）通过 `pendingPromptStarts` 保持 `false`，验证记录序列中不出现 `false → true → false` 闪烁。
   - **Tab 切换与后台会话隔离**：在“支持 fork 的非空 Tab A”、“空 Tab B”、“不支持 fork 的 Tab C”之间通过 `switchSession` / `showOpenSessionsQuickPick` 切换时上下文精确跟随；后台 Tab 生成结束不覆盖当前激活 Tab 的上下文。
   - **`isolated` 进程模式多 Tab 隔离与切换**：同一 `agentId`（`processMode: "isolated"`）下存在两个已发送过消息的 Tab（Tab 1 所属客户端已断开、Tab 2 所属客户端已连接且支持 fork），在两者间切换时上下文精确为 `false` / `true`；关闭 Tab 2 切回可分叉 Tab 时不出现 `true → false → true` 抖动。
   - **历史会话加载**：`loadHistorySession` 加载期间为 `false`，加载成功后按 Agent 能力变为 `true`/`false`；`loadSession` 失败时写入 `tab.error` 并保持 `false`。
   - **Fork 过程、并发保护与衍生 Tab**：执行 `forkSession` 期间临时 Tab 为 `false`；若切回源 Tab，因其在 `pendingForks` 中仍为 `false`，Fork RPC 结束后源 Tab 恢复 `true`；`await findSession` 期间并发二次触发 `forkSession()` 直接被拒绝；刚 Fork 出的子 Tab（`newSession: true`）为 `false`，发送新消息并完成后变为 `true`。
   - **未初始化客户端错误归因**：`AgentPool` 中存在尚未完成 `initialize`（`caps === null && !client.isConnected()`）的客户端时，调用 `forkSession()` 抛出 `Agent "..." is not connected` 而非 `"This agent does not support fork"`。
   - **关闭与删除会话**：`closeSession` / `deleteHistorySession` 关闭当前可分叉 Tab 后，自动切换至下一个 Tab 并同步其状态；关闭最后一个 Tab 置 `null` 时转为 `false`。
   - **连接断开 / 崩溃、销毁守卫与去重**：改造 `createForkClient` 支持可变的 `isConnected` 与可派发的 `setOnStateChange` 监听器，验证 `client` 触发 `disconnected` / `error`（即使保留旧 `agentCapabilities`）立即转为 `false`；连续无变化状态切换不重复触发回调；`provider.dispose()` 后不再触发 `setContextFn`。
   - **`resolveWebviewView` 最小化 Mock 回归**：传入仅包含 `webview`、缺少 `onDidChangeVisibility` / `onDidDispose` 的 `fakeView`（以及无 `ready` 触发的视图重解析路径），确认不抛 `TypeError` 且首帧即同步上下文。
2. **`src/test/client.test.ts`**：
   - 验证 `ACPClient.connect()` 触发 `setOnStateChange("connected")` 回调的同步瞬间，`client.getAgentCapabilities()` 已完成赋值（不再为 `null`），且 `reloadMcpServers()` 异常不会导致先发 `"connected"` 再发 `"error"`。
3. **`package.json` 静态契约检查**（可在 `fork_session.test.ts` 中读取并断言）：
   - 确认 `contributes.menus["view/title"]` 中 `vscode-acp-chat.forkSession` 的 `when` 为 `"view == vscode-acp-chat.chatView && vscode-acp-chat.canForkSession"`。

### 6.2 本地与 CI 全量验证命令

严格按照 `AGENTS.md` 中的验证顺序执行：

```bash
npm run lint
npm run check-types
npm run check-types:webview
npm test
npx @vscode/vsce package --out vscode-acp-chat.vsix
```

### 6.3 手工验收清单

> 上下文取值已由 `src/test/fork_session.test.ts` 的 `Dynamic Fork Button Context` 套件自动化覆盖（含空态、新建、生成/停止、多 Tab 切换、`isolated` 隔离、历史加载成功/失败、Fork 全程）。下列各项仍需在真实 VS Code 界面中复核图标渲染与真实 Agent 行为后勾选。

- [ ] 无可用 Agent 停留在 Welcome 页：右上角不显示 Fork 图标。
- [ ] 点击 `+` 新建会话后（未发送消息前）：右上角不显示 Fork 图标。
- [ ] 使用支持 `session/fork` 的 Agent（如 OpenCode）发送首条消息并等待回复完成后：右上角自动出现 Fork 图标。
- [ ] 使用不支持 `session/fork` 的 Agent 发送消息并完成回复后：右上角始终不显示 Fork 图标。
- [ ] 在多个 Tab 间来回切换时，右上角 Fork 图标随当前 Tab 的状态即时显示/隐藏，无明显延迟或闪烁。
- [ ] 在回复生成流式输出期间 Fork 图标隐藏，生成结束或点击 Stop 后恢复。
- [ ] 加载历史会话过程中隐藏，加载完成且 Agent 支持 Fork 时显示，加载失败时保持隐藏。

---

## 7. 实施步骤与边界约束

### 7.1 任务拆解（按依赖顺序）

1. **Task 1：修复 `ACPClient` 连接能力与配置初始化时序**（`src/acp/client.ts` + `src/test/client.test.ts`）
   - 将 `agentCapabilities` / `authMethods` 与 `await reloadMcpServers()` 全部移至 `setState("connected")` 之前，补充单测验证。
2. **Task 2：实现 `ChatViewProvider` 判定与全生命周期同步**（`src/views/chat.ts` + `src/extension.ts`）
   - 提取 `getForkPreconditionError()`、`canForkSession()`、`syncForkContext()` 与可选 `setContextFn` 注入；
   - 引入 `pendingPromptStarts`（消除重连发送闪烁）与 `pendingForkPreflights`（消除 `await findSession` 并发竞争）；
   - 补齐 `loadHistorySession` / `performSessionLoad` 的 `tab.error` 赋值，调整 `closeSession` / `deleteHistorySession` 的状态更新与 `unregisterSession` 顺序；
   - 在 `resolveWebviewView` 对 `WebviewView` 可选方法判空并完善 `onDidDispose`、末尾直接同步、`dispose()` 全量释放与 `isDisposed` 防重入，并在 `extension.ts` 注册释放。
3. **Task 3：绑定 `package.json` 菜单条件**（`package.json`）
   - 更新 `view/title` 中 `vscode-acp-chat.forkSession` 的 `when` 表达式。
4. **Task 4：补充测试并运行完整门禁**（`src/test/fork_session.test.ts`、`src/test/client.test.ts`）
   - 覆盖全状态矩阵（含 `isolated` 隔离、最小化 `fakeView`、未初始化客户端报错、重连无闪烁与并发防重入）并运行 `lint` / `check-types` / `check-types:webview` / `npm test` / `vsce package`。

### 7.2 实施边界

- **Always**：所有修改保持 `forkSession()` 与 `canForkSession()` 规则同源；所有类型检查、ESLint、Mocha 全套测试均需通过。
- **Ask First**：若希望改变“刚 Fork 出的子会话未发新消息前是否允许继续二次 Fork”或“同时隐藏 Command Palette 条目”的行为，需在实施前确认。
- **Never**：不要在 `canForkSession()` 中引入异步磁盘/Memento 查询；不要修改 Webview 协议消息以曲线绕过 `setContext`。
