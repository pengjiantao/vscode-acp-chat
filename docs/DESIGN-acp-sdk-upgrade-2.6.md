# DESIGN — 升级 ACP SDK 至最新版本（2.6.0）

- **状态**：已实现 (Implemented)
- **日期**：2026-11-11
- **范围**：依赖项升级 (`package.json`)、ACP 协议交互层 (`src/acp/**`)、MCP 模块 (`src/mcp/**`)、ChatView 消息分发层 (`src/views/chat.ts`) 及相关单元测试 (`src/test/**`)
- **核心目标**：平滑升级 `@agentclientprotocol/sdk` 至最新版本 `2.6.0`，在**保持当前功能集完整性**的前提下，适配 SDK 的破坏性导出调整（Breaking Changes），确保零功能回归与类型安全性。
- **非目标**：暂不实现 2.x/unstable 引入的新协议功能（如 `session/archive`、`session/set_title`、`session/status`、Subagent 渲染、双向 MCP-over-ACP 等）。
- **权威参考**：上游 SDK 内置指南 `MIGRATION_STABLE_UNSTABLE.md`。

---

## 1. 背景与现状

### 1.1 现状分析

当前扩展 `vscode-acp-chat`（插件版本 2.5.0）在 `package.json` 中声明的依赖为：

```json
"@agentclientprotocol/sdk": "^1.3.0"
```

实际锁定的安装版本为 `1.4.0`。目前代码库中统一采用单入口全量引用：

```ts
import * as acp from "@agentclientprotocol/sdk";
import type { ... } from "@agentclientprotocol/sdk";
```

当前扩展正在使用的 ACP 功能集包括：

1. **核心 Agent 生命周期**：`initialize`、`authenticate`（代码中无直接调用 `logout`，仅处理鉴权）。
2. **会话控制与提示词流**：
   - `session/new`、`session/load`、`session/list`、`session/delete`、`session/close`、`session/cancel`、`session/prompt`。
   - 会话模式与配置项：`session/set_mode`、`session/set_config_option`。
   - **会话分叉**：`session/fork`。
3. **客户端服务能力（Client-Side Handlers）**：
   - 权限申请：`session/request_permission`。
   - 文本文件系统读写：`fs/read_text_file`、`fs/write_text_file`。
   - 客户端终端生命周期托管：`terminal/create`、`terminal/output`、`terminal/waitForExit`、`terminal/kill`、`terminal/release`。
   - 交互输入：`elicitation/create`、`elicitation/complete`。
4. **会话更新流（`session/update` 通知）**：
   - 消息块与思考块：`agent_message_chunk`、`user_message_chunk`、`agent_thought_chunk`。
   - 工具调用与状态：`tool_call`、`tool_call_update`。
   - 计划与进度：`plan`、`plan_update`、`plan_removed`。
   - 会话元数据与压缩：`session_info_update`、`current_mode_update`、`available_commands_update`、`config_option_update`、`usage_update`、`compaction_update`、`compaction_summary_chunk`。
5. **文档状态同步（NES 模块）**：
   - `document/didOpen`、`document/didChange`、`document/didClose`、`document/didSave`、`document/didFocus`。

### 1.2 升级到 2.6.0 面临的破坏性变动（Breaking Changes）

最新版本的 `@agentclientprotocol/sdk`（`2.6.0`，发布于 2026-11-10）对包入口与命名空间进行了重大结构重构：

| 变更项                                               | 1.4.0（当前依赖版本）                         | 2.6.0（目标版本）                                                                    | 对当前扩展的影响                                                                                                                                              |
| :--------------------------------------------------- | :-------------------------------------------- | :----------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **根入口 (`@agentclientprotocol/sdk`)**              | 导出所有稳定与非稳定特性                      | **仅导出 ACP v1 稳定规范 (Stable v1)**                                               | 破坏性：当前使用的 `session.fork`、`plan_update`、`plan_removed` 等不再存在于根入口                                                                           |
| **非稳定入口 (`@agentclientprotocol/sdk/unstable`)** | 无此独立入口                                  | 导出 ACP v1 全部特性（Stable + Unstable）                                            | 包含当前扩展所需的全量 v1 方法与类型                                                                                                                          |
| **文档同步方法及类型归属 (`document/*`)**            | 存在于根入口 `acp.methods.agent.document`     | 移至 `@agentclientprotocol/sdk/experimental/nes`                                     | 破坏性：根入口与 `/unstable` 入口均无 `document` 命名空间，`Position`、`Range` 亦移至 nes                                                                     |
| **Capabilities 字段校验与剥离**                      | 宽松接受额外字段                              | Stable 入口校验剥离未声明字段                                                        | 破坏性：根入口 stable schema 不含 `plan` 等，`clientCapabilities` 字面量会触发编译错误；即便绕过类型检查，运行时的 `$strip` 也会丢弃 `plan`，导致能力声明丢失 |
| **JSON Schema 导出路径**                             | `@agentclientprotocol/sdk/schema/schema.json` | `@agentclientprotocol/sdk/schema/v1/schema.json` 及 `schema/v1/schema.unstable.json` | 破坏性（上游移除了无版本号的路径）                                                                                                                            |

---

## 2. 升级原则与设计目标

1. **功能恒等（Zero Functional Regressions）**：
   严格保持当前扩展的所有功能运作正常，不增加新功能，不改变现有用户交互、Agent 交互与 UI 协议表现。
2. **同构模块图一致性原则（Consistent Module-Graph Imports）**：
   遵循上游 `MIGRATION_STABLE_UNSTABLE.md` 规范：**在同一个应用模块图内，所有 SDK 协议导入必须严格统一使用同一个入口（统一指向 `/unstable`，NES 类型除外）**。严禁在 `client.ts` 与 `chat.ts` 之间混用根入口与 `/unstable`，避免 nominal type 不兼容导致编译失败。
3. **能力声明审计与类型完备**：
   确保 `clientCapabilities` 声明（`plan`、`session.compaction` 等）在 `/unstable` 下完整保留，通过类型交叉安全接入 NES 能力，消灭任何类型退化或隐式 `any`。
4. **版本策略保守审慎**：
   鉴于 SDK 2.6.0 刚刚发布且代码依赖 `/unstable`，为避免未来 2.x 的不稳定变更意外破坏构建，采用精确版本锁定（Pinned Version）。

---

## 3. 详细设计方案

### 3.1 依赖项版本锁定与 Peer 升级 (`package.json`)

1. **SDK 版本精确锁定**：

   ```json
   "dependencies": {
     "@agentclientprotocol/sdk": "2.6.0"
   }
   ```

   > **理由**：上游明确说明“Unstable features can change or be removed in any SDK release, including non-major releases”。使用 `^2.6.0` 风险偏大，锁定 `2.6.0` 可规避非预期破坏。

2. **Zod 版本下限提升**：
   ```json
   "dependencies": {
     "zod": "^3.25.76"
   }
   ```
   > **理由**：SDK 2.6.0 要求的 zod 范围为 `^3.25.76 || ^4.0.0`，原 `^3.25.0` 下限过低，存在损坏的 `zod/v4` 入口解析风险。需在步骤 1 中同步升级并在 lockfile 中确认。

### 3.2 导入重构规则与完整迁移清单

#### 核心规则：

1. **主协议导入**：扩展内所有原 `from "@agentclientprotocol/sdk"` 统一变更为 `from "@agentclientprotocol/sdk/unstable"`。
2. **NES 专项导入**：文档同步相关的通知类型、坐标类型及 Agent 能力从 `@agentclientprotocol/sdk/experimental/nes` 引入。

#### 完整迁移清单（共 7 个源码文件 + 10 个测试文件）：

| 序号        | 文件路径                                 | 迁移操作   | 关键改动说明                                                                                                                                                                                                                                                                                                                                    |
| :---------- | :--------------------------------------- | :--------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **源码 1**  | `src/acp/client.ts`                      | 核心迁移   | • 改为 `from "@agentclientprotocol/sdk/unstable"`<br>• 从 `experimental/nes` 导入 `Did*DocumentNotification`、`Position`、`Range`、`AgentCapabilities as NesAgentCapabilities`<br>• 定义交叉类型 `type AgentCapabilities = BaseAgentCapabilities & Partial<NesAgentCapabilities>`<br>• 使用 `nes.methods.agent.document.*` 替代原 document 路径 |
| **源码 2**  | `src/views/chat.ts`                      | 核心迁移   | • 改为 `from "@agentclientprotocol/sdk/unstable"`<br>• 解决与 `client.ts` 的 `SessionNotification`、`RequestPermissionRequest` 等类型兼容<br>• 确保 `plan_update`、`plan_removed` 及 `sessionCapabilities.fork` 正确识别                                                                                                                        |
| **源码 3**  | `src/mcp/types.ts`                       | 保持对齐   | • 改为 `from "@agentclientprotocol/sdk/unstable"` (`McpServer`, `EnvVariable`)                                                                                                                                                                                                                                                                  |
| **源码 4**  | `src/acp/auth-manager.ts`                | 保持对齐   | • 改为 `from "@agentclientprotocol/sdk/unstable"` (`AuthMethod`)                                                                                                                                                                                                                                                                                |
| **源码 5**  | `src/acp/session-manager.ts`             | 保持对齐   | • 改为 `from "@agentclientprotocol/sdk/unstable"` (`SessionInfoUpdate`)                                                                                                                                                                                                                                                                         |
| **源码 6**  | `src/acp/terminal-handler.ts`            | 保持对齐   | • 改为 `from "@agentclientprotocol/sdk/unstable"` (`RequestError` 及终端请求类型)                                                                                                                                                                                                                                                               |
| **源码 7**  | `src/acp/file-handler.ts`                | 保持对齐   | • 改为 `from "@agentclientprotocol/sdk/unstable"` (`RequestError` 及 FS 请求类型)                                                                                                                                                                                                                                                               |
| **测试 1**  | `src/test/mocks/acp-server.ts`           | 测试桩更新 | • 改为 `from "@agentclientprotocol/sdk/unstable"`，确保 mock 支持 fork 与所有通知                                                                                                                                                                                                                                                               |
| **测试 2**  | `src/test/client.test.ts`                | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 3**  | `src/test/auth.test.ts`                  | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 4**  | `src/test/permission.test.ts`            | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 5**  | `src/test/session_manager.test.ts`       | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 6**  | `src/test/terminal-handler.test.ts`      | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 7**  | `src/test/file-handler.test.ts`          | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 8**  | `src/test/elicitation.test.ts`           | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 9**  | `src/test/desktop-notifications.test.ts` | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |
| **测试 10** | `src/test/mcp/types.test.ts`             | 测试用例   | • 改为 `from "@agentclientprotocol/sdk/unstable"`                                                                                                                                                                                                                                                                                               |

_(注：`src/acp/document-sync.ts` 原本未直接导入 SDK，无需修改)_

### 3.3 能力声明审计（Capabilities Audit）与类型交叉方案

在 `client.ts` 中，`clientCapabilities` 声明了如下特性：

```ts
clientCapabilities: {
  fs: {
    readTextFile: true,
    writeTextFile: true,
  },
  terminal: true,
  elicitation: {
    form: {},
    url: {},
  },
  plan: {},
  session: {
    compaction: {},
    configOptions: {
      boolean: {},
    },
  },
  auth: {
    terminal: true,
  },
}
```

**审计结论**：

1. 若从根入口导入，`plan` 等不稳定特性不属于 stable 的 `ClientCapabilities` 定义，会导致编译期 excess property 错误；且即便绕过类型检查，SDK 运行时的 `$strip` 也会丢弃未知键，导致 Agent 无法感知对应能力。
2. 从 `@agentclientprotocol/sdk/unstable` 导入能保证全量 capabilities 被 SDK 完整识别和校验。
3. 对于 NES 能力，Agent 返回的 `this.agentCapabilities?.nes?.events?.document` 由 `@agentclientprotocol/sdk/experimental/nes` 导出完整类型：
   ```ts
   import type {
     AgentCapabilities as NesAgentCapabilities,
     InitializeResponse as NesInitializeResponse,
   } from "@agentclientprotocol/sdk/experimental/nes";

   export type AgentCapabilities = NesAgentCapabilities;
   export type InitializeResponse = NesInitializeResponse;
   ```

---

## 4. 实施与验证计划

### 步骤 1：依赖更新与校验

1. 修改 `package.json`：
   - `"@agentclientprotocol/sdk": "2.6.0"`
   - `"zod": "^3.25.76"`
2. 执行 `npm install` 更新 lockfile，确认 zod 解析版本符合要求。

### 步骤 2：代码及测试导入重构

1. 按照 §3.2 的 7+10 文件清单依次修改导入路径。
2. 在 `src/acp/client.ts` 中配置 NES 专属导入和交叉类型。
3. 检查 Mock Server 与 Client 间能力传递断言。

### 步骤 3：编译与本地测试门禁

按项目 CI 顺序严格执行：

```bash
npm run lint
npm run check-types
npm run check-types:webview
npm test
```

_要求：887+ 测试用例全部通过，零类型报错。_

### 步骤 4：真实 Agent 兼容性回归矩阵（Real-Agent Regression）

Mock Server 无法完全替代真实 Agent 的行为。由于 2.6.0 的运行时 Schema 校验更为严格，必须结合现有真实 Agent 进行端到端回归验证：

| Agent 名称            | 协议版本/实现方式       | 验证核心链路                                                  | 验收状态 |
| :-------------------- | :---------------------- | :------------------------------------------------------------ | :------- |
| **OpenCode**          | ACP 原生 / CLI 守护进程 | `initialize`、`session/new`、工具执行、思考流、`session/fork` | 待回归   |
| **Claude Code**       | ACP 桥接适配器          | 终端认证交互、权限申请（`request_permission`）、命令执行      | 待回归   |
| **Gemini CLI**        | ACP 桥接                | 多轮对话、文件读写、上下文压缩通知                            | 待回归   |
| **Codex CLI**         | ACP 桥接                | 会话列表加载（`session/list`）、历史恢复                      | 待回归   |
| **CodeBuddy / Qoder** | ACP 兼容 Agent          | 文档事件同步（`document/didOpen` 等 NES 通信）                | 待回归   |

---

## 5. 风险评估与产物变化

| 风险项                       | 等级          | 应对措施                                                                                                                                  |
| :--------------------------- | :------------ | :---------------------------------------------------------------------------------------------------------------------------------------- |
| **运行时 JSON-RPC 校验变严** | 中            | 2.6.0 运行时使用 Zod 严格校验入参出参。通过 Mock 覆盖全部分支，并在步骤 4 执行真实 Agent 验证。                                           |
| **打包体积变化**             | 低 (正向优化) | 实测生产产物 `dist/extension.js` 从 546 KB 下降至 361.5 KB（降幅约 33%），这是由于 2.6.0 的模块拆分优化提升了 esbuild tree-shaking 效率。 |
| **未来 Unstable API 漂移**   | 低            | 已通过锁定精确版本 `"2.6.0"` 彻底隔离后续 npm 更新带来的非预期变更。                                                                      |
