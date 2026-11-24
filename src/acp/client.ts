import { ChildProcess, SpawnOptions } from "child_process";
// Use cross-spawn so .cmd/.bat wrappers (e.g. npx.cmd on Windows) work
// correctly without enabling shell: true (avoids shell injection surface).
import crossSpawn from "cross-spawn";
import { Readable, Writable } from "stream";
import * as vscode from "vscode";
import {
  ndJsonStream,
  RequestError,
  type ClientConnection,
  type ClientContext,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
  type CreateTerminalRequest,
  type CreateTerminalResponse,
  type TerminalOutputRequest,
  type TerminalOutputResponse,
  type WaitForTerminalExitRequest,
  type WaitForTerminalExitResponse,
  type KillTerminalRequest,
  type KillTerminalResponse,
  type ReleaseTerminalRequest,
  type ReleaseTerminalResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptResponse,
  type SessionConfigOption,
  type AvailableCommand,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type DeleteSessionRequest,
  type DeleteSessionResponse,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type McpServer,
  type McpCapabilities,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type CompleteElicitationNotification,
  type AuthMethod,
  type AuthenticateResponse,
} from "@agentclientprotocol/sdk/unstable";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type {
  AgentCapabilities as NesAgentCapabilities,
  InitializeResponse as NesInitializeResponse,
  Position,
  Range,
  DidOpenDocumentNotification,
  DidChangeDocumentNotification,
  DidCloseDocumentNotification,
  DidSaveDocumentNotification,
  DidFocusDocumentNotification,
} from "@agentclientprotocol/sdk/experimental/nes";
import * as nes from "@agentclientprotocol/sdk/experimental/nes";

// The document synchronization methods (document/*) and coordinate types (Position,
// Range) were moved to the Next-Edit Suggestions (NES) module in ACP SDK 2.6.0.
// NES AgentCapabilities / InitializeResponse extend base v1 with optional nes and
// positionEncoding fields.
export type AgentCapabilities = NesAgentCapabilities;
export type InitializeResponse = NesInitializeResponse;
import {
  type AgentConfig,
  isAgentAvailable,
  getFirstAvailableAgent,
} from "./agents";
import { getGlobalBinPaths, getShellPath } from "../utils/bin-paths";
import { killProcessTree, DEFAULT_NPX_ENV } from "../utils/process-utils";
import {
  serializeMentionsWithContext,
  type Mention,
} from "../utils/mention-serializer";
import {
  getMcpServerConfigs,
  toMcpServerStdio,
  toMcpServerHttp,
  toMcpServerSse,
  type McpServerConfig,
} from "../mcp";

/**
 * JSON-RPC error code agents return when a method (e.g. `session/new`)
 * requires authentication that has not been performed yet.
 */
export const AUTH_REQUIRED_CODE = -32000;

/** Check whether an error thrown by an ACP request is `auth_required`. */
export function isAuthRequiredError(error: unknown): boolean {
  return error instanceof RequestError && error.code === AUTH_REQUIRED_CODE;
}

export interface SessionModeState {
  availableModes: Array<{
    id: string;
    name: string;
    description?: string | null;
  }>;
  currentModeId: string;
  name?: string | null;
  description?: string | null;
}

export interface SessionModelState {
  availableModels: Array<{
    modelId: string;
    name: string;
    description?: string | null;
  }>;
  currentModelId: string;
  name?: string | null;
  description?: string | null;
}

export interface GenericConfigOption {
  id: string;
  name: string;
  category: string | null;
  description?: string | null;
  /**
   * Origin ACP option type. `boolean` options are normalized into a
   * two-option select (`true`/`false`) so the existing dropdown UI can
   * render them. Defaults to `"select"` when omitted (backwards compat).
   */
  optionType?: "select" | "boolean";
  options: Array<{
    value: string;
    name: string;
    description?: string | null;
  }>;
  currentValue: string;
}

export interface SessionMetadata {
  modes: SessionModeState | null;
  models: SessionModelState | null;
  genericConfigOptions: GenericConfigOption[];
  commands: AvailableCommand[] | null;
  lastUsageUpdate?: ContextUsageUpdate | null;
}

export interface ContextUsageUpdate {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null;
}

/**
 * Extract models, modes and any other select-type config options from the
 * newer `configOptions` format.
 *
 * The ACP protocol has evolved: older agents return `models` and `modes`
 * directly in session responses, while newer agents (e.g. OpenCode) return
 * a unified `configOptions` array. This function converts the latter into
 * the legacy shapes (for backwards compatibility) and also surfaces any
 * other select config options (e.g. `thought_level`) so the UI can render
 * them as extra dropdowns.
 *
 * `boolean` options are normalized into a two-option select
 * (`true`/`false`) so the existing dropdown UI can render them without
 * dedicated toggle widgets. The origin type is preserved in
 * {@link GenericConfigOption.optionType} so {@link ACPClient.setConfigOption}
 * can send back the correct `session/set_config_option` wire format.
 */
export function extractConfigOptions(
  configOptions: Array<SessionConfigOption> | null | undefined
): {
  models: SessionModelState | null;
  modes: SessionModeState | null;
  generic: GenericConfigOption[];
} {
  if (!configOptions?.length) {
    return { models: null, modes: null, generic: [] };
  }

  let models: SessionModelState | null = null;
  let modes: SessionModeState | null = null;
  const generic: GenericConfigOption[] = [];

  for (const opt of configOptions) {
    if (opt.type === "boolean") {
      const currentValue = opt.currentValue === true ? "true" : "false";
      generic.push({
        id: opt.id,
        name: opt.name || opt.id,
        description: opt.description ?? null,
        category: opt.category ?? null,
        optionType: "boolean",
        options: [
          { value: "true", name: "On" },
          { value: "false", name: "Off" },
        ],
        currentValue,
      });
      continue;
    }

    if (opt.type !== "select") continue;

    if (opt.id === "model") {
      const flatOptions = flattenSelectOptions(opt.options);
      models = {
        availableModels: flatOptions.map((o) => ({
          modelId: o.value,
          name: o.name || o.value,
          description: o.description ?? null,
        })),
        currentModelId: opt.currentValue,
        name: opt.name || "Model",
        description: opt.description ?? null,
      };
      continue;
    }
    if (opt.id === "mode") {
      const flatOptions = flattenSelectOptions(opt.options);
      modes = {
        availableModes: flatOptions.map((o) => ({
          id: o.value,
          name: o.name || o.value,
          description: o.description ?? null,
        })),
        currentModeId: opt.currentValue,
        name: opt.name || "Mode",
        description: opt.description ?? null,
      };
      continue;
    }

    const flatOptions = flattenSelectOptions(opt.options);
    generic.push({
      id: opt.id,
      name: opt.name || opt.id,
      description: opt.description ?? null,
      category: opt.category ?? null,
      optionType: "select",
      options: flatOptions.map((o) => ({
        value: o.value,
        name: o.name || o.value,
        description: o.description ?? null,
      })),
      currentValue: opt.currentValue,
    });
  }

  return { models, modes, generic };
}

/**
 * Whether a config option is scoped to the current model, meaning its value
 * must be stored per model ID and restored when that model becomes active.
 *
 * - `thought_level` is matched by `category` and, for older agents/tests that
 *   omit `category`, by its well-known `id`.
 * - `model_config` is matched by `category` only: it is a category that can
 *   contain multiple differently-named parameters, not a fixed option `id`.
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

/**
 * Backwards-compatible wrapper around {@link extractConfigOptions} that
 * only returns the model and mode state. Kept for existing callers and
 * tests.
 */
export function extractModelsAndModesFromConfigOptions(
  configOptions: Array<SessionConfigOption> | null | undefined
): { models: SessionModelState | null; modes: SessionModeState | null } {
  const { models, modes } = extractConfigOptions(configOptions);
  return { models, modes };
}

/**
 * Flatten grouped select options into a flat list.
 * Options can be either `SessionConfigSelectOption[]` or `SessionConfigSelectGroup[]`.
 */
function flattenSelectOptions(
  options:
    | Array<{ value: string; name: string; description?: string | null }>
    | Array<{
        group: string;
        name: string;
        options: Array<{
          value: string;
          name: string;
          description?: string | null;
        }>;
      }>
): Array<{ value: string; name: string; description?: string | null }> {
  if (!options.length) return [];

  // Check if it's grouped (first element has 'group' field)
  if ("group" in options[0]) {
    return (
      options as Array<{
        group: string;
        name: string;
        options: Array<{
          value: string;
          name: string;
          description?: string | null;
        }>;
      }>
    ).flatMap((group) => group.options);
  }

  return options as Array<{
    value: string;
    name: string;
    description?: string | null;
  }>;
}

export type ACPConnectionState =
  "disconnected" | "connecting" | "connected" | "error";

type StateChangeCallback = (state: ACPConnectionState) => void;
type SessionUpdateCallback = (
  update: SessionNotification
) => void | Promise<void>;
type StderrCallback = (data: string) => void;
type ReadTextFileCallback = (
  params: ReadTextFileRequest
) => Promise<ReadTextFileResponse>;
type WriteTextFileCallback = (
  params: WriteTextFileRequest
) => Promise<WriteTextFileResponse>;
type CreateTerminalCallback = (
  params: CreateTerminalRequest
) => Promise<CreateTerminalResponse>;
type TerminalOutputCallback = (
  params: TerminalOutputRequest
) => Promise<TerminalOutputResponse>;
type WaitForTerminalExitCallback = (
  params: WaitForTerminalExitRequest,
  options?: { signal?: AbortSignal }
) => Promise<WaitForTerminalExitResponse>;
type KillTerminalCommandCallback = (
  params: KillTerminalRequest
) => Promise<KillTerminalResponse>;
type ReleaseTerminalCallback = (
  params: ReleaseTerminalRequest
) => Promise<ReleaseTerminalResponse>;
type PermissionCallback = (
  params: RequestPermissionRequest
) => Promise<RequestPermissionResponse | null>;
type ElicitationCallback = (
  params: CreateElicitationRequest
) =>
  Promise<CreateElicitationResponse | void> | CreateElicitationResponse | void;
type ElicitationCompleteCallback = (
  notification: CompleteElicitationNotification
) => void;

export const MCP_SERVER_NAME_INVALID_CHARS = /[^a-zA-Z0-9_-]+/g;
export const MAX_MCP_SERVER_NAME_LENGTH = 28;

export function sanitizeMcpServerName(name: string): string {
  if (!name || typeof name !== "string") {
    return "mcp";
  }

  let trimmed = name.trim();

  // If the name contains path or scoped package separators (e.g. `io.github.foo/bar` or `@scope/bar`),
  // extract the last non-empty segment.
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    const segments = trimmed.split(/[/\\]+/).filter((s) => Boolean(s.trim()));
    if (segments.length > 0) {
      trimmed = segments[segments.length - 1].trim();
    }
  }

  // Normalize invalid characters to underscores
  let sanitized = trimmed.replace(MCP_SERVER_NAME_INVALID_CHARS, "_");

  // Collapse consecutive underscores
  sanitized = sanitized.replace(/_+/g, "_");

  // Trim leading/trailing underscores and dashes
  sanitized = sanitized.replace(/^[_ -]+|[_ -]+$/g, "");

  // Enforce maximum length so that downstream agents concatenating `${serverName}_${toolName}`
  // stay well within LLM provider tool name limits (e.g. OpenAI 64-char limit).
  if (sanitized.length > MAX_MCP_SERVER_NAME_LENGTH) {
    sanitized = sanitized
      .slice(0, MAX_MCP_SERVER_NAME_LENGTH)
      .replace(/[_ -]+$/, "");
  }

  return sanitized || "mcp";
}

export function getUniqueMcpServerName(
  name: string,
  usedNames: Set<string>
): string {
  let uniqueName = name;
  let suffix = 2;
  while (usedNames.has(uniqueName)) {
    const suffixStr = `_${suffix}`;
    const baseLimit = Math.max(
      1,
      MAX_MCP_SERVER_NAME_LENGTH - suffixStr.length
    );
    const base =
      name.length > baseLimit
        ? name.slice(0, baseLimit).replace(/[_ -]+$/, "")
        : name;
    uniqueName = `${base}${suffixStr}`;
    suffix += 1;
  }
  usedNames.add(uniqueName);
  return uniqueName;
}

export type SpawnFunction = (
  command: string,
  args: string[],
  options: SpawnOptions
) => ChildProcess;

// Adapter to bridge cross-spawn's ReadonlyArray<string> signature with SpawnFunction
const defaultSpawn: SpawnFunction = (cmd, args, opts) =>
  crossSpawn(cmd, args, opts);

export interface ACPClientOptions {
  agentConfig?: AgentConfig;
  spawn?: SpawnFunction;
  skipAvailabilityCheck?: boolean;
  debugLogger?: (message: string) => void;
}

export class ACPClient {
  private process: ChildProcess | null = null;
  private connectionHandle: ClientConnection | null = null;
  private agentCtx: ClientContext | null = null;
  private state: ACPConnectionState = "disconnected";
  private sessionMetadataMap: Map<string, SessionMetadata> = new Map();
  /**
   * Commands broadcast for a session that has no metadata entry yet — e.g.
   * `available_commands_update` arrives during a `session/load` replay,
   * before the response registers the session. Keyed by sessionId so
   * concurrent sessions never capture each other's commands.
   */
  private pendingCommandsBySession: Map<string, AvailableCommand[]> = new Map();
  private agentCapabilities: AgentCapabilities | null = null;
  private authMethods: AuthMethod[] = [];
  private stateChangeListeners: Set<StateChangeCallback> = new Set();
  private sessionUpdateListeners: Set<SessionUpdateCallback> = new Set();
  private stderrListeners: Set<StderrCallback> = new Set();
  private readTextFileHandler: ReadTextFileCallback | null = null;
  private writeTextFileHandler: WriteTextFileCallback | null = null;
  private createTerminalHandler: CreateTerminalCallback | null = null;
  private terminalOutputHandler: TerminalOutputCallback | null = null;
  private waitForTerminalExitHandler: WaitForTerminalExitCallback | null = null;
  private killTerminalCommandHandler: KillTerminalCommandCallback | null = null;
  private releaseTerminalHandler: ReleaseTerminalCallback | null = null;
  private permissionRequestListeners: Set<PermissionCallback> = new Set();
  private elicitationRequestListeners: Set<ElicitationCallback> = new Set();
  private elicitationCompleteListeners: Set<ElicitationCompleteCallback> =
    new Set();
  private agentConfig: AgentConfig;
  private spawnFn: SpawnFunction;
  private skipAvailabilityCheck: boolean;
  private debugLogger: (message: string) => void;
  private debugLoggingEnabled = true;
  private debugConfigListener: vscode.Disposable | null = null;
  private mcpServerConfigs: McpServerConfig[] = [];
  private pendingConnectPromise: Promise<InitializeResponse> | null = null;

  /**
   * Construct a client. Accepts either a bare AgentConfig (legacy) or
   * ACPClientOptions (preferred). Subscribes to the debug setting.
   */
  constructor(options?: ACPClientOptions | AgentConfig) {
    if (options && "id" in options) {
      this.agentConfig = options;
      this.spawnFn = defaultSpawn;
      this.skipAvailabilityCheck = false;
      this.debugLogger = console.log.bind(console);
    } else {
      this.agentConfig = options?.agentConfig ??
        getFirstAvailableAgent() ?? {
          id: "unconfigured",
          name: "No Agent Installed",
          command: "",
          args: [],
        };
      this.spawnFn = options?.spawn ?? defaultSpawn;
      this.skipAvailabilityCheck = options?.skipAvailabilityCheck ?? false;
      this.debugLogger = options?.debugLogger ?? console.log.bind(console);
    }
    this.watchDebugConfiguration();
  }

  /** Swap the active agent config, tearing down any existing connection first. */
  setAgent(config: AgentConfig): void {
    if (this.state !== "disconnected") {
      this.dispose();
    }
    this.watchDebugConfiguration();
    this.agentConfig = config;
  }

  /** Return the active agent's id. */
  getAgentId(): string {
    return this.agentConfig.id;
  }

  /** Return the active agent's display name. */
  getAgentName(): string {
    return this.agentConfig.name;
  }

  /**
   * Return the active agent's spawn configuration (command/args/env).
   * Used to launch the agent's own TUI for terminal-type auth methods.
   */
  getAgentConfig(): AgentConfig {
    return this.agentConfig;
  }

  /** Register a connection-state-change listener. Returns an unsubscribe function. */
  setOnStateChange(callback: StateChangeCallback): () => void {
    this.stateChangeListeners.add(callback);
    return () => this.stateChangeListeners.delete(callback);
  }

  /** Register a session-update listener. Returns an unsubscribe function. */
  setOnSessionUpdate(callback: SessionUpdateCallback): () => void {
    this.sessionUpdateListeners.add(callback);
    return () => this.sessionUpdateListeners.delete(callback);
  }

  /** Register a listener for the agent process's stderr output. Returns an unsubscribe function. */
  setOnStderr(callback: StderrCallback): () => void {
    this.stderrListeners.add(callback);
    return () => this.stderrListeners.delete(callback);
  }

  /** Register the handler invoked when the agent requests to read a text file. */
  setOnReadTextFile(callback: ReadTextFileCallback): void {
    this.readTextFileHandler = callback;
  }

  /** Register the handler invoked when the agent requests to write a text file. */
  setOnWriteTextFile(callback: WriteTextFileCallback): void {
    this.writeTextFileHandler = callback;
  }

  /** Register the handler invoked when the agent requests to create a terminal. */
  setOnCreateTerminal(callback: CreateTerminalCallback): void {
    this.createTerminalHandler = callback;
  }

  /** Register the handler invoked when the agent requests terminal output. */
  setOnTerminalOutput(callback: TerminalOutputCallback): void {
    this.terminalOutputHandler = callback;
  }

  /** Register the handler invoked when the agent waits for a terminal to exit. */
  setOnWaitForTerminalExit(callback: WaitForTerminalExitCallback): void {
    this.waitForTerminalExitHandler = callback;
  }

  /** Register the handler invoked when the agent requests to kill a terminal. */
  setOnKillTerminalCommand(callback: KillTerminalCommandCallback): void {
    this.killTerminalCommandHandler = callback;
  }

  /** Register the handler invoked when the agent releases a terminal. */
  setOnReleaseTerminal(callback: ReleaseTerminalCallback): void {
    this.releaseTerminalHandler = callback;
  }

  /** Register a permission-request listener. Returns an unsubscribe function. */
  setOnPermissionRequest(callback: PermissionCallback): () => void {
    this.permissionRequestListeners.add(callback);
    return () => this.permissionRequestListeners.delete(callback);
  }

  /** Register an elicitation-request listener. Returns an unsubscribe function. */
  setOnElicitationRequest(callback: ElicitationCallback): () => void {
    this.elicitationRequestListeners.add(callback);
    return () => this.elicitationRequestListeners.delete(callback);
  }

  /** Register a listener for completed elicitation notifications. Returns an unsubscribe function. */
  setOnElicitationComplete(callback: ElicitationCompleteCallback): () => void {
    this.elicitationCompleteListeners.add(callback);
    return () => this.elicitationCompleteListeners.delete(callback);
  }

  /** Reload MCP server configs from settings, honoring the passMcpServers toggle. */
  async reloadMcpServers(): Promise<void> {
    const passMcpServers = vscode.workspace
      .getConfiguration("vscode-acp-chat")
      .get<boolean>("passMcpServers", true);
    if (passMcpServers) {
      this.mcpServerConfigs = await getMcpServerConfigs();
    } else {
      this.mcpServerConfigs = [];
    }
  }

  /** Whether the client is currently connected. */
  isConnected(): boolean {
    return this.state === "connected";
  }

  /** Return the current connection state. */
  getState(): ACPConnectionState {
    return this.state;
  }

  /** Read the vscode-acp-chat.debug setting. */
  private readDebugLoggingEnabled(): boolean {
    return vscode.workspace
      .getConfiguration("vscode-acp-chat")
      .get<boolean>("debug", true);
  }

  /** Subscribe once to debug-setting changes and cache the enabled flag. */
  private watchDebugConfiguration(): void {
    this.debugLoggingEnabled = this.readDebugLoggingEnabled();
    if (this.debugConfigListener) {
      return;
    }

    this.debugConfigListener = vscode.workspace.onDidChangeConfiguration(
      (event) => {
        if (event.affectsConfiguration("vscode-acp-chat.debug")) {
          this.debugLoggingEnabled = this.readDebugLoggingEnabled();
        }
      }
    );
  }

  /** Safe JSON.stringify that renders BigInt and tolerates circular references, for debug logging. */
  private stringifyForDebugLog(value: unknown): string {
    const seen = new WeakSet<object>();
    return JSON.stringify(value, (_key, item) => {
      if (typeof item === "bigint") {
        return item.toString();
      }
      if (item && typeof item === "object") {
        if (seen.has(item)) {
          return "[Circular]";
        }
        seen.add(item);
      }
      return item;
    });
  }

  /** Emit the raw session/update payload to the debug log when debug logging is enabled. */
  private logRawSessionUpdate(params: SessionNotification): void {
    if (!this.debugLoggingEnabled) {
      return;
    }
    this.debugLogger(
      `[ACP] session/update ${this.stringifyForDebugLog(params)}`
    );
  }

  /**
   * Convert workspace MCP configs into ACP McpServer[] entries, dropping
   * http/sse servers the agent's advertised capabilities don't support and
   * de-duplicating names per request.
   */
  private filterAndConvertMcpServers(
    configs: McpServerConfig[],
    mcpCapabilities: McpCapabilities | undefined
  ): McpServer[] {
    const result: McpServer[] = [];
    // Track names per request so session/new and session/load each get a stable
    // collision set based on the MCP servers sent with that request.
    const usedMcpNames = new Set<string>();

    for (const config of configs) {
      const type = config.type ?? "stdio";
      let server: McpServer | null = null;
      if (type === "stdio") {
        server = toMcpServerStdio(config);
      } else if (type === "http") {
        if (mcpCapabilities?.http) {
          server = toMcpServerHttp(config);
        }
      } else if (type === "sse") {
        if (mcpCapabilities?.sse) {
          server = toMcpServerSse(config);
        }
      }

      if (server) {
        result.push(this.normalizeMcpServerName(server, usedMcpNames));
      }
    }

    return result;
  }

  /** Sanitize a server name and assign a unique variant within the given request's name set. */
  private normalizeMcpServerName(
    server: McpServer,
    usedMcpNames: Set<string>
  ): McpServer {
    const sanitizedName = sanitizeMcpServerName(server.name);
    const uniqueName = getUniqueMcpServerName(sanitizedName, usedMcpNames);

    if (uniqueName === server.name) {
      return server;
    }

    // Only the identifier changes; command, args, env, URL and headers remain
    // the original MCP connection definition.
    return { ...server, name: uniqueName };
  }

  /**
   * Spawn the agent process, establish the NDJSON ACP stream, register all
   * client-side request/notification handlers, and run `initialize`.
   * Throws if already connected or the agent is unavailable.
   * Concurrent calls while connecting share the same pending promise.
   */
  async connect(cwd?: string): Promise<InitializeResponse> {
    if (this.state === "connected") {
      throw new Error("Already connected or connecting");
    }
    if (this.state === "connecting") {
      if (this.pendingConnectPromise) {
        return this.pendingConnectPromise;
      }
      throw new Error("Already connected or connecting");
    }

    this.watchDebugConfiguration();

    if (
      !this.agentConfig.command ||
      (!this.skipAvailabilityCheck && !isAgentAvailable(this.agentConfig.id))
    ) {
      const msg = this.agentConfig.custom
        ? `Agent "${this.agentConfig.name}" is not installed. ` +
          `Please install "${this.agentConfig.command || this.agentConfig.name}" and try again.`
        : `Agent "${this.agentConfig.name}" is not installed. ` +
          `Use "ACP: Install or Update Agents" to install it.`;
      throw new Error(msg);
    }

    this.setState("connecting");

    const connectPromise = this.doConnect(cwd);

    this.pendingConnectPromise = connectPromise;
    try {
      return await connectPromise;
    } finally {
      this.pendingConnectPromise = null;
    }
  }

  private async doConnect(cwd?: string): Promise<InitializeResponse> {
    try {
      // Build the PATH including global bin directories
      const globalBinPaths = getGlobalBinPaths();
      const pathEnvName = process.platform === "win32" ? "Path" : "PATH";
      // Must match the PATH used by isCommandAvailable() during detection,
      // otherwise an agent found only via shell startup files (.bashrc) shows
      // as available but fails to spawn with ENOENT.
      const existingPath = getShellPath();
      const separator = process.platform === "win32" ? ";" : ":";

      const newPath = [...globalBinPaths, existingPath]
        .filter((p) => !!p)
        .join(separator);

      const defaultNpxEnv =
        this.agentConfig.command === "npx" ? DEFAULT_NPX_ENV : {};

      const currentProcess = this.spawnFn(
        this.agentConfig.command,
        this.agentConfig.args,
        {
          stdio: ["pipe", "pipe", "pipe"],
          cwd,
          detached: process.platform !== "win32",
          env: {
            ...process.env,
            ...defaultNpxEnv,
            ...this.agentConfig.env,
            [pathEnvName]: newPath,
          },
        }
      );
      this.process = currentProcess;

      currentProcess.stderr?.on("data", (data: Buffer) => {
        const text = data.toString();
        console.error("[ACP stderr]", text);
        this.stderrListeners.forEach((cb) => cb(text));
      });

      currentProcess.on("error", (error) => {
        if (this.process !== currentProcess) return;
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOEXEC" && process.arch === "arm64") {
          console.error(
            `[ACP] Process error (ENOEXEC — if running an x86_64 fallback binary on ${process.platform}/arm64, ensure Rosetta / x64 emulation is installed):`,
            error
          );
        } else {
          console.error("[ACP] Process error:", error);
        }
        this.setState("error");
      });

      currentProcess.on("exit", () => {
        if (this.process !== currentProcess) return;
        this.teardownConnection();
        this.process = null;
      });

      const stream = ndJsonStream(
        Writable.toWeb(currentProcess.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(currentProcess.stdout!) as ReadableStream<Uint8Array>
      );

      // Handler implementations for the Client interface
      const handleSessionUpdate = async (
        params: SessionNotification
      ): Promise<void> => {
        const updateType = params.update?.sessionUpdate ?? "unknown";
        this.logRawSessionUpdate(params);
        if (updateType === "available_commands_update") {
          const update = params.update as {
            availableCommands: AvailableCommand[];
          };
          if (
            params.sessionId &&
            this.sessionMetadataMap.has(params.sessionId)
          ) {
            this.sessionMetadataMap.get(params.sessionId)!.commands =
              update.availableCommands;
          } else if (params.sessionId) {
            // No metadata entry yet — the session is still being created or
            // loaded. Park the commands under their session id so the
            // registration path can pick them up once the response arrives.
            this.pendingCommandsBySession.set(
              params.sessionId,
              update.availableCommands
            );
          }
        }
        await Promise.all(
          Array.from(this.sessionUpdateListeners).map(async (cb) => {
            try {
              await cb(params);
            } catch (error) {
              console.error("[ACP] Error in session update listener:", error);
            }
          })
        );
      };

      const handleReadTextFile = async (
        params: ReadTextFileRequest
      ): Promise<ReadTextFileResponse> => {
        if (this.readTextFileHandler) {
          return this.readTextFileHandler(params);
        }
        throw new Error("No readTextFile handler registered");
      };

      const handleWriteTextFile = async (
        params: WriteTextFileRequest
      ): Promise<WriteTextFileResponse> => {
        if (this.writeTextFileHandler) {
          return this.writeTextFileHandler(params);
        }
        throw new Error("No writeTextFile handler registered");
      };

      const handleCreateTerminal = async (
        params: CreateTerminalRequest
      ): Promise<CreateTerminalResponse> => {
        if (this.createTerminalHandler) {
          return this.createTerminalHandler(params);
        }
        throw new Error("No createTerminal handler registered");
      };

      const handleTerminalOutput = async (
        params: TerminalOutputRequest
      ): Promise<TerminalOutputResponse> => {
        if (this.terminalOutputHandler) {
          return this.terminalOutputHandler(params);
        }
        throw new Error("No terminalOutput handler registered");
      };

      const handleWaitForTerminalExit = async (
        params: WaitForTerminalExitRequest,
        options?: { signal?: AbortSignal }
      ): Promise<WaitForTerminalExitResponse> => {
        if (this.waitForTerminalExitHandler) {
          return this.waitForTerminalExitHandler(params, options);
        }
        throw new Error("No waitForTerminalExit handler registered");
      };

      const handleKillTerminal = async (
        params: KillTerminalRequest
      ): Promise<KillTerminalResponse> => {
        if (this.killTerminalCommandHandler) {
          return this.killTerminalCommandHandler(params);
        }
        throw new Error("No killTerminal handler registered");
      };

      const handleReleaseTerminal = async (
        params: ReleaseTerminalRequest
      ): Promise<ReleaseTerminalResponse> => {
        if (this.releaseTerminalHandler) {
          return this.releaseTerminalHandler(params);
        }
        throw new Error("No releaseTerminal handler registered");
      };

      // Create client app using new API
      const clientApp = acp
        .client({ name: "vscode-acp-chat" })
        .onRequest(
          acp.methods.client.session.requestPermission,
          (ctx: acp.ClientRequestContext<RequestPermissionRequest>) =>
            this.handleRequestPermission(ctx.params)
        )
        .onRequest(
          acp.methods.client.elicitation.create,
          (ctx: acp.ClientRequestContext<CreateElicitationRequest>) =>
            this.handleElicitationRequest(ctx.params)
        )
        .onNotification(
          acp.methods.client.elicitation.complete,
          (
            ctx: acp.ClientNotificationContext<CompleteElicitationNotification>
          ) => this.handleElicitationComplete(ctx.params)
        )
        .onNotification(
          acp.methods.client.session.update,
          (ctx: acp.ClientNotificationContext<SessionNotification>) =>
            handleSessionUpdate(ctx.params)
        )
        .onRequest(
          acp.methods.client.fs.readTextFile,
          (ctx: acp.ClientRequestContext<ReadTextFileRequest>) =>
            handleReadTextFile(ctx.params)
        )
        .onRequest(
          acp.methods.client.fs.writeTextFile,
          (ctx: acp.ClientRequestContext<WriteTextFileRequest>) =>
            handleWriteTextFile(ctx.params)
        )
        .onRequest(
          acp.methods.client.terminal.create,
          (ctx: acp.ClientRequestContext<CreateTerminalRequest>) =>
            handleCreateTerminal(ctx.params)
        )
        .onRequest(
          acp.methods.client.terminal.output,
          (ctx: acp.ClientRequestContext<TerminalOutputRequest>) =>
            handleTerminalOutput(ctx.params)
        )
        .onRequest(
          acp.methods.client.terminal.waitForExit,
          (ctx: acp.ClientRequestContext<WaitForTerminalExitRequest>) =>
            handleWaitForTerminalExit(ctx.params, { signal: ctx.signal })
        )
        .onRequest(
          acp.methods.client.terminal.kill,
          (ctx: acp.ClientRequestContext<KillTerminalRequest>) =>
            handleKillTerminal(ctx.params)
        )
        .onRequest(
          acp.methods.client.terminal.release,
          (ctx: acp.ClientRequestContext<ReleaseTerminalRequest>) =>
            handleReleaseTerminal(ctx.params)
        );

      // Connect using new API - returns ClientConnection with .agent for outbound calls
      this.connectionHandle = clientApp.connect(stream);
      const agentCtx = this.connectionHandle!.agent;

      const initResponse = await agentCtx.request(
        acp.methods.agent.initialize,
        {
          protocolVersion: 1,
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
            // Advertise plan_update / plan_removed support (UNSTABLE capability).
            plan: {},
            // Spec-compliant agents only send compaction session updates when
            // this is set (UNSTABLE capability).
            session: {
              compaction: {},
              // Spec-compliant agents only include `type: "boolean"` entries
              // in `configOptions` when this is set.
              configOptions: {
                boolean: {},
              },
              // Spec-compliant agents only send `notice` session updates
              // when this is set. Notices are live, non-history hints.
              notices: {},
            },
            // Spec-compliant agents only advertise terminal-type auth
            // methods when this is set; AuthManager runs the agent's own
            // TUI in an integrated terminal for those.
            auth: {
              terminal: true,
            },
          },
          clientInfo: {
            name: "vscode-acp-chat",
            version: "0.0.1",
          },
        }
      );

      // Store agent context for later use
      this.agentCtx = agentCtx;

      // Publish capabilities and MCP config before the "connected" event so any
      // listener reacting to it already sees a fully initialized client. Doing
      // this after `setState("connected")` also turns a `reloadMcpServers()`
      // failure into a bogus "connecting" → "connected" → "error" sequence.
      // Note: SDK v1 initialize validates outbound requests but passes raw inbound
      // responses through without stripping unregistered capabilities like NES (nes.*).
      this.agentCapabilities = initResponse.agentCapabilities ?? null;
      this.authMethods = initResponse.authMethods ?? [];
      await this.reloadMcpServers();

      this.setState("connected");
      return initResponse;
    } catch (error) {
      this.setState("error");
      throw error;
    }
  }

  /**
   * Return the agent capabilities as advertised during `initialize`.
   * Returns `null` if not yet connected.
   */
  getAgentCapabilities(): AgentCapabilities | null {
    return this.agentCapabilities;
  }

  /**
   * Return the auth methods advertised during `initialize`.
   *
   * Entries with `type: "terminal"` must be run as an interactive agent
   * process in a terminal and MUST NOT be passed to {@link authenticate};
   * all other entries are `authenticate` method ids.
   */
  getAuthMethods(): AuthMethod[] {
    return this.authMethods;
  }

  /**
   * Return the agent context for making outbound requests.
   * Returns `null` if not yet connected.
   *
   * @internal Exposed as a test seam for intercepting outbound requests.
   */
  getAgentContext(): ClientContext | null {
    return this.agentCtx;
  }

  /**
   * Load an existing session via the ACP `session/load` method.
   *
   * The agent is expected to stream the full conversation history back
   * as `session/notification` messages. The client's session update
   * listeners will receive these notifications just like a live conversation.
   *
   * `additionalDirectories` expands the session's workspace scope and is
   * only sent when the agent advertises
   * `sessionCapabilities.additionalDirectories`.
   *
   * @throws If not connected or agent doesn't support `loadSession`.
   */
  async loadSession(params: {
    sessionId: string;
    cwd: string;
    additionalDirectories?: string[];
  }): Promise<LoadSessionResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    if (!this.agentCapabilities?.loadSession) {
      throw new Error(
        `Agent "${this.agentConfig.name}" does not support the "loadSession" capability`
      );
    }

    const request = this.withAdditionalDirectories<LoadSessionRequest>(
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: this.filterAndConvertMcpServers(
          this.mcpServerConfigs,
          this.agentCapabilities?.mcpCapabilities
        ),
      },
      params.additionalDirectories
    );

    const response = await this.agentCtx.request(
      acp.methods.agent.session.load,
      request
    );

    // Commands broadcast during the load replay arrive before this response
    // registers the session, so they sit in pendingCommandsBySession. Prefer
    // them over anything recorded by an earlier registration of the same
    // session — they reflect the agent's current state.
    const pendingCommands =
      this.pendingCommandsBySession.get(params.sessionId) ??
      this.sessionMetadataMap.get(params.sessionId)?.commands ??
      null;
    this.pendingCommandsBySession.delete(params.sessionId);

    // Extract models/modes/generic config options from configOptions if available
    if (response.configOptions) {
      const converted = extractConfigOptions(response.configOptions);
      const existing = this.sessionMetadataMap.get(params.sessionId);
      const metadata: SessionMetadata = {
        modes: converted.modes ?? existing?.modes ?? null,
        models: converted.models ?? existing?.models ?? null,
        genericConfigOptions:
          converted.generic.length > 0
            ? converted.generic
            : (existing?.genericConfigOptions ?? []),
        commands: pendingCommands,
      };
      this.sessionMetadataMap.set(params.sessionId, metadata);
    } else if (pendingCommands) {
      // Old-format response without configOptions: still record the session
      // so the replayed commands survive (sendSessionMetadata reads them from
      // here and would otherwise report "unknown" and wipe the webview list).
      const existing = this.sessionMetadataMap.get(params.sessionId);
      this.sessionMetadataMap.set(params.sessionId, {
        modes: existing?.modes ?? null,
        models: existing?.models ?? null,
        genericConfigOptions: existing?.genericConfigOptions ?? [],
        commands: pendingCommands,
      });
    }

    return response;
  }

  /**
   * List existing sessions via the ACP `session/list` method.
   *
   * The caller (e.g. `LocalSessionManager` or `ChatViewProvider`) is responsible for checking
   * `agentCapabilities.sessionCapabilities.list` and deciding whether to
   * gracefully degrade. This low-level method forwards the request as-is.
   *
   * @throws If not connected.
   */
  async listSessions(params?: {
    cwd?: string;
    cursor?: string;
  }): Promise<ListSessionsResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    const request: ListSessionsRequest = {
      cwd: params?.cwd ?? null,
      cursor: params?.cursor ?? null,
    };

    return this.agentCtx.request(acp.methods.agent.session.list, request);
  }

  /**
   * Delete an existing session via the ACP `session/delete` method.
   *
   * Only available if the agent advertises `sessionCapabilities.delete`.
   *
   * @throws If not connected or agent doesn't support `session/delete`.
   */
  async deleteSession(params: {
    sessionId: string;
  }): Promise<DeleteSessionResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    if (!this.agentCapabilities?.sessionCapabilities?.delete) {
      throw new Error(
        `Agent "${this.agentConfig.name}" does not support the "session/delete" capability`
      );
    }

    const request: DeleteSessionRequest = {
      sessionId: params.sessionId,
    };

    const response = await this.agentCtx.request(
      acp.methods.agent.session.delete,
      request
    );

    if (params.sessionId) {
      this.sessionMetadataMap.delete(params.sessionId);
    }

    return response;
  }

  /**
   * Close an active session via the ACP `session/close` method.
   *
   * The agent cancels any ongoing work for the session and frees its
   * resources, without terminating the whole ACP process.
   *
   * Only available if the agent advertises `sessionCapabilities.close`.
   *
   * @throws If not connected or agent doesn't support `session/close`.
   */
  async closeSession(params: {
    sessionId: string;
  }): Promise<CloseSessionResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    if (!this.agentCapabilities?.sessionCapabilities?.close) {
      throw new Error(
        `Agent "${this.agentConfig.name}" does not support the "session/close" capability`
      );
    }

    const request: CloseSessionRequest = {
      sessionId: params.sessionId,
    };

    const response = await this.agentCtx.request(
      acp.methods.agent.session.close,
      request
    );

    if (params.sessionId) {
      this.sessionMetadataMap.delete(params.sessionId);
    }

    return response;
  }

  /**
   * Fork an existing session via the ACP `session/fork` method.
   *
   * Creates a new independent session with the same conversation context as the
   * original. Only available if the agent advertises `sessionCapabilities.fork`.
   *
   * `additionalDirectories` expands the forked session's workspace scope and
   * is only sent when the agent advertises
   * `sessionCapabilities.additionalDirectories`.
   *
   * @throws If not connected or agent doesn't support `session/fork`.
   */
  async forkSession(params: {
    sessionId: string;
    cwd: string;
    additionalDirectories?: string[];
  }): Promise<ForkSessionResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    if (!this.agentCapabilities?.sessionCapabilities?.fork) {
      throw new Error(
        `Agent "${this.agentConfig.name}" does not support the "fork" capability`
      );
    }

    const request = this.withAdditionalDirectories<ForkSessionRequest>(
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: this.filterAndConvertMcpServers(
          this.mcpServerConfigs,
          this.agentCapabilities?.mcpCapabilities
        ),
      },
      params.additionalDirectories
    );

    const response = (await this.agentCtx.request(
      acp.methods.agent.session.fork,
      request
    )) as ForkSessionResponse;

    // Populate metadata for the new forked session, mirroring newSession logic
    let models: SessionModelState | null = null;
    let modes: SessionModeState | null = null;
    let genericConfigOptions: GenericConfigOption[] = [];

    if (response.configOptions) {
      const converted = extractConfigOptions(response.configOptions);
      models = converted.models;
      modes = converted.modes;
      genericConfigOptions = converted.generic;
    }

    modes =
      modes ?? (response as { modes?: SessionModeState | null }).modes ?? null;

    const pendingCommands =
      this.pendingCommandsBySession.get(response.sessionId) ?? null;
    this.pendingCommandsBySession.delete(response.sessionId);
    this.sessionMetadataMap.set(response.sessionId, {
      modes,
      models,
      genericConfigOptions,
      commands: pendingCommands,
    });

    return response;
  }

  /**
   * Route a permission request to registered listeners; auto-approve with the
   * first allow option, or cancel if no listener responds.
   */
  async handleRequestPermission(
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    // Iterate through listeners
    for (const listener of this.permissionRequestListeners) {
      try {
        const response = await listener(params);
        if (response) {
          return response;
        }
      } catch (error) {
        console.error("[ACP] Permission listener error:", error);
      }
    }

    // Default: Auto-approve with the first "allow" option
    const options = params.options || [];
    const allowOption = options.find((opt) => opt.kind.startsWith("allow"));
    if (allowOption) {
      return {
        outcome: {
          outcome: "selected",
          optionId: allowOption.optionId,
        },
      };
    }

    // Fallback: Cancel
    return {
      outcome: {
        outcome: "cancelled",
      },
    };
  }

  /** Route an elicitation request to listeners; decline if none handle it. */
  async handleElicitationRequest(
    params: CreateElicitationRequest
  ): Promise<CreateElicitationResponse> {
    // Iterate through listeners
    for (const listener of this.elicitationRequestListeners) {
      try {
        const response = await listener(params);
        if (response) {
          return response;
        }
      } catch (error) {
        console.error("[ACP] Elicitation listener error:", error);
      }
    }

    // Default: decline when no listener handles the request
    return { action: "decline" };
  }

  /** Forward a completed elicitation notification to all listeners. */
  handleElicitationComplete(
    notification: CompleteElicitationNotification
  ): void {
    this.elicitationCompleteListeners.forEach((cb) => {
      try {
        cb(notification);
      } catch (error) {
        console.error("[ACP] Elicitation complete listener error:", error);
      }
    });
  }

  /**
   * Create a new ACP session in the given working directory, passing the
   * filtered MCP servers, and cache its model/mode metadata.
   *
   * `additionalDirectories` expands the session's workspace scope without
   * changing `cwd`. It is only sent when the agent advertises
   * `sessionCapabilities.additionalDirectories`.
   */
  async newSession(
    workingDirectory: string,
    additionalDirectories?: string[]
  ): Promise<NewSessionResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    const request = this.withAdditionalDirectories<NewSessionRequest>(
      {
        cwd: workingDirectory,
        mcpServers: this.filterAndConvertMcpServers(
          this.mcpServerConfigs,
          this.agentCapabilities?.mcpCapabilities
        ),
      },
      additionalDirectories
    );

    const response = await this.agentCtx.request(
      acp.methods.agent.session.new,
      request
    );

    // Prefer configOptions (new ACP format), fall back to models/modes (old format)
    let models: SessionModelState | null = null;
    let modes: SessionModeState | null = null;
    let genericConfigOptions: GenericConfigOption[] = [];

    if (response.configOptions) {
      const converted = extractConfigOptions(response.configOptions);
      models = converted.models;
      modes = converted.modes;
      genericConfigOptions = converted.generic;
    }

    // Fall back to old format if configOptions didn't provide model/mode
    modes = modes ?? response.modes ?? null;

    const pendingCommands =
      this.pendingCommandsBySession.get(response.sessionId) ?? null;
    this.pendingCommandsBySession.delete(response.sessionId);
    this.sessionMetadataMap.set(response.sessionId, {
      modes,
      models,
      genericConfigOptions,
      commands: pendingCommands,
    });

    return response;
  }

  /**
   * Authenticate with the agent using one of the agent-type auth methods
   * advertised in the initialize response (see {@link getAuthMethods}).
   *
   * Deliberately not wrapped in a timeout: OAuth-style flows can take
   * minutes and cancellation is handled by the caller.
   */
  async authenticate(methodId: string): Promise<AuthenticateResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }
    return this.agentCtx.request(acp.methods.agent.authenticate, {
      methodId,
    });
  }

  /**
   * Attach `additionalDirectories` to a session request when the agent
   * advertises support; otherwise leave the request unchanged.
   */
  private withAdditionalDirectories<
    T extends { additionalDirectories?: string[] },
  >(request: T, additionalDirectories?: string[]): T {
    if (!additionalDirectories?.length) return request;
    if (!this.agentCapabilities?.sessionCapabilities?.additionalDirectories) {
      return request;
    }
    request.additionalDirectories = additionalDirectories;
    return request;
  }

  /** Return cached session metadata (modes/models/generic config/commands) or null. */
  getSessionMetadata(sessionId: string): SessionMetadata | null {
    const existing = this.sessionMetadataMap.get(sessionId);
    if (existing) return existing;
    const pending = this.pendingCommandsBySession.get(sessionId);
    if (!pending) return null;
    // Commands arrived for a session whose registration never created a
    // metadata entry (e.g. an old-format session/load response). Expose them
    // without materializing an entry, so bookkeeping that enumerates
    // sessionMetadataMap (NES document fan-out) stays unaffected.
    return {
      modes: null,
      models: null,
      genericConfigOptions: [],
      commands: pending,
    };
  }

  /** Return the last recorded context-usage update for a session, if any. */
  getLastUsageUpdate(sessionId: string): ContextUsageUpdate | null {
    return this.getSessionMetadata(sessionId)?.lastUsageUpdate ?? null;
  }

  /** Record the latest context-usage update for a session. */
  setLastUsageUpdate(payload: ContextUsageUpdate, sessionId: string): void {
    const meta = this.getSessionMetadata(sessionId);
    if (!meta) return;
    meta.lastUsageUpdate = {
      used: payload.used,
      size: payload.size,
      cost: payload.cost ?? null,
    };
  }

  /** Clear the cached context-usage update for a session. */
  clearLastUsageUpdate(sessionId: string): void {
    const meta = this.getSessionMetadata(sessionId);
    if (meta) {
      meta.lastUsageUpdate = null;
    }
  }

  /**
   * Update session metadata from a configOptions array.
   * Used when receiving `config_option_update` notifications from the agent.
   * Returns the converted state so callers can tell whether the response
   * actually carried model/mode information.
   */
  updateSessionMetadataFromConfigOptions(
    configOptions: Array<SessionConfigOption>,
    sessionId: string
  ): ReturnType<typeof extractConfigOptions> | null {
    const meta = this.getSessionMetadata(sessionId);
    if (!meta) return null;
    const converted = extractConfigOptions(configOptions);
    if (converted.models) meta.models = converted.models;
    if (converted.modes) meta.modes = converted.modes;
    meta.genericConfigOptions = converted.generic;
    return converted;
  }

  /**
   * Switch the agent mode, preferring setConfigOption and falling back to the
   * legacy setMode method for older agents.
   */
  async setMode(modeId: string, sessionId: string): Promise<void> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    try {
      // Prefer setSessionConfigOption (returns configOptions for metadata update)
      const response = await this.agentCtx.request(
        acp.methods.agent.session.setConfigOption,
        {
          sessionId,
          configId: "mode",
          value: modeId,
        }
      );
      if (response.configOptions) {
        this.updateSessionMetadataFromConfigOptions(
          response.configOptions,
          sessionId
        );
      }
    } catch {
      // Fallback for agents that don't support setSessionConfigOption
      await this.agentCtx.request(acp.methods.agent.session.setMode, {
        sessionId,
        modeId,
      });
      const meta = this.getSessionMetadata(sessionId);
      if (meta?.modes) {
        meta.modes.currentModeId = modeId;
      }
    }
  }

  /** Switch the agent model via setConfigOption and refresh cached metadata. */
  async setModel(modelId: string, sessionId: string): Promise<void> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    // Use setSessionConfigOption (returns configOptions for metadata update)
    const response = await this.agentCtx.request(
      acp.methods.agent.session.setConfigOption,
      {
        sessionId,
        configId: "model",
        value: modelId,
      }
    );
    const converted = response.configOptions
      ? this.updateSessionMetadataFromConfigOptions(
          response.configOptions,
          sessionId
        )
      : null;
    // Some agents omit `configOptions` (or return a partial list without the
    // `model` entry). Fall back to the requested model so later reads of
    // `metadata.models.currentModelId` never see the previous model.
    if (!converted?.models) {
      const meta = this.getSessionMetadata(sessionId);
      if (meta?.models) {
        meta.models.currentModelId = modelId;
      }
    }
  }

  /** Set an arbitrary session config option and refresh cached metadata. */
  async setConfigOption(
    configId: string,
    value: string | boolean,
    sessionId: string
  ): Promise<void> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    const cached = this.getSessionMetadata(
      sessionId
    )?.genericConfigOptions.find((o) => o.id === configId);
    const isBooleanOption =
      cached?.optionType === "boolean" || typeof value === "boolean";
    const response = isBooleanOption
      ? await this.agentCtx.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId,
          type: "boolean",
          value: value === true || value === "true",
        })
      : await this.agentCtx.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId,
          value: value as string,
        });
    if (response.configOptions) {
      this.updateSessionMetadataFromConfigOptions(
        response.configOptions,
        sessionId
      );
    }
  }

  /**
   * Send a prompt to the agent for the given session. Serializes mentions into
   * context text and attaches images as prompt items.
   */
  async sendMessage(
    message: string,
    images: string[] = [],
    mentions: Mention[] = [],
    sessionId: string
  ): Promise<PromptResponse> {
    if (!this.agentCtx) {
      throw new Error("Not connected");
    }

    try {
      // Use the new serializer to format mentions
      const { cleanText, contextText } = serializeMentionsWithContext(
        message,
        mentions
      );

      // Build prompt items
      const prompt: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [{ type: "text", text: cleanText }];

      // Add images as image prompt items
      for (const base64 of images) {
        const [meta, data] = base64.split(",");
        const mimeType = meta.split(":")[1].split(";")[0];
        prompt.push({
          type: "image",
          data,
          mimeType,
        });
      }

      // Add structured context text if we have mentions
      if (contextText) {
        prompt.push({
          type: "text",
          text: contextText,
        });
      }

      const response: PromptResponse = await this.agentCtx.request(
        acp.methods.agent.session.prompt,
        {
          sessionId,
          prompt,
        }
      );
      return response;
    } catch (error) {
      console.error("[ACP] Prompt error:", error);
      if (error instanceof Error) {
        console.error("[ACP] Error details:", error.message, error.stack);
      }
      console.error("[ACP] Raw error:", JSON.stringify(error, null, 2));
      throw error;
    }
  }

  /** Request cancellation of the current prompt for a session (best-effort). */
  async cancel(sessionId: string): Promise<void> {
    if (!this.agentCtx) return;
    try {
      await this.agentCtx.notify(acp.methods.agent.session.cancel, {
        sessionId,
      });
    } catch (error) {
      if (this.debugLoggingEnabled) {
        this.debugLogger(
          `[ACP] Cancel skipped or failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  /**
   * Close and clean up the connection handle and agent context.
   * Called from both process exit handler and dispose().
   * Transitions state to "disconnected" if currently "connected".
   */
  private teardownConnection(): void {
    if (this.connectionHandle) {
      this.connectionHandle.close();
      this.connectionHandle = null;
    }
    this.agentCtx = null;
    if (this.state === "connected") {
      this.setState("disconnected");
    }
  }

  dispose(): void {
    this.pendingConnectPromise = null;
    this.debugConfigListener?.dispose();
    this.debugConfigListener = null;
    if (this.process) {
      killProcessTree(this.process);
      this.process = null;
    }
    this.teardownConnection();
    this.sessionMetadataMap.clear();
    this.pendingCommandsBySession.clear();
    this.agentCapabilities = null;
    this.stateChangeListeners.clear();
    this.sessionUpdateListeners.clear();
    this.stderrListeners.clear();
    this.readTextFileHandler = null;
    this.writeTextFileHandler = null;
    this.createTerminalHandler = null;
    this.terminalOutputHandler = null;
    this.waitForTerminalExitHandler = null;
    this.killTerminalCommandHandler = null;
    this.releaseTerminalHandler = null;
    this.permissionRequestListeners.clear();
    this.elicitationRequestListeners.clear();
    this.elicitationCompleteListeners.clear();
  }

  /**
   * Return the NES document event capabilities the agent advertised.
   * Returns an object with boolean flags for each supported event type.
   */
  getNesDocumentCapabilities(): {
    didOpen: boolean;
    didChange: { syncKind: "full" | "incremental" } | null;
    didClose: boolean;
    didSave: boolean;
    didFocus: boolean;
  } {
    const doc = this.agentCapabilities?.nes?.events?.document;
    if (!doc) {
      return {
        didOpen: false,
        didChange: null,
        didClose: false,
        didSave: false,
        didFocus: false,
      };
    }
    return {
      didOpen: !!doc.didOpen,
      didChange: doc.didChange
        ? {
            syncKind:
              doc.didChange.syncKind === "full" ? "full" : "incremental",
          }
        : null,
      didClose: !!doc.didClose,
      didSave: !!doc.didSave,
      didFocus: !!doc.didFocus,
    };
  }

  /** Notify the agent that a document was opened (NES), fanning out to all sessions unless a session id is given. */
  async notifyDidOpenDocument(params: {
    uri: string;
    text: string;
    languageId: string;
    version: number;
    sessionId?: string;
  }): Promise<void> {
    if (!this.agentCtx || !this.getNesDocumentCapabilities().didOpen) {
      return;
    }
    const targetSessionIds = params.sessionId
      ? [params.sessionId]
      : Array.from(this.sessionMetadataMap.keys());
    await Promise.all(
      targetSessionIds.map((sessionId) => {
        const notification: DidOpenDocumentNotification = {
          sessionId,
          uri: params.uri,
          text: params.text,
          languageId: params.languageId,
          version: params.version,
        };
        return this.agentCtx!.notify(
          nes.methods.agent.document.didOpen,
          notification
        );
      })
    );
  }

  /** Notify the agent of document edits (NES), fanning out to all sessions unless a session id is given. */
  async notifyDidChangeDocument(params: {
    uri: string;
    contentChanges: Array<{ range?: Range | null; text: string }>;
    version: number;
    sessionId?: string;
  }): Promise<void> {
    if (!this.agentCtx || !this.getNesDocumentCapabilities().didChange) {
      return;
    }
    const targetSessionIds = params.sessionId
      ? [params.sessionId]
      : Array.from(this.sessionMetadataMap.keys());
    await Promise.all(
      targetSessionIds.map((sessionId) => {
        const notification: DidChangeDocumentNotification = {
          sessionId,
          uri: params.uri,
          contentChanges: params.contentChanges,
          version: params.version,
        };
        return this.agentCtx!.notify(
          nes.methods.agent.document.didChange,
          notification
        );
      })
    );
  }

  /** Notify the agent that a document was closed (NES), fanning out to all sessions unless a session id is given. */
  async notifyDidCloseDocument(params: {
    uri: string;
    sessionId?: string;
  }): Promise<void> {
    if (!this.agentCtx || !this.getNesDocumentCapabilities().didClose) {
      return;
    }
    const targetSessionIds = params.sessionId
      ? [params.sessionId]
      : Array.from(this.sessionMetadataMap.keys());
    await Promise.all(
      targetSessionIds.map((sessionId) => {
        const notification: DidCloseDocumentNotification = {
          sessionId,
          uri: params.uri,
        };
        return this.agentCtx!.notify(
          nes.methods.agent.document.didClose,
          notification
        );
      })
    );
  }

  /** Notify the agent that a document was saved (NES), fanning out to all sessions unless a session id is given. */
  async notifyDidSaveDocument(params: {
    uri: string;
    sessionId?: string;
  }): Promise<void> {
    if (!this.agentCtx || !this.getNesDocumentCapabilities().didSave) {
      return;
    }
    const targetSessionIds = params.sessionId
      ? [params.sessionId]
      : Array.from(this.sessionMetadataMap.keys());
    await Promise.all(
      targetSessionIds.map((sessionId) => {
        const notification: DidSaveDocumentNotification = {
          sessionId,
          uri: params.uri,
        };
        return this.agentCtx!.notify(
          nes.methods.agent.document.didSave,
          notification
        );
      })
    );
  }

  /** Notify the agent that a document gained focus (NES), fanning out to all sessions unless a session id is given. */
  async notifyDidFocusDocument(params: {
    uri: string;
    position: Position;
    version: number;
    visibleRange: Range;
    sessionId?: string;
  }): Promise<void> {
    if (!this.agentCtx || !this.getNesDocumentCapabilities().didFocus) {
      return;
    }
    const targetSessionIds = params.sessionId
      ? [params.sessionId]
      : Array.from(this.sessionMetadataMap.keys());
    await Promise.all(
      targetSessionIds.map((sessionId) => {
        const notification: DidFocusDocumentNotification = {
          sessionId,
          uri: params.uri,
          position: params.position,
          version: params.version,
          visibleRange: params.visibleRange,
        };
        return this.agentCtx!.notify(
          nes.methods.agent.document.didFocus,
          notification
        );
      })
    );
  }

  private setState(state: ACPConnectionState): void {
    if (this.state !== state) {
      this.state = state;
      this.stateChangeListeners.forEach((cb) => cb(state));
    }
  }
}
