# DESIGN — 支持 1-1 与 1-n Agent 进程实例模式并存

- **状态**：定稿 (Final / Approved for Implementation)
- **日期**：2026-11-11
- **范围**：
  - Agent 配置定义与继承合并 (`src/acp/agents.ts`, `package.json`, `README.md`)
  - 进程池架构重构 (`src/acp/agent-pool.ts`)
  - 状态栏集成与聚合口径 (`src/extension.ts`)
  - ChatView 会话生命周期、路由与早退保护 (`src/views/chat.ts`)
  - 文档同步与 MCP 扇出重载 (`src/acp/document-sync.ts`, `src/extension.ts`)
  - 单元与集成测试 (`src/test/agent_pool.test.ts`, `src/test/chat.test.ts` 等)
- **核心目标**：在保持现有 **1 个 Agent 进程实例对应多个会话（1-n 共享实例）** 的默认高效运行机制下，支持 **会话树独占独立 Agent 进程实例（1-1/树隔离）** 的运行模式。彻底消除个别 Agent 因内部全局状态/文件锁在多会话并发下引发的冲突与崩溃，同时严防进程泄露、状态串扰、幽灵进程、跨 Agent 撞号与误杀活跃 Tab。

---

## 1. 核心架构与设计决策

### 1.1 隔离模型定调：会话树级别独占（Session Tree Isolation）

在 ACP 协议中，`session/fork` 会话分叉依赖父会话上下文。新进程无法凭空凭 `fork` RPC 获取父会话内部未落盘的内存状态。因此：

- **定义**：所谓 1-1 进程模式，精准定义为**每个独立的根会话及其派生出的 Fork 会话树独占一个专属 Agent 进程实例**。
- **Fork 语义**：`forkSession` 运行在父会话所属的同个 Agent 实例上。
- **生命周期约束**：该专属进程的 `activeSessions` 可以包含多个会话（根会话 + 其 Fork 会话）。只有当该进程所承载的**所有活跃会话计数全部归零（`activeSessions.size === 0`）**时，进程才执行回收。

### 1.2 配置层与字段规范 (`src/acp/agents.ts` & `package.json`)

#### 1.2.1 字段拍板与校验

拍板采用 **枚举方案 B**，命名为 `processMode`：

```ts
export type AgentProcessMode = "shared" | "isolated";
```

提供防御性的规范化函数，严格限定只有明确声明为 `"isolated"` 时才生效，其余一律回退到默认的 `"shared"`：

```ts
export function normalizeProcessMode(mode?: unknown): AgentProcessMode {
  return mode === "isolated" ? "isolated" : "shared";
}
```

#### 1.2.2 配置继承与合并（解决 customAgents 丢失 processMode 陷阱）

修改 `src/acp/agents.ts` 中的 `getMergedAgents()`：

```ts
const merged: AgentConfig[] = AGENTS.map((builtin) => {
  const custom = customAgents.find((c) => c.id === builtin.id);
  if (!custom) return builtin;
  return {
    ...builtin,
    ...custom,
    processMode: normalizeProcessMode(
      custom.processMode ?? builtin.processMode
    ),
  };
});
```

> **显式合并说明**：从原先的 `custom ?? builtin` 改为 `{ ...builtin, ...custom }` 浅合并后，除了继承 `processMode` 外，用户自定义时若未指定 `description`、`homepage`、`npmPackage`，也会默认沿用内置 Agent 的元信息。这符合预期，不是破坏性回归。

#### 1.2.3 Entry 模式固化（热切换语义）

用户在 VS Code 设置中修改 `processMode` 时，**语义为仅影响后续新建的会话**。
在创建 `AgentEntry` 时固化其 `mode: AgentProcessMode`，后续该 Entry 的一切生命周期和路由均依据创建时固化的 `entry.mode` 执行，绝不动态重判，杜绝状态错位。

---

## 2. AgentPool 详细架构改造 (`src/acp/agent-pool.ts`)

### 2.1 双表嵌套存储与无歧义路由模型（彻底杜绝跨 Agent 撞号）

针对 ACP 的 `sessionId` 跨 Agent 不保证唯一的特征（常见 agent 返回 `"1"`, `"main"`），拒绝一维全局表，采用**按 `agentId` 隔离的嵌套表结构**；共享连接与隔离连接拆分，消除冗余键：

```ts
interface AgentEntry {
  client: ACPClient;
  mode: AgentProcessMode;
  agentId: string;
  ownerKey: string;                 // shared: agentId; isolated: 根 sessionId (或首个绑定 id)
  activeSessions: Set<string>;      // 该实例承载的活跃 sessionId 集合
  idleTimer: NodeJS.Timeout | null;  // 仅 shared 模式使用 5 分钟超时；isolated 归零延时释放
  drainingTimer: NodeJS.Immediate | null; // isolated 归零延迟回收句柄
  isDisposed: boolean;              // 标记是否已销毁，防止复活无监听器的 client
  isTombstoned?: boolean;           // 标记是否因超时被废弃，connect 完成后必须立即销毁
  config: AgentConfig;
}

export class AgentPool {
  // 1-n: agentId -> AgentEntry
  private readonly sharedEntries = new Map<string, AgentEntry>();

  // 1-1 (Tree): agentId -> Map<ownerSessionId, AgentEntry>
  private readonly isolatedEntries = new Map<string, Map<string, AgentEntry>>();

  // 反向索引：agentId -> Map<sessionId, ownerSessionId>
  // 注意：shared 模式不写入 sessionToOwner（索引专用于隔离树寻址）
  private readonly sessionToOwner = new Map<string, Map<string, string>>();

  // 并发连接防抖：
  // 共享模式：agentId -> Promise<ACPClient>
  private readonly sharedPendingConnects = new Map<string, Promise<ACPClient>>();
  // 隔离模式：agentId -> Map<sessionId, Promise<ACPClient>>
  private readonly isolatedPendingConnects = new Map<string, Map<string, Promise<ACPClient>>>();

  // 墓碑标记：agentId -> Set<sessionId>，记录因超时放弃的连接，settle 时彻底清理
  private readonly tombstoneConnects = new Map<string, Set<string>>();
  ...
}
```

### 2.2 严格强类型的 Client 接口契约

将获取 Client 的方法拆分为清晰、编译期强制的独立 API：

```ts
export interface ClientConnectResult {
  client: ACPClient;
  /** 是否为全新拉起（或重连重建）的进程。全新拉起或 tryReconnect 成功均返回 true；仅完全未重启复用既有连接时返回 false */
  isFreshProcess: boolean;
}

export class AgentPool {
  /**
   * 为特定会话获取或创建 client（必填 sessionId）。
   * 路由规则：
   * 1. sessionToOwner[agentId].get(sessionId) 命中且 entry 未 disposed -> 返回该 entry.client (isFreshProcess: false)
   * 2. 未命中且 agent 为 isolated -> 以该 sessionId 为 ownerKey 新建 entry (isFreshProcess: true)
   * 3. 未命中且 agent 为 shared -> 路由到 sharedEntries.get(agentId)（若无则新建连接），忽略 sessionId (全新新建或 tryReconnect 成功为 true，仅复用已有连接为 false)
   */
  async getSessionClient(
    agentId: string,
    cwd: string,
    sessionId: string
  ): Promise<ClientConnectResult>;

  /**
   * 仅用于 shared 模式的同步创建/获取（不 connect），如果 agent 为 isolated 则抛出明确错误。
   * 专供 ChatViewProvider.createForTest 等测试或种子初始化使用。
   */
  getOrCreateSharedClient(agentId: string): ACPClient;

  /**
   * 按会话查询已存在的 client。必填 sessionId。
   * 路由规则：
   * 1. sessionToOwner[agentId].get(sessionId) 命中且 entry 未 disposed -> 返回该 entry.client
   * 2. 未命中且 agent 为 shared -> 返回 sharedEntries.get(agentId)?.client（忽略 sessionId，保证默认共享模式 100% 兼容）
   * 3. 未命中且 agent 为 isolated -> 清理可能的陈旧映射，返回 undefined 并记录 debugLogger 警告
   */
  getSessionClientSync(
    agentId: string,
    sessionId: string
  ): ACPClient | undefined;

  /**
   * 将临时会话标识 (tempSessionId) 强制原子迁移到真实会话标识 (realSessionId)。
   */
  rebindSession(
    agentId: string,
    fromSessionId: string,
    toSessionId: string
  ): void;

  /**
   * 登记活跃会话。如果是 fork，可传入 parentSessionId 以归属到同个 isolated 进程。
   */
  registerSession(
    agentId: string,
    sessionId: string,
    parentSessionId?: string
  ): void;

  /**
   * 会话解除登记。即时删除 sessionToOwner 中的映射；当所属实例的 activeSessions 归零时，安排 setImmediate 延迟回收。
   */
  unregisterSession(agentId: string, sessionId: string): void;

  /**
   * 用于创建失败、超时或早退时的释放。
   * - isolated：从 sessionToOwner 移除 sessionId 与 activeSessions；若实例归零则立即清理。
   * - shared：等价于 unregisterSession 后若 activeSessions 归零则立即销毁（无需等待 5 分钟空闲）。
   */
  releaseSession(agentId: string, sessionId: string): void;

  /**
   * 反查某个 client 实例当前承载的所有 activeSessions。
   * 用于 client.setOnStateChange 时精准发送断连通知，不向整个 agent 扩散。
   */
  getSessionsForClient(client: ACPClient): string[];

  /**
   * 取消会话，按 sessionToOwner 路由到确切实例；未命中时回退 sharedEntries。
   */
  async cancelSession(agentId: string, sessionId: string): Promise<void>;

  /**
   * 关闭会话，按 sessionToOwner 路由到确切实例；未命中时回退 sharedEntries。
   */
  async closeSession(agentId: string, sessionId: string): Promise<void>;

  /**
   * 刷新所有 pending 的释放任务（遍历所有 drainingTimer，clearImmediate 后同步执行 finalizeDisposal 并置空，专用于测试）。
   */
  flushPendingReleases(): void;
}
```

### 2.3 状态与生命周期处理细节

#### 2.3.1 `rebindSession` 的严格原子保证（P0-1）

在 `createNewSession` 中，一旦拿到真实 `sessionId`，**必须在任何 `registerSession`、`restoreSessionPreferences` 之前**执行：

```ts
this.agentPool.rebindSession(agentId, tempSessionId, realSessionId);
```

- 更新 `sessionToOwner.get(agentId)`：将键 `tempSessionId` 替换为 `realSessionId`；
- 更新对应 `entry.activeSessions`：移除 `tempSessionId`，添加 `realSessionId`；
- 若原 `entry.ownerKey === tempSessionId`，原子更新 `ownerKey` 为 `realSessionId`，并在 `isolatedEntries.get(agentId)` 中完成迁键。

#### 2.3.2 连接超时、Settle 全路径墓碑与重入并发保护（P0-2 / P1-2 / P1-3）

`withTimeout` 超时后，底层的 `client.connect()` 仍在进行。

1. 在 `releaseSession(agentId, sessionId)` 时：
   - 检查 `isolatedPendingConnects.get(agentId)?.has(sessionId)`；
   - 若命中，向 `tombstoneConnects.get(agentId)` 登记该 `sessionId` 墓碑，并将对应正在连接的 entry 打上 `isTombstoned = true`。
2. **重试并发防御**：
   - 墓碑存在期间，若对同一 `sessionId` 再次发起 `getSessionClient`，**视作 miss，绝不 join 现有的旧 promise**。等待旧 promise settle 完成销毁后，再重新发起连接。
3. 在异步连接的 `finally` 阶段（无论 resolve 还是 reject）：
   - 从 `isolatedPendingConnects` 中删除该 `sessionId`；
   - 检查 `tombstoneConnects` 是否有该 key：若有，从墓碑中删除，**若连接已 resolve 则立即执行 `client.dispose()` 杀掉僵尸进程**，绝不放入池中供其他调用方复用。

#### 2.3.3 即时索引清理、`setImmediate` 延迟回收与 Draining 取消重入（P0-9 / P1-1 / P1-7）

1. **即时移除会话映射**：
   在 `unregisterSession(agentId, sessionId)` 和 `releaseSession(agentId, sessionId)` 中，移除 `entry.activeSessions` 的同时，**立即执行 `this.sessionToOwner.get(agentId)?.delete(sessionId)`**，保证已注销的会话绝不在反向索引中留存死映射。
2. 在 isolated 模式下，当 `entry.activeSessions.delete(sessionId)` 导致集合归零时：
   - 排队延迟清理：`entry.drainingTimer = setImmediate(() => this.finalizeDisposal(entry))`；
   - **重入保护**：在 draining 挂起期间，若收到新的 `registerSession`（例如 fork 竞态或重绑），立即 `clearImmediate(entry.drainingTimer)`，重置 `drainingTimer = null`，取消销毁；
3. **`finalizeDisposal(entry)` 完整执行体**：
   ```ts
   private finalizeDisposal(entry: AgentEntry): void {
     if (entry.isDisposed) return;
     entry.isDisposed = true;
     if (entry.drainingTimer) {
       clearImmediate(entry.drainingTimer);
       entry.drainingTimer = null;
     }
     // 1. 清理反向索引残留（兜底清除剩余活跃会话与 ownerKey）
     const agentOwners = this.sessionToOwner.get(entry.agentId);
     if (agentOwners) {
       for (const sid of entry.activeSessions) {
         agentOwners.delete(sid);
       }
       agentOwners.delete(entry.ownerKey);
     }
     entry.activeSessions.clear();
     // 2. 先从表中摘除
     this.isolatedEntries.get(entry.agentId)?.delete(entry.ownerKey);
     // 3. 安全销毁子进程
     entry.client.dispose();
     this.notifyChange();
   }
   ```
4. **陈旧映射防御**：`getSessionClientSync` 与 `getSessionClient` 若通过反向索引查到已被 `isDisposed` 的 entry，自动清理该陈旧映射并视作 miss。

#### 2.3.4 全局聚合接口重写（P0-8 / P2）

- **`getAgentSummaries(): AgentSummary[]`**：
  - 遍历所有 `sharedEntries` 与 `isolatedEntries`；
  - 按 `agentId` 聚合为单一 `AgentSummary`（`connected` 为是否有任一实例已连接，`activeSessions` 为所有实例会话总和）。
- **`getConnectedAgentIds(): string[]`**：
  - 返回所有存在已连接实例的去重 `agentId` 列表。
- **`disposeAgent(agentId: string): void`**：
  - 销毁该 `agentId` 下的 shared 实例以及所有 isolated 实例。
- **`dispose(): void`**：
  - 标记 `isDisposed = true`，销毁全量 shared/isolated 实例，清空所有墓碑、计时器以及 `sharedPendingConnects` 和 `isolatedPendingConnects`，杜绝引用泄漏。
- **`getActiveAgentCount(): number`**：
  - 返回池内正在运行的子进程实例物理总数（`sharedEntries.size + sum(isolatedEntries.get(agentId).size)`）。在测试中以此断言物理进程数。

---

## 3. ChatViewProvider 改造细节 (`src/views/chat.ts`)

### 3.1 会话创建中的三重守卫与 `boundSessionId`（P0-1 / P0-2 / P1 竞态修复）

在 `createNewSession` 异步闭包中引入 `boundSessionId` 追踪，并在 rebind 后增加第三道存活守卫，彻底消灭改名竞态期间的幽灵孤立进程；catch 中严格采用双键判定：

```ts
const createPromise = (async (): Promise<SessionTab> => {
  const cwd = getWorkspaceRoot();
  let boundSessionId = tempSessionId;
  let client: ACPClient | undefined;
  try {
    const connectRes = await withTimeout(
      this.agentPool.getSessionClient(agentId, cwd, tempSessionId),
      60000,
      `Agent "${agentId}" connection timed out after 60s`
    );
    client = connectRes.client;

    // 早退路径 1：连接期间 tab 已被用户关闭
    if (!this.openSessions.has(tempSessionId)) {
      this.agentPool.releaseSession(agentId, tempSessionId);
      return tempSessionTab;
    }

    const response = await this.newSessionWithAuth(client, agentId, cwd, tempSessionId);
    const sessionId = response.sessionId;

    // 早退路径 2：鉴权/初始化期间 tab 已被用户关闭
    if (!this.openSessions.has(tempSessionId)) {
      const caps = client.getAgentCapabilities();
      if (caps?.sessionCapabilities?.close) {
        try { await client.closeSession({ sessionId }); } catch {}
      }
      this.agentPool.releaseSession(agentId, tempSessionId);
      return tempSessionTab;
    }

    // 关键：强制原子重绑并迁移 boundSessionId
    this.agentPool.rebindSession(agentId, tempSessionId, sessionId);
    boundSessionId = sessionId;
    this.agentPool.registerSession(agentId, sessionId);

    // 早退路径 3（新增）：rebind 与后续 recordSession/findSession 异步期间 tab 仍可能被关闭，
    // 此时 openSessions 的键依然是 tempSessionId，必须再次核验其存活状态
    if (!this.openSessions.has(tempSessionId)) {
      const caps = client.getAgentCapabilities();
      if (caps?.sessionCapabilities?.close) {
        try { await client.closeSession({ sessionId }); } catch {}
      }
      this.agentPool.unregisterSession(agentId, sessionId);
      return tempSessionTab;
    }

    ...
  } catch (error) {
    // 关键守卫：只有当 tempSessionId 与 boundSessionId 两个键都已从 openSessions 中消失时，
    // 才判定为用户在初始化期间主动关闭了 Tab，并执行 releaseSession 退出。
    // 若任一键仍存在（如在 rebind 之后、改名前后报错），说明用户仍停留在错误页，必须保留进程，
    // 正常走下游的 sessionLoadFailed 上报，由用户后续关闭 Tab 时触发正常回收。
    const tabGone =
      !this.openSessions.has(tempSessionId) &&
      !this.openSessions.has(boundSessionId);
    if (tabGone) {
      this.agentPool.releaseSession(agentId, boundSessionId);
      return tempSessionTab;
    }
    // 正常继续向下执行 sessionLoadFailed 上报与错误呈现
    ...
  }
})();
```

> **Fork 流程同理守卫**：在 `forkSession` 执行 `registerSession(agentId, newSessionId, originalSessionId)` 之后，若 `!this.openSessions.has(tempSessionId)`，同样执行 `this.agentPool.unregisterSession(agentId, newSessionId)` 释放，防止改名前关闭产生孤立进程。

### 3.2 `handleUserMessage` 时序重排与崩溃恢复（P0-3 / P1-3 / P1-6）

在 `handleUserMessage` 中复用现有的安全封装 `loadSessionWithAuth`：

```ts
// 1. 优先等待创建或恢复完成，获取确定的 resolvedSessionId
if (this.pendingSessionCreations.has(sessionId)) {
  try {
    const active = await this.pendingSessionCreations.get(sessionId);
    sessionId = active?.sessionId || sessionId;
  } catch {
    return;
  }
}
if (this.pendingSessionLoads.has(sessionId)) {
  try {
    await this.pendingSessionLoads.get(sessionId);
  } catch {
    return;
  }
}
const resolvedSessionId = sessionId;
if (!this.openSessions.has(resolvedSessionId)) return;

// 2. 携带 resolvedSessionId 获取确切实例
const cwd = getWorkspaceRoot();
const { client, isFreshProcess } = await this.agentPool.getSessionClient(
  agentId,
  cwd,
  resolvedSessionId
);

// 3. 若为 true 且 Agent 支持 loadSession 则尝试恢复（失败仅告警，避免阻断后续流程）
if (isFreshProcess) {
  const caps = client.getAgentCapabilities();
  if (caps?.loadSession) {
    try {
      // 严格按照现有签名的对象传参，确保超时、鉴权重试和 additionalDirectories 完整生效
      await this.loadSessionWithAuth(client, agentId, {
        sessionId: resolvedSessionId,
        cwd,
        additionalDirectories: getAdditionalDirectories(),
      });
      // 恢复成功后补发最新的模式、模型与用量，刷新 UI
      this.sendSessionMetadata(agentId, resolvedSessionId);
      this.sendContextUsage(agentId, resolvedSessionId);
    } catch (loadErr) {
      console.warn(
        `[Chat] Failed to restore session ${resolvedSessionId} on fresh process:`,
        loadErr
      );
    }
  }
}
```

### 3.3 Fork 会话树归属（P0-4）

在 `forkSession` 中：

```ts
// 1. 获取父会话所在的确切 client 校验能力与发起 fork RPC
const client = this.agentPool.getSessionClientSync(agentId, originalSessionId);
if (!client) throw new Error(`Session "${originalSessionId}" is not connected`);
...
const response = await client.forkSession({ sessionId: originalSessionId, cwd });
const newSessionId = response.sessionId;

// 2. 注册新会话，传入 parentSessionId，将 fork 会话挂在同一 entry 下
this.agentPool.registerSession(agentId, newSessionId, originalSessionId);
```

### 3.4 闭包钉住 Client 实例与断连精准路由（P0-5 / P0-6）

在 `wireClientHandlers` 中：

```ts
private wireClientHandlers(client: ACPClient, agentId: string): void {
  client.setOnStateChange((state) => {
    this.postMessage({ type: "connectionState", state, agentId });
    if (state === "disconnected" || state === "error") {
      // 借助池级查询反查本实例承载的 sessions，严禁向整个 agent 扩散
      const sessions = this.agentPool.getSessionsForClient(client);
      for (const sid of sessions) {
        if (this.openSessions.has(sid)) {
          this.postMessage({
            type: "streamEnd",
            stopReason: "error",
            agentId,
            sessionId: sid,
          });
        }
      }
    }
  });

  // 固化 client 闭包传递，杜绝通知回调时二次反查
  client.setOnSessionUpdate((notification) => {
    this.sessionUpdateNotifier.push({ agentId, client, notification });
  });

  client.setOnStderr((text) => {
    this.handleStderr(agentId, client, text);
  });
}
```

---

## 4. 全量调用点改造对照清单（P1-4 / P1-5）

将原先所有模糊的 `getExistingClient(agentId)` 彻底废止，通过强类型重构为必填参数方法：

| 调用位置（函数锚点）             | 原代码模式                   | 新代码重构方式                                     | 说明                                                       |
| -------------------------------- | ---------------------------- | -------------------------------------------------- | ---------------------------------------------------------- |
| `forkSession`                    | `getExistingClient(agentId)` | `getSessionClientSync(agentId, originalSessionId)` | 必传父 session，校验 fork 能力（支持 shared 回退）         |
| `closeSession`                   | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传待关闭 session，发送 close RPC                         |
| `deleteHistorySession`           | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传目标 session（未连接时返回 undefined，属 best-effort） |
| `handleSessionUpdate`            | `getExistingClient(agentId)` | 改用通知队列项携带的 `queueItem.client`            | 彻底杜绝反查与跨实例串写元数据                             |
| `sendSessionMetadata`            | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，读对应模式/模型元数据                    |
| `sendContextUsage`               | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，读取 Token 用量                          |
| `restoreSessionPreferences`      | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，恢复偏好设置                             |
| `ensureValidSessionModel`        | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，校验模型合法性                           |
| `getThoughtLevelConfigOptionIds` | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，读取思维链选项                           |
| `restorePerModelConfigOptions`   | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，恢复模型参数                             |
| `handleModeChange`               | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，设置模式                                 |
| `handleModelChange`              | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，设置模型                                 |
| `handleConfigOptionChange`       | `getExistingClient(agentId)` | `getSessionClientSync(agentId, sessionId)`         | 必传当前 session，设置配置选项                             |
| `handleStderr`                   | `getExistingClient(agentId)` | 改用直接入参 `handleStderr(agentId, client, text)` | 关联当前输出的准确 Client                                  |
| `loadHistorySession`             | `getClient(agentId, cwd)`    | `getSessionClient(agentId, cwd, sessionId)`        | 历史会话加载必须绑定独立 sessionId                         |
| `createForTest` (chat.ts:281)    | `getDefaultClient(agentId)`  | `getOrCreateSharedClient(agentId)`                 | 明确契约：同步创建共享实例，供单实例测试使用               |

---

## 5. 广播扇出与边缘行为规范

### 5.1 广播扇出范围（P1-10 / P2）

`agentPool.getActiveClients()` 返回所有 shared 实例及 isolated 活跃实例的并集：

1. **NES 文档同步 (`document-sync.ts`)**：向所有打开会话的活跃实例发送文档打开、编辑、聚焦通知。
   > _注_：`syncKind` 目前为全局状态；跨 Agent 场景下异构 Agent 会以最新连接的 client 能力为准，这与当前既有逻辑保持一致，后续可在 NES 模块单独演进按 client 计算能力。
2. **MCP 配置热重载 (`extension.ts:100`)**：当 MCP 配置文件或设置改动时，遍历向所有活跃的 isolated 与 shared 进程触发 `reloadMcpServers()`。这是预期行为，确保所有独立会话即时获得新工具。

---

## 6. 测试规范与回归验证清单

### 6.1 单元测试改进 (`src/test/agent_pool.test.ts`)

1. **Mock 工厂改造**：`clientFactory` 使用 `(config, ownerKey)` 作为映射标识，杜绝同 agentId 多实例在 mock 中覆盖。
2. **双表与防撞号验证**：
   - 验证两个不同 Agent（如 `agent-a` 与 `agent-b`）生成相同 `sessionId: "1"` 时，各自路由到完全独立的 Client。
3. **rebindSession 验证**：
   - 验证 `temp-id` 变迁为 `real-id` 后，旧 key 无效，新 key 准确查询，且 `releaseSession` 能正确清理。
4. **延迟回收与 flushPendingReleases**：
   - 在测试中使用 `pool.flushPendingReleases()` 断言归零后子进程被 dispose。
5. **墓碑防泄漏验证**：
   - 模拟连接超时后 `releaseSession`，待 connect 完成后断言该 client 立即被 dispose。

### 6.2 集成测试验证 (`src/test/chat.test.ts`)

- **测试工厂注意**：`createForTest` 默认用于共享模式测试；测试 isolated 场景的测试用例需配置按不同 key 产生独立实例的 `clientFactory`，确保断言真实有效。
- 验证多 isolated 实例并发处理 `sessionUpdate` 时，元数据各自独立写入所属实例。
- 验证单个 isolated 会话异常断连时，其他正常运行的会话不受 `streamEnd: error` 广播打扰。
- 验证状态栏会话数与连接状态聚合显示正确。
