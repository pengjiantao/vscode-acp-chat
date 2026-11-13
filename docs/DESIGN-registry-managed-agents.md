# DESIGN — 基于 ACP Registry 的 Agent 动态元数据、托管安装、图标与版本更新机制

- **状态**：已评审修订 (Reviewed)
- **日期**：2026-11-13
- **范围**：
  - Registry 同步、解析与缓存 (`src/acp/registry.ts` [新增])
  - 插件托管下载、安装、卸载、更新与旧版本清理 (`src/acp/agent-installer.ts` [新增])
  - Agent 配置、历史 ID 迁移映射、冲突校验与状态解析 (`src/acp/agents.ts`, `src/acp/agent-validator.ts`)
  - 进程池、连接层、终端认证与会话存储适配 (`src/acp/agent-pool.ts`, `src/acp/client.ts`, `src/acp/session-manager.ts`, `src/acp/auth-manager.ts`)
  - 扩展启动集成、命令与配置项 (`src/extension.ts`, `package.json`)
  - QuickPick 图标、安装/卸载/更新交互与 Welcome 引导 (`src/views/chat.ts`, `src/views/webview/`, `media/main.css`)
  - 单元测试与集成测试 (`src/test/agents.test.ts`, `src/test/client.test.ts`, 新增 registry / installer 测试)
- **核心目标**：
  1. 移除 `src/acp/agents.ts` 中硬编码的 `AGENTS` 列表，改为从 `https://github.com/agentclientprotocol/registry.git` 拉取官方 ACP Agent 元数据、分发/安装定义与 SVG 图标。
  2. 保留 `vscode-acp-chat.customAgents` 自定义配置能力，且**彻底禁止**自定义 Agent 与内置 Registry Agent 之间互相覆盖。
  3. 在新建会话列表 (`showNewChatQuickPick`) 与安装列表 (`showInstallableAgentsQuickPick`) 中展示 Agent 专属图标（自定义 Agent 展示通用图标）。
  4. 启动时后台静默尝试拉取 Registry 更新，失败仅打印警告日志、不打扰用户，保留并继续使用旧缓存。
  5. 内置 Registry Agent **不再使用用户本地 `$PATH` 安装**，改由插件下载安装到插件托管隔离目录。
  6. 实现版本更新检测与一键更新按钮，以及安装新版本后**最多保留 1 个最近旧版本、自动清理其余旧版本**的生命周期机制。

---

## 1. 背景与现状分析

### 1.1 当前实现痛点

1. **硬编码维护成本高**：`src/acp/agents.ts` 中硬编码了 17 个 `AGENTS` 条目，版本、包名、启动参数、平台兼容性变化都需要发布新版本插件才能跟进。
2. **自定义与内置互相覆盖导致语义混乱**：当前 `getMergedAgents()` 使用 `{ ...builtin, ...custom }` 将相同 `id` 的自定义项合并覆盖内置项，`getMissingBuiltinAgents()` 也会屏蔽被同 ID 覆盖的内置 Agent。当内置 Agent 迁移至上游 Registry 动态拉取后，同 ID 互相覆盖会导致版本追踪、托管安装状态、图标归属和会话历史归因产生歧义。
3. **强依赖用户手动预装与 `$PATH` 探测**：当前内置 Agent 通过 `isCommandAvailable()` 扫描 `$PATH` / 全局 bin 目录，或通过 `npx -y ...@latest` 运行；安装界面仅能复制 `npm install -g` 命令或打开官网，无法开箱即用，也无法感知和执行版本升级。
4. **列表缺少视觉辨识度**：`showNewChatQuickPick()` 与 `showInstallableAgentsQuickPick()` 均未设置 `QuickPickItem.iconPath`。

### 1.2 上游 ACP Registry 仓库结构 (`agentclientprotocol/registry`)

对 `https://github.com/agentclientprotocol/registry.git`（及其 `agent.schema.json`、`FORMAT.md`、`.github/workflows/build_registry.py`）的实地调研确认如下结构与约束：

- **目录布局**：仓库根目录下每个 Agent 独占一个子目录 `<agent-id>/`，包含：
  - `<agent-id>/agent.json`：Agent 元数据清单（需满足 `id === dirName` 且匹配 `^[a-z][a-z0-9-]*$`）。
  - `<agent-id>/icon.svg`：必需的 Agent 图标文件，规范要求 `16×16` 方形 SVG，且**单色使用 `currentColor`** 以适配明暗主题。
- **核心字段 (`agent.json`)**：
  - `id`, `name`, `version` (`^[0-9]+\.[0-9]+\.[0-9]+$`), `description`, `repository?`, `website?`, `authors?`, `license?`, `license_url?`, `icon?`, `preview?`
  - `distribution`（至少包含以下一种）：
    - `binary`：按平台键映射 `{ archive, sha256?, cmd, args?, env? }`，平台键枚举为：`darwin-aarch64`, `darwin-x86_64`, `linux-aarch64`, `linux-aarch64-musl`, `linux-x86_64`, `linux-x86_64-musl`, `windows-aarch64`, `windows-x86_64`。归档格式包括 `.zip`、`.tar.gz`、`.tgz`、`.tar.bz2`、`.tbz2` 以及**裸可执行文件**（如直接下载 `.exe` 或 Linux 二进制文件，无压缩包包装）。
    - `npx`：`{ package, args?, env? }`（如 `@agentclientprotocol/claude-agent-acp@0.107.0`）。
    - `uvx`：`{ package, args?, env? }`（注意实测存在 `pkg==ver` 如 `fast-agent-acp==0.10.1` 与 `pkg@ver` 如 `minion-code@0.1.44` 两种写法）。

---

## 2. 总体架构设计

将原本单文件 `src/acp/agents.ts` 拆分为职责清晰的四层：

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         UI & Extension Layer                            │
│  src/extension.ts (启动初始化、后台 sync、命令注册)                      │
│  src/views/chat.ts (New Session / Install Agents QuickPick + 图标/更新) │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
┌───────────────────────────────▼─────────────────────────────────────────┐
│                       Agent Catalog & Policy Layer                      │
│  src/acp/agents.ts          - 合并无冲突的 Registry + Custom 视图        │
│  src/acp/agent-validator.ts - 校验 Custom 字段 + 禁止与 Registry ID 冲突 │
└───────────────┬───────────────────────────────┬─────────────────────────┘
                │                               │
┌───────────────▼─────────────┐   ┌─────────────▼─────────────────────────┐
│  RegistryService            │   │  AgentInstaller                       │
│  src/acp/registry.ts        │   │  src/acp/agent-installer.ts           │
│  - git clone/fetch 同步     │   │  - 平台/libc 匹配与分发优先级选择      │
│  - tarball HTTP 降级拉取    │   │  - binary/npx/uvx 隔离下载安装         │
│  - agent.json 解析与缓存    │   │  - SHA-256 校验 & 安全解压             │
│  - SVG 图标明暗主题物化     │   │  - 版本更新 & 最多保留1个旧版本清理    │
└─────────────────────────────┘   └───────────────────────────────────────┘
                │                               │
                └───────────────┬───────────────┘
                                ▼
             context.globalStorageUri (磁盘持久化存储)
             ├── registry/
             │   ├── repo/          (git shallow clone 工作区)
             │   ├── cache/
             │   │   ├── index.json (原子写入的已解析 Registry 快照)
             │   │   └── icons/     (<id>.light.svg, <id>.dark.svg)
             └── agents/
                 └── <agentId>/
                     ├── install.json        (版本与路径清单)
                     └── versions/
                         ├── <currentVer>/   (当前活跃版本)
                         └── <prevVer>/      (最多保留1个最近旧版本)
```

---

## 3. 详细模块设计

### 3.1 Registry 同步、解析与缓存 (`src/acp/registry.ts`)

#### 3.1.1 存储结构

所有缓存统一放在 `context.globalStorageUri` 下（避免写入 `globalState` 导致 VS Code 设置同步/序列化膨胀）：

- `<globalStorage>/registry/repo/`：Git 浅克隆仓库目录。
- `<globalStorage>/registry/cache/index.json`：解析并校验后的 Registry 快照（含 `fetchedAt`、`commitSha`、`agents: RegistryAgentEntry[]`）。
- `<globalStorage>/registry/cache/icons/<agentId>.light.svg` 与 `<agentId>.dark.svg`：从 `<repo>/<agentId>/icon.svg` 转换生成的双主题图标文件。

#### 3.1.2 同步流程与容错策略

1. **启动即读缓存（零阻塞）**：
   - `RegistryService.initialize()` 在 `activate()` 时优先从 `cache/index.json` 同步/快速读取已有缓存到内存；若缓存文件不存在或损坏，初始化为空列表 `[]`（不阻塞激活，不弹窗）。
2. **后台静默拉取更新**：
   - `activate()` 触发 `void registryService.syncInBackground()`（单飞锁 `pendingSyncPromise` 去重，防止并发重复拉取）。
   - **主路径（Git 浅拉取）**：
     - 仓库地址取自配置 `vscode-acp-chat.registryUrl`（默认 `"https://github.com/agentclientprotocol/registry.git"`）。
     - 环境变量强制注入 `GIT_TERMINAL_PROMPT=0`、`GIT_ALLOW_PROTOCOL=https:http`（单测显式放行时才允许 `file`）与超时期限（如 20s），防止私有代理/凭证阻塞及恶意 URL 触发 `ext::` 命令执行。
     - 若 `repo/.git` 已存在：先通过 `git -C <repo> remote get-url origin` 对比当前配置的 `registryUrl`，**若发生变更则按重新克隆流程覆盖旧仓库**。
     - 若需克隆新仓库：先克隆到临时目录 `repo.staging-<ts>`：`git clone --depth 1 --single-branch <url> <stagingDir>`；替换 `repo/` 时（Windows / POSIX 非空目录不允许 `rename` 直接覆盖），采用三步安全替换：`rename(repo, repo.old-<ts>)` → `rename(repo.staging-<ts>, repo)` → 异步 `rm(repo.old-<ts>, { recursive: true, force: true })`（遇到 `EBUSY` 忽略并在下次启动时重试清理）。
     - 若 `repo/.git` 已存在且 URL 未变：执行 `git -C <repo> fetch --depth 1 origin`；对比 `git rev-parse HEAD` 与 `git rev-parse FETCH_HEAD`，若 commit 一致则直接跳过文件重建；若不同则 `git -C <repo> reset --hard FETCH_HEAD`。
   - **降级路径（无 `git` 环境）**：
     - 若宿主环境 `git` 命令不可用（`ENOENT`），当 `registryUrl` 为 GitHub `.git` 地址时，自动推导出归档地址 `https://codeload.github.com/<owner>/<repo>/tar.gz/HEAD`（兼容默认分支为 `main` 或 `master` 的仓库），通过 Node 原生 `https` 流下载并安全解压提取 `<agentId>/agent.json` 与 `<agentId>/icon.svg` 到临时目录后完成原子解析。
3. **失败行为严格收敛**：
   - 无论网络不可达、Git 失败、HTTP 超时还是下载中断，**仅通过 `console.warn`（及可选专属 OutputChannel）打印警告日志**。
   - **严禁**调用 `vscode.window.showErrorMessage` / `showWarningMessage` 或向 webview `postMessage` 发送任何错误通知。
   - 若已有旧缓存，旧缓存原封不动继续服务；只有当整个新快照解析、图标生成全部完成后，才通过写临时文件 + `fs.rename` 原子覆盖 `cache/index.json`。

#### 3.1.3 清单解析与容错

- 遍历仓库根目录，跳过隐藏目录（`.` 开头）及非目录项；仅处理包含 `agent.json` 的子目录。
- 使用 Zod Schema 校验单条 `agent.json`：
  - 校验 `id`、`name`、`version`、`description`、`distribution` 必填且类型合法，且 `entry.id === dirName`。
  - 单个损坏或格式异常的 `agent.json` 仅打印 `console.warn` 并跳过，不得连带导致整个 Registry 加载失败。
- `preview` 通道处理：默认只读取稳定版字段（顶层 `version` 与 `distribution`），忽略 `preview` 字段。
- **扩展运行提示 (`AGENT_RUNTIME_HINTS`)**：
  - 沿用 `DESIGN-agent-process-mode.md` 的稳定性经验，Registry 上游 `agent.json` 不包含扩展特有的进程池隔离字段。可在 `src/acp/agents.ts` 保留轻量级纯 hints 映射（非 Agent 定义列表，仅补充运行时行为参数，例如 `codebuddy-code: { processMode: "isolated" }`），缺省一律为 `"shared"`。

---

### 3.2 Agent 图标机制 (`QuickPickItem.iconPath`)

#### 3.2.1 `currentColor` SVG 在 QuickPick 中的主题适配问题

调研实测 `agentclientprotocol/registry` 中的 `icon.svg`（如 `opencode/icon.svg`）均使用 `fill="currentColor"` / `stroke="currentColor"`。
然而在 VS Code `QuickPickItem.iconPath` 中传入 `vscode.Uri.file(icon.svg)` 时，VS Code 通过 `<img>` / CSS `background-image` 渲染外部 SVG 资源；独立 SVG 文档内部的 CSS `currentColor` **不会**继承外部工作台文字颜色，会默认回退为 `#000000`（纯黑），导致在 Dark 主题下图标完全不可见。

#### 3.2.2 解决方案：双主题 SVG 物化与回退策略

1. **Built-in Registry Agent 图标**：
   - 在 `RegistryService` 刷新快照时，读取 `<agent-id>/icon.svg`。
   - **安全清洗（强校验）**：物化前严格校验 SVG 内容：
     - 确认存在 `<svg` 根节点，且总大小在合理上限内（如 ≤ 256 KB）。
     - **拒绝**包含 `<!DOCTYPE`、`<!ENTITY`、`<script`、`<foreignObject`、任意内联事件属性（`\bon[a-z]+\s*=`）以及外链/危险 URI Scheme（`javascript:`、`data:`、`http://`、`https://` in `href`/`xlink:href`/`src`/`url(...)`）；校验失败则直接丢弃并回退通用图标。
   - **双主题着色素化**：
     - 若 SVG 包含 `currentColor`（大小写不敏感）：分别替换为 `#424242`（`.light.svg`）与 `#C5C5C5`（`.dark.svg`）。
     - 若 SVG **不含 `currentColor`**，且根节点及图形元素均未显式声明 `fill` / `stroke`（例如仅依赖浏览器默认黑色填充的纯轮廓图标）：注入对应主题 `fill="#424242"` / `fill="#C5C5C5"` 到 `<svg>` 根节点，防止暗色主题下变成黑底黑图不可见。
     - 若 SVG 本身已带明确固定色彩（如彩色品牌 logo），`light` 与 `dark` 共用原安全清洗后的图标文件。
   - 构建 `QuickPickItem` 时必须通过 **`vscode.Uri.joinPath(globalStorageUri, ...)`**（而非 `vscode.Uri.file(...)`）构造 `{ light, dark }` URI，以兼容 VS Code Remote-SSH / WSL 等远程扩展宿主场景。
   - 若某 Registry Agent 缺少 `icon.svg` 或校验失败，回退为通用图标 `new vscode.ThemeIcon("robot")`。
2. **自定义 Agent 通用图标**：
   - 所有 `custom: true` 的自定义 Agent 统一使用通用图标：`new vscode.ThemeIcon("robot")`（与 `package.json` 中 `selectAgent` 命令的 `"$(robot)"` 图标保持视觉一致）。
3. **展示位置**：
   - **新建会话 Agent 列表 (`showNewChatQuickPick`)**：每条可选 Agent 均设置对应的 `iconPath`（Registry Agent 显示自身专属图标，Custom Agent 显示 `$(robot)`）。
   - **安装/更新 Agent 列表 (`showInstallableAgentsQuickPick`)**：每条 Registry Agent 均设置对应的 `iconPath`。

---

### 3.3 自定义 Agent 保留与禁止互相覆盖 (`src/acp/agents.ts` & `src/acp/agent-validator.ts`)

#### 3.3.1 核心规则变更

- **保留配置**：完整保留 `vscode-acp-chat.customAgents` 设置（`id`, `name`, `command`, `args`, `env?`, `processMode?`）。
- **禁止互相覆盖**：
  1. 内置 Registry Agent 与 Custom Agent **彼此完全独立**，不再执行 `{ ...builtin, ...custom }` 合并。
  2. Built-in Registry Agent 只由 `RegistryService` + `AgentInstaller` 驱动；Custom Agent 只由 `vscode-acp-chat.customAgents` + `isCommandAvailable(command)` 驱动。
  3. **ID 冲突处理与校验边界（关键契约）**：
     - `validateAgents(customAgents, registryIds)` **仅校验并过滤 `customAgents` 原数组**，绝不能对合并后的全表按 `id` 过滤（避免未安装的 Registry Agent 因 `command === ""` 被误判，或 Custom 与 Registry 冲突时误杀同 ID 的内置 Registry Agent）。
     - 若某个 `customAgents` 条目的 `id` 与任一已加载的 Registry Agent `id` 相同：判定该 Custom 条目**校验失败**（错误信息：`Custom agent id "${id}" conflicts with a built-in registry agent. Overriding built-in agents is not supported; please use a unique id.`），**仅过滤掉该冲突 Custom 条目**，并通过现有的 `showValidationWarnings()` 提示用户修改配置。内置 Registry Agent 保持原样不受任何影响。
     - 若 `customAgents` 内部存在重复 `id`：仅保留首次出现的有效条目，后续重复条目标记校验失败并提示警告，避免列表中出现重复 ID 导致会话路由错乱。
  4. **旧内置 ID 向后兼容与迁移映射 (`LEGACY_AGENT_ID_ALIASES`)**：
     - 针对历史硬编码 ID 与上游 Registry ID 不一致的情况（如 `claude-code` → `claude-acp`、`codex` → `codex-acp`、`amp` → `amp-acp`、`augment` → `auggie`、`codebuddy` → `codebuddy-code`），维护 `LEGACY_AGENT_ID_ALIASES` 映射表及 `resolveCanonicalAgentId(agentId)`。
     - **优先级规则**：若用户在 `customAgents` 中显式配置了同名旧 ID（如自定义 `claude-code`），优先按 Custom Agent 解析，不触发别名重定向；否则自动映射到对应的规范 Registry ID。
     - 迁移覆盖范围：
       - `AGENT_RUNTIME_HINTS` 使用规范 ID（如 `"codebuddy-code": { processMode: "isolated" }`）。
       - `SELECTED_AGENT_KEY`、`AGENT_PREFS_KEY` 读取时自动解析别名并回写规范 ID（或兼容读取）；`PromptHistoryStore` 在新规范 ID 无记录时回退读取旧 ID 历史。
       - `LocalSessionManager` 新增 `discoverStoredAgentIds()` 从 `globalState` 存储键扫描真实存在历史会话的 `agentId`，`ChatViewProvider.listAllSessions()` 合并当前 `agents` 与存储中已发现的 `agentIds`（使未安装或已重命名的旧 Agent 历史会话仍完整可见）。用户点击加载已卸载 Registry Agent 的历史会话时，弹出带 `Install Agent` 按钮的提示，引导安装后继续恢复会话。
  5. 修改 `package.json` 中 `vscode-acp-chat.customAgents.description`，移除原有的“with custom agents taking precedence for matching IDs”描述，明确说明“Custom agent IDs must be unique and cannot override built-in registry agents”。

#### 3.3.2 统一数据模型 (`AgentConfig` / `AgentWithStatus`)

```ts
export type AgentSource = "registry" | "custom";

export interface AgentConfig {
  id: string;
  name: string;
  source: AgentSource;
  command: string; // custom: 用户配置；registry: 已安装版本的可执行文件绝对路径（未安装时为空字符串）
  args: string[];
  env?: Record<string, string>;
  custom?: boolean; // source === "custom" 时为 true（保持已有判断兼容）
  description?: string;
  homepage?: string; // 优先 website，回退 repository
  repository?: string;
  version?: string; // registry: 当前已安装版本；未安装时为 undefined
  latestVersion?: string; // registry: 远程最新稳定版本号
  updateAvailable?: boolean; // registry: installed && compareSemver(latestVersion, version) > 0
  supportedOnPlatform?: boolean; // registry: 当前 OS/arch/libc 是否有可用分发方式
  distributionType?: "binary" | "npx" | "uvx"; // 选中的分发方式
  iconPaths?: { light: string; dark: string }; // registry 图标本地绝对路径
  processMode?: AgentProcessMode;
}

export interface AgentWithStatus extends AgentConfig {
  available: boolean; // registry: 插件已安装且入口文件存在；custom: isCommandAvailable(command)
}
```

> **重要语义变更**：对于 `source === "registry"` 的 Agent，`available` **不再**调用 `isCommandAvailable()` 去检测用户本地 `$PATH`！即使用户本机全局装过 `opencode` 或 `gemini`，只要插件自身未下载安装该 Agent，其在插件内就视为未安装（`available: false`），必须通过插件安装后才能启动。

---

### 3.4 插件托管下载与安装 (`src/acp/agent-installer.ts`)

#### 3.4.1 目录与清单设计

插件将所有托管 Agent 安装在 `<globalStorage>/agents/` 下：

```
<globalStorage>/agents/
└── <agentId>/
    ├── install.json              # 安装状态元数据（原子写入）
    └── versions/
        ├── 2.2.7/                # 当前激活版本目录
        │   └── opencode.exe      # (binary) 或 node_modules/ (npx) 或 venv/bin/ (uvx)
        └── 2.2.6/                # 保留的最近1个旧版本目录
```

`install.json` 数据结构：

```ts
export interface InstalledVersionRecord {
  version: string;
  distributionType: "binary" | "npx" | "uvx";
  platformTarget?: string; // 如 "windows-x86_64"
  command: string; // binary/uvx 为相对于 versionDir 的路径或绝对路径；npx 为 entryScript 相对路径（配合 nodePath 回退）
  entryScript?: string; // npx 入口脚本相对于 versionDir 的路径（运行时优先通过 bin-paths 动态解析 node）
  args: string[];
  env?: Record<string, string>;
  installedAt: number;
  /** 当宿主 registry 移除了已安装条目时保留基础元数据，避免已安装 Agent 突然从列表中消失 */
  metadata?: {
    name: string;
    description: string;
    homepage?: string;
    repository?: string;
  };
}

export interface AgentInstallManifest {
  id: string;
  currentVersion: string;
  /** 按最近到最远排序的旧版本号列表，长度上限为 1 */
  previousVersions: string[];
  versions: Record<string, InstalledVersionRecord>;
  /** Windows 下因进程占用未能立即删除的更旧版本，待下次启动/空闲时清理 */
  pendingCleanup?: string[];
}
```

#### 3.4.2 平台检测与分发选择策略

1. **宿主平台标识解析**：
   - `darwin` + `arm64` → `darwin-aarch64`（若缺失，可选按配置/Rosetta 回退 `darwin-x86_64`）
   - `darwin` + `x64` → `darwin-x86_64`
   - `win32` + `arm64` → `windows-aarch64`（若缺失，回退 `windows-x86_64` 经 Windows x64 模拟层运行）
   - `win32` + `x64` → `windows-x86_64`
   - `linux` + `arm64` / `x64`：
     - **Linux libc 严格判定**（遵循上游 `FORMAT.md`）：通过 `process.report?.getReport()?.header?.glibcVersionRuntime`（或检查 `/lib/ld-musl-*.so*`）判断是否为 musl。
     - 若为 musl：仅匹配 `linux-<arch>-musl`；若无 `-musl` 目标，**禁止**回退到 glibc 目标，视为 `binary` 不可用。
     - 若为 glibc：优先匹配 `linux-<arch>`（无后缀）。
2. **分发方式优先级**：
   - 优先选用当前平台支持的 **`binary`**（零外部运行时依赖、支持 SHA-256 校验、冷启动最快）。
   - 其次选用 **`npx`**（若无可用 `binary`）。
   - 最后选用 **`uvx`**（若前两者均无）。

#### 3.4.3 三种分发方式的具体安装与执行方案

安装统一加跨窗口目录锁 `<globalStorage>/agents/<agentId>/.install.lock`（基于原子 `fs.mkdir` + 陈旧锁超时/PID 回收）。`binary` 与 `npx` 先在 `.staging-<uuid>/` 中完成再重命名到 `versions/<version>/`；**`uvx` 因 Python venv/trampoline 写死绝对路径，直接在最终目录 `versions/<version>/` 原地安装**，失败时整目录清理回滚。

1. **`binary` 安装**：
   - 使用 Node 原生 `http`/`https` 流式下载（无需依赖 `@types/node` 升级或 DOM `fetch` 类型；支持重定向跟踪、超时期限与 `CancellationToken` 中止，实时汇报字节进度至 `vscode.Progress`）。
   - 流式下载同时计算 SHA-256 哈希；若 `target.sha256` 存在且不匹配，立即中止并清理 staging 目录。
   - **归档格式多维识别**：依次结合 `new URL(archive).pathname` 后缀、HTTP `Content-Type` 与文件头魔数（`PK\x03\x04` → zip、`1f 8b` → tar.gz、`BZh` → tar.bz2），其余判定为裸可执行文件（兼容无后缀下载或 CDN 重定向）。
   - **安全纯 JS 流式解包**：
     - 统一选用纯 JS、CJS 兼容流式库：`.zip` 使用 `yauzl`；`.tar.gz`/`.tgz` 使用 Node `zlib.createGunzip()` + `tar-stream`；`.tar.bz2`/`.tbz2` 使用 `unbzip2-stream` + `tar-stream`（避免依赖精简容器缺失 `bzip2` 或系统 `tar` symlink 行为差异）。
     - **强制安全边界**：校验每条路径规范化后位于 `stagingDir` 内（防 Zip-Slip）；**一律拒绝 `SymbolicLink` / `Link` 条目**；限制最大总解压字节数（如 512 MB）与最大文件数（如 10,000），防止解压炸弹。
     - **裸可执行文件**：直接以 `path.basename(target.cmd)` 保存至 `stagingDir`。
   - **单层顶层目录与入口定位**：将 `target.cmd` 去掉前导 `./` 后优先查找 `stagingDir/<cmd>`；若不存在且根目录仅包含唯一子目录 `<topDir>`，则查找 `stagingDir/<topDir>/<cmd>`（保持伴随 `.dll`/`.so`/`.dylib` 的相对结构，直接记录 `command = "<topDir>/<cmd>"` 相对于 `versionDir` 的路径）。POSIX 下执行 `fs.chmod(execPath, 0o755)`。
   - **运行**：`command = <versionDir>/<resolvedRelativeCmd>`，`args = target.args ?? []`，`env = target.env`。

2. **`npx` 隔离安装**：
   - 不使用全局 `npm install -g`，也不在聊天运行时临时运行 `npx -y`。
   - **Scoped 包名解析**：正确拆分 `@scope/pkg@1.2.3` 中的包名 `@scope/pkg` 与版本约束 `@1.2.3`（不能直接 `split("@")[0]`）；若原包名未带版本后缀，才拼接 `@<agent.version>` 锁定版本。
   - 在 `stagingDir` 内写入最小 `{ "name": "acp-agent-sandbox", "private": true }` 的 `package.json`。
   - 通过 `bin-paths` 解析本机 `npm` 与 `node` 绝对路径（若未找到 `npm`/`node`，抛出明确可操作提示：“This agent requires Node.js / npm to install.”）。
   - 执行 `npm install --prefix <stagingDir> --no-save --no-audit --no-fund <resolvedPackageSpec>`。
   - **入口 `bin` 解析**：读取 `stagingDir/node_modules/<pkgName>/package.json` 的 `bin` 字段：若为字符串则取该值；若为对象，按 **`bin[pkgName]` → `bin[unscopedPkgName]` → 对象唯一键** 顺序解析，记录为相对于 `versionDir` 的 `entryScript` 路径。
   - **运行时动态 `node` 解析**：在 `install.json` 记录 `entryScript`（及安装时兜底 `command`）；运行时优先通过 `bin-paths` 动态查找可用 `node`（兼容 nvm/fnm/Homebrew 升级后旧版本 `node` 路径失效场景），找不到再回退记录的 `nodePath`。`args = [<entryJs>, ...(npx.args ?? [])]`，`env = npx.env`。
   - （注：`src/acp/client.ts` 中的 `DEFAULT_NPX_ENV` 保留给 `vscode-acp-chat.customAgents` 中配置的 `command === "npx"` 自定义 Agent 使用。）

3. **`uvx` 原地隔离安装**：
   - 解析本机 `uv` 绝对路径（若未找到 `uv`，抛出明确可操作提示：“This agent requires `uv` to install.”）。
   - 将 `uvx.package` 中可能出现的 `pkg@ver` 规范化为 `uv` 兼容格式 `pkg==ver`（保留包基础名 `pkgBaseName`）。
   - **关键约束（不可 staging 后改名）**：Python `venv` / `uv tool install` 在 POSIX 的 shebang 与 Windows 的 `.exe` trampoline 中内嵌绝对路径。改名会导致启动报 `bad interpreter` 或 `Unable to create process`。因此加目录锁后**先清理未完成残留，再直接以最终路径 `versions/<version>/` 作为目标目录安装**：
     ```
     UV_TOOL_DIR=<versions>/<version>/tools
     UV_TOOL_BIN_DIR=<versions>/<version>/bin
     uv tool install --force <normalizedPackage>
     ```
     若安装或校验失败，立即清理该 `versions/<version>/` 目录回滚，不影响此前 `currentVersion` / `previousVersions`。
   - **入口匹配**：扫描 `<versions>/<version>/bin/` 目录（Windows 匹配 `.exe`/`.cmd`/`.bat`），优先匹配包名 `pkgBaseName` 或 `agent.id`（不含扩展名），其次匹配唯一可执行文件，记录相对路径到 `InstalledVersionRecord.command`。
   - **运行**：`command = <versionDir>/bin/<exe>`，`args = uvx.args ?? []`，`env = uvx.env`。

4. **卸载、重装与孤儿已安装 Agent 保留**：
   - 新增 `uninstallAgent(agentId)`：在确认非活跃或用户确认后销毁空闲进程、移除 `install.json` 与所有 `versions/*`（Windows 占用则记入可恢复清理并清除 `currentVersion`）。
   - **强制重装**：若已安装版本的磁盘二进制/入口丢失或损坏（`available === false`），安装列表将其标为需重新安装（Reinstall / Repair），点击支持重新下载覆盖安装。
   - **上游下架本地保留**：若某个本地已安装且二进制完好的 Registry Agent 暂时从远程 `registry` 目录移除（如进入上游 quarantine），通过 `install.json` 保存的基础 `metadata` 仍使其在已安装会话列表中可用，直到用户卸载。

---

### 3.5 版本更新与旧版本自动清理机制

#### 3.5.1 更新检测

- 比较函数 `compareSemver(remoteVersion, localVersion)`：按 `.` 拆分主/次/修订三位整数比较（兼容 `2026.11.11` 等日期风格的三段版本号，避免字符串字典序误判 `"2.10.0" < "2.2.0"`）。
- 当 `source === "registry"` 且本地已安装 `currentVersion`，且 `compareSemver(registry.version, currentVersion) > 0` 时，标记 `updateAvailable = true`、`latestVersion = registry.version`。

#### 3.5.2 UI 交互与更新按钮

1. **新建会话列表 (`showNewChatQuickPick`)**：
   - 列表包含所有**可用** Agent（插件已安装完成的 Registry Agent + 本机命令行可用的 Custom Agent）。
   - 每个 item 展示：
     - `iconPath`：Registry Agent 使用 `{ light, dark }` 自有图标；Custom Agent 使用 `ThemeIcon("robot")`。
     - `description`：若 `updateAvailable === true`，显示如 `v2.2.6 → v2.2.7 available · <description>`；否则显示 `v2.2.7 · <description>`（Custom Agent 保持 `(Custom Agent)`）。
     - `buttons`：当 `updateAvailable === true` 时附加 **`UPDATE_AGENT_ITEM_BUTTON`**（`iconPath: new vscode.ThemeIcon("cloud-download")`，`tooltip: "Update to vX.Y.Z"`）。Custom Agent 保留 `EDIT_CUSTOM_AGENT_ITEM_BUTTON`。
   - 点击更新按钮的行为：
     - 加入单飞安装锁 `inFlightInstalls.get(agentId)` 防抖。
     - 通过 `vscode.window.withProgress({ location: ProgressLocation.Notification, cancellable: true })` 执行下载与安装，不关闭或即时原地更新 QuickPick 状态（刷新 `getAgentsWithStatus(true)` 后更新 `quickPick.items`，若用户中途关闭 QuickPick 则后台继续完成并在结束后给出完成提示）。
2. **安装 / 管理 Agent 列表 (`showInstallableAgentsQuickPick`)**：
   - 展示从 Registry 同步到的且当前平台支持的 Agent，以及已安装但待更新/需修复的 Agent：
     - **分组 1（Separator：`Updates Available`）**：已安装且有新版本的 Agent，带自身 `iconPath` 与 **`UPDATE_AGENT_ITEM_BUTTON`**（点击直接更新，回车选中亦触发更新）及 **`UNINSTALL_AGENT_ITEM_BUTTON`**（`$(trash)`，允许卸载）。
     - **分组 2（Separator：`Available to Install`）**：尚未安装（或当前版本二进制缺失损坏标为 Repair）的 Registry Agent，带自身 `iconPath` 与 **`INSTALL_AGENT_ITEM_BUTTON`**（`$(cloud-download)`）及 **`OPEN_HOMEPAGE_ITEM_BUTTON`**（`$(link-external)`），点击整行或安装按钮即触发插件下载安装。
     - **分组 3（Separator：`Installed (Up to Date)`）**：已安装且为最新版的 Registry Agent，带自身 `iconPath` 与 **`UNINSTALL_AGENT_ITEM_BUTTON`**（`$(trash)`），方便管理卸载已安装 Agent。
     - 若某些 Registry Agent 不支持当前 OS/arch（如仅提供 `darwin-aarch64` 而当前在 Windows），默认归入末尾不可安装分组或提示，不可触发无效下载。
   - 保留标题栏 `EDIT_CUSTOM_AGENTS_PICK_BUTTON`（打开 `vscode-acp-chat.customAgents` 设置），以及新增 `REFRESH_REGISTRY_PICK_BUTTON`（手动立即触发一次 `registryService.sync()` 并刷新列表）。

#### 3.5.3 旧版本自动清理机制（最多保留 1 个最近旧版本）

每次 `installOrUpdateAgent(agentId, targetVersion)` 成功将新版本写入 `versions/<targetVersion>/` 后：

```ts
// 1. 计算新旧版本队列（新 currentVersion 不得出现在 previousVersions 中）
const prior = [
  ...(manifest?.currentVersion && manifest.currentVersion !== targetVersion
    ? [manifest.currentVersion]
    : []),
  ...(manifest?.previousVersions ?? []).filter(
    (v) => v !== targetVersion && v !== manifest?.currentVersion
  ),
];

// 2. 最多保留 1 个最近旧版本
const keptPrevious = prior.slice(0, 1);
const versionsToRemove = new Set(prior.slice(1));

// 3. 扫描磁盘 versions/ 目录，将任何不在保留集合 {targetVersion, ...keptPrevious} 中的孤儿目录一并纳入清理
const keepSet = new Set([targetVersion, ...keptPrevious]);
for (const dirName of listVersionDirsOnDisk(agentId)) {
  if (!keepSet.has(dirName)) {
    versionsToRemove.add(dirName);
  }
}
```

**清理执行与进程锁安全**：

1. 先原子更新 `install.json`，将 `currentVersion` 指向 `targetVersion`，`previousVersions` 更新为 `keptPrevious`。
2. 对 `versionsToRemove` 中的每个旧版本目录执行递归删除 `fs.rm(dir, { recursive: true, force: true })`：
   - 若因 Windows 文件句柄占用（例如某个更老版本的子进程恰好仍在活跃会话中运行）抛出 `EBUSY` / `EPERM` / `EACCES`，捕获异常并将该版本号记录到 `manifest.pendingCleanup`，**不阻断**新版本的安装成功态。
   - 在插件启动时、或 `AgentPool` 销毁对应 `agentId` 进程后，异步重试清理 `pendingCleanup` 与残留的 `.staging-*` 临时目录。
3. **运行中进程协调与热更新复用 (`AgentPool`)**：
   - **`resolveConfig` 隔离契约**：`AgentPool.resolveConfig(agentId)` 当 `agentConfigResolver(agentId)` 返回 `undefined` 或未解析到有效 `command` 时，**禁止**回退为 `{ command: agentId, args: ["acp"] }` 去尝试 `$PATH` 启动。若需兼容不传 `agentConfigResolver` 的测试 mock `clientFactory`，回退配置仅可设置空 `command: ""`，而真实 `ACPClient.connect()` 会明确拒绝空 `command` 与未安装 Agent。
   - 更新完成后，正在运行旧版本的活跃会话进程（`activeSessions.size > 0`）**保持运行不中断**（且因最近 1 个旧版本被保留，其磁盘二进制完全完好）。
   - 若 `AgentPool` 中存在该 `agentId` 且 `activeSessions.size === 0` 的空闲 `shared` 进程（包括 `sharedPendingConnects` 中的待连接条目），调用 `agentPool.disposeIdleAgent(agentId)` 立即销毁该空闲旧进程，并触发待清理队列 `pendingCleanup` 重试。
   - **重连刷新配置 (`tryReconnect`)**：当已有 `shared` 进程断线重连时，`AgentPool.tryReconnect()` 须先重新调用 `resolveConfig(entry.agentId)` 并更新 `entry.client.setAgent(latestConfig)` 后再连接，保证更新完成后的进程重连自动切换至新版本路径。

---

## 4. 启动与边界场景处理

1. **首次安装插件且完全无缓存、无 Custom Agent（0 个可用 Agent）**：
   - 原 `src/views/chat.ts`、`src/acp/agent-pool.ts#getDefaultClient()` 与 `src/acp/client.ts` 构造函数均无条件假设 `getFirstAvailableAgent()` 非空。
   - **改进**：
     - `getFirstAvailableAgent()` 返回类型调整为 `AgentConfig | undefined`（无可用 Agent 时返回 `undefined`）。
     - `AgentPool.getDefaultClient(agentId?)` 当无可用默认 Agent 时抛出明确错误。
     - `ACPClient` 构造函数无参数且无可用 Agent 时使用空哨兵配置，保证不隐式回退 `$PATH`，调用 `connect()` 时报清晰未安装错误。
     - `ChatViewProvider` 若在 `ready` / `closeSession` / `deleteHistorySession` 时检测到 `openSessions.size === 0` 且当前无任何可用 Agent（`!activeAgentId || !isAgentAvailable(activeAgentId)`），**不创建失败的 pending session**，保留 Welcome 页面，并在 `#welcome-view` 增加显眼的 **“Install / Select Agent”** 引导按钮（点击向扩展发送消息触发安装/选择 QuickPick）。
     - 后台 `registryService.syncInBackground()` 完成后，调用 `getAgentsWithStatus(true)` 刷新内存目录及状态。
2. **后台 Registry 同步失败（离线/超时/代理受限）**：
   - 仅执行 `console.warn("[Registry] Failed to sync remote registry:", err)`。
   - 保持旧缓存继续可用，零用户弹窗，零 webview 错误消息。
3. **跨窗口共享全局存储竞态**：
   - 多个 VS Code 窗口同时激活时，可能并发读写 `<globalStorage>/registry/` 或 `<globalStorage>/agents/<id>/`。
   - Registry 同步使用独立 `staging` + 原子替换；Agent 安装使用 `<agentId>/.install.lock` 跨窗口目录锁（支持陈旧锁检测回收）+ 原子 `rename` 写入 `install.json`（`uvx` 直接锁定最终目录安装，失败整目录清理），防止多窗口写穿损坏缓存。
4. **认证兼容 (`AuthManager`)**：
   - `AuthManager.authenticateViaTerminal()` 直接读取 `client.getAgentConfig()` 中的 `command` / `args` / `env`。因托管目录可能位于含空格路径（如 Windows `Application Support` / 用户名目录），传入 `vscode.window.createTerminal({ shellPath, shellArgs })` 时保持 `shellPath: config.command, shellArgs: [...config.args, ...(method.args ?? [])]`，由 VS Code PTY 参数数组安全传递，避免字符串拼接导致空格路径截断。

---

## 5. 各文件改动清单

| 文件 / 模块                     | 改动类型 | 核心改动说明                                                                                                                            |
| ------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `src/acp/registry.ts`           | **新增** | 实现 `RegistryService`：git 浅同步（协议限制+URL变更重拉+三步换目录）+ `codeload` `HEAD` 降级、Zod 校验、强清洗双主题 SVG               |
| `src/acp/agent-installer.ts`    | **新增** | 实现 `AgentInstaller`：目录锁、平台/libc 判定、`binary`/`npx`/`uvx`(原地)安装、纯JS流式安全解包、卸载与保留1旧版本清理                  |
| `src/acp/agents.ts`             | **重构** | 移除硬编码 `AGENTS`；对接 `RegistryService` 与 `AgentInstaller`；旧 ID 别名映射 `LEGACY_AGENT_ID_ALIASES`；分来源判定可用态             |
| `src/acp/agent-validator.ts`    | **修改** | 限定仅校验与过滤 `customAgents` 原数组；新增 Custom 与 Registry ID 冲突校验、Custom 内部重复 ID 校验                                    |
| `src/acp/agent-pool.ts`         | **修改** | 移除 `resolveConfig` `$PATH` 兜底；`tryReconnect` 重解析最新配置；`disposeIdleAgent(agentId)`；`getDefaultClient` 判空保护              |
| `src/acp/client.ts`             | **修改** | 保留 `DEFAULT_NPX_ENV` 服务自定义 `npx` 配置；构造与 `connect()` 适配 `getFirstAvailableAgent(): AgentConfig                            | undefined` |
| `src/acp/session-manager.ts`    | **修改** | 新增 `discoverStoredAgentIds()`，扫描 `globalState` 中已有会话的 `agentId` 以避免未装/改名 Agent 的历史会话消失                         |
| `src/views/chat.ts`             | **修改** | QuickPick `iconPath`（`Uri.joinPath`）、安装/更新/卸载按钮、0 Agent 引导、历史会话兼容与安装引导、Preferences/History 迁移              |
| `src/views/webview/` / `media/` | **修改** | `#welcome-view` 增加 “Install / Select Agent” 引导按钮，响应无可用 Agent 状态                                                           |
| `src/extension.ts`              | **修改** | 初始化 `RegistryService`/`AgentInstaller`、静默后台同步、启动清理残留、注册 `installAgents` / `refreshRegistry` 命令                    |
| `package.json`                  | **修改** | 更新 `customAgents` 描述；新增 `registryUrl` 配置、`installAgents` / `refreshRegistry` 命令；引入 `yauzl`/`tar-stream`/`unbzip2-stream` |
| `src/test/agents.test.ts` 等    | **重构** | 适配动态 Registry 与 `client.test.ts`；新增 Registry 离线容错、互不覆盖、别名迁移、`binary`/`npx`/`uvx`、清理等单测                     |
| `README.md`                     | **修改** | 更新 Agent 安装与配置说明（从 `$PATH` 手动预装改为插件内自动拉取安装，说明自定义 Agent ID 不可冲突）                                    |

---

## 6. 实施分期与验证计划

### 6.1 分期实施顺序

1. **阶段 1 — Registry 同步与图标物化**：实现 `src/acp/registry.ts`（含 git + tarball 降级、Zod 解析、原子缓存、SVG 双主题转换）及单元测试（Mock 仓库目录 + 网络失败降级旧缓存测试）。
2. **阶段 2 — 隔离安装、更新与清理引擎**：实现 `src/acp/agent-installer.ts`（平台/musl 判定、`binary` 下载校验解压、`npx`/`uvx` 隔离安装、`install.json` 状态机、保留 1 个旧版本自动清理与 `pendingCleanup`）。
3. **阶段 3 — 目录合并、冲突校验与池适配**：重构 `src/acp/agents.ts`、`src/acp/agent-validator.ts`、`src/acp/agent-pool.ts`、`src/acp/client.ts`，彻底切断内置与自定义互相覆盖及内置 `$PATH` 探测。
4. **阶段 4 — UI 图标、更新按钮与扩展启动集成**：更新 `src/views/chat.ts`、`src/extension.ts`、`package.json`，完成图标显示、下载进度与取消、更新按钮交互以及无可用 Agent 首启保护。

### 6.2 验证与回归门禁

1. **静态检查与打包**（严格按 CI 顺序）：
   ```bash
   npm run lint
   npm run check-types
   npm run check-types:webview
   npm run package
   ```
2. **自动化测试覆盖重点 (`npm test`)**：
   - **启动同步容错**：有旧缓存 + 远端拉取报错时，仅输出 warn 日志，不弹窗/不发消息，旧缓存完整保留。
   - **互不覆盖校验**：`customAgents` 配置与 Registry 同 ID（如 `opencode`）时，内置条目保持 Registry 原貌，冲突自定义条目被拒绝并触发警告。
   - **平台与分发匹配**：验证 Linux musl 不回退 glibc；多分发方式优先选择 `binary`；SHA-256 校验失败时回滚 staging，不污染 `versions/`。
   - **旧版本自动清理**：连续安装 `1.0.0 → 1.1.0 → 1.2.0 → 1.3.0`，断言磁盘仅存 `1.3.0`（current）与 `1.2.0`（recent previous），`1.0.0` 与 `1.1.0` 已被自动删除；模拟文件锁 (`EBUSY`) 时写入 `pendingCleanup` 且不阻断 `1.3.0` 激活。
   - **图标物化**：验证含 `currentColor` 的 SVG 正确生成 `light`/`dark` 主题文件；自定义 Agent 返回 `ThemeIcon("robot")`。
3. **真实环境手工验收**：
   - 全新空环境启动，安装 `binary` 型（如 `opencode` / `claude-acp`）与 `npx` 型（如 `gemini`）Agent，确认图标显示正确、可正常创建会话与终端登录；修改测试本地版本制造更新态，验证更新按钮下载升级与旧版本清理结果。
