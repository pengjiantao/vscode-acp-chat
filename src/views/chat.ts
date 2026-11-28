import * as vscode from "vscode";
import * as path from "path";
import { searchWorkspaceFiles } from "../utils/file-search";
import { getAdditionalDirectories, getWorkspaceRoot } from "../utils/workspace";
import {
  ACPClient,
  isAuthRequiredError,
  isModelScopedConfigOption,
  type ContextUsageUpdate,
  type GenericConfigOption,
} from "../acp/client";
import { AgentPool } from "../acp/agent-pool";
import { AuthManager } from "../acp/auth-manager";
import {
  getAgent,
  getAgentInstaller,
  getAgentsWithStatus,
  getFirstAvailableAgent,
  getRegistryAgentsWithStatus,
  getRegistryService,
  invalidateAgentCache,
  isAgentAvailable,
  LEGACY_AGENT_ID_ALIASES,
  resolveCanonicalAgentId,
  type AgentWithStatus,
} from "../acp/agents";
import { DiffManager, LEGACY_SESSION } from "../acp/diff-manager";
import { FileHandler } from "../acp/file-handler";
import { TerminalHandler } from "../acp/terminal-handler";
import {
  LocalSessionManager,
  globalStateSessionStore,
  inMemorySessionStore,
  isNewSession,
  type SessionInfo,
  type StoredSessionRecord,
} from "../acp/session-manager";
import { DocumentSyncManager } from "../acp/document-sync";
import {
  InMemoryPromptHistoryStore,
  type PromptHistory,
} from "./prompt-history-store";
import { extractMentions } from "../utils/mention-serializer";
import { AsyncSerialQueue, AsyncSerialProcessor } from "../utils/async-queue";
import { withTimeout } from "../utils/async";
import { toLf } from "../utils/text";
import { DesktopNotificationHandler } from "../notifications/handler";
import type { DesktopNotificationSpec } from "../notifications/spec";
import {
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ToolCall,
  type ToolCallContent,
  type ToolCallUpdate,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type CompleteElicitationNotification,
  type PlanEntry,
  type NewSessionResponse,
  type LoadSessionResponse,
} from "@agentclientprotocol/sdk/unstable";
import type {
  ExtensionMessage,
  FileLineRange,
  Mention,
  OpenFileMessage,
  SessionTab,
  ToolCallContentItem,
  ToolCallRawInput,
  WebviewMessage,
} from "./webview/types";

const SELECTED_AGENT_KEY = "vscode-acp-chat.selectedAgent";
const AGENT_PREFS_KEY = "vscode-acp-chat.agentPreferences.v1";

/**
 * Context key gating the `view/title` Fork button. Set by
 * `ChatViewProvider.syncForkContext()` and consumed by the `when` clause in
 * `package.json`.
 */
export const CAN_FORK_SESSION_CONTEXT = "vscode-acp-chat.canForkSession";

/** Test seam for the `setContext` IPC; defaults to the real VS Code command. */
export type SetContextFn = (
  key: string,
  value: boolean
) => void | Thenable<unknown>;

interface AgentPreference {
  modeId?: string;
  modelId?: string;
  configOptionValues: Record<string, string>;
  starredModels: string[];
  modelConfigOptionValues?: Record<string, Record<string, string>>;
}

type AgentPreferences = Record<string, AgentPreference>;

const EDIT_CUSTOM_AGENT_ITEM_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("edit"),
  tooltip: "Edit this custom agent in settings",
};

const EDIT_CUSTOM_AGENTS_PICK_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("edit"),
  tooltip: "Edit / add custom agents in settings",
};

const BROWSE_INSTALLABLE_AGENTS_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("settings-gear"),
  tooltip: "Manage / install agents from ACP Registry",
};

const OPEN_HOMEPAGE_ITEM_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("link-external"),
  tooltip: "Open official website",
};

const INSTALL_AGENT_ITEM_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("cloud-download"),
  tooltip: "Install agent",
};

const UPDATE_AGENT_ITEM_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("cloud-download"),
  tooltip: "Update agent to latest version",
};

const UNINSTALL_AGENT_ITEM_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("trash"),
  tooltip: "Uninstall managed agent",
};

const REFRESH_REGISTRY_PICK_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("refresh"),
  tooltip: "Refresh ACP Registry",
};

/**
 * QuickPick subtitle shared by the installed-agents picker and the registry
 * management picker: version numbers only, so both lists read the same way.
 */
function formatAgentVersionLine(agent: AgentWithStatus): string {
  const installed = agent.version ? `v${agent.version}` : "";
  const latest = agent.latestVersion ? `v${agent.latestVersion}` : "";
  if (agent.updateAvailable && installed && latest) {
    return `${installed} → ${latest}`;
  }
  return installed || latest;
}

/**
 * Registry agents ship a description, custom agents may not. Generate one from
 * the agent name so every QuickPick row keeps the same two-line height.
 */
function describeAgent(agent: AgentWithStatus): string {
  const configured = agent.description?.trim();
  if (configured) {
    return configured;
  }
  return agent.custom
    ? `Custom ACP agent "${agent.name}"`
    : `ACP agent "${agent.name}"`;
}

/** Opens the Settings UI focused on the custom agents configuration. */
function openCustomAgentsSettings(): Thenable<unknown> {
  return vscode.commands.executeCommand(
    "workbench.action.openSettings",
    "vscode-acp-chat.customAgents"
  );
}

/** Adapt an unsubscribe callback to the `vscode.Disposable` shape. */
function toDisposable(unsubscribe: () => void): vscode.Disposable {
  return { dispose: unsubscribe };
}

/** SDK tool input is opaque; surface it to the webview as-is. */
function toToolCallRawInput(value: unknown): ToolCallRawInput | undefined {
  return value as ToolCallRawInput | undefined;
}

/** Keep only the content items the webview knows how to render. */
function toToolCallContent(
  content: ToolCallContent[] | undefined
): ToolCallContentItem[] | undefined {
  if (!content) return undefined;
  return content.flatMap((item) =>
    item.type === "content" || item.type === "diff" || item.type === "terminal"
      ? [item as unknown as ToolCallContentItem]
      : []
  );
}

function parseFileLineRange(value: string): FileLineRange | undefined {
  const match = value.match(/^L?(\d+)(?:-L?(\d+))?$/);
  if (!match) return undefined;

  const startLine = parseInt(match[1], 10);
  const endLine = match[2] ? parseInt(match[2], 10) : startLine;
  return { startLine, endLine };
}

function splitTrailingLineSuffix(pathText: string): {
  path: string;
  range?: FileLineRange;
} {
  const match = pathText.match(/^(.*):(\d+)(?:-(\d+)|:\d+)?$/);
  if (!match || !match[1] || /^[a-zA-Z]$/.test(match[1])) {
    return { path: pathText };
  }

  const startLine = parseInt(match[2], 10);
  const endLine = match[3] ? parseInt(match[3], 10) : startLine;
  return { path: match[1], range: { startLine, endLine } };
}

export interface SelectionMention {
  type: "selection" | "terminal";
  name: string;
  path?: string;
  content: string;
  range?: FileLineRange;
}

type FinalToolCallUpdate = (ToolCall | ToolCallUpdate) & {
  status: "completed" | "failed";
};

type ToolCallMetadataUpdate = Pick<ToolCall | ToolCallUpdate, "toolCallId"> &
  Partial<
    Pick<
      ToolCall | ToolCallUpdate,
      "rawInput" | "rawOutput" | "kind" | "title" | "content" | "locations"
    >
  >;

interface ToolCallState {
  pending?: boolean;
  startTime?: number;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  kind?: string;
  title?: string;
  content?: ToolCall["content"];
  locations?: ToolCall["locations"];
  baseContent?: Promise<string | undefined>;
  agentId: string;
  sessionId: string;
}

/** A plan tracked per session. `planId: null` marks the legacy snapshot (no id). */
interface PlanSlot {
  planId: string | null;
  entries: PlanEntry[];
}

export class ChatViewProvider
  implements vscode.WebviewViewProvider, vscode.TextDocumentContentProvider
{
  public static readonly viewType = "vscode-acp-chat.chatView";

  private view?: vscode.WebviewView;
  private globalState: vscode.Memento;
  private agentPool: AgentPool;
  private sessionManager: LocalSessionManager;
  private diffManager: DiffManager;
  private fileHandler: FileHandler;
  private terminalHandler: TerminalHandler;
  private documentSyncManager: DocumentSyncManager;
  private authManager = new AuthManager();

  private openSessions = new Map<string, SessionTab>();
  private pendingSessionCreations = new Map<string, Promise<SessionTab>>();
  private pendingSessionLoads = new Map<string, Promise<void>>();
  private pendingForks = new Map<string, Promise<SessionTab>>();
  private activeSessionId: string | null = null;
  private activeAgentId: string = "default";

  private userMessageBuffers = new Map<
    string,
    { buffer: string; images: string[] }
  >();
  private toolCalls: Map<string, ToolCallState> = new Map();
  /** Per-session plans by planId; the tail of each array is the currently displayed plan. */
  private plansBySession = new Map<string, PlanSlot[]>();

  private permissionQueue: Array<{
    id: string;
    agentId: string;
    sessionId?: string;
    params: RequestPermissionRequest;
    resolver: (response: RequestPermissionResponse) => void;
  }> = [];

  private elicitationQueue: Array<{
    id: string;
    agentId: string;
    sessionId?: string;
    elicitationId?: string;
    params: CreateElicitationRequest;
    resolver: (response: CreateElicitationResponse) => void;
  }> = [];

  private sessionUpdateNotifier = new AsyncSerialProcessor<{
    agentId: string;
    client: ACPClient;
    notification: SessionNotification;
  }>((item) =>
    this.handleSessionUpdate(item.agentId, item.client, item.notification)
  );

  private webviewPostNotifier = new AsyncSerialQueue();

  /**
   * Per-session serial queues for model/mode/config RPCs and preference
   * restoration. Serializing per session prevents `setModel` and
   * `setConfigOption` bursts from interleaving, while keeping unrelated
   * sessions independent.
   */
  private sessionConfigQueues = new Map<
    string,
    { queue: AsyncSerialQueue; disposed: boolean }
  >();

  /**
   * Serializes globalState preference read-modify-write cycles so concurrent
   * updates cannot overwrite each other (lost updates).
   */
  private prefUpdateQueue = new AsyncSerialQueue();

  private generatingSessions = new Set<string>();

  /**
   * Identifies which `handleUserMessage()` call owns a session's
   * `pendingPromptStarts` / `generating` flags. `stop` (and `closeSession`)
   * clear the generating flag early, so a replacement turn may start before the
   * stopped one unwinds; the late `finally` must not clear the newcomer's flags.
   */
  private generationTokens = new Map<string, symbol>();

  /**
   * Sessions with a prompt being dispatched (client lookup, lazy `loadSession`
   * restore, storage bookkeeping) but not yet added to `generatingSessions`.
   * Keeps the Fork button hidden across that window so a reconnect never
   * flashes `false → true → false`.
   */
  private pendingPromptStarts = new Set<string>();

  /**
   * Sessions whose `forkSession()` is awaiting the async `findSession` lookup
   * before it starts. Closes the re-entrancy window between the synchronous
   * preflight and the fork RPC.
   */
  private pendingForkPreflights = new Set<string>();

  private lastCanForkContext: boolean | null = null;
  private isDisposed = false;
  private disposables: vscode.Disposable[] = [];
  private viewDisposables: vscode.Disposable[] = [];
  private readonly setContextFn: SetContextFn;

  /**
   * Test-only factory to construct a ChatViewProvider with a single mocked ACPClient or AgentPool.
   * Defaults to a no-op notification spec to avoid reading settings or launching native helpers.
   * `setContextFn` records context updates instead of calling the real VS Code command.
   */
  public static createForTest(
    extensionUri: vscode.Uri,
    clientOrPool: ACPClient | AgentPool,
    globalState: vscode.Memento,
    desktopNotifications: DesktopNotificationSpec = {
      execute: async () => ({ success: true, data: "skipped" }),
    },
    setContextFn?: SetContextFn
  ): ChatViewProvider {
    if (clientOrPool instanceof AgentPool) {
      return new ChatViewProvider(
        extensionUri,
        clientOrPool,
        globalState,
        new InMemoryPromptHistoryStore(),
        desktopNotifications,
        setContextFn
      );
    }
    const pool = new AgentPool({
      clientFactory: () => clientOrPool,
    });
    const provider = new ChatViewProvider(
      extensionUri,
      pool,
      globalState,
      new InMemoryPromptHistoryStore(),
      desktopNotifications,
      setContextFn
    );
    // The test suite never registers real sessions, so seed the pool with the
    // active agent's client up-front. Without it, helpers that lookup clients
    // via getExistingClient (metadata reads, mode/model changes) would no-op,
    // and close/fork paths would be treated as "agent not connected".
    pool.getOrCreateSharedClient(provider.activeAgentId);
    provider.wireClientHandlers(clientOrPool, provider.activeAgentId);
    return provider;
  }

  constructor(
    private readonly extensionUri: vscode.Uri,
    agentPool: AgentPool,
    globalState: vscode.Memento,
    private readonly promptHistory: PromptHistory,
    private readonly desktopNotifications: DesktopNotificationSpec = new DesktopNotificationHandler(
      extensionUri.fsPath
    ),
    setContextFn?: SetContextFn
  ) {
    this.setContextFn =
      setContextFn ??
      ((key, value) =>
        vscode.commands.executeCommand("setContext", key, value));
    this.globalState = globalState;
    this.diffManager = new DiffManager();
    this.fileHandler = new FileHandler(this.diffManager);
    this.terminalHandler = new TerminalHandler();

    const savedAgentId = this.globalState.get<string>(SELECTED_AGENT_KEY);
    const resolvedSaved = savedAgentId
      ? (getAgent(savedAgentId)?.id ?? savedAgentId)
      : undefined;
    if (resolvedSaved && savedAgentId && resolvedSaved !== savedAgentId) {
      void this.globalState.update(SELECTED_AGENT_KEY, resolvedSaved);
    }
    this.activeAgentId = resolvedSaved || getFirstAvailableAgent()?.id || "";
    this.agentPool = agentPool;

    this.sessionManager = new LocalSessionManager((agentId) => {
      const config = vscode.workspace.getConfiguration("vscode-acp-chat");
      const persistent = config.get<boolean>("enablePersistentSessions", true);
      if (!persistent) {
        return inMemorySessionStore(agentId);
      }
      const retentionDays = config.get<number>("sessionRetentionDays", 30);
      const maxSessions = config.get<number>("maxSessionsPerAgent", 300);
      return globalStateSessionStore(
        globalState,
        `vscode-acp-chat.localSessions.v1.${agentId}`,
        { retentionDays, maxSessions },
        agentId
      );
    }, globalState);

    this.documentSyncManager = new DocumentSyncManager(() =>
      this.agentPool.getActiveClients()
    );

    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(
        "acp-old-content",
        this
      )
    );

    // Wire handlers for any newly created ACPClient in the pool
    this.disposables.push(
      toDisposable(
        this.agentPool.onClientCreated((client, agentId) => {
          this.wireClientHandlers(client, agentId);
        })
      )
    );

    // Client creation/disposal and session count changes can all flip whether
    // the active session is forkable (e.g. isolated processes per session).
    this.disposables.push(
      toDisposable(this.agentPool.onDidChange(() => this.syncForkContext()))
    );

    this.disposables.push(
      this.diffManager.onDidChange((sessionId, changes) => {
        const config = vscode.workspace.getConfiguration("vscode-acp-chat");
        const enabled = config.get<boolean>("enableDiffSummary", true);
        if (enabled) {
          this.postMessage({
            type: "diffSummary",
            sessionId:
              sessionId === LEGACY_SESSION
                ? (this.activeSessionId ?? undefined)
                : sessionId,
            changes: changes.map((c) => ({
              path: c.path,
              relativePath: vscode.workspace.asRelativePath(c.path),
              // Normalize both sides for display: the original keeps its raw
              // bytes inside DiffManager for rollback, and CRLF would otherwise
              // leave a trailing \r on every rendered diff line.
              oldText: c.oldText === null ? null : toLf(c.oldText),
              newText: toLf(c.newText),
              status: c.status,
            })),
          });
        }
      })
    );

    // Seed the context to `false` so the button never flashes during startup.
    this.syncForkContext();
  }

  private wireClientHandlers(client: ACPClient, agentId: string): void {
    client.setOnStateChange((state) => {
      this.postMessage({ type: "connectionState", state, agentId });
      if (state === "disconnected" || state === "error") {
        const clientSessions = this.agentPool.getSessionsForClient(client);
        for (const sid of clientSessions) {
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
      this.syncForkContext();
    });

    client.setOnSessionUpdate((notification) => {
      this.sessionUpdateNotifier.push({ agentId, client, notification });
    });

    client.setOnStderr((text) => {
      this.handleStderr(agentId, client, text);
    });

    client.setOnReadTextFile(async (params) => {
      return this.fileHandler.handleReadTextFile(params);
    });

    client.setOnWriteTextFile(async (params) => {
      return this.fileHandler.handleWriteTextFile(params);
    });

    client.setOnCreateTerminal(async (params) => {
      return this.terminalHandler.handleCreateTerminal(params);
    });

    client.setOnTerminalOutput(async (params) => {
      return this.terminalHandler.handleTerminalOutput(params);
    });

    client.setOnWaitForTerminalExit(async (params, options) =>
      this.terminalHandler.handleWaitForTerminalExit(params, options)
    );

    client.setOnKillTerminalCommand(async (params) => {
      return this.terminalHandler.handleKillTerminalCommand(params);
    });

    client.setOnReleaseTerminal(async (params) => {
      return this.terminalHandler.handleReleaseTerminal(params);
    });

    client.setOnPermissionRequest((params) => {
      return this.handlePermissionRequest(agentId, params);
    });

    client.setOnElicitationRequest((params) => {
      return this.handleElicitationRequest(agentId, params);
    });

    client.setOnElicitationComplete((notification) => {
      this.handleElicitationComplete(notification);
    });
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    const path = uri.path;
    // Prefer active session's diff, fallback to any session for legacy URIs without session query
    let change: import("../acp/diff-manager").FileChange | undefined;
    const active = this.activeSessionId;
    if (active) {
      change = this.diffManager.getChange(active, path);
    }
    if (!change) {
      change = this.diffManager.getChangeForAny(path);
    }
    return change?.oldText || "";
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getHtmlContent(webviewView.webview);

    // A re-resolve (e.g. the view was dragged to another container) replaces
    // the subscriptions; drop the previous set first.
    this.disposeViewDisposables();

    const messageHandler = async (message: WebviewMessage): Promise<void> => {
      // Messages cross the webview sandbox boundary; the union type is an
      // idealization, so the runtime guards in each case stay even where the
      // type marks fields required.
      switch (message.type) {
        case "ready": {
          if (this.openSessions.size === 0) {
            const candidate =
              this.activeAgentId && isAgentAvailable(this.activeAgentId)
                ? this.activeAgentId
                : getFirstAvailableAgent()?.id;
            if (candidate) {
              this.activeAgentId = candidate;
              await this.createNewSession(candidate);
            } else {
              this.postMessage({
                type: "allSessions",
                sessions: [],
                activeSessionId: null,
                hasAvailableAgents: getAgentsWithStatus(true).some(
                  (a) => a.available
                ),
              });
            }
          } else {
            this.postMessage({
              type: "allSessions",
              sessions: Array.from(this.openSessions.values()),
              activeSessionId: this.activeSessionId,
              hasAvailableAgents: getAgentsWithStatus(true).some(
                (a) => a.available
              ),
            });
            if (this.activeSessionId) {
              this.sendSessionMetadata(
                this.activeAgentId,
                this.activeSessionId
              );
              this.sendContextUsage(this.activeAgentId, this.activeSessionId);
            }
          }
          this.syncForkContext();
          break;
        }

        case "switchSession": {
          if (message.sessionId && this.openSessions.has(message.sessionId)) {
            this.activeSessionId = message.sessionId;
            const tab = this.openSessions.get(message.sessionId);
            if (tab) {
              this.activeAgentId = tab.agentId;
            }
            this.sendSessionMetadata(this.activeAgentId, this.activeSessionId);
            this.sendContextUsage(this.activeAgentId, this.activeSessionId);
            this.syncForkContext();
          }
          break;
        }

        case "closeSession": {
          if (message.sessionId && message.agentId) {
            await this.closeSession(message.agentId, message.sessionId);
          }
          break;
        }

        case "showOpenSessions": {
          await this.showOpenSessionsQuickPick();
          break;
        }

        case "selectAgent": {
          await this.showNewChatQuickPick();
          break;
        }

        case "installAgents": {
          this.showInstallableAgentsQuickPick();
          break;
        }

        case "sendMessage": {
          if (
            message.text !== undefined ||
            (message.images && message.images.length > 0)
          ) {
            if (!message.sessionId || !message.agentId) break;
            if (message.history) {
              void this.promptHistory
                .add(message.agentId, message.history)
                .catch((error: unknown) =>
                  console.warn("[PromptHistoryStore] Persist failed:", error)
                );
            }
            await this.handleUserMessage(
              message.agentId,
              message.sessionId,
              message.text || "",
              message.images,
              message.mentions
            );
          }
          break;
        }

        case "getPromptHistory": {
          if (message.agentId) {
            try {
              const canonicalId =
                getAgent(message.agentId)?.id ??
                resolveCanonicalAgentId(message.agentId);
              let entries = await this.promptHistory.get(canonicalId);
              if (entries.length === 0) {
                for (const [legacyId, targetCanonical] of Object.entries(
                  LEGACY_AGENT_ID_ALIASES
                )) {
                  if (targetCanonical === canonicalId) {
                    const legacyEntries =
                      await this.promptHistory.get(legacyId);
                    if (legacyEntries.length > 0) {
                      entries = legacyEntries;
                      break;
                    }
                  }
                }
              }
              this.postMessage({
                type: "promptHistory",
                agentId: message.agentId,
                entries,
              });
            } catch (error) {
              console.warn("[PromptHistoryStore] Read failed:", error);
            }
          }
          break;
        }

        case "stop": {
          if (!message.sessionId || !message.agentId) break;
          this.dismissPendingPermissions(message.sessionId);
          this.dismissPendingElicitations(message.sessionId);
          this.generatingSessions.delete(message.sessionId);
          await this.agentPool.cancelSession(
            message.agentId,
            message.sessionId
          );
          this.postMessage({
            type: "streamEnd",
            stopReason: "cancelled",
            agentId: message.agentId,
            sessionId: message.sessionId,
          });
          // Sync only once the cancel RPC settled: the button must not become
          // clickable while the previous turn is still being torn down.
          this.syncForkContext();
          break;
        }

        case "selectMode": {
          if (message.modeId && message.sessionId && message.agentId) {
            await this.handleModeChange(
              message.modeId,
              message.agentId,
              message.sessionId
            );
          }
          break;
        }

        case "selectModel": {
          if (message.modelId && message.sessionId && message.agentId) {
            await this.handleModelChange(
              message.modelId,
              message.agentId,
              message.sessionId
            );
          }
          break;
        }

        case "selectConfigOption": {
          if (message.configId && message.value !== undefined) {
            if (!message.sessionId || !message.agentId) break;
            await this.handleConfigOptionChange(
              message.configId,
              message.value,
              message.agentId,
              message.sessionId
            );
          }
          break;
        }

        case "toggleModelStar": {
          if (
            message.modelId !== undefined &&
            message.isStarred !== undefined
          ) {
            if (!message.sessionId || !message.agentId) break;
            await this.updateAgentPreference(message.agentId, (pref) => {
              const starred = new Set(pref.starredModels);
              if (message.isStarred) {
                starred.add(message.modelId!);
              } else {
                starred.delete(message.modelId!);
              }
              return { ...pref, starredModels: Array.from(starred) };
            });
            this.sendSessionMetadata(message.agentId, message.sessionId);
          }
          break;
        }

        case "permissionResponse": {
          if (message.requestId && message.outcome) {
            const pending = this.permissionQueue.find(
              (p) => p.id === message.requestId
            );
            if (pending) {
              const outcome =
                message.outcome.outcome === "selected"
                  ? {
                      outcome: "selected" as const,
                      optionId: message.outcome.optionId!,
                    }
                  : { outcome: "cancelled" as const };
              pending.resolver({ outcome });
              this.permissionQueue = this.permissionQueue.filter(
                (p) => p.id !== message.requestId
              );
            }
          }
          break;
        }

        case "elicitationResponse": {
          if (message.requestId && message.elicitationAction) {
            const pending = this.elicitationQueue.find(
              (p) => p.id === message.requestId
            );
            if (pending) {
              if (message.elicitationAction === "accept") {
                pending.resolver({
                  action: "accept",
                  content: message.elicitationContent ?? null,
                });
              } else {
                pending.resolver({ action: message.elicitationAction });
              }
              this.elicitationQueue = this.elicitationQueue.filter(
                (p) => p.id !== message.requestId
              );
            }
          }
          break;
        }

        case "searchFiles": {
          if (message.text !== undefined) {
            const query = message.text;
            const results = await searchWorkspaceFiles(query, {
              maxResults: 20,
              includeHidden: true,
            });
            this.postMessage({
              type: "fileSearchResults",
              results,
            });
          }
          break;
        }

        case "openFile": {
          await this.handleOpenFile(message);
          break;
        }

        case "reviewDiff": {
          if (message.path && message.sessionId) {
            await this.handleReviewDiff(message.path, message.sessionId);
          }
          break;
        }

        case "acceptDiff": {
          if (message.path && message.sessionId) {
            this.diffManager.accept(message.sessionId, message.path);
          }
          break;
        }

        case "rollbackDiff": {
          if (message.path && message.sessionId) {
            await this.diffManager.rollback(message.sessionId, message.path);
          }
          break;
        }

        case "acceptAllDiffs": {
          if (message.sessionId) {
            this.diffManager.acceptAll(message.sessionId);
          }
          break;
        }

        case "rollbackAllDiffs": {
          if (message.sessionId) {
            await this.diffManager.rollbackAll(message.sessionId);
          }
          break;
        }

        default: {
          // Exhaustiveness: a new WebviewMessage variant without a case here
          // is a compile error instead of a silently dropped message.
          const _exhaustive: never = message;
          void _exhaustive;
          break;
        }
      }
    };

    const messageSub =
      webviewView.webview.onDidReceiveMessage?.(messageHandler);
    if (messageSub) this.viewDisposables.push(messageSub);

    const visibilitySub = webviewView.onDidChangeVisibility?.(() => {
      if (webviewView.visible) this.syncForkContext();
    });
    if (visibilitySub) this.viewDisposables.push(visibilitySub);

    const disposeSub = webviewView.onDidDispose?.(() => {
      this.disposeViewDisposables();
      if (this.view === webviewView) {
        this.view = undefined;
      }
    });
    if (disposeSub) this.viewDisposables.push(disposeSub);

    // A re-resolve after the view was moved keeps `openSessions`; sync now
    // instead of waiting for the webview script's "ready" message.
    this.syncForkContext();
  }

  private disposeViewDisposables(): void {
    for (const disposable of this.viewDisposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // ignore
      }
    }
  }

  public dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.disposeViewDisposables();
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // ignore
      }
    }
    for (const entry of this.sessionConfigQueues.values()) {
      entry.disposed = true;
      entry.queue.dispose();
    }
    this.sessionConfigQueues.clear();
    this.prefUpdateQueue.dispose();
    this.documentSyncManager.dispose();
    this.diffManager.dispose();
  }

  // -------------------------------------------------------------------
  // Session Creation & Lifecycle
  // -------------------------------------------------------------------

  public async createNewSession(agentId: string): Promise<SessionTab> {
    const tempSessionId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const agent = getAgent(agentId);
    const agentName = agent?.name || agentId;

    const tempSessionTab: SessionTab = {
      sessionId: tempSessionId,
      agentId,
      agentName,
      title: "New session",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      isLoading: true,
      loadingTitle: "Starting agent...",
      newSession: true,
    };

    this.openSessions.set(tempSessionId, tempSessionTab);
    this.activeSessionId = tempSessionId;
    this.activeAgentId = agentId;
    this.globalState.update(SELECTED_AGENT_KEY, agentId);

    this.postMessage({
      type: "sessionCreated",
      session: tempSessionTab,
      hasAvailableAgents: getAgentsWithStatus().some((a) => a.available),
    });
    this.syncForkContext();

    const createPromise = (async (): Promise<SessionTab> => {
      const cwd = getWorkspaceRoot();
      let boundSessionId = tempSessionId;
      try {
        const connectResult = await withTimeout(
          this.agentPool.getSessionClient(agentId, cwd, tempSessionId),
          60000,
          `Agent "${agentId}" connection timed out after 60s`
        );
        const client = connectResult.client;
        if (!this.openSessions.has(tempSessionId)) {
          this.agentPool.releaseSession(agentId, tempSessionId);
          return tempSessionTab;
        }

        const response = await this.newSessionWithAuth(
          client,
          agentId,
          cwd,
          tempSessionId
        );
        const sessionId = response.sessionId;

        // If tab was closed while initializing, clean up and exit
        if (!this.openSessions.has(tempSessionId)) {
          const caps = client.getAgentCapabilities();
          if (caps?.sessionCapabilities?.close) {
            try {
              await client.closeSession({ sessionId });
            } catch {
              // ignore
            }
          }
          this.agentPool.releaseSession(agentId, tempSessionId);
          return tempSessionTab;
        }

        this.agentPool.rebindSession(agentId, tempSessionId, sessionId);
        boundSessionId = sessionId;
        this.agentPool.registerSession(agentId, sessionId);

        // Guard: rebind and tab replacement window check
        if (!this.openSessions.has(tempSessionId)) {
          const caps = client.getAgentCapabilities();
          if (caps?.sessionCapabilities?.close) {
            try {
              await client.closeSession({ sessionId });
            } catch {
              // ignore
            }
          }
          this.agentPool.unregisterSession(agentId, sessionId);
          return tempSessionTab;
        }

        await this.sessionManager.recordSession(agentId, sessionId, cwd);
        this.agentPool.markSessionLoadedOnClient(client, sessionId);

        // Read back the stored record to get the default title, ensuring
        // consistency with the session store even if the agent never sends
        // a session_info_update event.
        const storedRecord = await this.sessionManager.findSession(sessionId);
        const sessionTitle = storedRecord?.title || `Session ${sessionId}`;

        const realSessionTab: SessionTab = {
          sessionId,
          agentId,
          agentName: client.getAgentName() || agentName,
          title: sessionTitle,
          createdAt: tempSessionTab.createdAt,
          updatedAt: Date.now(),
          isLoading: false,
          newSession: true,
        };

        // Replace temp tab with real tab in openSessions preserving tab order
        const updatedOpenSessions = new Map<string, SessionTab>();
        for (const [sid, tab] of this.openSessions.entries()) {
          if (sid === tempSessionId) {
            updatedOpenSessions.set(sessionId, realSessionTab);
          } else {
            updatedOpenSessions.set(sid, tab);
          }
        }
        this.openSessions = updatedOpenSessions;

        if (this.activeSessionId === tempSessionId) {
          this.activeSessionId = sessionId;
        }

        this.postMessage({
          type: "sessionIdChanged",
          oldSessionId: tempSessionId,
          newSessionId: sessionId,
          session: realSessionTab,
        });
        this.syncForkContext();

        await this.restoreSessionPreferences(agentId, sessionId);
        this.sendSessionMetadata(agentId, sessionId);
        this.documentSyncManager.syncCapabilities();

        return realSessionTab;
      } catch (error) {
        const tabGone =
          !this.openSessions.has(tempSessionId) &&
          !this.openSessions.has(boundSessionId);
        if (tabGone) {
          this.agentPool.releaseSession(agentId, boundSessionId);
          return tempSessionTab;
        }
        console.error("[Chat] Failed to create new session:", error);
        const errorMessage =
          error instanceof Error ? error.message : JSON.stringify(error);
        const tab = this.openSessions.get(tempSessionId);
        if (tab) {
          tab.isLoading = false;
          tab.error = errorMessage;
        }
        this.syncForkContext();
        this.postMessage({
          type: "sessionLoadFailed",
          sessionId: tempSessionId,
          error: errorMessage,
          agentId,
        });
        this.postMessage({
          type: "error",
          text: `Failed to create session: ${errorMessage}`,
          agentId,
          sessionId: tempSessionId,
        });
        throw error;
      } finally {
        this.pendingSessionCreations.delete(tempSessionId);
        this.syncForkContext();
      }
    })();

    this.pendingSessionCreations.set(tempSessionId, createPromise);
    return createPromise;
  }

  /**
   * Create a session, intercepting `auth_required` with the interactive
   * auth flow and retrying once. `tempSessionId` guards against retrying
   * after the user closed the pending tab while authenticating.
   */
  private async newSessionWithAuth(
    client: ACPClient,
    agentId: string,
    cwd: string,
    tempSessionId: string
  ): Promise<NewSessionResponse> {
    const request = () =>
      withTimeout(
        client.newSession(cwd, getAdditionalDirectories()),
        60000,
        `Agent "${agentId}" newSession RPC timed out after 60s`
      );
    try {
      return await request();
    } catch (error) {
      if (
        !isAuthRequiredError(error) ||
        !this.openSessions.has(tempSessionId)
      ) {
        throw error;
      }
      const authenticated = await this.authManager.ensureAuthenticated(
        agentId,
        client
      );
      if (!authenticated) throw error;
      return request();
    }
  }

  /**
   * Single source of truth for "can this session be forked right now".
   *
   * Shared by `canForkSession()` (drives the `view/title` button) and
   * `forkSession()` (throws the returned message), so the button is only shown
   * when clicking it would actually succeed. Purely synchronous by design: no
   * storage lookups, so a burst of tab switches cannot race.
   *
   * @param options.requireConnected Require a live connection. `forkSession()`
   * passes `false` to keep its reconnect-on-demand path working.
   */
  private getForkPreconditionError(
    sessionId: string | null | undefined,
    options?: { requireConnected?: boolean }
  ): string | null {
    if (!sessionId || !this.openSessions.has(sessionId)) {
      return "No session available to fork";
    }

    const tab = this.openSessions.get(sessionId)!;

    if (isNewSession(tab)) {
      return "Cannot fork a new session. Please send some messages before forking.";
    }

    // `tab.error` is a one-way latch: a tab that failed to load is not a valid
    // fork source until it is closed and reopened, even if a later prompt on it
    // succeeds.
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
    // The pool inserts an entry before `connect()` completes, and
    // `teardownConnection()` keeps the last capabilities. A client that never
    // finished `initialize` (no caps, not connected) is "not connected" rather
    // than "does not support fork".
    if (!caps && !client.isConnected()) {
      return `Agent "${tab.agentId}" is not connected`;
    }
    if (!caps?.sessionCapabilities?.fork) {
      return "This agent does not support fork";
    }

    return null;
  }

  /**
   * Whether the Fork button should be visible for the given session.
   * Defaults to the active tab; only the active tab ever drives the context.
   */
  public canForkSession(
    sessionId: string | null = this.activeSessionId
  ): boolean {
    return (
      this.getForkPreconditionError(sessionId, { requireConnected: true }) ===
      null
    );
  }

  /**
   * Push `canForkSession()` for the active tab into the
   * `vscode-acp-chat.canForkSession` context key. Deduplicates unchanged
   * values so streaming/high-frequency events cannot flood the IPC channel.
   */
  private syncForkContext(): void {
    if (this.isDisposed) {
      return;
    }
    const canFork = this.canForkSession();
    if (canFork === this.lastCanForkContext) {
      return;
    }
    this.lastCanForkContext = canFork;
    const reportFailure = (error: unknown): void => {
      console.warn("[Chat] Failed to update canForkSession context:", error);
    };
    // Delivered synchronously so rapid tab switches keep a deterministic order;
    // the try/catch also covers an injected `setContextFn` that throws instead
    // of returning a rejected thenable.
    try {
      void Promise.resolve(
        this.setContextFn(CAN_FORK_SESSION_CONTEXT, canFork)
      ).catch(reportFailure);
    } catch (error) {
      reportFailure(error);
    }
  }

  public async forkSession(sessionId: string): Promise<SessionTab> {
    const originalSessionId = sessionId;

    // Same rules as the `view/title` button, minus the hard "connected" check:
    // a disconnected-but-initialized client may be transparently reconnected by
    // `getSessionClient` below.
    const preflightError = this.getForkPreconditionError(originalSessionId, {
      requireConnected: false,
    });
    if (preflightError) {
      throw new Error(preflightError);
    }

    const originalTab = this.openSessions.get(originalSessionId)!;
    const agentId = originalTab.agentId;

    // Block concurrent fork attempts while the persisted record is being read.
    this.pendingForkPreflights.add(originalSessionId);
    this.syncForkContext();

    let stored: StoredSessionRecord | undefined;
    try {
      stored = await this.sessionManager.findSession(originalSessionId);
    } finally {
      this.pendingForkPreflights.delete(originalSessionId);
    }

    // No `syncForkContext()` here on purpose: the tab itself looks forkable
    // (only the persisted record disagrees), so a sync would emit `true` right
    // before the command rejects. Leave the last value as-is; the next natural
    // sync point re-evaluates from scratch.
    if (stored && isNewSession(stored)) {
      throw new Error(
        "Cannot fork a new session. Please send some messages before forking."
      );
    }

    // Re-check after the await: the tab may have gone busy or lost its client.
    const postAwaitError = this.getForkPreconditionError(originalSessionId, {
      requireConnected: false,
    });
    if (postAwaitError) {
      this.syncForkContext();
      throw new Error(postAwaitError);
    }

    const tempSessionId = `pending-fork-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const newTitle = `${originalTab.title} (fork)`;

    const tempSessionTab: SessionTab = {
      sessionId: tempSessionId,
      agentId,
      agentName: originalTab.agentName,
      title: newTitle,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      isLoading: true,
      loadingTitle: "Forking session...",
      newSession: true,
    };

    this.openSessions.set(tempSessionId, tempSessionTab);
    this.activeSessionId = tempSessionId;
    this.activeAgentId = agentId;

    this.postMessage({
      type: "sessionCreated",
      session: tempSessionTab,
      hasAvailableAgents: getAgentsWithStatus().some((a) => a.available),
    });
    this.syncForkContext();

    const forkPromise = (async (): Promise<SessionTab> => {
      const cwd = getWorkspaceRoot();
      try {
        const connectResult = await withTimeout(
          this.agentPool.getSessionClient(agentId, cwd, originalSessionId),
          60000,
          `Agent "${agentId}" connection timed out after 60s`
        );
        const forkClient = connectResult.client;

        if (!this.openSessions.has(tempSessionId)) {
          return tempSessionTab;
        }

        if (connectResult.isFreshProcess) {
          const caps = forkClient.getAgentCapabilities();
          if (caps?.loadSession) {
            try {
              await this.loadSessionWithAuth(forkClient, agentId, {
                sessionId: originalSessionId,
                cwd,
                additionalDirectories: getAdditionalDirectories(),
              });
              this.agentPool.markSessionLoadedOnClient(
                forkClient,
                originalSessionId
              );
            } catch (loadErr) {
              console.warn(
                `[Chat] Failed to restore parent session "${originalSessionId}" before fork:`,
                loadErr
              );
            }
          }
        }

        const response = await withTimeout(
          forkClient.forkSession({
            sessionId: originalSessionId,
            cwd,
            additionalDirectories: getAdditionalDirectories(),
          }),
          60000,
          `Agent "${agentId}" forkSession RPC timed out after 60s`
        );

        const newSessionId = response.sessionId;

        if (!this.openSessions.has(tempSessionId)) {
          const forkCaps = forkClient.getAgentCapabilities();
          if (forkCaps?.sessionCapabilities?.close) {
            try {
              await forkClient.closeSession({ sessionId: newSessionId });
            } catch {
              // ignore
            }
          }
          return tempSessionTab;
        }

        this.agentPool.registerSession(
          agentId,
          newSessionId,
          originalSessionId
        );
        this.agentPool.markSessionLoadedOnClient(forkClient, newSessionId);

        if (!this.openSessions.has(tempSessionId)) {
          const forkCaps = forkClient.getAgentCapabilities();
          if (forkCaps?.sessionCapabilities?.close) {
            try {
              await forkClient.closeSession({ sessionId: newSessionId });
            } catch {
              // ignore
            }
          }
          this.agentPool.unregisterSession(agentId, newSessionId);
          return tempSessionTab;
        }

        await this.sessionManager.recordSession(
          agentId,
          newSessionId,
          cwd,
          newTitle,
          { newSession: true }
        );

        const realSessionTab: SessionTab = {
          sessionId: newSessionId,
          agentId,
          agentName: forkClient.getAgentName() || originalTab.agentName,
          title: newTitle,
          createdAt: tempSessionTab.createdAt,
          updatedAt: Date.now(),
          isLoading: true,
          loadingTitle: "Forking session...",
          newSession: true,
        };

        // Preserve tab order: replace temp entry in-place rather than delete+set (which would move tab to end)
        const updatedOpenSessions = new Map<string, SessionTab>();
        for (const [sid, tab] of this.openSessions.entries()) {
          if (sid === tempSessionId) {
            updatedOpenSessions.set(newSessionId, realSessionTab);
          } else {
            updatedOpenSessions.set(sid, tab);
          }
        }
        this.openSessions = updatedOpenSessions;

        if (this.activeSessionId === tempSessionId) {
          this.activeSessionId = newSessionId;
        }

        this.postMessage({
          type: "sessionIdChanged",
          oldSessionId: tempSessionId,
          newSessionId,
          session: realSessionTab,
        });
        this.syncForkContext();

        // Unified clear: wipe frontend transcript + auxiliary state before the
        // frontend copy. The fork RPC may have partially replayed chunks, so
        // clear them and keep "Forking session..." loading until the copy
        // completes. We pass isLoading/loadingTitle so the webview can
        // re-create the placeholder even if a partial replay had already
        // hidden it.
        await this.sessionUpdateNotifier.waitForIdle();
        this.clearSessionTransientState(newSessionId);
        this.postMessage({
          type: "sessionClear",
          sessionId: newSessionId,
          isLoading: true,
          loadingTitle: "Forking session...",
        });
        // Ensure the clear is delivered before the copy overwrites the tab
        await this.webviewPostNotifier.waitForIdle();

        // Fork inherits the source session's plan slots (after the transient
        // state clear above) so plan_removed stays consistent in the new tab.
        this.plansBySession.set(
          newSessionId,
          structuredClone(this.plansBySession.get(originalSessionId) ?? [])
        );

        // Copy the original session data on the frontend instead of asking
        // the agent to replay history via session/load. The copy is
        // synchronous in the webview, so hide the placeholder right after.
        this.postMessage({
          type: "sessionCopy",
          sourceSessionId: originalSessionId,
          targetSessionId: newSessionId,
          agentId,
          agentName: originalTab.agentName,
        });
        await this.webviewPostNotifier.waitForIdle();

        realSessionTab.isLoading = false;
        this.syncForkContext();
        this.postMessage({
          type: "sessionLoaded",
          sessionId: newSessionId,
          agentId,
        });

        if (this.openSessions.has(newSessionId)) {
          await this.restoreSessionPreferences(agentId, newSessionId);
          this.sendSessionMetadata(agentId, newSessionId);
          this.sendContextUsage(agentId, newSessionId);
          this.documentSyncManager.syncCapabilities();
        }

        return realSessionTab;
      } catch (error) {
        if (!this.openSessions.has(tempSessionId)) {
          return tempSessionTab;
        }
        console.error("[Chat] Failed to fork session:", error);
        const errorMessage =
          error instanceof Error ? error.message : JSON.stringify(error);
        const tab = this.openSessions.get(tempSessionId);
        if (tab) {
          tab.isLoading = false;
          tab.error = errorMessage;
        }
        this.syncForkContext();
        this.postMessage({
          type: "sessionLoadFailed",
          sessionId: tempSessionId,
          error: errorMessage,
          agentId,
        });
        this.postMessage({
          type: "error",
          text: `Failed to fork session: ${errorMessage}`,
          agentId,
          sessionId: tempSessionId,
        });
        throw error;
      } finally {
        this.pendingForks.delete(tempSessionId);
        this.pendingForks.delete(originalSessionId);
        this.syncForkContext();
      }
    })();

    this.pendingForks.set(tempSessionId, forkPromise);
    // Also track original id to block concurrent fork on same session
    this.pendingForks.set(originalSessionId, forkPromise);
    return forkPromise;
  }

  public async closeSession(agentId: string, sessionId: string): Promise<void> {
    this.pendingSessionCreations.delete(sessionId);
    this.pendingSessionLoads.delete(sessionId);
    this.pendingForks.delete(sessionId);
    this.disposeSessionConfigQueue(sessionId);

    // Capture the closing tab's agent up-front so we can reuse it later if this
    // close leaves the panel with no tabs.
    const closingTab = this.openSessions.get(sessionId);
    const closingAgentId = closingTab?.agentId ?? agentId;

    // Suppress late response notifications while the cancellation RPC is pending.
    if (this.generatingSessions.delete(sessionId)) {
      await this.agentPool.cancelSession(agentId, sessionId);
    }

    // The agent-side close/cancel is best-effort: if the agent's client is no
    // longer in the pool (connect failure, crash, idle teardown), skip the RPC
    // and let the local cleanup below finish — the tab must never get stuck.
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    if (client) {
      const caps = client.getAgentCapabilities();
      if (caps?.sessionCapabilities?.close) {
        try {
          await client.closeSession({ sessionId });
        } catch (err) {
          console.warn(
            `[Chat] Failed to close session "${sessionId}" on agent "${agentId}", falling back to cancel:`,
            err
          );
          try {
            await client.cancel(sessionId);
          } catch {
            // ignore
          }
        }
      } else {
        try {
          await client.cancel(sessionId);
        } catch {
          // ignore
        }
      }
    }

    // Update local tab state *before* unregistering from the pool: in
    // `isolated` mode `unregisterSession` notifies pool listeners (which sync
    // the Fork context), and that must never observe an `activeSessionId`
    // pointing at a tab that is already closing.
    this.openSessions.delete(sessionId);
    this.userMessageBuffers.delete(sessionId);
    this.diffManager.deleteSession(sessionId);
    this.plansBySession.delete(sessionId);

    const closedActiveSession = this.activeSessionId === sessionId;
    let nextTab: SessionTab | undefined;
    if (closedActiveSession) {
      const remaining = Array.from(this.openSessions.values());
      nextTab = remaining[remaining.length - 1];
      this.activeSessionId = nextTab ? nextTab.sessionId : null;
      if (nextTab) {
        this.activeAgentId = nextTab.agentId;
      }
    }

    this.agentPool.unregisterSession(agentId, sessionId);

    // If the session was never used (newSession === true),
    // remove it from persistence so it does not appear in history. Closing a
    // new session should be as if it was never created.
    try {
      const cached =
        (await this.sessionManager.getStore(agentId).readOne(sessionId)) ??
        (await this.sessionManager.findSession(sessionId));
      if (cached && isNewSession(cached)) {
        await this.sessionManager.deleteSession(
          cached.agentId || agentId,
          sessionId
        );
      }
    } catch {
      // ignore new-session cleanup failure
    }

    this.postMessage({
      type: "sessionClosed",
      sessionId,
      agentId,
    });

    // If the closed tab was the active one, announce the tab we switched to
    // during the local-state update above.
    if (closedActiveSession && nextTab) {
      this.postMessage({
        type: "activeSessionChanged",
        sessionId: nextTab.sessionId,
      });
      this.sendSessionMetadata(this.activeAgentId, nextTab.sessionId);
      this.sendContextUsage(this.activeAgentId, nextTab.sessionId);
    }
    this.syncForkContext();

    // If the close left the panel with zero open tabs, automatically start a
    // fresh session using the same agent as the closed tab so the panel never
    // lands on an empty welcome view. Fire-and-forget: the close RPC above
    // has already completed, and a failure here leaves the user on the
    // welcome view (current behavior) rather than blocking the close.
    if (this.openSessions.size === 0) {
      const resolvedAgent = getAgent(closingAgentId);
      const nextAgentId =
        resolvedAgent?.source === "registry" &&
        !isAgentAvailable(resolvedAgent.id)
          ? getFirstAvailableAgent()?.id
          : closingAgentId;
      if (nextAgentId) {
        void this.createNewSession(nextAgentId).catch((err) => {
          console.error(
            `[Chat] Failed to auto-create replacement session for agent "${nextAgentId}":`,
            err
          );
        });
      }
    }
  }

  public async loadHistorySession(
    sessionId: string,
    agentId: string
  ): Promise<void> {
    // 1. If already open in tabs, just activate that tab
    if (this.openSessions.has(sessionId)) {
      this.activeSessionId = sessionId;
      const tab = this.openSessions.get(sessionId);
      const targetAgentId = tab?.agentId ?? agentId;
      this.activeAgentId = targetAgentId;
      this.postMessage({
        type: "activeSessionChanged",
        sessionId,
      });
      this.sendSessionMetadata(targetAgentId, sessionId);
      this.sendContextUsage(targetAgentId, sessionId);
      this.syncForkContext();
      return;
    }

    // 2. Resolve the title from the stored record if available
    let sessionTitle = `Session ${sessionId}`;
    const record = await this.sessionManager.findSession(sessionId);
    if (record?.title) {
      sessionTitle = record.title;
    }
    const resolvedAgent = getAgent(agentId);
    const targetAgentId = resolvedAgent?.id ?? agentId;

    if (
      resolvedAgent?.source === "registry" &&
      !isAgentAvailable(resolvedAgent.id)
    ) {
      if (resolvedAgent.supportedOnPlatform) {
        const choice = await vscode.window.showWarningMessage(
          `Agent "${resolvedAgent.name}" is not installed yet. Install it to resume this session?`,
          "Install Agent",
          "Cancel"
        );
        if (choice !== "Install Agent") {
          return;
        }
        const ok = await this.installOrUpdateManagedAgent(resolvedAgent.id);
        if (!ok || !isAgentAvailable(resolvedAgent.id)) {
          return;
        }
      } else {
        vscode.window.showWarningMessage(
          `Agent "${resolvedAgent.name}" is not supported on this platform.`
        );
        return;
      }
    }

    const initialAgentName = resolvedAgent?.name || targetAgentId;

    const sessionTab: SessionTab = {
      sessionId,
      agentId: targetAgentId,
      agentName: initialAgentName,
      title: sessionTitle,
      createdAt: record?.createdAt
        ? new Date(record.createdAt).getTime()
        : Date.now(),
      updatedAt: record?.updatedAt
        ? new Date(record.updatedAt).getTime()
        : Date.now(),
      isLoading: true,
      loadingTitle: "Loading conversation...",
    };

    this.openSessions.set(sessionId, sessionTab);
    this.activeSessionId = sessionId;
    this.activeAgentId = targetAgentId;

    // Immediately notify webview to render blank tab with loading placeholder
    this.postMessage({
      type: "sessionCreated",
      session: sessionTab,
    });
    this.syncForkContext();

    const loadPromise = (async (): Promise<void> => {
      const cwd = getWorkspaceRoot();
      let client: import("../acp/client").ACPClient | null = null;
      try {
        const connectResult = await withTimeout(
          this.agentPool.getSessionClient(targetAgentId, cwd, sessionId),
          60000,
          `Agent "${targetAgentId}" connection timed out after 60s`
        );
        client = connectResult.client;
        if (!this.openSessions.has(sessionId)) {
          this.agentPool.releaseSession(targetAgentId, sessionId);
          return;
        }
        await this.performSessionLoad({
          agentId: targetAgentId,
          sessionId,
          sessionTab,
          client,
          cwd,
          loadErrorMessage: "[Chat] Failed to load history session:",
        });
      } catch (error) {
        // getClient failure (timeout) is not handled by performSessionLoad
        if (!this.openSessions.has(sessionId)) {
          this.agentPool.releaseSession(targetAgentId, sessionId);
          return;
        }
        console.error("[Chat] Failed to load history session:", error);
        const errorMessage =
          error instanceof Error ? error.message : JSON.stringify(error);
        sessionTab.isLoading = false;
        // Latch the failure: `canForkSession()` refuses any tab with an error
        // until the tab is closed and reopened.
        sessionTab.error = errorMessage;
        this.syncForkContext();
        this.postMessage({
          type: "sessionLoadFailed",
          sessionId,
          error: errorMessage,
          agentId: targetAgentId,
        });
        this.postMessage({
          type: "error",
          text: `Failed to load history: ${errorMessage}`,
          agentId: targetAgentId,
          sessionId,
        });
      } finally {
        this.pendingSessionLoads.delete(sessionId);
        this.syncForkContext();
      }
    })();

    this.pendingSessionLoads.set(sessionId, loadPromise);
    return loadPromise;
  }

  public async deleteHistorySession(
    agentId: string,
    sessionId: string
  ): Promise<void> {
    this.disposeSessionConfigQueue(sessionId);

    // 1. Cancel if the session is currently running
    if (this.generatingSessions.delete(sessionId)) {
      await this.agentPool.cancelSession(agentId, sessionId);
    }

    // 2. Delete session on the agent side (if supported)
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    if (client && client.isConnected()) {
      const caps = client.getAgentCapabilities();
      if (caps?.sessionCapabilities?.delete) {
        try {
          await client.deleteSession({ sessionId });
        } catch (err) {
          console.warn("[Chat] Agent deleteSession failed:", err);
        }
      }
    }

    // 3. Update local tab state before unregistering (see closeSession: the
    // pool's change notification must not observe a closing active tab).
    this.plansBySession.delete(sessionId);
    const closingTab = this.openSessions.get(sessionId);
    let nextTab: SessionTab | undefined;
    const closedActiveSession = this.activeSessionId === sessionId;
    if (closingTab) {
      this.openSessions.delete(sessionId);
      this.userMessageBuffers.delete(sessionId);
      if (closedActiveSession) {
        const remaining = Array.from(this.openSessions.values());
        nextTab = remaining[remaining.length - 1];
        this.activeSessionId = nextTab ? nextTab.sessionId : null;
        if (nextTab) {
          this.activeAgentId = nextTab.agentId;
        }
      }
    }

    this.agentPool.unregisterSession(agentId, sessionId);

    // 4. If the session was open, clean up UI state
    if (closingTab) {
      // Send sessionClosed message to webview
      this.postMessage({
        type: "sessionClosed",
        sessionId,
        agentId,
      });

      // If the deleted session was active, announce the tab we switched to
      if (closedActiveSession && nextTab) {
        this.postMessage({
          type: "activeSessionChanged",
          sessionId: nextTab.sessionId,
        });
        this.sendSessionMetadata(this.activeAgentId, nextTab.sessionId);
        this.sendContextUsage(this.activeAgentId, nextTab.sessionId);
      }
      this.syncForkContext();

      // If no open sessions remain, auto-create a replacement when an agent is usable
      if (this.openSessions.size === 0) {
        const resolvedAgent = getAgent(agentId);
        const nextAgentId =
          resolvedAgent?.source === "registry" &&
          !isAgentAvailable(resolvedAgent.id)
            ? getFirstAvailableAgent()?.id
            : agentId;
        if (nextAgentId) {
          void this.createNewSession(nextAgentId).catch((err) => {
            console.error("[Chat] Failed to auto-create replacement:", err);
          });
        }
      }
    }

    // 5. Delete session from storage
    await this.sessionManager.deleteSession(agentId, sessionId);
  }

  public async listAllSessions(): Promise<SessionInfo[]> {
    const cwd = getWorkspaceRoot();
    const catalogIds = getAgentsWithStatus().map((a) => a.id);
    const storedIds = this.sessionManager.discoverStoredAgentIds();
    const agentIds = Array.from(new Set([...catalogIds, ...storedIds]));
    return this.sessionManager.listAllSessions(cwd, agentIds);
  }

  /** Returns the session ID of the currently active tab, or null if no tab is active. */
  public getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  /** Returns the agent ID associated with the currently active tab. */
  public getActiveAgentId(): string {
    return this.activeAgentId;
  }

  /**
   * Clear transient per-session buffers for a fork target.
   *
   * The host keeps `userMessageBuffers` and `toolCalls` in memory to stitch
   * streamed chunks. After a `forkSession` the new tab inherits no history
   * until the optional `loadSession` replay; any partial fork replay that may
   * have been queued must be discarded. We delete the buffer for `sessionId`
   * (O(1)) and scan `toolCalls` (O(n) over active tools). `toolCalls` is
   * bounded to the handful of concurrent tools for that session, so the scan
   * is negligible; a per-session index would be overkill.
   */
  private clearSessionTransientState(sessionId: string): void {
    this.userMessageBuffers.delete(sessionId);
    this.plansBySession.delete(sessionId);
    for (const [toolCallId, state] of this.toolCalls.entries()) {
      if (state.sessionId === sessionId) {
        this.toolCalls.delete(toolCallId);
      }
    }
  }

  /**
   * Register or update a plan for a session and move it to the tail of the
   * slot list, which is the currently displayed plan. A legacy `plan` snapshot
   * uses `planId: null`.
   */
  private setPlanEntries(
    sessionId: string,
    planId: string | null,
    entries: PlanEntry[]
  ): void {
    const slots = this.plansBySession.get(sessionId) ?? [];
    const existing = slots.findIndex((slot) => slot.planId === planId);
    if (existing >= 0) {
      slots.splice(existing, 1);
    }
    slots.push({ planId, entries });
    this.plansBySession.set(sessionId, slots);
  }

  /**
   * Remove a plan by id. Only when it was the displayed (tail) plan does the
   * panel change: fall back to the remaining most recent plan, or hide the
   * panel with a "planComplete" message when none are left.
   */
  private removePlan(agentId: string, sessionId: string, planId: string): void {
    const slots = this.plansBySession.get(sessionId);
    if (!slots || slots.length === 0) return;
    const index = slots.findIndex((slot) => slot.planId === planId);
    if (index < 0) return;
    slots.splice(index, 1);
    if (index === slots.length) {
      if (slots.length > 0) {
        const fallback = slots[slots.length - 1];
        this.postMessage({
          type: "plan",
          agentId,
          sessionId,
          plan: { entries: fallback.entries, planId: fallback.planId },
        });
      } else {
        this.plansBySession.delete(sessionId);
        this.postMessage({ type: "planComplete", agentId, sessionId });
      }
    }
  }

  /**
   * Shared loadSession pipeline for an already-created tab.
   * The caller must have already created `sessionTab` in `openSessions` with `isLoading:true`
   * and posted `sessionCreated` / `sessionIdChanged` as needed.
   * This helper performs: register, optional agentName sync, loadSession RPC, waitForIdle,
   * flush, and success/failure posting. It is reused by `loadHistorySession` and `forkSession`.
   */
  private async performSessionLoad(params: {
    agentId: string;
    sessionId: string;
    sessionTab: SessionTab;
    client: ACPClient;
    cwd: string;
    loadErrorMessage: string;
  }): Promise<void> {
    const { agentId, sessionId, sessionTab, client, cwd, loadErrorMessage } =
      params;

    if (!this.openSessions.has(sessionId)) {
      this.agentPool.releaseSession(agentId, sessionId);
      return;
    }

    this.agentPool.registerSession(agentId, sessionId);

    if (
      client.getAgentName() &&
      client.getAgentName() !== sessionTab.agentName
    ) {
      sessionTab.agentName = client.getAgentName();
      if (this.openSessions.has(sessionId)) {
        this.postMessage({
          type: "sessionUpdated",
          agentId,
          sessionId,
          agentName: sessionTab.agentName,
        });
      }
    }

    try {
      await this.loadSessionWithAuth(client, agentId, {
        sessionId,
        cwd,
        additionalDirectories: getAdditionalDirectories(),
      });
      this.agentPool.markSessionLoadedOnClient(client, sessionId);
      await this.sessionUpdateNotifier.waitForIdle();
      this.flushUserMessageBuffer(sessionId);

      if (!this.openSessions.has(sessionId)) {
        this.agentPool.unregisterSession(agentId, sessionId);
        const caps = client.getAgentCapabilities();
        if (caps?.sessionCapabilities?.close) {
          try {
            await client.closeSession({ sessionId });
          } catch {
            // ignore
          }
        }
        return;
      }

      await this.ensureValidSessionModel(agentId, sessionId);

      sessionTab.isLoading = false;
      this.syncForkContext();
      this.postMessage({
        type: "sessionLoaded",
        sessionId,
        agentId,
      });
      this.postMessage({
        type: "streamEnd",
        stopReason: "history_load",
        agentId,
        sessionId,
      });
      this.sendSessionMetadata(agentId, sessionId);
      this.documentSyncManager.syncCapabilities();
    } catch (error) {
      if (!this.openSessions.has(sessionId)) {
        this.agentPool.unregisterSession(agentId, sessionId);
        return;
      }
      console.error(loadErrorMessage, error);
      const errorMessage =
        error instanceof Error ? error.message : JSON.stringify(error);
      sessionTab.isLoading = false;
      // Without this the tab would look idle to `canForkSession()` and light up
      // the Fork button on a session that failed to load.
      sessionTab.error = errorMessage;
      this.syncForkContext();
      this.postMessage({
        type: "sessionLoadFailed",
        sessionId,
        error: errorMessage,
        agentId,
      });
      this.postMessage({
        type: "error",
        text: `Failed to load history: ${errorMessage}`,
        agentId,
        sessionId,
      });
    }
  }

  /**
   * Load a session, intercepting `auth_required` with the interactive auth
   * flow and retrying once (e.g. after an agent process restart).
   */
  private async loadSessionWithAuth(
    client: ACPClient,
    agentId: string,
    params: {
      sessionId: string;
      cwd: string;
      additionalDirectories?: string[];
    }
  ): Promise<LoadSessionResponse> {
    const request = () =>
      withTimeout(
        client.loadSession(params),
        60000,
        `Agent "${agentId}" loadSession RPC timed out after 60s`
      );
    try {
      return await request();
    } catch (error) {
      if (!isAuthRequiredError(error)) throw error;
      const authenticated = await this.authManager.ensureAuthenticated(
        agentId,
        client
      );
      if (!authenticated) throw error;
      return request();
    }
  }

  public async finalizePendingToolCalls(stopReason?: string): Promise<void> {
    for (const [toolCallId, state] of this.toolCalls.entries()) {
      if (state.pending) {
        this.toolCalls.delete(toolCallId);
        this.postMessage({
          type: "toolCallComplete",
          agentId: state.agentId,
          sessionId: state.sessionId,
          toolCallId,
          status: stopReason === "error" ? "failed" : "completed",
          title: state.title,
          kind: state.kind,
          rawInput: state.rawInput,
          content: toToolCallContent(state.content),
        });
      }
    }
  }

  // -------------------------------------------------------------------
  // Session Updates & Streaming
  // -------------------------------------------------------------------

  public async handleSessionUpdate(
    agentId: string,
    client: ACPClient,
    notification: SessionNotification
  ): Promise<void> {
    const sessionId = notification.sessionId;
    const update = notification.update;
    if (!sessionId) {
      // ACP requires sessionId on session/update, so a missing one is a
      // protocol violation. Never reroute to the active tab; drop the update.
      console.warn(
        `[ACP] session_update without sessionId dropped (${update.sessionUpdate})`
      );
      return;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      this.flushUserMessageBuffer(sessionId);
      if (update.content?.type === "text") {
        this.postMessage({
          type: "streamChunk",
          agentId,
          sessionId,
          text: update.content.text,
          messageId: update.messageId ?? null,
        });
      }
    } else if (update.sessionUpdate === "user_message_chunk") {
      if (update.content?.type === "text") {
        let entry = this.userMessageBuffers.get(sessionId);
        if (!entry) {
          entry = { buffer: "", images: [] };
          this.userMessageBuffers.set(sessionId, entry);
        }
        entry.buffer += update.content.text;
      }
    } else if (update.sessionUpdate === "agent_thought_chunk") {
      this.flushUserMessageBuffer(sessionId);
      if (update.content?.type === "text") {
        this.postMessage({
          type: "thoughtChunk",
          agentId,
          sessionId,
          text: update.content.text,
          messageId: update.messageId ?? null,
        });
      }
    } else if (update.sessionUpdate === "tool_call") {
      this.flushUserMessageBuffer(sessionId);
      this.rememberToolCallMetadata(update, agentId, sessionId);
      const state = this.toolCalls.get(update.toolCallId);
      if (state) state.pending = true;

      if (this.isFinalToolCall(update)) {
        if (state) state.pending = false;
        this.toolCalls.delete(update.toolCallId);
        const terminalOutput = this.extractTerminalOutput(update.rawOutput);
        const targetSessionId = state?.sessionId || sessionId;
        const targetAgentId = state?.agentId || agentId;
        this.postMessage({
          type: "toolCallComplete",
          agentId: targetAgentId,
          sessionId: targetSessionId,
          toolCallId: update.toolCallId,
          status: update.status,
          title: update.title || state?.title,
          kind: update.kind || state?.kind,
          rawInput: toToolCallRawInput(update.rawInput || state?.rawInput),
          rawOutput: update.rawOutput,
          content: toToolCallContent(update.content || state?.content),
          terminalOutput,
        });
      } else {
        this.postMessage({
          type: "toolCallStart",
          agentId,
          sessionId,
          name: update.title || "Tool",
          toolCallId: update.toolCallId,
          kind: update.kind,
          rawInput: toToolCallRawInput(update.rawInput),
        });
      }
    } else if (update.sessionUpdate === "tool_call_update") {
      this.rememberToolCallMetadata(update, agentId, sessionId);
      if (this.isFinalToolCall(update)) {
        const state = this.toolCalls.get(update.toolCallId);
        if (state) state.pending = false;
        this.toolCalls.delete(update.toolCallId);
        const terminalOutput = this.extractTerminalOutput(update.rawOutput);
        const targetSessionId = state?.sessionId || sessionId;
        const targetAgentId = state?.agentId || agentId;

        this.postMessage({
          type: "toolCallComplete",
          agentId: targetAgentId,
          sessionId: targetSessionId,
          toolCallId: update.toolCallId,
          status: update.status,
          title: update.title || state?.title,
          kind: update.kind || state?.kind,
          rawInput: toToolCallRawInput(update.rawInput || state?.rawInput),
          rawOutput: update.rawOutput,
          content: toToolCallContent(update.content || state?.content),
          terminalOutput,
        });
      }
    } else if (update.sessionUpdate === "session_info_update") {
      if (sessionId) {
        await this.sessionManager.applySessionInfoUpdate(
          agentId,
          sessionId,
          update
        );
        if (update.title) {
          const tab = this.openSessions.get(sessionId);
          if (tab) tab.title = update.title;
          this.postMessage({
            type: "sessionUpdated",
            agentId,
            sessionId,
            title: update.title,
          });
        }
      }
    } else if (update.sessionUpdate === "current_mode_update") {
      this.postMessage({
        type: "modeUpdate",
        agentId,
        sessionId,
        modeId: update.currentModeId,
      });
    } else if (update.sessionUpdate === "available_commands_update") {
      this.postMessage({
        type: "availableCommands",
        agentId,
        sessionId,
        commands: update.availableCommands,
      });
    } else if (update.sessionUpdate === "plan") {
      this.setPlanEntries(sessionId, null, update.entries);
      this.postMessage({
        type: "plan",
        agentId,
        sessionId,
        plan: { entries: update.entries },
      });
    } else if (update.sessionUpdate === "plan_update") {
      // Only the structured "items" form is rendered; markdown/file forms are
      // not supported yet (UNSTABLE ACP capability).
      const planUpdate = update.plan;
      if (planUpdate.type === "items") {
        this.setPlanEntries(sessionId, planUpdate.planId, planUpdate.entries);
        this.postMessage({
          type: "plan",
          agentId,
          sessionId,
          plan: { entries: planUpdate.entries, planId: planUpdate.planId },
        });
      } else if (planUpdate.type === "markdown") {
        console.warn(
          `[ACP] plan_update "markdown" content is not supported yet (TODO) [session ${sessionId}]: ${planUpdate.content.slice(0, 200)}`
        );
      } else if (planUpdate.type === "file") {
        console.warn(
          `[ACP] plan_update "file" content is not supported yet (TODO) [session ${sessionId}]: ${planUpdate.uri}`
        );
      }
    } else if (update.sessionUpdate === "plan_removed") {
      this.removePlan(agentId, sessionId, update.planId);
    } else if (update.sessionUpdate === "config_option_update") {
      client.updateSessionMetadataFromConfigOptions(
        update.configOptions,
        sessionId
      );
      this.sendSessionMetadata(agentId, sessionId);
    } else if (update.sessionUpdate === "usage_update") {
      const u = update as Partial<ContextUsageUpdate>;
      if (
        typeof u.used === "number" &&
        typeof u.size === "number" &&
        u.size > 0
      ) {
        client.setLastUsageUpdate(
          {
            used: u.used,
            size: u.size,
            cost: u.cost,
          },
          sessionId
        );
        this.sendContextUsage(agentId, sessionId);
      }
    } else if (update.sessionUpdate === "notice") {
      // Notices are live, non-history hints (see ACP RFD "Session Notices").
      // Forward as-is; they are never recorded in session metadata or replayed
      // by session/load.
      this.postMessage({
        type: "notice",
        agentId,
        sessionId,
        severity: update.severity,
        title: update.title,
        description: update.description ?? undefined,
      });
    } else if (update.sessionUpdate === "compaction_update") {
      // Preserve the protocol patch semantics for `summary`: omitted keeps
      // the current summary, null clears it, an array replaces it.
      let summary: string[] | null | undefined;
      if (update.summary === undefined) {
        summary = undefined;
      } else if (update.summary === null) {
        summary = null;
      } else {
        summary = update.summary
          .filter((block) => block.type === "text")
          .map((block) => block.text);
      }
      this.postMessage({
        type: "compactionUpdate",
        agentId,
        sessionId,
        compactionId: update.compactionId,
        status: update.status,
        error: update.error ?? undefined,
        summary,
      });
    } else if (update.sessionUpdate === "compaction_summary_chunk") {
      if (update.content?.type === "text") {
        this.postMessage({
          type: "compactionChunk",
          agentId,
          sessionId,
          compactionId: update.compactionId,
          text: update.content.text,
        });
      }
    }
  }

  private extractTerminalOutput(rawOutput: unknown): string | undefined {
    if (typeof rawOutput === "string") {
      return rawOutput;
    }
    if (rawOutput && typeof rawOutput === "object") {
      const obj = rawOutput as Record<string, unknown>;
      if (typeof obj.formatted_output === "string") {
        return obj.formatted_output;
      }
      if (typeof obj.text === "string") {
        return obj.text;
      }
      if (typeof obj.output === "string") {
        return obj.output;
      }
      return JSON.stringify(obj, null, 2);
    }
    return undefined;
  }

  public flushUserMessageBuffer(sessionId: string): void {
    const entry = this.userMessageBuffers.get(sessionId);
    if (entry && entry.buffer) {
      const agentId = this.openSessions.get(sessionId)?.agentId;
      if (!agentId) {
        console.warn(
          `[Chat] flushUserMessageBuffer: no agentId for session "${sessionId}", dropping buffered user message`
        );
        entry.buffer = "";
        entry.images = [];
        return;
      }
      this.postMessage({
        type: "streamEnd",
        stopReason: "end_turn",
        agentId,
        sessionId,
      });
      const { text, mentions } = extractMentions(entry.buffer);
      this.postMessage({
        type: "userMessage",
        agentId,
        sessionId,
        text,
        mentions,
      });
      entry.buffer = "";
      entry.images = [];
    }
  }

  public async handleUserMessage(
    agentId: string,
    sessionId: string,
    text: string,
    images: string[] = [],
    mentions: Mention[] = []
  ): Promise<void> {
    let activeSession = this.openSessions.get(sessionId);
    if (this.pendingSessionCreations.has(sessionId)) {
      try {
        activeSession = await this.pendingSessionCreations.get(sessionId);
        sessionId = activeSession?.sessionId || sessionId;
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
    if (!activeSession || !this.openSessions.has(sessionId)) return;
    const resolvedSessionId = sessionId;
    if (!this.openSessions.has(resolvedSessionId)) return;

    // Reject duplicate sends before any context change: a retry during a
    // reconnect must not restart the button's visibility cycle.
    if (
      this.generatingSessions.has(resolvedSessionId) ||
      this.pendingPromptStarts.has(resolvedSessionId)
    ) {
      return;
    }

    const cwd = getWorkspaceRoot();

    // Claim the turn *before* publishing either busy flag: a `stop` clears
    // `generatingSessions` early, so a replacement turn can already be inside
    // its dispatch window when the stopped turn unwinds. Both the dispatch
    // (`pendingPromptStarts`) and generating flags belong to whichever token
    // is current, and only the owner may clear them.
    const generationToken = Symbol("turn");
    this.generationTokens.set(resolvedSessionId, generationToken);

    // Hide the Fork button from here until the turn ends. `generatingSessions`
    // is only populated after the client lookup and the optional lazy
    // `loadSession` restore, and those can trigger a reconnect that would
    // otherwise re-show the button for a moment.
    this.pendingPromptStarts.add(resolvedSessionId);
    this.syncForkContext();

    try {
      const { client, isFreshProcess } = await this.agentPool.getSessionClient(
        agentId,
        cwd,
        resolvedSessionId
      );

      const isSessionLoaded = this.agentPool.isSessionLoadedOnClient(
        client,
        resolvedSessionId
      );
      if (isFreshProcess || !isSessionLoaded) {
        const caps = client.getAgentCapabilities();
        if (caps?.loadSession) {
          try {
            await this.loadSessionWithAuth(client, agentId, {
              sessionId: resolvedSessionId,
              cwd,
              additionalDirectories: getAdditionalDirectories(),
            });
            this.agentPool.markSessionLoadedOnClient(client, resolvedSessionId);
            // Drain replayed `config_option_update` notifications before
            // validating the model so the fallback reads the settled state.
            await this.sessionUpdateNotifier.waitForIdle();
            await this.ensureValidSessionModel(agentId, resolvedSessionId);
            this.sendSessionMetadata(agentId, resolvedSessionId);
            this.sendContextUsage(agentId, resolvedSessionId);
          } catch (loadErr) {
            console.warn(
              `[Chat] Failed to restore session ${resolvedSessionId} on process:`,
              loadErr
            );
          }
        }
      }

      // --- newSession handling ---
      const stored = await this.sessionManager.findSession(resolvedSessionId);
      const isNew =
        (stored ? isNewSession(stored) : false) ||
        activeSession.newSession === true;
      if (isNew) {
        const newTitle =
          text.trim().length > 0 && activeSession.title.startsWith("Session ")
            ? text.trim().length > 30
              ? text.trim().substring(0, 30) + "..."
              : text.trim()
            : undefined;
        if (newTitle !== undefined) {
          activeSession.title = newTitle;
        }
        activeSession.newSession = false;
        if (stored) {
          const effectiveAgentId = stored.agentId || agentId;
          await this.sessionManager.markSessionUsed(
            effectiveAgentId,
            resolvedSessionId,
            newTitle
          );
        } else {
          await this.sessionManager.recordSession(
            agentId,
            resolvedSessionId,
            cwd,
            newTitle,
            { newSession: false }
          );
        }
        this.postMessage({
          type: "sessionUpdated",
          agentId,
          sessionId: resolvedSessionId,
          title: newTitle,
          newSession: false,
        });
      }

      // The top-of-function guard (plus `pendingPromptStarts`, which is still
      // set here) is authoritative: no other turn can have started meanwhile,
      // so this call owns the generating flag for the rest of the dispatch.
      this.generatingSessions.add(resolvedSessionId);
      this.pendingPromptStarts.delete(resolvedSessionId);

      this.postMessage({
        type: "userMessage",
        agentId,
        sessionId: resolvedSessionId,
        text,
        images,
        mentions,
      });

      try {
        this.postMessage({
          type: "streamStart",
          agentId,
          sessionId: resolvedSessionId,
        });

        const response = await client.sendMessage(
          text,
          images,
          mentions,
          resolvedSessionId
        );
        await this.finalizePendingToolCalls(response.stopReason);
        this.postMessage({
          type: "streamEnd",
          agentId,
          sessionId: resolvedSessionId,
          stopReason: response.stopReason,
        });
        if (
          response.stopReason !== "cancelled" &&
          this.generatingSessions.has(resolvedSessionId) &&
          this.openSessions.has(resolvedSessionId)
        ) {
          this.notifyDesktop("Response finished", agentId, resolvedSessionId);
        }
      } catch (error) {
        console.error("[Chat] Error in handleUserMessage:", error);
        const errorMessage =
          error instanceof Error ? error.message : JSON.stringify(error);
        await this.finalizePendingToolCalls("error");
        this.postMessage({
          type: "error",
          agentId,
          sessionId: resolvedSessionId,
          text: `Error: ${errorMessage}`,
        });
        this.postMessage({
          type: "streamEnd",
          agentId,
          sessionId: resolvedSessionId,
          stopReason: "error",
        });
        if (
          this.generatingSessions.has(resolvedSessionId) &&
          this.openSessions.has(resolvedSessionId)
        ) {
          this.notifyDesktop("Response failed", agentId, resolvedSessionId);
        }
      }
    } finally {
      // Only release the turn this call started. `stop` clears the flags
      // early, and the user may have started a replacement turn (possibly
      // still in its dispatch window) before this one unwound.
      if (this.generationTokens.get(resolvedSessionId) === generationToken) {
        this.generationTokens.delete(resolvedSessionId);
        this.pendingPromptStarts.delete(resolvedSessionId);
        this.generatingSessions.delete(resolvedSessionId);
      }
      this.syncForkContext();
    }
  }

  public sendSessionMetadata(agentId: string, sessionId: string): void {
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    const metadata = client?.getSessionMetadata(sessionId);

    const prefs = this.getAgentPreferences(agentId);
    const starredModels = prefs.starredModels || [];

    this.postMessage({
      type: "sessionMetadata",
      agentId,
      sessionId,
      modes: metadata?.modes || null,
      models: metadata?.models || null,
      genericConfigOptions: metadata?.genericConfigOptions || [],
      commands: metadata?.commands || null,
      starredModels,
    });
  }

  private notifyDesktop(
    event:
      | "Response finished"
      | "Response failed"
      | "Approval required"
      | "Input required",
    agentId: string,
    sessionId?: string
  ): void {
    const tab = sessionId ? this.openSessions.get(sessionId) : undefined;
    const session = tab?.agentId === agentId ? tab : undefined;
    const agentName = session?.agentName || getAgent(agentId)?.name || agentId;
    void this.desktopNotifications
      .execute({
        title: `VSCode ACP Chat: ${event}`,
        message: session ? `${agentName} — ${session.title}` : agentName,
      })
      .then((result) => {
        if (!result.success) {
          console.warn(
            "[Chat] Desktop notification failed:",
            result.error.message
          );
        }
      })
      .catch((error: unknown) => {
        console.warn("[Chat] Desktop notification failed:", error);
      });
  }

  public sendContextUsage(agentId: string, sessionId: string): void {
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    const metadata = client?.getSessionMetadata(sessionId);
    const usage =
      metadata?.lastUsageUpdate || client?.getLastUsageUpdate(sessionId);

    this.postMessage({
      type: "contextUsage",
      agentId,
      sessionId,
      used: usage ? usage.used : null,
      size: usage ? usage.size : null,
      cost: usage?.cost ?? null,
    });
  }

  /**
   * Run a model/mode/config task through the session's serial queue. The
   * returned Promise settles with the task's outcome so callers observe real
   * failures (unlike `AsyncSerialQueue.enqueue`, which swallows them).
   */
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

  private disposeSessionConfigQueue(sessionId: string): void {
    const entry = this.sessionConfigQueues.get(sessionId);
    if (!entry) return;
    entry.disposed = true;
    entry.queue.dispose();
    this.sessionConfigQueues.delete(sessionId);
  }

  /** Active model ID of the session, or undefined when no model applies. */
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

  private getModelScopedConfigOptionIds(
    agentId: string,
    sessionId: string
  ): Set<string> {
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    const metadata = client?.getSessionMetadata(sessionId);
    const ids = new Set<string>();
    for (const opt of metadata?.genericConfigOptions ?? []) {
      if (isModelScopedConfigOption(opt)) {
        ids.add(opt.id);
      }
    }
    return ids;
  }

  /**
   * Apply saved config values, re-reading the latest metadata after each
   * successful RPC so options unlocked by a previous value are still seen.
   * Each config ID is attempted at most once per call (bounded convergence).
   * Individual failures are logged and do not stop the remaining options.
   */
  private async applyConfigOptionValues(
    values: Record<string, string>,
    agentId: string,
    sessionId: string,
    accept: (opt: GenericConfigOption) => boolean
  ): Promise<void> {
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    if (!client) return;

    const attempted = new Set<string>();
    while (true) {
      const genericOptions =
        client.getSessionMetadata(sessionId)?.genericConfigOptions ?? [];
      const nextOpt = genericOptions.find((opt) => {
        if (attempted.has(opt.id)) return false;
        if (!accept(opt)) return false;
        const val = values[opt.id];
        if (typeof val !== "string" || val.length === 0) return false;
        return opt.options.some((o) => o.value === val);
      });
      if (!nextOpt) break;

      attempted.add(nextOpt.id);
      const targetValue = values[nextOpt.id];
      try {
        await client.setConfigOption(nextOpt.id, targetValue, sessionId);
      } catch (error) {
        console.warn(
          `[Chat] Failed to restore config option "${nextOpt.id}" for session "${sessionId}":`,
          error
        );
      }
    }
  }

  public async restoreSessionPreferences(
    agentId: string,
    sessionId: string
  ): Promise<void> {
    return this.runSessionConfigTask(sessionId, async () => {
      const client = this.agentPool.getSessionClientSync(agentId, sessionId);
      if (!client) return;

      const pref = this.getAgentPreferences(agentId);
      const metadata = client.getSessionMetadata(sessionId);

      // Restore mode
      if (pref.modeId && metadata?.modes) {
        const hasMode = metadata.modes.availableModes.some(
          (m: { id: string }) => m.id === pref.modeId
        );
        if (hasMode) {
          await client.setMode(pref.modeId, sessionId);
        }
      }

      // Restore model, then resolve which model the per-model values belong
      // to. A preference for an offline model is skipped; the session keeps
      // its current model and restores that model's values instead.
      let effectiveModelId = this.resolveSessionModelId(client, sessionId);
      let hasModels = Boolean(metadata?.models);
      if (pref.modelId && metadata?.models) {
        const hasModel = metadata.models.availableModels.some(
          (m: { modelId: string }) => m.modelId === pref.modelId
        );
        if (hasModel) {
          await client.setModel(pref.modelId, sessionId);
          await this.sessionUpdateNotifier.waitForIdle();
          effectiveModelId =
            this.resolveSessionModelId(client, sessionId) ?? pref.modelId;
          hasModels = true;
        }
      }

      // Restore non-model-scoped generic config options. When the agent has
      // models, model-scoped entries in `configOptionValues` are legacy data
      // from an unknown model and must not leak into the current one.
      if (pref.configOptionValues) {
        await this.applyConfigOptionValues(
          pref.configOptionValues,
          agentId,
          sessionId,
          (opt) => !hasModels || !isModelScopedConfigOption(opt)
        );
      }

      if (effectiveModelId) {
        await this.restorePerModelConfigOptions(
          effectiveModelId,
          agentId,
          sessionId
        );
      }
      await this.sessionUpdateNotifier.waitForIdle();
    });
  }

  /**
   * A restored session keeps the model it was created with, which may no longer
   * be offered by the provider (e.g. the model was removed). Prompting such a
   * session fails with `ProviderModelNotFoundError`, and the webview dropdown
   * cannot display it either, so move the session onto a valid model.
   */
  public async ensureValidSessionModel(
    agentId: string,
    sessionId: string
  ): Promise<void> {
    return this.runSessionConfigTask(sessionId, async () => {
      const client = this.agentPool.getSessionClientSync(agentId, sessionId);
      if (!client) return;

      const models = client.getSessionMetadata(sessionId)?.models;
      if (!models || models.availableModels.length === 0) return;

      if (
        models.availableModels.some(
          (m: { modelId: string }) => m.modelId === models.currentModelId
        )
      ) {
        return;
      }

      // Capture before `setModel`: the client may update `currentModelId` in
      // place, which would make the message name the new model instead.
      const unavailableModelId = models.currentModelId;
      const pref = this.getAgentPreferences(agentId);
      const target =
        models.availableModels.find(
          (m: { modelId: string }) => m.modelId === pref.modelId
        ) ?? models.availableModels[0];

      try {
        await client.setModel(target.modelId, sessionId);
        await this.sessionUpdateNotifier.waitForIdle();
        await this.restorePerModelConfigOptions(
          target.modelId,
          agentId,
          sessionId
        );
        await this.sessionUpdateNotifier.waitForIdle();
        vscode.window.showInformationMessage(
          `Model "${unavailableModelId}" is no longer available. Switched this session to "${target.name}".`
        );
      } catch (error) {
        console.error("[Chat] Failed to switch to a valid model:", error);
      }
    });
  }

  public async restorePerModelConfigOptions(
    modelId: string,
    agentId: string,
    sessionId: string
  ): Promise<void> {
    const client = this.agentPool.getSessionClientSync(agentId, sessionId);
    if (!client) return;

    const saved =
      this.getAgentPreferences(agentId).modelConfigOptionValues?.[modelId];
    if (!saved) return;

    await this.applyConfigOptionValues(
      saved,
      agentId,
      sessionId,
      isModelScopedConfigOption
    );
  }

  public async handleModeChange(
    modeId: string,
    agentId: string,
    sessionId: string
  ): Promise<void> {
    return this.runSessionConfigTask(sessionId, async () => {
      const client = this.agentPool.getSessionClientSync(agentId, sessionId);
      if (!client) return;
      try {
        await client.setMode(modeId, sessionId);
        await this.updateAgentPreference(agentId, (pref) => ({
          ...pref,
          modeId,
        }));
        this.sendSessionMetadata(agentId, sessionId);
      } catch (error) {
        console.error("[Chat] Failed to set mode:", error);
        this.sendSessionMetadata(agentId, sessionId);
      }
    });
  }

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
        // Drain intermediate `config_option_update` notifications (agents send
        // the target model's defaults while switching) so they cannot land
        // after the restore below and overwrite it.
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
        // Roll the webview's optimistic dropdown back to the backend state.
        this.sendSessionMetadata(agentId, sessionId);
      }
    });
  }

  public async handleConfigOptionChange(
    configId: string,
    value: string,
    agentId: string,
    sessionId: string
  ): Promise<void> {
    return this.runSessionConfigTask(sessionId, async () => {
      const client = this.agentPool.getSessionClientSync(agentId, sessionId);
      if (!client) return;

      // Capture the classification before the RPC: the response may drop the
      // option, but its scope must still be known for persisting the value.
      const preScoped = this.getModelScopedConfigOptionIds(
        agentId,
        sessionId
      ).has(configId);
      const preHasModels = Boolean(
        client.getSessionMetadata(sessionId)?.models
      );

      try {
        await client.setConfigOption(configId, value, sessionId);
        await this.sessionUpdateNotifier.waitForIdle();

        const postScoped = this.getModelScopedConfigOptionIds(
          agentId,
          sessionId
        ).has(configId);
        const isModelScoped = preScoped || postScoped;
        const hasModels =
          Boolean(client.getSessionMetadata(sessionId)?.models) || preHasModels;
        const activeModelId = this.resolveSessionModelId(client, sessionId);

        await this.updateAgentPreference(agentId, (pref) => {
          if (isModelScoped) {
            if (activeModelId) {
              const modelValues = {
                ...(pref.modelConfigOptionValues ?? {}),
                [activeModelId]: {
                  ...(pref.modelConfigOptionValues?.[activeModelId] ?? {}),
                  [configId]: value,
                },
              };
              // Drop any stale global key so it cannot leak to a session
              // whose model has no saved value.
              const nextConfigValues = { ...(pref.configOptionValues ?? {}) };
              delete nextConfigValues[configId];
              return {
                ...pref,
                configOptionValues: nextConfigValues,
                modelConfigOptionValues: modelValues,
              };
            }
            if (!hasModels) {
              // Agent has no model concept: fall back to a global value.
              return {
                ...pref,
                configOptionValues: {
                  ...(pref.configOptionValues ?? {}),
                  [configId]: value,
                },
              };
            }
            // Models exist but `currentModelId` is missing: persisting to the
            // global map would leak this value to every model.
            return pref;
          }
          return {
            ...pref,
            configOptionValues: {
              ...(pref.configOptionValues ?? {}),
              [configId]: value,
            },
          };
        });
        this.sendSessionMetadata(agentId, sessionId);
      } catch (error) {
        console.error("[Chat] Failed to set config option:", error);
        // Roll the webview's optimistic dropdown back to the backend state.
        this.sendSessionMetadata(agentId, sessionId);
      }
    });
  }

  // -------------------------------------------------------------------
  // Preferences & Helpers
  // -------------------------------------------------------------------

  public getAgentPreferences(agentId: string): AgentPreference {
    const all =
      (this.globalState.get<AgentPreferences>(
        AGENT_PREFS_KEY
      ) as AgentPreferences) || {};
    const canonicalId =
      getAgent(agentId)?.id ?? resolveCanonicalAgentId(agentId);
    if (all[canonicalId]) {
      return all[canonicalId];
    }
    if (all[agentId]) {
      return all[agentId];
    }
    for (const [legacyId, targetCanonical] of Object.entries(
      LEGACY_AGENT_ID_ALIASES
    )) {
      if (targetCanonical === canonicalId && all[legacyId]) {
        return all[legacyId];
      }
    }
    return { configOptionValues: {}, starredModels: [] };
  }

  public async updateAgentPreference(
    agentId: string,
    updater: (current: AgentPreference) => AgentPreference
  ): Promise<void> {
    if (this.isDisposed) return;
    return new Promise<void>((resolve, reject) => {
      this.prefUpdateQueue.enqueue(async () => {
        if (this.isDisposed) {
          resolve();
          return;
        }
        try {
          const all: AgentPreferences = {
            ...((this.globalState.get<AgentPreferences>(
              AGENT_PREFS_KEY
            ) as AgentPreferences) || {}),
          };
          const canonicalId =
            getAgent(agentId)?.id ?? resolveCanonicalAgentId(agentId);
          let current = all[canonicalId];
          if (!current) {
            if (all[agentId]) {
              current = all[agentId];
            } else {
              for (const [legacyId, targetCanonical] of Object.entries(
                LEGACY_AGENT_ID_ALIASES
              )) {
                if (targetCanonical === canonicalId && all[legacyId]) {
                  current = all[legacyId];
                  break;
                }
              }
            }
          }
          all[canonicalId] = updater(
            current || {
              configOptionValues: {},
              starredModels: [],
            }
          );
          await this.globalState.update(AGENT_PREFS_KEY, all);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  private handleClearChat(): void {
    this.postMessage({
      type: "chatCleared",
      sessionId: this.activeSessionId ?? undefined,
    });
  }

  private handleStderr(agentId: string, client: ACPClient, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    const isFatalError =
      /^error:\s/im.test(trimmed) ||
      /^fatal:\s/im.test(trimmed) ||
      /uncaughtexception/i.test(trimmed) ||
      /syntaxerror/i.test(trimmed) ||
      /referenceerror/i.test(trimmed);

    const isClientInError = client.getState() === "error";

    if (isFatalError || isClientInError) {
      const formattedText = trimmed.startsWith(`[${agentId}]`)
        ? trimmed
        : `[${agentId}] ${trimmed}`;
      this.postMessage({
        type: "agentError",
        agentId,
        sessionId: this.activeSessionId ?? undefined,
        text: formattedText,
      });
    }
  }

  public async handlePermissionRequest(
    agentId: string,
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    const autoApprovedKinds = vscode.workspace
      .getConfiguration("vscode-acp-chat")
      .get<string[]>("autoApprovePermissionKinds", []);
    // `kind` is optional on the permission request, and some agents only send
    // it on the session/update broadcast — fall back to the last known
    // metadata recorded for this tool call.
    const toolKind =
      params.toolCall.kind ||
      this.toolCalls.get(params.toolCall.toolCallId)?.kind;
    if (toolKind && autoApprovedKinds.includes(toolKind)) {
      const options = params.options || [];
      const allowOption =
        options.find((opt) => opt.kind === "allow_once") ??
        options.find((opt) => opt.kind === "allow_always");
      if (allowOption) {
        return {
          outcome: {
            outcome: "selected",
            optionId: allowOption.optionId,
          },
        };
      }
    }

    return new Promise((resolve) => {
      const requestId = `perm-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      this.permissionQueue.push({
        id: requestId,
        agentId,
        sessionId: params.sessionId,
        params,
        resolver: resolve,
      });
      this.notifyDesktop("Approval required", agentId, params.sessionId);

      this.postMessage({
        type: "permissionRequest",
        agentId,
        sessionId: params.sessionId,
        requestId,
        toolCallId: params.toolCall.toolCallId,
        toolCall: {
          kind: toolKind || "Unknown",
          title: params.toolCall.title || "Tool Call",
        },
        options: (params.options || []).map((opt) => ({
          optionId: opt.optionId,
          kind: opt.kind,
          name: opt.name,
        })),
      });
    });
  }

  public handleElicitationRequest(
    agentId: string,
    params: CreateElicitationRequest
  ): Promise<CreateElicitationResponse> {
    // The SDK carries a sessionId only on the session-scoped elicitation
    // variant; attribute other modes to the session that was active when the
    // agent asked (that agent's request is what triggered the elicitation).
    const requestSessionId =
      (params as CreateElicitationRequest & { sessionId?: string }).sessionId ??
      this.activeSessionId ??
      undefined;

    return new Promise((resolve) => {
      const requestId = `elic-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      this.elicitationQueue.push({
        id: requestId,
        agentId,
        sessionId: requestSessionId,
        elicitationId:
          params.mode === "url"
            ? (params as CreateElicitationRequest & { elicitationId?: string })
                .elicitationId
            : undefined,
        params,
        resolver: resolve,
      });
      this.notifyDesktop("Input required", agentId, requestSessionId);

      this.postMessage({
        type: "elicitationRequest",
        agentId,
        sessionId: requestSessionId,
        requestId,
        message: params.message,
        mode: params.mode,
        ...(params.mode === "form"
          ? { schema: params.requestedSchema }
          : params.mode === "url"
            ? {
                url: String(params.url),
                elicitationId: String(params.elicitationId),
              }
            : {}),
      });
    });
  }

  public handleElicitationComplete(
    notification: CompleteElicitationNotification
  ): void {
    const pending = this.elicitationQueue.find(
      (p) => p.elicitationId === notification.elicitationId
    );
    if (!pending) return;
    pending.resolver({ action: "accept" });
    this.elicitationQueue = this.elicitationQueue.filter(
      (p) => p.id !== pending.id
    );
    this.postMessage({
      type: "elicitationComplete",
      elicitationId: notification.elicitationId,
    });
  }

  private dismissPendingPermissions(sessionId: string): void {
    for (const pending of this.permissionQueue) {
      if (pending.sessionId === sessionId) {
        pending.resolver({ outcome: { outcome: "cancelled" } });
      }
    }
    this.permissionQueue = this.permissionQueue.filter(
      (p) => p.sessionId !== sessionId
    );
    this.postMessage({ type: "permissionCleared", sessionId });
  }

  private dismissPendingElicitations(sessionId: string): void {
    for (const pending of this.elicitationQueue) {
      if (pending.sessionId === sessionId) {
        pending.resolver({ action: "cancel" });
      }
    }
    this.elicitationQueue = this.elicitationQueue.filter(
      (p) => p.sessionId !== sessionId
    );
    this.postMessage({ type: "elicitationCleared", sessionId });
  }

  private rememberToolCallMetadata(
    update: ToolCallMetadataUpdate,
    agentId: string,
    sessionId: string
  ): void {
    let state = this.toolCalls.get(update.toolCallId);
    if (!state) {
      state = { agentId, sessionId };
      this.toolCalls.set(update.toolCallId, state);
    }
    if (update.rawInput)
      state.rawInput = update.rawInput as Record<string, unknown>;
    if (update.rawOutput) state.rawOutput = update.rawOutput;
    if (update.kind) state.kind = update.kind;
    if (update.title) state.title = update.title;
    if (update.content) state.content = update.content;
    if (update.locations) state.locations = update.locations;
  }

  private isFinalToolCall(
    update: ToolCall | ToolCallUpdate
  ): update is FinalToolCallUpdate {
    return update.status === "completed" || update.status === "failed";
  }

  private async handleReviewDiff(
    path: string,
    sessionId: string
  ): Promise<void> {
    let change: import("../acp/diff-manager").FileChange | undefined;
    change = this.diffManager.getChange(sessionId, path);
    if (!change) {
      // fallback to any session (handles legacy or cross-session preview)
      change =
        this.diffManager.getChangeForAny(path) ||
        this.diffManager.getAllPendingChanges().find((c) => c.path === path);
    }
    if (change) {
      const uri = vscode.Uri.file(path);
      if (change.oldText === null) {
        await vscode.window.showTextDocument(uri);
      } else {
        await vscode.commands.executeCommand(
          "vscode.diff",
          vscode.Uri.parse(`acp-old-content:${path}`),
          uri,
          `Diff: ${vscode.workspace.asRelativePath(path)} (Original ↔ Modified)`
        );
      }
    }
  }

  private async handleOpenFile(message: OpenFileMessage): Promise<void> {
    let uri: vscode.Uri | undefined;
    let range: FileLineRange | undefined;

    if ("href" in message && message.href) {
      try {
        const decoded = decodeURIComponent(message.href);
        let target = decoded;
        const hashIndex = target.indexOf("#");
        if (hashIndex !== -1) {
          const frag = target.substring(hashIndex + 1);
          target = target.substring(0, hashIndex);
          range = parseFileLineRange(frag);
        } else {
          const parsed = splitTrailingLineSuffix(target);
          target = parsed.path;
          range = parsed.range;
        }

        if (target.startsWith("file://")) {
          uri = vscode.Uri.parse(target);
        } else if (path.isAbsolute(target)) {
          uri = vscode.Uri.file(target);
        } else {
          const root = getWorkspaceRoot();
          uri = vscode.Uri.file(path.resolve(root, target));
        }
      } catch (err) {
        console.error(
          "[Chat] Failed to parse openFile href:",
          message.href,
          err
        );
      }
    } else if ("path" in message && message.path) {
      const decoded = decodeURIComponent(message.path);
      let target = decoded;
      const parsed = splitTrailingLineSuffix(target);
      target = parsed.path;
      range = parsed.range || message.range;

      if (path.isAbsolute(target)) {
        uri = vscode.Uri.file(target);
      } else {
        const root = getWorkspaceRoot();
        uri = vscode.Uri.file(path.resolve(root, target));
      }
    }

    if (uri) {
      if ("checkExists" in message && message.checkExists) {
        try {
          await vscode.workspace.fs.stat(uri);
        } catch {
          vscode.window.showErrorMessage(
            `File does not exist: ${vscode.workspace.asRelativePath(uri)}`
          );
          return;
        }
      }

      try {
        await vscode.workspace.fs.stat(uri);
        const options: vscode.TextDocumentShowOptions = { preview: true };
        if (range) {
          const start = new vscode.Position(
            Math.max(0, range.startLine - 1),
            0
          );
          const end = new vscode.Position(Math.max(0, range.endLine - 1), 0);
          options.selection = new vscode.Range(start, end);
        }
        await vscode.window.showTextDocument(uri, options);
      } catch {
        await vscode.window.showTextDocument(uri);
      }
    }
  }

  private getAgentIconPath(
    agent: Pick<AgentWithStatus, "source" | "iconUris">
  ): vscode.ThemeIcon | { light: vscode.Uri; dark: vscode.Uri } {
    if (agent.source === "registry" && agent.iconUris) {
      return agent.iconUris;
    }
    return new vscode.ThemeIcon("robot");
  }

  public notifyAgentAvailabilityChanged(): void {
    this.postMessage({
      type: "agentAvailabilityChanged",
      hasAvailableAgents: getAgentsWithStatus().some((a) => a.available),
    });
  }

  private async installOrUpdateManagedAgent(agentId: string): Promise<boolean> {
    const registry = getRegistryService();
    const installer = getAgentInstaller();
    const entry = registry?.getAgent(agentId);
    if (!installer || !entry) {
      vscode.window.showErrorMessage(
        `Agent "${agentId}" metadata is not available in the current registry cache. Try refreshing the ACP Registry.`
      );
      return false;
    }

    const existing = installer.getManifest(agentId)?.currentVersion;
    const verb = existing ? "Updating" : "Installing";

    try {
      const record = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `${verb} ${entry.name} v${entry.version}`,
          cancellable: true,
        },
        (progress, token) =>
          installer.installOrUpdate(entry, {
            report: (u) => progress.report(u),
            token,
          })
      );
      invalidateAgentCache();
      getAgentsWithStatus(true);
      this.notifyAgentAvailabilityChanged();
      vscode.window.showInformationMessage(
        `${entry.name} v${record.version} is ready.`
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancelled/i.test(msg)) {
        vscode.window.showInformationMessage(
          `Cancelled ${verb.toLowerCase()} ${entry.name}.`
        );
      } else {
        vscode.window.showErrorMessage(
          `Failed to ${existing ? "update" : "install"} ${entry.name}: ${msg}`
        );
      }
      return false;
    }
  }

  private async uninstallManagedAgent(
    agentId: string,
    agentName: string
  ): Promise<boolean> {
    const installer = getAgentInstaller();
    if (!installer) {
      return false;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Uninstall managed agent "${agentName}"?`,
      { modal: true },
      "Uninstall"
    );
    if (confirm !== "Uninstall") {
      return false;
    }
    try {
      await installer.uninstallAgent(agentId);
      invalidateAgentCache();
      getAgentsWithStatus(true);
      this.notifyAgentAvailabilityChanged();
      vscode.window.showInformationMessage(`Uninstalled ${agentName}.`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(
        `Failed to uninstall ${agentName}: ${msg}`
      );
      return false;
    }
  }

  public async showNewChatQuickPick(): Promise<void> {
    type NewChatAgentItem = vscode.QuickPickItem & { id: string };

    const buildItems = (): NewChatAgentItem[] =>
      getAgentsWithStatus(true)
        .filter((a) => a.available)
        .map((a) => {
          const versionLine = formatAgentVersionLine(a);
          const buttons: vscode.QuickInputButton[] = [];
          if (a.custom) {
            buttons.push(EDIT_CUSTOM_AGENT_ITEM_BUTTON);
          } else if (a.updateAvailable) {
            buttons.push(UPDATE_AGENT_ITEM_BUTTON);
          }

          return {
            label: a.name,
            description: versionLine || (a.custom ? "(Custom Agent)" : a.id),
            detail: describeAgent(a),
            id: a.id,
            iconPath: this.getAgentIconPath(a),
            buttons: buttons.length > 0 ? buttons : undefined,
          };
        });

    const items = buildItems();

    if (items.length === 0) {
      const choice = await vscode.window.showWarningMessage(
        "No installed ACP agents found. Install an agent from the ACP Registry or configure custom agents in settings.",
        "Install Agents",
        "Configure Custom Agents"
      );
      if (choice === "Install Agents") {
        this.showInstallableAgentsQuickPick();
      } else if (choice === "Configure Custom Agents") {
        void openCustomAgentsSettings();
      }
      return;
    }

    const quickPick = vscode.window.createQuickPick<NewChatAgentItem>();
    let disposed = false;
    quickPick.items = items;
    quickPick.placeholder = "Select an AI agent to start a new session";
    quickPick.title = "VSCode ACP: New Session";
    quickPick.buttons = [BROWSE_INSTALLABLE_AGENTS_BUTTON];

    const currentAgentItem = items.find(
      (item) => item.id === this.activeAgentId
    );
    if (currentAgentItem) {
      quickPick.activeItems = [currentAgentItem];
    }

    quickPick.onDidAccept(async () => {
      const selected = quickPick.selectedItems[0];
      quickPick.dispose();
      if (selected) {
        try {
          await this.createNewSession(selected.id);
          await vscode.commands.executeCommand(
            "vscode-acp-chat.chatView.focus"
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          vscode.window.showErrorMessage(`Failed to start session: ${message}`);
        }
      }
    });

    quickPick.onDidTriggerItemButton(async (e) => {
      if (e.button === EDIT_CUSTOM_AGENT_ITEM_BUTTON) {
        quickPick.hide();
        void openCustomAgentsSettings();
      } else if (e.button === UPDATE_AGENT_ITEM_BUTTON) {
        const updated = await this.installOrUpdateManagedAgent(e.item.id);
        if (updated && !disposed) {
          quickPick.items = buildItems();
        }
      }
    });

    quickPick.onDidTriggerButton((button) => {
      if (button === BROWSE_INSTALLABLE_AGENTS_BUTTON) {
        quickPick.hide();
        this.showInstallableAgentsQuickPick({ showBack: true });
      }
    });

    quickPick.onDidHide(() => {
      disposed = true;
      quickPick.dispose();
    });
    quickPick.show();
  }

  /**
   * Shows registry-managed agents organized by update availability,
   * installability, and installed status, with icons, one-click install/update,
   * uninstall, and manual registry refresh.
   *
   * `showBack` is only set when the picker was opened from the new-session
   * picker, where returning to the installed-agents list makes sense.
   */
  public showInstallableAgentsQuickPick(options?: {
    showBack?: boolean;
  }): void {
    type InstallableAgentItem = vscode.QuickPickItem & {
      agentId?: string;
      homepage?: string;
      action?: "install" | "update" | "none" | "back";
    };

    const backItems: InstallableAgentItem[] = options?.showBack
      ? [
          {
            label: "$(arrow-left) Back to Installed Agents",
            alwaysShow: true,
            action: "back",
          },
        ]
      : [];

    const buildItems = (): InstallableAgentItem[] => {
      const allRegistry = getRegistryAgentsWithStatus(true);
      if (allRegistry.length === 0) {
        return [
          ...backItems,
          {
            label: "$(cloud-download) No registry agents cached yet",
            description:
              "Click Refresh in the title bar to fetch the ACP Registry",
            action: "none",
          },
        ];
      }

      const toItem = (
        a: AgentWithStatus,
        action: "install" | "update" | "none"
      ): InstallableAgentItem => {
        const buttons: vscode.QuickInputButton[] = [];
        if (action === "update") {
          buttons.push(UPDATE_AGENT_ITEM_BUTTON);
        } else if (action === "install") {
          buttons.push(INSTALL_AGENT_ITEM_BUTTON);
        }
        if (a.homepage) {
          buttons.push(OPEN_HOMEPAGE_ITEM_BUTTON);
        }
        if (a.version) {
          buttons.push(UNINSTALL_AGENT_ITEM_BUTTON);
        }

        const versionLine = formatAgentVersionLine(a);

        return {
          label: a.name,
          description: versionLine,
          detail: describeAgent(a),
          agentId: a.id,
          homepage: a.homepage,
          action,
          iconPath: this.getAgentIconPath(a),
          buttons,
        };
      };

      // Only agents that can actually launch get an update entry; a broken
      // install lands in "Missing Binary" instead, where install fetches the
      // latest version anyway.
      const updates = allRegistry.filter(
        (a) => a.available && a.updateAvailable && a.supportedOnPlatform
      );
      const needsRepair = allRegistry.filter(
        (a) => !a.available && a.version && a.supportedOnPlatform
      );
      const availableToInstall = allRegistry.filter(
        (a) => !a.available && !a.version && a.supportedOnPlatform
      );
      const upToDate = allRegistry.filter(
        (a) => a.available && !a.updateAvailable && a.supportedOnPlatform
      );
      const unsupported = allRegistry.filter((a) => !a.supportedOnPlatform);

      const result: InstallableAgentItem[] = [...backItems];

      if (updates.length > 0) {
        result.push({
          label: "Updates Available",
          kind: vscode.QuickPickItemKind.Separator,
        });
        result.push(...updates.map((a) => toItem(a, "update")));
      }

      if (upToDate.length > 0) {
        result.push({
          label: "Installed (Up to Date)",
          kind: vscode.QuickPickItemKind.Separator,
        });
        result.push(...upToDate.map((a) => toItem(a, "none")));
      }

      if (needsRepair.length > 0) {
        result.push({
          label: "Missing Binary (Reinstall to Repair)",
          kind: vscode.QuickPickItemKind.Separator,
        });
        result.push(...needsRepair.map((a) => toItem(a, "install")));
      }

      if (availableToInstall.length > 0) {
        result.push({
          label: "Available to Install",
          kind: vscode.QuickPickItemKind.Separator,
        });
        result.push(...availableToInstall.map((a) => toItem(a, "install")));
      }

      if (unsupported.length > 0) {
        result.push({
          label: "Unsupported on This Platform",
          kind: vscode.QuickPickItemKind.Separator,
        });
        result.push(...unsupported.map((a) => toItem(a, "none")));
      }

      return result;
    };

    const quickPick = vscode.window.createQuickPick<InstallableAgentItem>();
    let disposed = false;
    quickPick.items = buildItems();
    quickPick.placeholder =
      "Select an ACP Registry agent to install, update, or manage";
    quickPick.title = "VSCode ACP: Install & Update Agents";
    quickPick.buttons = [
      REFRESH_REGISTRY_PICK_BUTTON,
      EDIT_CUSTOM_AGENTS_PICK_BUTTON,
    ];
    quickPick.matchOnDescription = true;
    quickPick.matchOnDetail = true;

    const refreshItemsIfOpen = (): void => {
      if (!disposed) {
        quickPick.items = buildItems();
      }
    };

    quickPick.onDidTriggerItemButton(async (e) => {
      if (e.button === OPEN_HOMEPAGE_ITEM_BUTTON && e.item.homepage) {
        await vscode.env.openExternal(vscode.Uri.parse(e.item.homepage));
      } else if (
        (e.button === INSTALL_AGENT_ITEM_BUTTON ||
          e.button === UPDATE_AGENT_ITEM_BUTTON) &&
        e.item.agentId
      ) {
        const ok = await this.installOrUpdateManagedAgent(e.item.agentId);
        if (ok) {
          refreshItemsIfOpen();
        }
      } else if (e.button === UNINSTALL_AGENT_ITEM_BUTTON && e.item.agentId) {
        const ok = await this.uninstallManagedAgent(
          e.item.agentId,
          e.item.label
        );
        if (ok) {
          refreshItemsIfOpen();
        }
      }
    });

    quickPick.onDidTriggerButton(async (button) => {
      if (button === REFRESH_REGISTRY_PICK_BUTTON) {
        const registry = getRegistryService();
        if (!registry) {
          return;
        }
        quickPick.busy = true;
        try {
          const syncResult = await registry.sync();
          invalidateAgentCache();
          refreshItemsIfOpen();
          if (!syncResult.ok) {
            void vscode.window.showWarningMessage(
              `Failed to refresh ACP registry: ${syncResult.error ?? "Unknown error"}`
            );
          }
        } finally {
          if (!disposed) {
            quickPick.busy = false;
          }
        }
      } else if (button === EDIT_CUSTOM_AGENTS_PICK_BUTTON) {
        quickPick.hide();
        void openCustomAgentsSettings();
      }
    });

    quickPick.onDidAccept(async () => {
      const selected = quickPick.selectedItems[0];
      if (selected?.action === "back") {
        quickPick.hide();
        void this.showNewChatQuickPick().catch((error) => {
          const message =
            error instanceof Error ? error.message : String(error);
          vscode.window.showErrorMessage(
            `Failed to open the agent picker: ${message}`
          );
        });
        return;
      }
      if (!selected || !selected.agentId) {
        if (selected?.label.includes("No registry agents cached yet")) {
          const registry = getRegistryService();
          if (registry) {
            quickPick.busy = true;
            try {
              const syncResult = await registry.sync();
              invalidateAgentCache();
              refreshItemsIfOpen();
              if (!syncResult.ok) {
                void vscode.window.showWarningMessage(
                  `Failed to refresh ACP registry: ${syncResult.error ?? "Unknown error"}`
                );
              }
            } finally {
              if (!disposed) {
                quickPick.busy = false;
              }
            }
          }
        }
        return;
      }

      if (selected.action === "install" || selected.action === "update") {
        const ok = await this.installOrUpdateManagedAgent(selected.agentId);
        if (ok) {
          refreshItemsIfOpen();
        }
      } else if (selected.homepage) {
        void vscode.env.openExternal(vscode.Uri.parse(selected.homepage));
      }
    });

    quickPick.onDidHide(() => {
      disposed = true;
      quickPick.dispose();
    });
    quickPick.show();
  }

  public async showOpenSessionsQuickPick(): Promise<void> {
    const openSessionsList = Array.from(this.openSessions.values());
    if (openSessionsList.length === 0) {
      vscode.window.showInformationMessage("No open sessions.");
      return;
    }

    type SessionQuickPickItem = vscode.QuickPickItem & {
      sessionId: string;
      agentId: string;
    };

    const buildItems = (): SessionQuickPickItem[] => {
      return Array.from(this.openSessions.values()).map((s) => {
        const isCurrent = s.sessionId === this.activeSessionId;
        return {
          label: `${isCurrent ? "$(check) " : ""}[${s.agentName || s.agentId}] ${s.title || "New session"}`,
          description: "",
          detail: s.sessionId,
          sessionId: s.sessionId,
          agentId: s.agentId,
          buttons: [
            {
              iconPath: new vscode.ThemeIcon("close"),
              tooltip: "Close session",
            },
          ],
        };
      });
    };

    const quickPick = vscode.window.createQuickPick<SessionQuickPickItem>();
    quickPick.items = buildItems();
    quickPick.placeholder = "Select a session to switch or click ✕ to close";
    quickPick.title = "VSCode ACP: Open Sessions";

    // Set default selected / highlighted item to the current session
    const currentItem = quickPick.items.find(
      (item) => item.sessionId === this.activeSessionId
    );
    if (currentItem) {
      quickPick.activeItems = [currentItem];
    }

    quickPick.onDidAccept(async () => {
      const selected = quickPick.selectedItems[0];
      quickPick.dispose();
      if (selected) {
        if (selected.sessionId !== this.activeSessionId) {
          this.activeSessionId = selected.sessionId;
          this.activeAgentId = selected.agentId;
          this.postMessage({
            type: "activeSessionChanged",
            sessionId: selected.sessionId,
          });
          this.sendSessionMetadata(this.activeAgentId, this.activeSessionId);
          this.sendContextUsage(this.activeAgentId, this.activeSessionId);
          this.syncForkContext();
        }
        await vscode.commands.executeCommand("vscode-acp-chat.chatView.focus");
      }
    });

    quickPick.onDidTriggerItemButton(async (e) => {
      const item = e.item;
      try {
        await this.closeSession(item.agentId, item.sessionId);
        const remainingItems = buildItems();
        quickPick.items = remainingItems;
        if (remainingItems.length === 0) {
          quickPick.dispose();
        } else {
          const newCurrent = remainingItems.find(
            (i) => i.sessionId === this.activeSessionId
          );
          if (newCurrent) {
            quickPick.activeItems = [newCurrent];
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`Failed to close session: ${message}`);
      }
    });

    quickPick.onDidHide(() => quickPick.dispose());
    quickPick.show();
  }

  public newChat(): void {
    this.showNewChatQuickPick().catch((err) => {
      console.error("[Chat] showNewChatQuickPick failed:", err);
    });
  }

  public clearChat(): void {
    this.handleClearChat();
  }

  public addSelection(selection: SelectionMention): void {
    this.postMessage({
      type: "addMention",
      sessionId: this.activeSessionId ?? undefined,
      mention: {
        type: selection.type,
        name: selection.name,
        path: selection.path,
        content: selection.content,
        range: selection.range,
      },
    });
  }

  private postMessage(message: ExtensionMessage): void {
    this.webviewPostNotifier.enqueue(async () => {
      try {
        await this.view?.webview.postMessage(message);
      } catch (error) {
        console.warn("[Chat] Failed to post message to webview:", error);
      }
    });
  }

  private getHtmlContent(webview: vscode.Webview): string {
    const styleResetUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "reset.css")
    );
    const styleVSCodeUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "vscode.css")
    );
    const styleMainUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "main.css")
    );
    const webviewScriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js")
    );
    const logoUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "assets", "icon.svg")
    );
    const codiconsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "codicon.css")
    );

    const hasAvailableAgents = getAgentsWithStatus().some((a) => a.available);
    const hideWelcomeActions = hasAvailableAgents && this.openSessions.size > 0;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource}; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};">
  <link href="${codiconsUri}" rel="stylesheet">
  <link href="${styleResetUri}" rel="stylesheet">
  <link href="${styleVSCodeUri}" rel="stylesheet">
  <link href="${styleMainUri}" rel="stylesheet">
  <title>VSCode ACP Chat</title>
</head>
<body>
  <div id="welcome-view" class="welcome-view" data-has-available-agents="${hasAvailableAgents}" role="main" aria-label="Welcome">
    <div class="welcome-logo" style="mask-image: url(${logoUri}); -webkit-mask-image: url(${logoUri});" role="img" aria-label="VSCode ACP Logo"></div>
    <h3>Welcome to VSCode ACP</h3>
    <p>Chat with AI coding agents directly in VS Code.</p>
    <div class="welcome-actions"${hideWelcomeActions ? ' style="display: none;"' : ""}>
      <button type="button" class="welcome-action-btn" data-welcome-action="installAgents">Install / Manage Agents</button>
      <button type="button" class="welcome-action-btn" data-welcome-action="selectAgent">Select Agent</button>
    </div>
  </div>

  <div id="agent-plan-container"></div>

  <div id="messages-container">
    <div id="messages" role="log" aria-label="Chat messages" aria-live="polite" tabindex="0"></div>
  </div>

  <div id="typing-indicator" class="typing-indicator" aria-hidden="true">
    <div class="zed-loader">
      <div></div><div></div><div></div>
    </div>
  </div>

  <div id="diff-summary-container" class="diff-summary-container"></div>

  <div id="chat-input-area">
    <div id="input-container">
      <div id="command-autocomplete" role="listbox" aria-label="Slash commands"></div>
      <div id="history-popup" role="listbox" aria-label="Prompt history"></div>
      <div
        id="input"
        class="input-rich"
        contenteditable="true"
        role="textbox"
        aria-multiline="true"
        data-placeholder="Ask your agent... (type / for commands, @ for files)"
        aria-label="Message input"
        aria-describedby="input-hint"
        aria-autocomplete="list"
        aria-controls="command-autocomplete"></div>
      <div id="input-hint" class="input-hint">Press Enter to send, Shift+Enter for new line. Type / for commands.</div>
    </div>

    <div id="options-bar" role="toolbar" aria-label="Session options">
      <div id="left-options">
        <button id="attach-image" class="icon-button" aria-label="Attach image" acp-title="Attach image">
          <span class="dropdown-icon codicon codicon-file-media"></span>
        </button>
        <div class="custom-dropdown" id="mode-dropdown" style="display: none;">
          <div class="dropdown-trigger">
            <span class="dropdown-icon codicon codicon-sparkle"></span>
            <span class="selected-label">Mode</span>
            <span class="dropdown-chevron">
              <span class="codicon codicon-chevron-down"></span>
            </span>
          </div>
          <div class="dropdown-popover"></div>
        </div>
        <div class="custom-dropdown" id="model-dropdown" style="display: none;">
          <div class="dropdown-trigger">
            <span class="dropdown-icon codicon codicon-robot"></span>
            <span class="selected-label">Model</span>
            <span class="dropdown-chevron">
              <span class="codicon codicon-chevron-down"></span>
            </span>
          </div>
          <div class="dropdown-popover"></div>
        </div>
        <div id="config-options-container" class="config-options-container"></div>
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
        <div id="context-usage-ring" class="context-usage" hidden aria-label="Context usage">
          <svg viewBox="0 0 18 18" width="18" height="18" role="img">
            <circle class="context-usage__bg" cx="9" cy="9" r="7"></circle>
            <circle class="context-usage__fg" cx="9" cy="9" r="7" transform="rotate(-90 9 9)"></circle>
          </svg>
        </div>
        <button id="send" class="icon-button" aria-label="Send message" acp-title="Send (Enter)" disabled>
          <span class="dropdown-icon codicon codicon-send"></span>
        </button>
        <button id="stop" class="icon-button" aria-label="Stop generation" acp-title="Stop" style="display: none;">
          <span class="dropdown-icon codicon codicon-debug-stop"></span>
        </button>
      </div>
    </div>
  </div>

  <div id="image-preview-popover" class="image-preview-popover">
    <img src="" alt="Preview">
  </div>

  <script src="${webviewScriptUri}"></script>
</body>
</html>`;
  }
}
