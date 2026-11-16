# VSCode ACP Chat

> AI coding agents in VS Code via the Agent Client Protocol (ACP)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)

[VSCode ACP Chat](https://github.com/pengjiantao/vscode-acp-chat) allows you to chat with Claude, OpenCode, and other ACP-compatible AI agents directly in your editor. No context switching, no copy-pasting code. If you encounter any problems, please report them to [Issues](https://github.com/pengjiantao/vscode-acp-chat/issues).

> **Note:** This is NOT an official ACP protocol or any agent's official VS Code integration. It's a community-driven project. If you find this extension helpful, please consider giving it a ⭐ on [GitHub](https://github.com/pengjiantao/vscode-acp-chat)!

![VSCode ACP Chat Sidebar](screenshots/acp-sidebar.png)

## 🚀 Features

- **Multi-Agent Support** — Connect to OpenCode, Claude Code, Codex CLI, Gemini CLI, Goose, CodeBuddy Code, and other ACP-compatible agents.
- **Native Chat Interface** — Integrated sidebar chat that feels like a native part of VS Code.
- **Context-Aware** — Send code selections or terminal output directly to the chat via context menus.
- **Tool Visibility** — See what commands the AI runs with expandable input/output and file diffs.
- **Rich Markdown** — Full support for code blocks, syntax highlighting, and formatted responses.
- **Streaming Responses** — Watch the AI think and work in real-time.
- **Desktop Notifications** — Optional native notifications on Windows, macOS, and Linux when an agent finishes, fails, or needs your attention.
- **Session Management** — Load and resume previous conversations with full history restoration.
- **Terminal Integration** — View terminal output with full ANSI color support.
- **MCP Server Configuration** — Connect to MCP servers via `stdio`, `http`, or `sse` transports. Configurations are loaded from:
  - Workspace: `<workspace>/.vscode/mcp.json`
  - User-level: `~/.config/Code/User/mcp.json` (Linux), `~/Library/Application Support/Code/User/mcp.json` (macOS), `%APPDATA%/Code/User/mcp.json` (Windows)
  - HTTP/SSE servers are sent to agents based on the agent's advertised `mcpCapabilities`.

## 📦 Getting Started

### Prerequisites

- **VS Code** (`^1.74.0`)
- Built-in ACP agents are downloaded and managed directly by the extension from the [ACP Registry](https://github.com/agentclientprotocol/registry) (`ACP: Install or Update Agents`). No manual `$PATH` installation is required for binary-distributed agents; agents distributed via `npx` or `uvx` only require Node.js (`npm`) or `uv` respectively when installing.

> [!IMPORTANT]
> Some agents still require completing their login/authentication flow on first use (via terminal auth or browser OAuth).

### Installation

1. Open **VS Code**
2. Go to **Extensions** (`Cmd+Shift+X` / `Ctrl+Shift+X`)
3. Search for **"VSCode ACP Chat"**
4. Click **Install**

## 💡 Usage

1. **Connect**: Click the **ACP icon** in the Activity Bar and select an agent to start a session.
2. **Chat**: Type your requests in the input box.
3. **Quick Send**:
   - Highlight code in the editor → Right-click → **Send to ACP**.
   - Select text in the terminal → Right-click → **Send to ACP**.
4. **Inspect Tools**: Click on tool icons (✓, ✗, ⋯) to view command inputs and execution results.

### Prompt History Storage

Press ArrowUp at the start of the input to recall recent prompts. The active history keeps the last 50 inputs per agent, including image attachments and mentions, under the extension's global storage directory in `prompt-history/`. Each prompt has its own immutable file, so sending text does not rewrite older images. Include this directory when backing up prompt history.

Migration starts in the background after the chat view and commands are registered. Existing global-state history and earlier JSON snapshots are merged by content, preserving distinct prompts from older windows. Global-state keys are removed only after the records are safely written, and are retained if an in-process update changes them during migration (cross-window writes from older extension instances remain subject to VS Code's asynchronous global-state sync latency). Earlier JSON snapshots remain as backups; unchanged snapshots are not imported again.

Unreadable files are preserved with a `.corrupt-...` suffix and new prompts continue to be recorded. Normal window reload and extension shutdown wait for pending writes. Keeping large image data outside VS Code's global state prevents ordinary model and configuration changes from repeatedly serializing the entire history and freezing the workbench.

## 🛠️ Configuration

Built-in agents, versions, icons, and installation manifests are fetched automatically in the background from the configured ACP Registry repository (`vscode-acp-chat.registryUrl`), cached locally under extension global storage, and updated incrementally. You can browse, install, update, or uninstall built-in agents using **`ACP: Install or Update Agents`** (`vscode-acp-chat.installAgents`).

- Managed registry agents run in isolated extension storage (`versions/<version>/`) and do **not** read local `$PATH` installations.
- When updating to a newer agent version, the extension keeps at most one most recent previous version and automatically cleans up older versions.

### Settings

| Setting                                      | Type       | Default                                               | Description                                                                                                                                                                                                         |
| -------------------------------------------- | ---------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vscode-acp-chat.registryUrl`                | `string`   | `https://github.com/agentclientprotocol/registry.git` | Git repository URL used to sync official ACP agent metadata, installation methods, and icons.                                                                                                                       |
| `vscode-acp-chat.maxExtractBytes`            | `number`   | `2147483648`                                          | Max extracted bytes for a verified agent archive; also caps its download. Raise on `Archive exceeds maximum extracted size` or `Download exceeds maximum allowed size`.                                             |
| `vscode-acp-chat.maxExtractFiles`            | `number`   | `100000`                                              | Max extracted entries (files and directories) for a verified agent archive. Raise on `Archive exceeds maximum file count`.                                                                                          |
| `vscode-acp-chat.enableDiffSummary`          | `boolean`  | `true`                                                | Enable the collective diff summary for file modifications.                                                                                                                                                          |
| `vscode-acp-chat.passMcpServers`             | `boolean`  | `true`                                                | Pass MCP server configurations to the agent via ACP `newSession`/`loadSession` requests.                                                                                                                            |
| `vscode-acp-chat.enableDocumentSync`         | `boolean`  | `true`                                                | Send document open/close/change/save/focus notifications to the ACP agent.                                                                                                                                          |
| `vscode-acp-chat.debug`                      | `boolean`  | `false`                                               | Enable debug logging for raw ACP session update events.                                                                                                                                                             |
| `vscode-acp-chat.enablePersistentSessions`   | `boolean`  | `true`                                                | Persist session history across VS Code restarts.                                                                                                                                                                    |
| `vscode-acp-chat.sessionRetentionDays`       | `number`   | `30`                                                  | Automatically remove persisted sessions older than this many days.                                                                                                                                                  |
| `vscode-acp-chat.maxSessionsPerAgent`        | `number`   | `300`                                                 | Maximum number of persisted sessions to keep per agent (keeps the newest).                                                                                                                                          |
| `vscode-acp-chat.autoApprovePermissionKinds` | `string[]` | `[]`                                                  | Tool kinds (`read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `other`) that are automatically approved without a permission dialog. An empty array asks for every permission. |

### Process Isolation Modes

By default, an agent process instance is shared across multiple sessions (`1-n`), maximizing memory efficiency. You can configure process isolation in `customAgents`:

- `"shared"` (default): A single agent process instance is shared across all sessions.
- `"isolated"`: Each session tree (a root session and its forks) runs in a dedicated agent process instance (`1-1`). Useful for agents that maintain local workspace locks or internal state unsuitable for concurrency.

### Desktop Notifications

Enable `vscode-acp-chat.desktopNotifications.enabled` in your user settings to receive native desktop notifications. It is disabled by default. Notifications identify the agent and conversation when a response finishes or fails, or the agent requests approval or additional input. Cancelled responses and automatically approved tool calls do not send notifications.

By default, notifications appear only while the VS Code window is unfocused. Set `vscode-acp-chat.desktopNotifications.onlyWhenUnfocused` to `false` to receive them while using VS Code too. Both settings take effect immediately.

Run **ACP: Test Desktop Notification** from the Command Palette to check delivery. This command sends a notification even when notifications are disabled or VS Code is focused. Notification errors do not interrupt chat; the test command reports delivery errors, and automatic notification errors are logged in the extension host.

- **Windows:** The notification helper is included in the extension. Windows ARM64 uses the x86 helper through Windows x86 emulation because node-notifier does not include a native ARM64 helper. Allow its notifications in Windows notification settings.
- **macOS:** The notification helper is included in the extension. The bundled helper is an Intel executable, so Apple Silicon Macs need Rosetta 2. Allow notifications for the helper in macOS notification settings.
- **Linux:** Install `notify-send` (for example, `libnotify-bin` on Debian/Ubuntu or `libnotify` on Arch Linux) and use a desktop session with a notification service.

### Custom Agents

You can add custom agents via VS Code settings:

1. Open **Settings** (`Cmd+Shift+P` / `Ctrl+Shift+P` → `Preferences: Open User Settings`)
2. Search for `vscode-acp-chat.customAgents`
3. Click **Edit in settings.json**

#### Example Configuration

```json
{
  "vscode-acp-chat.customAgents": [
    {
      "id": "my-agent",
      "name": "My Custom Agent",
      "command": "my-agent-cli",
      "args": ["--acp"],
      "env": {
        "API_KEY": "your-api-key"
      }
    }
  ]
}
```

#### Configuration Fields

| Field     | Type       | Required | Description                            |
| --------- | ---------- | -------- | -------------------------------------- |
| `id`      | `string`   | Yes      | Unique identifier for the agent        |
| `name`    | `string`   | Yes      | Display name shown in agent selector   |
| `command` | `string`   | Yes      | Executable command                     |
| `args`    | `string[]` | No       | Command-line arguments (default: `[]`) |
| `env`     | `object`   | No       | Environment variables                  |

> [!NOTE]
> Custom agent `id` values must be unique and **cannot** conflict with or override built-in ACP Registry agent IDs. Conflicting entries are ignored with a warning so built-in agents remain intact.

## 👨‍💻 Development

The `node-notifier` dependency has a scoped `uuid` override to use the patched CommonJS-compatible 11.x release. Its Windows backend only uses `uuid.v4()` for notification pipe names.

```bash
# Install dependencies
npm install

# Build the extension
npm run compile

# Package as VSIX
npx vsce package

# Run tests & linting
npm test
npm run lint
npm run format
```

## 🤝 Acknowledgments

This project is an enhanced fork of the original [vscode-acp](https://github.com/omercnet/vscode-acp) repository, adding significant improvements to agent compatibility, session management, and the overall user interface.

## 📄 License

MIT License - see [LICENSE](LICENSE) file for details.
