import * as vscode from "vscode";
import {
  AgentInstaller,
  readInstallExtractLimits,
} from "./acp/agent-installer";
import { AgentPool } from "./acp/agent-pool";
import {
  configureAgentServices,
  getAgentsWithStatus,
  invalidateAgentCache,
} from "./acp/agents";
import { RegistryService } from "./acp/registry";
import { ChatViewProvider } from "./views/chat";
import { DesktopNotificationHandler } from "./notifications/handler";
import { PromptHistoryStore } from "./views/prompt-history-store";

/** VSCode ACP agent pool managing multiple agent connections. */
let agentPool: AgentPool | undefined;
/** Chat view provider instance. */
let chatProvider: ChatViewProvider | undefined;
/** Pending history writes are drained during normal extension shutdown. */
let promptHistory: PromptHistoryStore | undefined;
/** Status bar item showing connection state. */
let statusBarItem: vscode.StatusBarItem | undefined;

/**
 * Activates the VSCode ACP extension.
 * Sets up the chat view, status bar, commands, and configuration watchers.
 */
export function activate(context: vscode.ExtensionContext) {
  promptHistory = new PromptHistoryStore(
    context.globalState,
    vscode.Uri.joinPath(context.globalStorageUri, "prompt-history"),
    () => {
      void vscode.window.showWarningMessage(
        "Unreadable prompt history was preserved in a .corrupt backup. New prompts will continue to be recorded."
      );
    }
  );
  // Open Developer Tools for webview debugging
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.openDevTools", () => {
      vscode.commands.executeCommand(
        "workbench.action.webview.openDeveloperTools"
      );
    })
  );

  // Initialize RegistryService & AgentInstaller using persistent globalStorageUri
  const globalStoragePath = context.globalStorageUri.fsPath;
  const registryService = new RegistryService({
    storagePath: globalStoragePath,
    storageUri: context.globalStorageUri,
    onDidChange: () => {
      invalidateAgentCache();
      getAgentsWithStatus(true);
      chatProvider?.notifyAgentAvailabilityChanged();
    },
  });
  registryService.initialize();

  let agentInstaller: AgentInstaller | undefined;
  agentInstaller = new AgentInstaller({
    storagePath: globalStoragePath,
    getActiveVersions: (agentId) =>
      agentPool?.getActiveVersions(
        agentId,
        agentInstaller?.getVersionsDir(agentId)
      ) ?? [],
    onBeforeReplaceAgent: (agentId) => {
      const disposed = agentPool?.disposeIdleAgent(agentId);
      if (disposed) {
        setTimeout(() => {
          void agentInstaller?.retryPendingCleanups(agentId);
        }, 1200);
      }
    },
    onAfterCleanupAgent: () => {
      invalidateAgentCache();
    },
    getInstallExtractLimits: readInstallExtractLimits,
  });
  configureAgentServices(registryService, agentInstaller);

  // Initialize AgentPool and ChatViewProvider
  agentPool = new AgentPool({
    onAgentProcessDisposed: (agentId) => {
      setTimeout(() => {
        void agentInstaller?.retryPendingCleanups(agentId);
      }, 500);
    },
  });
  const desktopNotifications = new DesktopNotificationHandler(
    context.extensionUri.fsPath
  );
  chatProvider = new ChatViewProvider(
    context.extensionUri,
    agentPool,
    context.globalState,
    promptHistory,
    desktopNotifications
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "vscode-acp-chat.testDesktopNotification",
      async () => {
        const result = await desktopNotifications.execute({
          title: "VSCode ACP Chat",
          message: "Desktop notifications are working.",
          force: true,
        });
        if (!result.success) {
          vscode.window.showWarningMessage(
            `Could not send desktop notification: ${result.error.message}`
          );
        }
      }
    )
  );

  // Create and show status bar item
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBarItem.command = "vscode-acp-chat.startChat";
  updateStatusBar();
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Refresh the status bar whenever the agent pool composition changes,
  // or when any client's connection state changes externally (e.g. crash)
  context.subscriptions.push(
    { dispose: agentPool.onDidChange(updateStatusBar) },
    {
      dispose: agentPool.onClientCreated((client) =>
        client.setOnStateChange(() => updateStatusBar())
      ),
    }
  );

  // Watch for configuration changes to reload MCP servers or refresh agents
  const mcpConfigWatcher = vscode.workspace.onDidChangeConfiguration(
    async (e) => {
      if (
        e.affectsConfiguration("mcp") ||
        e.affectsConfiguration("vscode-acp-chat.passMcpServers")
      ) {
        try {
          const clients = agentPool?.getActiveClients() || [];
          for (const client of clients) {
            await client.reloadMcpServers();
          }
        } catch (error) {
          console.error("[Extension] Failed to reload MCP servers:", error);
        }
      }

      if (e.affectsConfiguration("vscode-acp-chat.customAgents")) {
        getAgentsWithStatus(true); // Force refresh agents cache and re-validate
        chatProvider?.notifyAgentAvailabilityChanged();
      }

      if (e.affectsConfiguration("vscode-acp-chat.registryUrl")) {
        void registryService.syncInBackground();
      }
    }
  );
  context.subscriptions.push(mcpConfigWatcher);

  // Register webview view provider for the chat panel
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      ChatViewProvider.viewType,
      chatProvider,
      {
        webviewOptions: {
          retainContextWhenHidden: true,
        },
      }
    )
  );

  // Open chat view
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.startChat", async () => {
      await vscode.commands.executeCommand("vscode-acp-chat.chatView.focus");
    })
  );

  // Create a new chat session
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.newChat", () => {
      chatProvider?.newChat();
    })
  );

  // Clear current chat messages
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.clearChat", () => {
      chatProvider?.clearChat();
    })
  );

  // Load a previous chat session from history
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.loadHistory", async () => {
      if (!chatProvider) return;

      try {
        const sessions = await chatProvider.listAllSessions();

        if (sessions.length === 0) {
          vscode.window.showInformationMessage(
            "No history sessions available."
          );
          return;
        }

        const items = sessions.map((s) => ({
          label: `[${s.agentName || s.agentId}] ${s.title}`,
          description: s.sessionId,
          detail: `${vscode.workspace.asRelativePath(s.cwd)} · ${new Date(s.updatedAt).toLocaleString()}`,
          sessionId: s.sessionId,
          agentId: s.agentId,
          buttons: [
            {
              iconPath: new vscode.ThemeIcon("trash"),
              tooltip: "Delete this session",
            },
          ],
        }));

        const quickPick = vscode.window.createQuickPick<(typeof items)[0]>();
        quickPick.items = items;
        quickPick.placeholder = "Select a conversation to load";
        quickPick.title = "VSCode ACP: Load History";

        const activeSessionId = chatProvider.getActiveSessionId();
        const activeItem = items.find(
          (item) => item.sessionId === activeSessionId
        );
        if (activeItem) {
          quickPick.activeItems = [activeItem];
        }

        quickPick.onDidAccept(async () => {
          const selected = quickPick.selectedItems[0];
          if (selected && chatProvider) {
            quickPick.dispose();
            await chatProvider.loadHistorySession(
              selected.sessionId,
              selected.agentId
            );
          }
        });

        quickPick.onDidTriggerItemButton(async (e) => {
          const item = e.item;
          const confirmed = await vscode.window.showWarningMessage(
            `Delete session "${item.label}"?`,
            { modal: true },
            "Delete"
          );
          if (confirmed === "Delete" && chatProvider) {
            try {
              await chatProvider.deleteHistorySession(
                item.agentId,
                item.sessionId
              );
              quickPick.items = quickPick.items.filter(
                (qi) => qi.sessionId !== item.sessionId
              );
              if (quickPick.items.length === 0) {
                quickPick.dispose();
                vscode.window.showInformationMessage(
                  "No more history sessions available."
                );
              }
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error);
              vscode.window.showErrorMessage(
                `Failed to delete session: ${message}`
              );
            }
          }
        });

        quickPick.onDidHide(() => quickPick.dispose());
        quickPick.show();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`Failed to load history: ${message}`);
      }
    })
  );

  // Delete a chat session from history
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "vscode-acp-chat.deleteHistorySession",
      async () => {
        if (!chatProvider) return;

        try {
          const sessions = await chatProvider.listAllSessions();

          if (sessions.length === 0) {
            vscode.window.showInformationMessage(
              "No history sessions available to delete."
            );
            return;
          }

          const items = sessions.map((s) => ({
            label: `[${s.agentName || s.agentId}] ${s.title}`,
            description: s.sessionId,
            detail: `${vscode.workspace.asRelativePath(s.cwd)} · ${new Date(s.updatedAt).toLocaleString()}`,
            sessionId: s.sessionId,
            agentId: s.agentId,
          }));

          const selected = await vscode.window.showQuickPick(items, {
            placeHolder: "Select a conversation to delete",
            title: "VSCode ACP: Delete History Session",
          });

          if (selected) {
            const confirmed = await vscode.window.showWarningMessage(
              `Delete session "${selected.label}"?`,
              { modal: true },
              "Delete"
            );
            if (confirmed === "Delete") {
              await chatProvider.deleteHistorySession(
                selected.agentId,
                selected.sessionId
              );
              vscode.window.showInformationMessage(
                `Session "${selected.label}" deleted.`
              );
            }
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          vscode.window.showErrorMessage(
            `Failed to delete session: ${message}`
          );
        }
      }
    )
  );

  // Fork active session
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.forkSession", async () => {
      if (!chatProvider) return;
      const activeSessionId = chatProvider.getActiveSessionId();
      if (!activeSessionId) {
        // Reachable from the Command Palette, where the button's `when` clause
        // does not apply; keep the wording in sync with `forkSession()`.
        vscode.window.showInformationMessage("No session available to fork");
        return;
      }
      try {
        await chatProvider.forkSession(activeSessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showInformationMessage(message);
      }
    })
  );

  // Select AI agent and start a session
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.selectAgent", async () => {
      await chatProvider?.showNewChatQuickPick();
    })
  );

  // Browse, install, or update registry agents
  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-acp-chat.installAgents", () => {
      chatProvider?.showInstallableAgentsQuickPick();
    })
  );

  // Manually refresh ACP agent registry metadata
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "vscode-acp-chat.refreshRegistry",
      async () => {
        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Refreshing ACP Agent Registry...",
            cancellable: false,
          },
          () => registryService.sync()
        );
        invalidateAgentCache();
        getAgentsWithStatus(true);
        if (result.ok) {
          vscode.window.showInformationMessage(
            `ACP Registry synced (${result.agentCount} agents).`
          );
        } else {
          vscode.window.showWarningMessage(
            `Could not refresh ACP Registry: ${result.error ?? "unknown error"}`
          );
        }
      }
    )
  );

  // Send current editor/terminal selection to the chat
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "vscode-acp-chat.sendSelectionToChat",
      async () => {
        const activeEditor = vscode.window.activeTextEditor;
        const activeTerminal = vscode.window.activeTerminal;

        // Try editor selection first
        if (activeEditor && !activeEditor.selection.isEmpty) {
          const selection = activeEditor.selection;
          const text = activeEditor.document.getText(selection);
          const fileName = vscode.workspace.asRelativePath(
            activeEditor.document.uri
          );

          chatProvider?.addSelection({
            type: "selection",
            name: `${fileName}:${selection.start.line + 1}-${selection.end.line + 1}`,
            path: activeEditor.document.uri.fsPath,
            content: text,
            range: {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            },
          });

          await vscode.commands.executeCommand(
            "vscode-acp-chat.chatView.focus"
          );
          return;
        }

        // Try terminal selection if no editor selection
        if (activeTerminal) {
          await vscode.commands.executeCommand(
            "workbench.action.terminal.copySelection"
          );
          const selection = await vscode.env.clipboard.readText();

          if (selection) {
            chatProvider?.addSelection({
              type: "terminal",
              name: `Terminal: ${activeTerminal.name}`,
              content: selection,
            });
            await vscode.commands.executeCommand(
              "vscode-acp-chat.chatView.focus"
            );
          } else {
            vscode.window.showInformationMessage(
              "No text selected in editor or terminal."
            );
          }
        }
      }
    )
  );

  // Send terminal selection to chat (may include args from terminal context)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "vscode-acp-chat.sendTerminalSelectionToChat",
      async (args?: unknown) => {
        let selection = "";
        let terminalName = "Terminal";

        if (args && typeof args === "object") {
          const argsObj = args as Record<string, unknown>;
          if (
            typeof argsObj.selection === "string" &&
            argsObj.selection.length > 0
          ) {
            selection = argsObj.selection;
          }
          if (
            argsObj.terminal &&
            typeof argsObj.terminal === "object" &&
            "name" in argsObj.terminal
          ) {
            terminalName = (argsObj.terminal as Record<string, unknown>)
              .name as string;
          } else if (typeof argsObj.name === "string") {
            terminalName = argsObj.name;
          }
        }

        const activeTerminal = vscode.window.activeTerminal;
        if (terminalName === "Terminal" && activeTerminal) {
          terminalName = activeTerminal.name;
        }

        if (!selection && activeTerminal) {
          await vscode.commands.executeCommand(
            "workbench.action.terminal.copySelection"
          );
          selection = await vscode.env.clipboard.readText();
        }

        if (selection) {
          chatProvider?.addSelection({
            type: "terminal",
            name: `Terminal: ${terminalName}`,
            content: selection,
          });
          await vscode.commands.executeCommand(
            "vscode-acp-chat.chatView.focus"
          );
        } else {
          vscode.window.showInformationMessage("No text selected in terminal.");
        }
      }
    )
  );

  context.subscriptions.push({
    dispose: () => {
      chatProvider?.dispose();
      agentPool?.dispose();
    },
  });

  // Register the view and commands before starting potentially large I/O.
  // History operations themselves await this shared initialization promise.
  void promptHistory.initialize().catch((error: unknown) => {
    console.warn("[PromptHistoryStore] Migration failed:", error);
    void vscode.window.showWarningMessage(
      "Could not migrate prompt history. Existing history is preserved. Check that the extension's global storage directory is writable, then reload the window."
    );
  });

  // Silently check remote registry in background (logs warning only on failure, preserves cache)
  void registryService.syncInBackground();
  // Best-effort cleanup of any deferred old-version directories / stale staging dirs
  void agentInstaller.retryPendingCleanups();
}

/**
 * Escapes Markdown syntax characters so agent names/ids from configuration
 * cannot break out of (or inject markup into) the status bar tooltip.
 */
function escapeMarkdownLabel(text: string): string {
  return text.replace(/([\\`*_{}[\]()#+.!|-])/g, "\\$&");
}

/**
 * Updates the status bar item to reflect the agent pool state:
 * shows the number of connected agents, with a hover tooltip
 * listing each agent's name, connection state, and active sessions.
 */
function updateStatusBar(): void {
  if (!statusBarItem || !agentPool) return;

  const agents = agentPool.getAgentSummaries();
  const connected = agents.filter((a) => a.connected);

  if (connected.length === 0) {
    statusBarItem.text = "$(debug-disconnect) ACP";
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.warningBackground"
    );
    statusBarItem.tooltip = "ACP: No connected agents\nClick to open chat";
    return;
  }

  statusBarItem.text = `$(check) ACP (${connected.length})`;
  statusBarItem.backgroundColor = undefined;

  const tooltip = new vscode.MarkdownString();
  tooltip.supportThemeIcons = true;
  tooltip.isTrusted = true;
  tooltip.appendMarkdown(
    `**ACP Agents** &nbsp;${connected.length} connected\n\n`
  );
  for (const agent of agents) {
    const icon = agent.connected ? "$(check)" : "$(debug-disconnect)";
    const sessions =
      agent.activeSessions === 1
        ? "1 session"
        : `${agent.activeSessions} sessions`;
    tooltip.appendMarkdown(
      `- ${icon} **${escapeMarkdownLabel(agent.name)}** \`${agent.id}\` · ${sessions}\n\n`
    );
  }
  tooltip.appendMarkdown(`---\n\n*Click to open chat*`);
  statusBarItem.tooltip = tooltip;
}

/**
 * Cleans up resources when the extension is deactivated.
 */
export async function deactivate() {
  chatProvider?.dispose();
  agentPool?.dispose();
  configureAgentServices(null, null);
  try {
    await promptHistory?.flush();
  } catch (error) {
    console.warn("[PromptHistoryStore] Flush failed on deactivate:", error);
  }
}
