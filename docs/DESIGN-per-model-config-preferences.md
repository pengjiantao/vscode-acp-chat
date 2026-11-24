# DESIGN — `model_config` 与 `thought_level` 按模型 ID 存储偏好及切换联动

- **状态**：已修订（Revised / Ready for Review）
- **日期**：2026-11-24
- **范围**：
  - ACP 客户端模型元数据兜底同步（`src/acp/client.ts`）
  - 会话偏好持久化、模型切换联动与并发控制（`src/views/chat.ts`）
  - 单元与集成测试（`src/test/chat.test.ts`、`src/test/client.test.ts`、`src/test/mocks/acp-server.ts`）
- **不影响**：
  - ACP 协议格式（`session/set_config_option` 请求与 `configOptions` 响应结构）
  - Extension ↔ Webview 消息契约（`ExtensionMessage` / `WebviewMessage`）
  - `globalState` 存储键（`vscode-acp-chat.agentPreferences.v1`）与既有 `AgentPreference` 字段结构
  - Webview 工具栏排序优先级与图标策略（`SessionToolbarComponent` 维持既有规则）

---

## 1. 背景与现状分析

### 1.1 ACP 协议中的 `category` 语义

在 `@agentclientprotocol/sdk`（`2.6.0`）中，扩展主协议统一从 `@agentclientprotocol/sdk/unstable` 导入（`src/acp/client.ts:51-52`、`src/views/chat.ts:60`），对应类型定义位于 `dist/v1/unstable/schema/types.gen.d.ts`（并与 `dist/v1/schema/types.gen.d.ts`、`schema/v1/schema.json`、`schema/v1/schema.unstable.json` 对齐）。其中 `SessionConfigOptionCategory` 明确区分了四类保留语义类别：

| `category` 值     | 协议描述                              | 常见示例                                                  | 作用域语义                                  |
| ----------------- | ------------------------------------- | --------------------------------------------------------- | ------------------------------------------- |
| `"mode"`          | Session mode selector                 | `code`、`architect`、`plan`                               | 会话模式（Agent 级偏好）                    |
| `"model"`         | Model selector                        | 模型列表选择                                              | 当前模型（Agent 级偏好）                    |
| `"model_config"`  | Model-related configuration parameter | `context_window`、`fast_mode`、`effort`、`temperature` 等 | **模型关联参数**（不同模型取值/支持项独立） |
| `"thought_level"` | Thought/reasoning level selector      | `thought_level`（`off` / `low` / `medium` / `high` 等）   | **思考深度参数**（同样与具体模型强绑定）    |

与通常只有一个选项的 `thought_level` 不同，一个会话内可能同时存在**多个** `category: "model_config"` 的配置项（各自拥有不同的 `id`，且支持 `select` 或经由 `extractConfigOptions` 归一化后的 `boolean` 类型）。不同模型支持的 `model_config` / `thought_level` 参数集合及其可选枚举值往往也各不相同。

### 1.2 当前实现与现存缺口

当前 ACP 层（`src/acp/client.ts:174-255`）的 `extractConfigOptions()` 已将除 `id === "model"` 和 `id === "mode"` 之外的所有 `select` 与 `boolean` 配置项提取到 `SessionMetadata.genericConfigOptions`，并完整保留了 `category: opt.category ?? null`。

然而在持久化与联动逻辑层（`src/views/chat.ts`），目前**仅对 `thought_level` 做了部分按模型 ID 存储与恢复**，扩展至 `model_config`（以及完善 `thought_level` 自身逻辑）前存在以下 7 个具体缺口：

1. **未识别 `category === "model_config"`**：
   `getThoughtLevelConfigOptionIds()`（`src/views/chat.ts:2808-2823`）仅匹配 `opt.category === "thought_level" || opt.id === "thought_level"`。`category === "model_config"` 的参数仅写入全局 `configOptionValues`，既不会按模型 ID 存储，也不会在切换模型时联动切换。
2. **全局 `configOptionValues` 导致跨模型污染（Cross-Model Pollution）**：
   当前 `handleConfigOptionChange()`（`src/views/chat.ts:2904-2921`）在保存 `thought_level` 时会**同时**写入 `configOptionValues[configId]` 和 `modelConfigOptionValues[modelId][configId]`；而 `restoreSessionPreferences()`（`src/views/chat.ts:2750-2765`）先全量应用 `configOptionValues`，再调用 `restorePerModelConfigOptions()`。
   - **危害示例**：用户在 Model A 上设置了 `context_window = "1m"`（`model_config`）或 `thought_level = "high"`；随后切换到尚未保存过偏好的 Model B 并新建会话。`restoreSessionPreferences()` 会读取全局 `configOptionValues["context_window"] = "1m"` 强行覆写 Model B 的默认值，而 `modelConfigOptionValues["model-b"]` 为空无法覆盖回来，造成严重的跨模型串值。
3. **保存时以全局 `pref.modelId` 作为键值，而非当前会话的实际模型**：
   `handleConfigOptionChange()` 使用 `pref.modelId` 作为 `modelConfigOptionValues` 的外层键，存在两类错误：
   - **首次使用默认模型时不保存**：全新会话中若用户尚未手动切换过模型（`pref.modelId === undefined`），直接调整 `model_config` 或 `thought_level` 时无法存入该默认模型的偏好；
   - **多标签页场景串写模型**：Tab 1 使用 Model A（`pref.modelId === "model-a"`），用户打开历史会话 Tab 2（运行 Model B，历史加载不会改写 `pref.modelId`），在 Tab 2 调整 `model_config` 会错误写入 `model-a` 名下。
4. **`restoreSessionPreferences()` 在 `pref.modelId` 失效时串用模型**：
   当 `pref.modelId` 已从 Agent 的 `availableModels` 中下线时，`restoreSessionPreferences()` 会跳过 `client.setModel(pref.modelId)`，会话停留在 Agent 默认的 `currentModelId`；但第 2763 行仍传 `pref.modelId` 调用 `restorePerModelConfigOptions(pref.modelId, ...)`，把已下线模型的参数套用到新默认模型上。
5. **`restorePerModelConfigOptions()` 缺乏分类过滤、动态更新重读与错误隔离**：
   - 遍历 `metadata.genericConfigOptions` 时未过滤该项是否仍属于 `thought_level` / `model_config`，可能误恢复已改为非模型作用域的旧配置项；
   - 循环开始前一次性读取 `metadata.genericConfigOptions` 快照，若第 1 个 `model_config` 的 `setConfigOption` 响应返回了更新后的 `configOptions`（如动态解锁/变更/移除了后续参数），后续迭代仍在使用旧快照；
   - 循环内未捕获单个参数恢复失败的异常，一旦某个参数失败会中断其余参数恢复，且导致 `handleModelChange()` 跳过末尾的 `this.sendSessionMetadata(...)`，使 Webview 显示与后端真实模型状态脱节。
6. **`ACPClient.setModel()` 在无 `configOptions` 或局部 `configOptions` 响应时未更新本地 `currentModelId`**：
   `ACPClient.setMode()`（`src/acp/client.ts:1593-1596`）在回退路径会主动更新 `meta.modes.currentModeId`，而 `ACPClient.setModel()`（`src/acp/client.ts:1615-1620`）仅在 `response.configOptions` 存在且其中包含 `id === "model"` 时刷新 `meta.models`；若响应省略 `configOptions` 或仅返回局部列表（遗漏 `model` 项），`meta.models.currentModelId` 将滞留旧值。
7. **快速连续操作的并发竞争、通知队列乱序与失败回滚缺失**：
   - `resolveWebviewView()` 的消息处理未对同一会话的 `selectModel` / `selectConfigOption` 做串行化，`updateAgentPreference()` 的 `globalState` 读-改-写也非原子操作，快速切换模型或修改参数时可能出现 RPC 乱序或偏好覆盖（Lost Update）；
   - `createNewSession()` 在发送 `sessionIdChanged`（`isLoading: false`）之后才异步调用 `restoreSessionPreferences()`（`src/views/chat.ts:1065-1093`），用户可在恢复过程中并发触发模型切换；
   - `client.setOnSessionUpdate` 将 `config_option_update` 推入独立的 `sessionUpdateNotifier`（`src/views/chat.ts:510-512`），若切模型期间的中间默认值通知在 `restorePerModelConfigOptions()` 之后才被消费，会覆写本地缓存与前端显示；
   - Webview 下拉框在点击后立即乐观更新显示值，而 `handleModelChange` / `handleConfigOptionChange` 在 `catch` 分支仅记录日志而不下发 `sendSessionMetadata` 回滚前端。

### 1.3 设计目标与非目标

**设计目标**：

1. **统一模型作用域分类**：将 `category === "model_config"` 与 `thought_level`（`category === "thought_level" || id === "thought_level"`）统一纳入按模型 ID（`modelId`）隔离存储与恢复体系，兼容 `select` 与 `boolean` 类型。
2. **手动切模型双向联动**：用户在会话内手动切换模型（`handleModelChange`）时，先完成模型切换并排空切模型过程中的通知积压，获取目标模型最新的 `configOptions`，再自动联动恢复目标模型已保存的 `model_config` 与 `thought_level` 参数，并同步刷新 UI（失败时回滚乐观 UI）。
3. **彻底消除跨模型污染**：确保 Model A 的 `model_config` / `thought_level` 永远不会通过 `configOptionValues` 或错误 `modelId` 泄漏到 Model B（无论是在当前会话手动切换，还是新建/Fork 会话恢复）。
4. **多参数级联与并发健壮性**：支持同一模型下多个 `model_config` + `thought_level` 并存、顺序依赖（动态重读）与单点失败容错，并发安全且向后兼容既有 `globalState` 数据。

**非目标**：

- 不更改 Webview 工具栏的图标规则或显示顺序（不修改 `SessionToolbarComponent` 现有 `mode → model → thought_level → 其余选项` 优先级）。
- 不修改加载历史会话（`performSessionLoad`）对有效历史模型及历史参数的既有保留语义（历史会话若模型依然有效，不以全局偏好覆盖；仅在原模型已下线由 `ensureValidSessionModel` 强制切换替代模型时联动恢复新模型的参数偏好）。
- 不修改 Fork 会话现有的模型选择语义（`forkSession` 沿用 `restoreSessionPreferences` 按偏好切换模型，若 `session/fork` 未返回 `configOptions` 导致 `models: null` 则不触发按模型恢复）。
- 不让 Agent 被动推送的 `session/update`（`config_option_update`）反向写回持久化偏好或触发二次 `setConfigOption` 请求。

---

## 2. 关键设计决策

| 决策点                                    | 采用方案                                                                                                                                                                                                                                                                                                  | 未采用方案与理由                                                                                                                                                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **模型作用域判定规则**                    | 定义统一判定函数 `isModelScopedConfigOption(opt)`：`opt.category === "thought_level" \|\| opt.id === "thought_level" \|\| opt.category === "model_config"`                                                                                                                                                | 为 `model_config` 也增加 `opt.id === "model_config"` 兜底：`model_config` 在 ACP 规范中是类别（一个模型下可有多个不同 `id` 的参数），而非固定 `id`；`thought_level` 保留 `id` 兜底仅用于兼容早期未填 `category` 的 Agent/测试                          |
| **持久化存储结构**                        | 继续复用 `AgentPreference.modelConfigOptionValues?: Record<string, Record<string, string>>`（即 `[modelId][configId] -> value`），`boolean` 类型统一存为 `"true"` / `"false"` 字符串                                                                                                                      | 拆分为 `modelConfigValues` 与 `thoughtLevelValues` 两个新字段：既破坏已有测试和用户本地存量数据，又无必要，原有二维映射 `modelConfigOptionValues` 本身就已按 `[modelId][configId]` 通用设计                                                            |
| **`configOptionValues` 职责边界**         | 当会话存在模型概念（`metadata?.models !== null && metadata?.models !== undefined`）时，模型作用域参数（`model_config`、`thought_level`）**仅**读写 `modelConfigOptionValues[modelId]`，不再写入或从 `configOptionValues` 恢复；仅当会话明确无模型概念（`!metadata?.models`）时才读写 `configOptionValues` | 延续当前“双写 `configOptionValues` + `modelConfigOptionValues`”：只要用户在模型 A 改过参数，新建会话切换到未配置过的模型 B 时，`configOptionValues` 就会把模型 A 的参数泄漏给模型 B                                                                    |
| **旧版全局 `thought_level` 遗留数据策略** | 若存储中存在 `configOptionValues["thought_level"]`，当存在激活模型时忽略该全局旧值（不串用给任意模型）；`handleConfigOptionChange` 保存模型作用域参数时同时从浅拷贝后的 `configOptionValues` 中清理该 `configId`                                                                                          | 在 `modelConfigOptionValues` 为空时用全局 `configOptionValues` 兜底：无法区分该旧值是“全局默认”还是“之前某个别的模型留下的值”，仍会导致跨模型误应用；仅丢弃一次旧版未绑定模型的默认值代价极低且语义绝对干净                                            |
| **联动切换的触发边界**                    | 仅在以下时机执行 `restorePerModelConfigOptions`：<br>1. **手动切换模型**（`handleModelChange`）<br>2. **新建 / Fork 会话初始化恢复**（`restoreSessionPreferences`）<br>3. **失效模型强制迁移**（`ensureValidSessionModel`，含 `performSessionLoad` 与断线重连后惰性加载场景）                             | 在收到 Agent 推送 `config_option_update` 时也触发保存或自动切换：切模型或执行 `/model` 命令时，Agent 会发送携带中间默认值的 `config_option_update`，若监听它写偏好会直接覆盖用户原本保存的模型偏好，甚至引发死循环 RPC                                 |
| **活跃 `modelId` 解析源**                 | `resolveSessionModelId` 仅读取当前会话 `metadata?.models?.currentModelId`；严格区分“无模型（`!metadata?.models`）”与“模型存在但 `currentModelId` 缺失”（后者不误写入全局 `configOptionValues`）                                                                                                           | 继续直接使用 `pref.modelId`：多标签页同时打开不同模型会话、或新建会话未切过模型时，`pref.modelId` 与当前会话实际模型不一致                                                                                                                             |
| **同值是否跳过 RPC（拍板）**              | **首期明确不跳过**：只要已保存的偏好值在目标模型最新 `opt.options` 中合法，即显式发送一次幂等 `setConfigOption`                                                                                                                                                                                           | 按 `opt.currentValue === val` 跳过 RPC：会引入对 Agent 在 `setModel` 响应中是否完整返回 `configOptions` 以及测试桩是否重置默认值的隐性耦合；首期保持全量幂等校验更稳妥，如后续确有性能瓶颈可再基于“本次 `setModel` 已返回完整 `configOptions`”独立优化 |

---

## 3. 详细设计与行为规范

### 3.1 模型作用域判定与归一化

在 `src/acp/client.ts` 导出统一的识别函数（供 `src/views/chat.ts` 与测试直接复用）：

```ts
/**
 * 判断配置项是否属于模型作用域（随模型 ID 独立存储并在模型切换时联动）。
 * - `thought_level`：按 `category` 识别，并保留 `id === "thought_level"` 向后兼容；
 * - `model_config`：严格按 ACP `category === "model_config"` 识别。
 */
export function isModelScopedConfigOption(
  opt: Pick<GenericConfigOption, "id" | "category">
): boolean {
  return (
    opt.category === "thought_level" ||
    opt.id === "thought_level" ||
    opt.category === "model_config"
  );
}
```

经核查全仓库引用，私有方法 `getThoughtLevelConfigOptionIds` 没有任何外部或测试直接调用，在 `ChatViewProvider`（`src/views/chat.ts`）中可安全重命名为 `getModelScopedConfigOptionIds(agentId, sessionId)`：

- 遍历 `client.getSessionMetadata(sessionId)?.genericConfigOptions`；
- 收集所有满足 `isModelScopedConfigOption(opt)` 的 `opt.id` 构成 `Set<string>`。

**`boolean` 类型配置项处理**：

- `extractConfigOptions()`（`src/acp/client.ts:190-205`）已将 `type: "boolean"` 归一化为 `optionType: "boolean"`、`options: [{ value: "true", name: "On" }, { value: "false", name: "Off" }]`、`currentValue: "true" | "false"`；
- `handleConfigOptionChange()` 接收来自 Webview 的 `value` 恒为 `"true"` 或 `"false"`（字符串）；
- 在所有判空校验中（如 `restoreSessionPreferences`、`restorePerModelConfigOptions`），避免隐式真假值歧义，统一使用 `typeof val === "string" && val.length > 0` 再校验 `opt.options.some((o) => o.value === val)`。

### 3.2 活跃模型 ID 解析与 `ACPClient.setModel` 兜底同步

为解决“未手动切换过模型时默认模型不保存”和“多 Tab 不同模型互相串写”问题，在 `ChatViewProvider` 定义当前会话模型解析函数：

```ts
private resolveSessionModelId(
  client: ACPClient,
  sessionId: string
): string | undefined {
  const models = client.getSessionMetadata(sessionId)?.models;
  if (!models || !models.currentModelId) {
    return undefined;
  }
  return models.currentModelId;
}
```

**配套同步机制（`src/acp/client.ts:1550-1621`）**：

`updateSessionMetadataFromConfigOptions()`（`src/acp/client.ts:1550-1560`）仅在 `converted.models` 非空时覆盖 `meta.models`。因此当 Agent 返回的 `response.configOptions` 省略、或者仅返回局部配置项而遗漏 `id === "model"` 时，`meta.models.currentModelId` 都会滞留旧值。

修改方案：让 `updateSessionMetadataFromConfigOptions()` 返回 `converted`（或 `{ hasModels: boolean; hasModes: boolean }`），并在 `ACPClient.setModel(modelId, sessionId)` 中补充统一兜底：

```ts
const converted = response.configOptions
  ? this.updateSessionMetadataFromConfigOptions(
      response.configOptions,
      sessionId
    )
  : null;
if (!converted?.models) {
  const meta = this.getSessionMetadata(sessionId);
  if (meta?.models) {
    meta.models.currentModelId = modelId;
  }
}
```

- 当 Agent 返回了包含 `model` 的 `configOptions` 时，以 `converted.models` 为准；
- 当 `response.configOptions` 缺失或未包含 `model` 项时，确保本地 `meta.models.currentModelId` 同步为 `modelId`，避免后续 `resolveSessionModelId()` 读到旧模型。

> **对测试桩的影响范围**：核查 `src/test/chat.test.ts` 的 `Per-Model thought_level Preferences` 套件，共有 **6 个局部 Client 测试桩**（5 个 `ACPClientWithThought` 分别位于第 2387、2431、2519、2639、2684 行，以及第 2568 行的 `ACPClientWithLimitedOptions`）均在 `getSessionMetadata` 中硬编码了 `currentModelId: "model-a"` 而未重写 `setModel()`。实施时应统一为这些测试桩（或提取公共基底 Mock）补充 `setModel(modelId)` 对本地 `currentModelId` 的更新，尤其是第 2431 行的切换测试用例，否则在 `handleModelChange("model-b")` 后调用 `handleConfigOptionChange` 时会因读到硬编码的 `"model-a"` 而失败。

### 3.3 配置修改持久化流程（`handleConfigOptionChange`）

当用户在工具栏或二级设置菜单中修改任意通用配置项（`selectConfigOption` → `handleConfigOptionChange(configId, value, agentId, sessionId)`）时：

1. 通过 `runSessionConfigTask(sessionId, ...)` 进入会话串行队列（见 §3.7）。
2. **预先读取元数据分类与模型状态**（在 `setConfigOption` 之前记录，防止响应中移除了该选项导致分类丢失，同时与响应后合并）：
   - `const preScoped = this.getModelScopedConfigOptionIds(agentId, sessionId).has(configId);`
   - `const preHasModels = Boolean(client.getSessionMetadata(sessionId)?.models);`
3. 在 `try` 块中执行 `await client.setConfigOption(configId, value, sessionId)`，并执行 `await this.sessionUpdateNotifier.waitForIdle()` 清空该次 RPC 期间伴随产生的异步通知。
4. 合并判断：
   - `const postScoped = this.getModelScopedConfigOptionIds(agentId, sessionId).has(configId);`
   - `const isModelScoped = preScoped || postScoped;`
   - `const metadata = client.getSessionMetadata(sessionId);`
   - `const hasModels = Boolean(metadata?.models) || preHasModels;`
   - `const activeModelId = this.resolveSessionModelId(client, sessionId);`
5. 通过 `await this.updateAgentPreference(agentId, (pref) => ...)` 更新偏好（注意：**先浅拷贝再修改**，严禁原地修改 `pref.configOptionValues` 以免污染 `TestMemento` 等直接返回引用的存储实现）：
   - **情况 A：`isModelScoped === true` 且 `activeModelId` 存在**：
     - 写入 `modelConfigOptionValues[activeModelId][configId] = value`；
     - 浅拷贝 `const nextConfigValues = { ...(pref.configOptionValues ?? {}) };` 并 `delete nextConfigValues[configId];`（清理可能残留的同名旧全局键，避免污染无模型记录）。
   - **情况 B：`isModelScoped === true` 且 `hasModels === false`（Agent 明确无模型概念）**：
     - 退回写入全局 `configOptionValues[configId] = value`；
     - 不创建无意义的 `modelConfigOptionValues` 条目。
   - **情况 C：`isModelScoped === true` 且 `hasModels === true` 但 `activeModelId === undefined`（`models` 对象存在但 `currentModelId` 异常缺失）**：
     - 既不写入 `modelConfigOptionValues`，也**不**降级污染全局 `configOptionValues`。
   - **情况 D：`isModelScoped === false`（普通会话级/Agent 级配置）**：
     - 仅写入全局 `configOptionValues[configId] = value`。
6. 调用 `this.sendSessionMetadata(agentId, sessionId)` 刷新 Webview。
7. **错误回滚（`catch` 分支）**：记录错误日志后**同样调用 `this.sendSessionMetadata(agentId, sessionId)`**，使 Webview 乐观更新的下拉框回滚到后端真实状态。（注意：不可在方法入口以 `this.openSessions.has(sessionId)` 拦截，否则未向 `openSessions` 注册会话的既有单测无法执行。）

### 3.4 手动切换模型与联动恢复流程（`handleModelChange` & `restorePerModelConfigOptions`）

#### 3.4.1 时序图

```mermaid
sequenceDiagram
  autonumber
  actor User as 用户 (Webview)
  participant Chat as ChatViewProvider (Host)
  participant Notifier as sessionUpdateNotifier
  participant Store as globalState (AgentPreference)
  participant Client as ACPClient
  participant Agent as ACP Agent 进程

  User->>Chat: selectModel(modelId = B)
  Note over Chat: 进入 runSessionConfigTask(sessionId) 串行队列
  Chat->>Client: setModel(B, sessionId)
  Client->>Agent: session/set_config_option(configId="model", value=B)
  Agent-->>Notifier: (可选) 推送 config_option_update (B 的默认参数)
  Agent-->>Client: 返回新 configOptions (或局部响应)
  Client->>Client: 刷新 metadata (缺失 model 时兜底置 currentModelId=B)

  Chat->>Notifier: await waitForIdle() (排空中间态通知，防滞后覆写)
  Chat->>Store: await updateAgentPreference(modelId = B)
  Chat->>Chat: await restorePerModelConfigOptions(B, agentId, sessionId)

  loop 多轮动态重读 (受 appliedOrAttempted 约束，防死循环)
    Chat->>Client: 读取最新 metadata.genericConfigOptions
    alt 存在未尝试的 model_config / thought_level，且 B 有有效值 val ∈ opt.options
      Chat->>Client: setConfigOption(opt.id, val, sessionId)
      Client->>Agent: session/set_config_option(opt.id, val)
      Agent-->>Client: 返回最新 configOptions (可能动态增删或调整其他选项)
    else 单项恢复抛错
      Chat->>Chat: console.warn 记录失败并继续下一项 (不中断)
    end
  end

  Chat->>Notifier: await waitForIdle() (排空恢复过程中的通知)
  Chat->>User: sendSessionMetadata(agentId, sessionId) (成功态同步 / 失败态回滚)
```

#### 3.4.2 `handleModelChange` 执行规范

```ts
public async handleModelChange(
  modelId: string,
  agentId: string,
  sessionId: string
): Promise<void> {
  return this.runSessionConfigTask(sessionId, async () => {
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    if (!client) return;

    try {
      await client.setModel(modelId, sessionId);
      // 清空 setModel 期间 Agent 可能已推送到异步队列中的中间默认值通知，
      // 防止其延迟消费时覆写后续恢复出的目标偏好。
      await this.sessionUpdateNotifier.waitForIdle();
      await this.updateAgentPreference(agentId, (pref) => ({
        ...pref,
        modelId,
      }));
      await this.restorePerModelConfigOptions(modelId, agentId, sessionId);
      await this.sessionUpdateNotifier.waitForIdle();
      this.sendSessionMetadata(agentId, sessionId);
    } catch (error) {
      console.error("[Chat] Failed to set model:", error);
      // 回滚 Webview 在点击模型下拉框时做的乐观 UI 切换
      this.sendSessionMetadata(agentId, sessionId);
    }
  });
}
```

> **重入约束**：`handleModelChange` 在 `runSessionConfigTask` 内调用的是纯构建块方法 `restorePerModelConfigOptions`，**严禁**调用任何同样进入 `runSessionConfigTask` 的顶层方法（详见 §3.7）。

#### 3.4.3 `restorePerModelConfigOptions` 详细算法

```ts
public async restorePerModelConfigOptions(
  modelId: string,
  agentId: string,
  sessionId: string
): Promise<void> {
  const client = this.agentPool.getSessionClientSync(agentId, sessionId);
  if (!client) return;

  const pref = this.getAgentPreferences(agentId);
  const saved = pref.modelConfigOptionValues?.[modelId];
  if (!saved) return;

  const appliedOrAttempted = new Set<string>();

  // 多轮动态重读：支持前面的 model_config 解锁或变更后面的参数；
  // appliedOrAttempted 保证每个 configId 至多执行一次，避免互锁参数导致死循环。
  while (true) {
    const genericOptions =
      client.getSessionMetadata(sessionId)?.genericConfigOptions ?? [];
    const nextOpt = genericOptions.find((opt) => {
      if (appliedOrAttempted.has(opt.id)) return false;
      if (!isModelScopedConfigOption(opt)) return false;
      const val = saved[opt.id];
      if (typeof val !== "string" || val.length === 0) return false;
      return opt.options.some((o) => o.value === val);
    });

    if (!nextOpt) break;

    appliedOrAttempted.add(nextOpt.id);
    const targetVal = saved[nextOpt.id];

    try {
      await client.setConfigOption(nextOpt.id, targetVal, sessionId);
    } catch (error) {
      console.warn(
        `[Chat] Failed to restore per-model config option "${nextOpt.id}" for model "${modelId}":`,
        error
      );
    }
  }
}
```

**边界权衡说明**：

- **显式幂等调用（不按缓存跳过）**：如 §2 决策表所述，首期对匹配到的已保存合法值均显式调用 `setConfigOption`，不因缓存中的 `opt.currentValue === targetVal` 而跳过。
- **级联顺序的有限收敛性**：该 `while (true)` + `appliedOrAttempted` 算法可完美覆盖“先出现的配置项 P1 解锁/修改后出现的配置项 P2”场景；若存在“先恢复了 P2，随后设置的 P1 又在 Agent 侧把 P2 重置回默认值”的反向耦合，单轮 `appliedOrAttempted` 不会再次重设 P2，这是为了防止参数间互相重置触发无限循环而做的有界权衡。

### 3.5 会话创建 / Fork 恢复流程（`restoreSessionPreferences`）

`restoreSessionPreferences(agentId, sessionId)` 在 `createNewSession()`（`src/views/chat.ts:1092`，此时已下发 `sessionIdChanged` 且 `isLoading: false`）与 `forkSession()`（`src/views/chat.ts:1518`）完成后调用，**必须**包裹在 `runSessionConfigTask(sessionId, ...)` 中以防止与用户刚打开会话后的手动切换并发冲突。

内部执行顺序规范：

1. **恢复 `mode`**：校验 `pref.modeId` 存在于 `metadata.modes.availableModes` 后调用 `await client.setMode(...)`。
2. **恢复 `model` 并确定最终生效模型 `effectiveModelId`**：
   ```ts
   let effectiveModelId = this.resolveSessionModelId(client, sessionId);
   let hasModels = Boolean(metadata?.models);
   if (pref.modelId && metadata?.models) {
     const hasModel = metadata.models.availableModels.some(
       (m) => m.modelId === pref.modelId
     );
     if (hasModel) {
       await client.setModel(pref.modelId, sessionId);
       // 排空 setModel 期间推送的异步 config_option_update，与 handleModelChange 对称
       await this.sessionUpdateNotifier.waitForIdle();
       effectiveModelId =
         this.resolveSessionModelId(client, sessionId) ?? pref.modelId;
       hasModels = true;
     }
   }
   ```
   - 若 `pref.modelId` 仍有效：`effectiveModelId` 为目标模型；
   - 若 `pref.modelId` 已下线被跳过：`effectiveModelId` 为会话当前实际模型 `currentModelId`，不会套用已下线模型的配置；
   - 若用户从未手动切过模型（`pref.modelId === undefined`）：`effectiveModelId` 为 Agent 默认的 `currentModelId`，同样能恢复已保存的偏好。
3. **恢复非模型作用域通用配置（`pref.configOptionValues`）**：
   - 使用与 §3.4.3 一致的动态重读（或遍历最新 `genericConfigOptions`）恢复 `pref.configOptionValues`；
   - **关键过滤**：若 `hasModels` 为 `true`（即存在模型体系），在全局循环中**跳过**所有满足 `isModelScopedConfigOption(opt)` 的选项，彻底杜绝 Model A 遗留的全局值污染 Model B；仅当 `!hasModels`（无模型 Agent）时，才允许从 `configOptionValues` 恢复 `model_config` / `thought_level`。
4. **恢复模型作用域配置（`model_config` 与 `thought_level`）**：
   - 若 `effectiveModelId` 存在，直接调用 `await this.restorePerModelConfigOptions(effectiveModelId, agentId, sessionId)`（不得再经 `runSessionConfigTask` 重入）；
   - 最后执行 `await this.sessionUpdateNotifier.waitForIdle()`。

> **异常传播红线**：既有单测 [chat.test.ts](file:///c:/Users/fiyqk/Documents/project/vscode-acp/src/test/chat.test.ts#L466-L500) 明确要求当 `setMode`（或 `setModel`）在 `restoreSessionPreferences` 中失败时，外层 Promise **必须 reject**。因此**仅 `restorePerModelConfigOptions` 内部捕获单个配置项的异常**，绝不可将 `try/catch` 扩大到 `restoreSessionPreferences` 的外层 `setMode` / `setModel` 或 `runSessionConfigTask` 的异常透传路径中。
>
> **既有恢复单测调整说明**：[chat.test.ts](file:///c:/Users/fiyqk/Documents/project/vscode-acp/src/test/chat.test.ts#L2627-L2681) 原注释假设“先恢复全局 `"low"` 再覆盖为 `"high"`”。按新设计跳过全局 `configOptionValues["thought_level"]` 后，仅应发起 1 次 `setConfigOption("thought_level", "high")` 调用；实施时需同步更新该用例注释并增加 `assert.strictEqual(client.getSetConfigOptionCallCount(), 1)` 断言。

### 3.6 历史会话加载、断线重连与失效模型回退（`ensureValidSessionModel`）

1. **正常历史加载（`performSessionLoad`，`src/views/chat.ts:2059`）**：
   - 当 `models.currentModelId` 依然有效时，保持既有行为不变：保留该历史会话自身的状态与参数配置，不覆盖。
2. **断线/进程回收后发送消息的惰性重连加载（`handleUserMessage`，`src/views/chat.ts:2514-2533`）**：
   - 现状中，当 `isFreshProcess || !isSessionLoaded` 且支持 `loadSession` 时，`handleUserMessage` 会调用 `loadSessionWithAuth` 并直接 `sendSessionMetadata`，漏掉了通知排空与 `ensureValidSessionModel` 检查。
   - **本设计明确纳入**：在 `markSessionLoadedOnClient` 之后、`sendSessionMetadata` 之前，参照 `performSessionLoad`（`src/views/chat.ts:2043-2059`）先执行 `await this.sessionUpdateNotifier.waitForIdle()` 以确保重连回放通知落库，再补齐 `await this.ensureValidSessionModel(agentId, resolvedSessionId)`（若模型仍有效则 `ensureValidSessionModel` 立即返回，零额外 RPC；若进程重启期间模型已下线，可统一回退并联动偏好）。
3. **历史模型失效强切后的联动与旧模型名缓存（`ensureValidSessionModel`，`src/views/chat.ts:2774-2806`）**：
   - `ensureValidSessionModel` 作为顶层入口接入 `runSessionConfigTask(sessionId, ...)`；
   - **防止提示弹窗读到原地更新后的新模型 ID**：由于 §3.2 新增的 `ACPClient.setModel()` 兜底会在部分场景原地修改 `meta.models.currentModelId = modelId`，必须在 `await client.setModel(target.modelId, sessionId)` **之前**先保存 `const unavailableModelId = models.currentModelId;`，并在提示框中引用 `unavailableModelId`（避免弹出“新切换的目标模型不可用”）；
   - 当成功执行 `await client.setModel(target.modelId, sessionId)` 后，联动调用：
     ```ts
     await this.sessionUpdateNotifier.waitForIdle();
     await this.restorePerModelConfigOptions(
       target.modelId,
       agentId,
       sessionId
     );
     await this.sessionUpdateNotifier.waitForIdle();
     ```
4. **Fork 会话模型语义确认（`forkSession`）**：
   - `forkSession` 沿用现有机制：在末尾调用 `restoreSessionPreferences(agentId, newSessionId)`；若 `session/fork` 未返回 `configOptions` 导致 `models === null`，`resolveSessionModelId` 返回 `undefined`，不会误触发按模型恢复。

### 3.7 并发与竞态控制（`AsyncSerialQueue` Promise 封装与非重入约束）

核查 `src/utils/async-queue.ts:17-35`：`AsyncSerialQueue.enqueue(task)` 的签名返回 `void`，内部会捕获并打印异常（不向外抛出），且在 `disposed === true` 后直接静默 `return`。若直接 `return queue.enqueue(...)`：

- 会导致 `await handleModelChange(...)`、`await updateAgentPreference(...)` 在任务尚未执行时立刻返回 `undefined`；
- 会吞掉 `restoreSessionPreferences`（`chat.test.ts:466-500`）与 `updateAgentPreference` 的真实异常；
- 若在销毁后调用且直接 `new Promise` 包裹而不检查销毁态，会使 Promise 永远挂起。

因此，在 `ChatViewProvider` 中**保持 `AsyncSerialQueue` 原契约不变**，通过显式的 Promise 桥接封装 `runSessionConfigTask` 与 `prefUpdateQueue`：

```ts
private sessionConfigQueues = new Map<
  string,
  { queue: AsyncSerialQueue; disposed: boolean }
>();
private prefUpdateQueue = new AsyncSerialQueue();

private runSessionConfigTask(
  sessionId: string,
  task: () => Promise<void>
): Promise<void> {
  if (this.isDisposed) return Promise.resolve();

  let entry = this.sessionConfigQueues.get(sessionId);
  if (!entry) {
    entry = { queue: new AsyncSerialQueue(), disposed: false };
    this.sessionConfigQueues.set(sessionId, entry);
  }
  const queueEntry = entry;
  if (queueEntry.disposed) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    if (this.isDisposed || queueEntry.disposed) {
      resolve();
      return;
    }
    queueEntry.queue.enqueue(async () => {
      if (this.isDisposed || queueEntry.disposed) {
        resolve();
        return;
      }
      try {
        await task();
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}
```

`updateAgentPreference(agentId, updater)` 采用完全对称的 `Promise` 桥接包裹 `this.prefUpdateQueue.enqueue(...)`：

- 正常执行时完整串行化“读 `globalState` → 执行 `updater` → 写回 `globalState`”，并透传 `globalState.update` 的真实成功/拒绝结果；
- 当 `this.isDisposed` 为 `true` 时直接返回避免悬挂；已入队任务在 `AsyncSerialQueue.dispose()` 后仍会由尾链驱动并收敛到 `resolve()`，不会泄漏未决 Promise。

**生命周期清理与非重入架构约束**：

1. **队列清理**：定义 `disposeSessionConfigQueue(sessionId)`（置 `entry.disposed = true` → `entry.queue.dispose()` → 从 Map 删除），在 `closeSession()`、`deleteHistorySession()` 调用；并在 `ChatViewProvider.dispose()` 中释放所有 `sessionConfigQueues` 条目及 `this.prefUpdateQueue.dispose()`。
2. **严格非重入规则（防自死锁）**：
   - **顶层入口（允许且必须进入 `runSessionConfigTask`）**：`handleModeChange`、`handleModelChange`、`handleConfigOptionChange`、`restoreSessionPreferences`、`ensureValidSessionModel`；
   - **内部构建块（严禁调用 `runSessionConfigTask` 或上述顶层入口）**：`restorePerModelConfigOptions`、`resolveSessionModelId`、`getModelScopedConfigOptionIds`、`updateAgentPreference`（使用独立 `prefUpdateQueue`）、`sendSessionMetadata`。

### 3.8 与 `config_option_update` 通知及 Webview UI 的交互

1. **Agent 被动推送 `config_option_update`**（`src/views/chat.ts:2329-2334`）：
   - `client.setOnSessionUpdate` 将通知推入 `this.sessionUpdateNotifier`（`AsyncSerialProcessor`）；`handleSessionUpdate` 收到 `config_option_update` 后仅执行 `client.updateSessionMetadataFromConfigOptions(...)` 与 `this.sendSessionMetadata(...)`。
   - **死锁安全性确认**：`handleSessionUpdate` 从不调用 `runSessionConfigTask` 或 `updateAgentPreference`，而 `runSessionConfigTask` 内的 `await this.sessionUpdateNotifier.waitForIdle()` 仅发生在 Webview 消息处理或会话初始化协程中，两者无环路依赖，绝对安全。
   - **禁止反向写偏好**：切模型期间或对话内指令（`/model`、`/effort`）触发的 `config_option_update` 绝不改写 `modelConfigOptionValues`，也不触发二次 `setConfigOption`。
2. **Webview UI（`src/views/webview/component/session-toolbar.ts`）**：
   - `SessionToolbarComponent` 与 `SessionSettingsMenu` 已完整消费 `sessionMetadata.genericConfigOptions`，无需变更消息契约；
   - 正常完成或失败回滚时，Host 均下发最终 `sessionMetadata`，与 Webview 乐观状态收敛一致；
   - **可选防闪烁增强**：若实测部分 Agent 在 `setModel` 期间发送中间态 `config_option_update` 导致胶囊出现短暂跳变，可在 `handleModelChange` 的 `try ... finally` 中使用 `suppressedConfigBroadcastSessions: Set<string>` 暂缓 `config_option_update` 的 `sendSessionMetadata` 转发（仅刷新 `client` 缓存，并在 `finally` 中必删 `sessionId`），待末尾统一下发最终快照。

---

## 4. 边界场景处理矩阵

| 编号 | 场景描述                                                                                                      | 预期行为                                                                                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| E1   | **单个模型下有多个 `model_config` 与 `thought_level`**（如 `context_window` + `fast_mode` + `thought_level`） | 均独立存入 `modelConfigOptionValues[modelId][configId]`；手动切回该模型时按最新 `genericConfigOptions` 逐项恢复全部有保存值的参数                                              |
| E2   | **`model_config` 为 `boolean` 类型**（如 `fast_mode: true/false`）                                            | `extractConfigOptions` 转为 `"true"` / `"false"` 选项；保存为字符串 `"true"` / `"false"`；恢复时校验存在于 `opt.options` 并由 `ACPClient.setConfigOption` 还原为原生布尔值发送 |
| E3   | **Model A 有参数 X，Model B 无参数 X**                                                                        | 切到 Model B 后，B 的 `configOptions` 不含 X，UI 自动移除 X 胶囊且不报错；切回 Model A 时 X 重新出现并恢复 A 之前保存的 X 值                                                   |
| E4   | **Model A 与 Model B 共有参数 X，但可选枚举不同**（如 A 支持 `max`，B 仅支持 `low/medium/high`）              | 若历史原因导致 B 下保存了 `"max"`，校验 `opt.options.some(o => o.value === val)` 不通过，安全跳过该次 RPC，保留存储记录不破坏配置                                              |
| E5   | **切换到从未设置过 `model_config` / `thought_level` 的新模型 Model C**                                        | `modelConfigOptionValues["model-c"]` 不存在：切模型时不额外调用 `setConfigOption`，保留 Agent 为 Model C 返回的默认参数；新建会话时也不受 `configOptionValues` 污染            |
| E6   | **用户从未手动切过模型，在 Agent 默认模型上直接调整 `model_config`**                                          | 通过 `resolveSessionModelId` 获取会话当前 `currentModelId`，正常将该参数写入该默认模型的 `modelConfigOptionValues` 中；新建会话恢复时也会生效                                  |
| E7   | **多标签页场景（Tab 1 模型 A，历史 Tab 2 模型 B）**                                                           | 在 Tab 2 修改 `model_config` 时，按 Tab 2 会话自身的 `currentModelId`（模型 B）存储，绝不串写到全局 `pref.modelId`（模型 A）                                                   |
| E8   | **级联依赖参数**（先出现的 P1 解锁/修改后出现的 P2）                                                          | `restorePerModelConfigOptions` 每恢复一项后重新读取最新 `genericConfigOptions` 并结合 `appliedOrAttempted` 集合继续匹配，在一轮切模型内连续恢复 P1 与 P2                       |
| E9   | **联动恢复其中一项抛错**（如 P1 失败、P2 正常）                                                               | P1 捕获异常打 `console.warn`，P2 仍继续尝试恢复；外层 `handleModelChange` 仍调用 `sendSessionMetadata` 确保 UI 同步                                                            |
| E10  | **切换模型或修改参数 RPC 失败**（`setModel` / `setConfigOption` 抛错）                                        | `catch` 记录错误且不写入错误偏好，同时补发 `sendSessionMetadata` 使 Webview 下拉框从乐观状态回滚到实际值                                                                       |
| E11  | **新会话恢复时，已保存的 `pref.modelId` 已下线**                                                              | 跳过 `setModel(pref.modelId)`，取会话当前实际模型 `currentModelId` 作为 `effectiveModelId`，避免把已下线模型的配置套用到默认模型                                               |
| E12  | **Agent 无模型 vs 模型存在但 `currentModelId` 缺失**                                                          | `!metadata?.models` 时退回读写 `configOptionValues`；`models` 存在但 `currentModelId` 为空时跳过写入，绝不污染 `configOptionValues`                                            |
| E13  | **历史加载 / 断线重连后发现原模型已失效**                                                                     | `ensureValidSessionModel` 强切到替代模型 `target.modelId` 后，排空通知并联动恢复替代模型的 `model_config` / `thought_level` 偏好                                               |
| E14  | **新建会话未等恢复完成即切模型，或极快连点 A → B → C**                                                        | `restoreSessionPreferences` 与 `handleModelChange` 共用 `sessionConfigQueues` 串行化且排空 `sessionUpdateNotifier`，`prefUpdateQueue` 保证 `globalState` 不丢写                |

---

## 5. 涉及文件与实施计划

### 5.1 文件改动清单

| 文件路径                       | 改动类型             | 具体改动内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/acp/client.ts`            | 修改                 | 1. 导出 `isModelScopedConfigOption()` 公共判定函数<br>2. 使 `updateSessionMetadataFromConfigOptions()` 返回转换结果，在 `ACPClient.setModel()` 中当响应缺失 `configOptions` 或缺少 `model` 项时兜底同步 `meta.models.currentModelId = modelId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/views/chat.ts`            | 修改                 | 1. 用 `isModelScopedConfigOption` 替换原私有 `getThoughtLevelConfigOptionIds`，安全重命名为 `getModelScopedConfigOptionIds`<br>2. 新增 `resolveSessionModelId()`、`runSessionConfigTask()`、`disposeSessionConfigQueue()`、`sessionConfigQueues`、`prefUpdateQueue`，并在 `closeSession()` / `deleteHistorySession()` / `dispose()` 中清理<br>3. 更新 `updateAgentPreference()` 接入 `prefUpdateQueue` Promise 桥接<br>4. 更新 `handleConfigOptionChange()`：在 RPC 前后捕获分类，浅拷贝删除旧同名全局键，按 `resolveSessionModelId()` 与 `!hasModels` 精确分流，接入 `sessionUpdateNotifier.waitForIdle()`，并在 `catch` 分支补发 `sendSessionMetadata` 回滚乐观 UI<br>5. 更新 `restorePerModelConfigOptions()`：过滤 `isModelScopedConfigOption`、多轮动态重读 + `appliedOrAttempted` 集合、单选项异常隔离（纯内部构建块，不重入队列）<br>6. 更新 `restoreSessionPreferences()`：接入 `runSessionConfigTask`，保留外层 `setMode` / `setModel` 异常拒绝语义，在 `setModel` 后与恢复末尾均排空通知队列，计算 `effectiveModelId`，存在模型体系时跳过全局 `configOptionValues` 中的模型作用域项<br>7. 更新 `handleModelChange()` / `handleModeChange()` 接入串行队列、`waitForIdle()` 屏障与 `catch` 回滚<br>8. 更新 `ensureValidSessionModel()`：接入串行队列、`setModel` 前先缓存 `unavailableModelId` 供提示框使用、强切后排空通知并联动恢复；在 `handleUserMessage()` 重连加载路径先 `waitForIdle()` 再补齐 `ensureValidSessionModel()` |
| `src/test/client.test.ts`      | 补充测试             | 在 `extractConfigOptions` 套件增加 `category: "model_config"`（`select` 与 `boolean`）及 `isModelScopedConfigOption` 单元测试                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/test/chat.test.ts`        | 更新并扩充           | 1. 更新 `Per-Model thought_level Preferences` 套件内全部 **6 个**既有局部测试桩（5 个 `ACPClientWithThought` + 1 个 `ACPClientWithLimitedOptions`）的 `setModel()` 同步更新 `currentModelId`<br>2. 更新第 2627-2681 行会话恢复测试的注释与调用次数断言（`getSetConfigOptionCallCount() === 1`）<br>3. 扩充 §6 所列完整测试矩阵                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/test/mocks/acp-server.ts` | 若做端到端联测需修改 | 当前 `handleSetConfigOption`（第 683-763 行）是无状态的，修改 `thought_level` 会把 `model.currentValue` 硬编码重置为 `"anthropic/claude-3-sonnet"`；若扩展 `MockACPServer` 跑多步 `setModel` + `setConfigOption` 端到端联测，需在 `this.sessions` 中按 `sessionId` 持久化当前模型与各配置项状态并添加 `model_config` 示例                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### 5.2 验证门禁（按 CI 顺序执行）

实施完成后须严格按以下顺序验证全部通过：

```bash
npm run lint
npm run check-types
npm run check-types:webview
npm test
```

---

## 6. 测试用例设计清单

在 `src/test/client.test.ts` 与 `src/test/chat.test.ts` 中需覆盖以下测试场景：

1. **分类识别、提取与元数据同步（`client.test.ts`）**：
   - `extractConfigOptions` 保留 `category: "model_config"`（覆盖 `select` 与 `boolean`）；
   - `isModelScopedConfigOption` 对 `category: "model_config"`、`category: "thought_level"`、`id: "thought_level"` 返回 `true`，对 `category: null` / `"_custom"` 返回 `false`；
   - `ACPClient.setModel()` 在响应省略 `configOptions` 或返回的 `configOptions` 遗漏 `id: "model"` 时，仍能正确更新 `meta.models.currentModelId`。
2. **按模型 ID 持久化（`chat.test.ts`）**：
   - 存在 `model_config`（含 `select` 与 `boolean`）及 `thought_level` 时，修改任一项均存入 `modelConfigOptionValues[activeModelId][configId]`，且**不再**污染 `configOptionValues`（并会清理旧同名全局键，且不原地修改源对象）；
   - 首次打开会话未切过模型直接修改 `model_config` 时，正确存入默认 `currentModelId` 名下；
   - 多 Tab 场景下（Tab 1 模型 A，Tab 2 模型 B），在 Tab 2 修改参数写入模型 B 而非全局 `pref.modelId`（模型 A）；
   - 无模型会话（`models: null`）修改 `model_config` 时退回存入 `configOptionValues`，不产生 `modelConfigOptionValues`；而 `models` 存在但 `currentModelId` 缺失时不污染 `configOptionValues`；
   - 普通非模型作用域配置（`category: null` 或 `"_env"`）只存入 `configOptionValues`，不随模型切换变更。
3. **手动切模型联动、通知屏障与失败回滚（`chat.test.ts`）**：
   - Model A（`thought_level: "high"`, `context_window: "1m"`, `fast_mode: "true"`）与 Model B（`thought_level: "low"`, `context_window: "200k"`, `fast_mode: "false"`）之间手动切换时，联动恢复目标模型的全部 `model_config` 与 `thought_level`；
   - 目标模型仅保存了 `model_config`（未保存 `thought_level`）或完全无保存偏好时，仅恢复已保存项 / 零多余 `setConfigOption` 调用；
   - 切模型后若目标模型返回的新 `configOptions` 移除了某参数、或缩小了可选列表使已保存值无效，自动跳过不报错；
   - 级联动态配置项（设置参数 1 后才在 `configOptions` 中出现的参数 2）在同一轮切换中被正确恢复；
   - `setModel` 期间 `sessionUpdateNotifier` 队列中积压带旧默认值的 `config_option_update` 时，`waitForIdle()` 屏障保证其不会滞后覆写已恢复的偏好；
   - 某项 `setConfigOption` 抛出异常时，其余参数继续恢复且 `sendSessionMetadata` 正常派发至 Webview；
   - `handleModelChange` / `handleConfigOptionChange` 的核心 `setModel` / `setConfigOption` 抛错时，`catch` 分支不写偏好并派发 `sendSessionMetadata` 回滚乐观 UI；
   - 快速连续触发两次 `handleModelChange`（A → B → C），`await` 等待实际执行完成且按序收敛到模型 C；并发调用 `updateAgentPreference` 不丢失任一方更新。
4. **会话恢复、重连与失效模型回退（`chat.test.ts`）**：
   - 新建会话执行 `restoreSessionPreferences` 时，Model A 保存的 `model_config` / `thought_level` 不会因全局 `configOptionValues` 泄漏给切换到的新模型 Model B，且仅发 1 次有效 `setConfigOption`；
   - 保留 `restoreSessionPreferences` 在 `setMode` 失败时向调用方 reject 的既有契约；
   - `createNewSession` 恢复与用户随后手动切模型并发时通过 `sessionConfigQueues` 有序执行且不自死锁；
   - 当存储的 `pref.modelId` 已不在 `availableModels` 中时，`restoreSessionPreferences` 使用当前实际默认模型恢复其对应偏好，而非错用下线模型的偏好；
   - `ensureValidSessionModel` 将已失效历史会话（以及 `handleUserMessage` 重连加载后的会话）强切到替代模型后，提示框仍准确显示旧的 `unavailableModelId`，并同步联动恢复替代模型的 `model_config` / `thought_level` 偏好。
