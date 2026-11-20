/**
 * Shared type definitions for the webview layer.
 *
 * Every interface / type that is consumed across multiple webview modules
 * (main, tool-render, widget/*, tests) lives here so that import paths
 * stay stable and circular dependencies are avoided.
 */

// ---------------------------------------------------------------------------
// VS Code webview bridge
// ---------------------------------------------------------------------------

/** Proxy object returned by `acquireVsCodeApi()` inside the webview. */
export interface VsCodeApi {
  postMessage(message: WebviewMessage): void;
  getState<T>(): T | undefined;
  setState<T>(state: T): T;
}

// ---------------------------------------------------------------------------
// Tool kinds & summaries
// ---------------------------------------------------------------------------

/**
 * Semantic categories of tool calls that the extension host may stream to
 * the webview.  Used for icon selection, collapse heuristics, and analytics.
 */
export type ToolKind =
  | "read"
  | "edit"
  | "write"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

/** Runtime representation of a tool block exposed via `getTools()`. */
export interface Tool {
  id: string;
  name: string;
  input: string | null;
  output: string | null;
  status: "running" | "completed" | "failed";
  kind?: ToolKind;
  element?: HTMLElement;
}

/** A single content item inside a tool call's streamed output. */
export type ToolCallContentItem =
  | { type: "content"; content?: { type: "text"; text?: string } }
  | { type: "diff"; path?: string; oldText?: string; newText?: string }
  | { type: "terminal"; terminalId?: string };

/** Source location associated with a tool call (e.g. file + line). */
export interface ToolCallLocation {
  path: string;
  line?: number;
}

/** Summary payload the host sends for `toolCallStart` / `toolCallComplete`. */
export interface ToolCallSummary {
  toolCallId: string;
  title: string;
  kind?: ToolKind;
  status: string;
  locations?: ToolCallLocation[];
  rawInput?: ToolCallRawInput;
  rawOutput?: unknown;
  content?: ToolCallContentItem[];
  duration?: number;
  terminalOutput?: string;
}

// ---------------------------------------------------------------------------
// Block model (text / thought / tool)
// ---------------------------------------------------------------------------

/** Discriminator for the three kinds of streaming blocks. */
export type BlockType = "text" | "thought" | "tool";

// ---------------------------------------------------------------------------
// Webview persisted state
// ---------------------------------------------------------------------------

/** Shape of the object stored via `vscode.setState()`. */
export interface WebviewState {
  isConnected: boolean;
  inputValue: string;
  diffChanges?: Array<{
    path: string;
    relativePath: string;
    oldText: string | null;
    newText: string;
    status: string;
  }>;
}

// ---------------------------------------------------------------------------
// Commands & plan
// ---------------------------------------------------------------------------

/** A slash-command advertised by the extension host. */
export interface AvailableCommand {
  name: string;
  description?: string;
  input?: { hint?: string } | null;
}

/** Single entry in the agent's execution plan. */
export interface PlanEntry {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

// ---------------------------------------------------------------------------
// @-mention
// ---------------------------------------------------------------------------

/** Line range inside a file, used by `@`-mention chips and `openFile` links. */
export interface FileLineRange {
  startLine: number;
  endLine: number;
}

/** An @-mention inserted into the input via autocomplete or paste. */
export interface Mention {
  name: string;
  path?: string;
  type?: "file" | "folder" | "selection" | "terminal" | "image";
  content?: string;
  range?: FileLineRange;
  dataUrl?: string; // For images
}

// ---------------------------------------------------------------------------
// Prompt history
// ---------------------------------------------------------------------------

/** Maximum recorded inputs kept per agent; the oldest are dropped first. */
export const MAX_PROMPT_HISTORY = 50;

/**
 * One top-level node of a recorded input, kept as an ordered sequence so a
 * recalled entry can rebuild the exact chip layout (plain text alone would
 * lose the boundaries of command chips).
 */
export type PromptHistorySegment =
  | { kind: "text"; text: string }
  | { kind: "mention"; mention: Mention }
  | { kind: "command"; command: string; description?: string };

/** A single recalled input snapshot, persisted per agent by the host. */
export interface PromptHistoryEntry {
  ts: number;
  segments: PromptHistorySegment[];
}

// ---------------------------------------------------------------------------
// Multi-session & Tab types
// ---------------------------------------------------------------------------

export interface SessionTab {
  sessionId: string;
  agentId: string;
  agentName: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  isGenerating?: boolean;
  hasUnread?: boolean;
  isLoading?: boolean;
  loadingTitle?: string;
  error?: string;
  newSession?: boolean;
}

// ---------------------------------------------------------------------------
// Extension → webview message
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Extension → webview message
// ---------------------------------------------------------------------------

/** One selectable mode advertised by the agent. */
export interface ModeOption {
  id: string;
  name: string;
  description?: string | null;
}

/** One selectable model advertised by the agent. */
export interface ModelOption {
  modelId: string;
  name: string;
  description?: string | null;
}

/** State of the agent's mode list for a session. */
export type SessionModeState = {
  availableModes: ModeOption[];
  currentModeId: string;
  name?: string | null;
  description?: string | null;
};

/** State of the agent's model list for a session. */
export type SessionModelState = {
  availableModels: ModelOption[];
  currentModelId: string;
  name?: string | null;
  description?: string | null;
};

/** A single generic configuration option rendered in the session toolbar. */
export interface GenericConfigOption {
  id: string;
  name: string;
  category: string | null;
  description?: string | null;
  /**
   * Origin ACP option type. `boolean` options are normalized into a
   * two-option select (`true`/`false`) for dropdown rendering.
   * Omitted means `"select"` (backwards compat).
   */
  optionType?: "select" | "boolean";
  options: Array<{
    value: string;
    name: string;
    description?: string | null;
  }>;
  currentValue: string;
}

/** A file change entry carried by `diffSummary`. */
export interface DiffChange {
  path: string;
  relativePath: string;
  oldText: string | null;
  newText: string;
  status: string;
}

/** A workspace file/folder hit from `searchFiles`. */
export interface FileSearchResult {
  name: string;
  path: string;
  dir: string;
  type: "file" | "folder";
  fsPath: string;
}

/** Raw tool input echoed back to the webview for tool-call rendering. */
export interface ToolCallRawInput {
  command?: string;
  description?: string;
  path?: string;
  cwd?: string;
  args?: string[];
  [key: string]: unknown;
}

/** A selectable option advertised by a `permissionRequest`. */
export interface PermissionOption {
  optionId: string;
  kind: string;
  name: string;
}

/** The tool call a `permissionRequest` asks permission for. */
export interface PermissionToolCall {
  kind: string;
  title: string;
  description?: string;
}

export interface ConnectionStateMessage {
  type: "connectionState";
  state: "disconnected" | "connecting" | "connected" | "error";
  agentId: string;
}

export interface AllSessionsMessage {
  type: "allSessions";
  sessions: SessionTab[];
  activeSessionId: string | null;
  hasAvailableAgents?: boolean;
}

export interface ActiveSessionChangedMessage {
  type: "activeSessionChanged";
  sessionId: string;
}

export interface SessionCreatedMessage {
  type: "sessionCreated";
  session: SessionTab;
  hasAvailableAgents?: boolean;
}

export interface SessionIdChangedMessage {
  type: "sessionIdChanged";
  oldSessionId: string;
  newSessionId: string;
  session: SessionTab;
}

export interface SessionClosedMessage {
  type: "sessionClosed";
  sessionId: string;
  agentId: string;
}

export interface SessionUpdatedMessage {
  type: "sessionUpdated";
  sessionId: string;
  agentId: string;
  agentName?: string;
  title?: string;
  newSession?: boolean;
  isLoading?: boolean;
}

export interface SessionLoadedMessage {
  type: "sessionLoaded";
  sessionId: string;
  agentId: string;
}

export interface SessionLoadFailedMessage {
  type: "sessionLoadFailed";
  sessionId: string;
  error: string;
  agentId: string;
}

export interface SessionClearMessage {
  type: "sessionClear";
  sessionId: string;
  isLoading?: boolean;
  loadingTitle?: string;
}

export interface SessionCopyMessage {
  type: "sessionCopy";
  sourceSessionId: string;
  targetSessionId: string;
  agentId: string;
  agentName: string;
}

export interface StreamStartMessage {
  type: "streamStart";
  agentId: string;
  sessionId: string;
}

export interface StreamChunkMessage {
  type: "streamChunk";
  agentId: string;
  sessionId: string;
  text: string;
  /** ACP `messageId` the chunk belongs to. A change signals a new assistant message. */
  messageId?: string | null;
}

export interface ThoughtChunkMessage {
  type: "thoughtChunk";
  agentId: string;
  sessionId: string;
  text: string;
  messageId?: string | null;
}

export interface StreamEndMessage {
  type: "streamEnd";
  /** Why the stream ended (e.g. `end_turn`, `error`, `cancelled`). */
  stopReason?: string;
  sessionId: string;
  agentId: string;
}

export interface UserMessageMessage {
  type: "userMessage";
  sessionId: string;
  text: string;
  mentions?: Mention[];
  agentId: string;
  images?: string[];
}

export interface ToolCallStartMessage {
  type: "toolCallStart";
  agentId: string;
  sessionId: string;
  name: string;
  toolCallId: string;
  kind?: string;
  rawInput?: ToolCallRawInput;
}

export interface ToolCallCompleteMessage {
  type: "toolCallComplete";
  agentId: string;
  sessionId: string;
  toolCallId: string;
  status: string;
  title?: string;
  kind?: string;
  rawInput?: ToolCallRawInput;
  rawOutput?: unknown;
  content?: ToolCallContentItem[];
  terminalOutput?: string;
  locations?: ToolCallLocation[];
  duration?: number;
}

/**
 * A live, user-facing hint from an ACP `notice` session update.
 *
 * Notices are fire-and-forget events, not session history: they are never
 * persisted or replayed by `session/load`. `severity` is a protocol string
 * (“info” / “warning” / “error”, or a custom value); unknown values are
 * rendered like `info`.
 */
export interface NoticeMessage {
  type: "notice";
  agentId: string;
  sessionId: string;
  severity: string;
  title: string;
  description?: string;
}

export interface CompactionUpdateMessage {
  type: "compactionUpdate";
  agentId: string;
  sessionId: string;
  compactionId: string;
  /** ACP compaction lifecycle status (`in_progress`, `completed`, `failed`, `cancelled`). */
  status: string;
  error?: string;
  /**
   * Protocol patch semantics preserved: omitted = keep current summary,
   * `null` = clear, array = complete replacement (text blocks only).
   */
  summary?: string[] | null;
}

export interface CompactionChunkMessage {
  type: "compactionChunk";
  agentId: string;
  sessionId: string;
  compactionId: string;
  text: string;
}

export interface ModeUpdateMessage {
  type: "modeUpdate";
  agentId: string;
  sessionId: string;
  modeId: string;
}

export interface AvailableCommandsMessage {
  type: "availableCommands";
  agentId: string;
  sessionId: string;
  commands: AvailableCommand[];
}

export interface PlanMessage {
  type: "plan";
  agentId: string;
  sessionId: string;
  plan: { entries: PlanEntry[]; planId?: string | null };
}

export interface PlanCompleteMessage {
  type: "planComplete";
  agentId: string;
  sessionId: string;
}

export interface DiffSummaryMessage {
  type: "diffSummary";
  sessionId?: string;
  changes: DiffChange[];
}

export interface SessionMetadataMessage {
  type: "sessionMetadata";
  agentId: string;
  sessionId: string;
  modes: SessionModeState | null;
  models: SessionModelState | null;
  genericConfigOptions?: GenericConfigOption[];
  commands?: AvailableCommand[] | null;
  starredModels?: string[];
}

export interface ContextUsageMessage {
  type: "contextUsage";
  agentId: string;
  sessionId: string;
  used: number | null;
  size: number | null;
  cost: { amount: number; currency: string } | null;
}

export interface ErrorMessage {
  type: "error";
  text: string;
  agentId: string;
  sessionId: string;
}

export interface AgentErrorMessage {
  type: "agentError";
  agentId: string;
  text: string;
  sessionId?: string;
}

export interface ChatClearedMessage {
  type: "chatCleared";
  sessionId?: string;
}

export interface FileSearchResultsMessage {
  type: "fileSearchResults";
  results: FileSearchResult[];
}

export interface AddMentionMessage {
  type: "addMention";
  mention: Mention;
  sessionId?: string;
}

export interface PermissionRequestMessage {
  type: "permissionRequest";
  agentId: string;
  sessionId: string;
  requestId: string;
  toolCallId: string;
  toolCall: PermissionToolCall;
  options: PermissionOption[];
}

export interface PermissionClearedMessage {
  type: "permissionCleared";
  sessionId: string;
}

export interface ElicitationRequestMessage {
  type: "elicitationRequest";
  agentId: string;
  sessionId?: string;
  requestId: string;
  message: string;
  /** `form` and `url` are the known shapes; agents may send custom modes. */
  mode: "form" | "url" | (string & {});
  schema?: unknown;
  url?: string;
  elicitationId?: string;
}

export interface ElicitationCompleteMessage {
  type: "elicitationComplete";
  elicitationId: string;
}

export interface ElicitationClearedMessage {
  type: "elicitationCleared";
  sessionId: string;
}

/** Response to `getPromptHistory`: the agent's recorded input snapshots. */
export interface PromptHistoryMessage {
  type: "promptHistory";
  agentId: string;
  entries: PromptHistoryEntry[];
}

export interface AgentAvailabilityChangedMessage {
  type: "agentAvailabilityChanged";
  hasAvailableAgents: boolean;
}

/**
 * Union of all message shapes the extension host may post to the webview.
 * The `type` field discriminates the variant, so host senders get
 * exact-field checking and webview handlers narrow per case.
 */
export type ExtensionMessage =
  | ConnectionStateMessage
  | AllSessionsMessage
  | ActiveSessionChangedMessage
  | SessionCreatedMessage
  | AgentAvailabilityChangedMessage
  | SessionIdChangedMessage
  | SessionClosedMessage
  | SessionUpdatedMessage
  | SessionLoadedMessage
  | SessionLoadFailedMessage
  | SessionClearMessage
  | SessionCopyMessage
  | StreamStartMessage
  | StreamChunkMessage
  | ThoughtChunkMessage
  | StreamEndMessage
  | UserMessageMessage
  | ToolCallStartMessage
  | ToolCallCompleteMessage
  | NoticeMessage
  | CompactionUpdateMessage
  | CompactionChunkMessage
  | ModeUpdateMessage
  | AvailableCommandsMessage
  | PlanMessage
  | PlanCompleteMessage
  | DiffSummaryMessage
  | SessionMetadataMessage
  | ContextUsageMessage
  | ErrorMessage
  | AgentErrorMessage
  | ChatClearedMessage
  | FileSearchResultsMessage
  | AddMentionMessage
  | PermissionRequestMessage
  | PermissionClearedMessage
  | ElicitationRequestMessage
  | ElicitationCompleteMessage
  | ElicitationClearedMessage
  | PromptHistoryMessage;

/**
 * Normalized context usage as stored per session. `null` used/size means
 * "unknown" (the ring is hidden), distinct from a measured 0.
 */
export interface ContextUsageUpdate {
  used: number | null;
  size: number | null;
  cost: { amount: number; currency: string } | null;
}

/** The subset of a sessionMetadata message the session toolbar renders. */
export interface SessionMetadataState {
  modes: SessionModeState | null;
  models: SessionModelState | null;
  genericConfigOptions?: GenericConfigOption[];
  starredModels?: string[];
}

// ---------------------------------------------------------------------------
// Webview → extension message
// ---------------------------------------------------------------------------

/** User decision on a pending permission request. */
export type PermissionOutcome =
  { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

/** User decision on a pending elicitation request. */
export type ElicitationAction = "accept" | "decline" | "cancel";

/** A single field value collected from an elicitation form. */
export type ElicitationContentValue = string | number | boolean | Array<string>;

export interface SendMessageMessage {
  type: "sendMessage";
  text: string;
  images: string[];
  mentions: Mention[];
  sessionId: string;
  agentId: string;
  /** Snapshot of the sent input, recorded by the host for history recall. */
  history?: PromptHistoryEntry;
}

export interface ReadyMessage {
  type: "ready";
}

/** Ask the host for the recorded prompt history of one agent. */
export interface GetPromptHistoryMessage {
  type: "getPromptHistory";
  agentId: string;
}

export interface SelectModeMessage {
  type: "selectMode";
  modeId: string;
  sessionId: string;
  agentId: string;
}

export interface SelectModelMessage {
  type: "selectModel";
  modelId: string;
  sessionId: string;
  agentId: string;
}

export interface SelectConfigOptionMessage {
  type: "selectConfigOption";
  configId: string;
  value: string;
  sessionId: string;
  agentId: string;
}

export interface SearchFilesMessage {
  type: "searchFiles";
  text: string;
}

/** `openFile` posts either an `href` or a workspace `path`. */
export type OpenFileMessage =
  | { type: "openFile"; href: string }
  | {
      type: "openFile";
      path: string;
      range?: FileLineRange;
      checkExists?: boolean;
    };

export interface PermissionResponseMessage {
  type: "permissionResponse";
  requestId: string;
  outcome: PermissionOutcome;
}

export interface ElicitationResponseMessage {
  type: "elicitationResponse";
  requestId: string;
  elicitationAction: ElicitationAction;
  elicitationContent?: Record<string, ElicitationContentValue>;
}

export interface StopMessage {
  type: "stop";
  sessionId: string;
  agentId: string;
}

export interface ReviewDiffMessage {
  type: "reviewDiff";
  path: string;
  sessionId: string;
  agentId: string;
}

export interface AcceptDiffMessage {
  type: "acceptDiff";
  path: string;
  sessionId: string;
  agentId: string;
}

export interface RollbackDiffMessage {
  type: "rollbackDiff";
  path: string;
  sessionId: string;
  agentId: string;
}

export interface AcceptAllDiffsMessage {
  type: "acceptAllDiffs";
  sessionId: string;
  agentId: string;
}

export interface RollbackAllDiffsMessage {
  type: "rollbackAllDiffs";
  sessionId: string;
  agentId: string;
}

export interface ToggleModelStarMessage {
  type: "toggleModelStar";
  modelId: string;
  isStarred: boolean;
  sessionId: string;
  agentId: string;
}

export interface SwitchSessionMessage {
  type: "switchSession";
  sessionId: string;
  agentId: string;
}

export interface CloseSessionMessage {
  type: "closeSession";
  sessionId: string;
  agentId: string;
}

export interface ShowOpenSessionsMessage {
  type: "showOpenSessions";
}

export interface SelectAgentMessage {
  type: "selectAgent";
}

export interface InstallAgentsMessage {
  type: "installAgents";
}

/**
 * Union of all message shapes the webview may post to the extension host.
 * The `type` field discriminates the variant, so senders get exact-field
 * checking and the host's `onDidReceiveMessage` switch narrows per case.
 */
export type WebviewMessage =
  | SendMessageMessage
  | ReadyMessage
  | GetPromptHistoryMessage
  | SelectModeMessage
  | SelectModelMessage
  | SelectConfigOptionMessage
  | SearchFilesMessage
  | OpenFileMessage
  | PermissionResponseMessage
  | ElicitationResponseMessage
  | StopMessage
  | ReviewDiffMessage
  | AcceptDiffMessage
  | RollbackDiffMessage
  | AcceptAllDiffsMessage
  | RollbackAllDiffsMessage
  | ToggleModelStarMessage
  | SwitchSessionMessage
  | CloseSessionMessage
  | ShowOpenSessionsMessage
  | SelectAgentMessage
  | InstallAgentsMessage;

// ---------------------------------------------------------------------------
// Internal webview events (EventBus)
// ---------------------------------------------------------------------------

/**
 * Map of intra-webview event names to their payload types.
 *
 * Extend this interface when adding new events to the {@link EventBus}.
 * The payload type is inferred automatically at every `emit()` / `on()` call
 * site, giving full compile-time safety.
 */
export interface WebviewEventMap {
  /** Fired after a user message has been posted to the extension host. */
  messageSent: { text: string; images: string[]; mentions: Mention[] };
  /** Fired when a tab is selected by the user. */
  tabSelected: { sessionId: string; agentId: string };
  /** Fired when a tab close button is clicked. */
  tabClosed: { sessionId: string; agentId: string };
  /** Fired when user requests a new session for a specific agent. */
  newSessionRequested: { agentId: string };
}

// ---------------------------------------------------------------------------
// Dropdown
// ---------------------------------------------------------------------------

/** Option item rendered inside a `Dropdown` popover. */
export interface DropdownOption {
  id: string;
  name: string;
  description?: string | null;
  type?: "item" | "header" | "divider";
  isStarred?: boolean;
  canStar?: boolean;
}

// ---------------------------------------------------------------------------
// Session toolbar attributes
// ---------------------------------------------------------------------------

/** Which kind of session attribute a toolbar entry represents. */
export type SessionAttributeKind = "mode" | "model" | "config";

/**
 * Read-only projection of one session attribute, shared by the toolbar pills
 * (inline dropdowns) and the "Session Settings" cascading menu so both always
 * render the same order, labels, icons and selection state.
 */
export interface SessionAttributeDescriptor {
  /** Unique key: `"mode"`, `"model"` or `config:${configId}`. */
  key: string;
  kind: SessionAttributeKind;
  /** Original config id (only set when `kind === "config"`). */
  configId?: string;
  /** Level-1 menu title, e.g. "Mode", "Model", "Thought Level". */
  label: string;
  /** Leading Codicon class, e.g. `"codicon-sparkle"`. */
  iconClass?: string;
  /** Display text of the current selection, e.g. "Full Access". */
  currentLabel: string;
  /** Id / value of the current selection. */
  currentValue: string;
  /** Options, including group headers, dividers and star state. */
  options: DropdownOption[];
}

// ---------------------------------------------------------------------------
// Webview DOM element handles
// ---------------------------------------------------------------------------

/** DOM handles owned by the message list component. */
export interface MessageListElements {
  containerEl: HTMLElement;
  messagesEl: HTMLElement;
  typingIndicatorEl: HTMLElement;
  welcomeView: HTMLElement;
}

/** DOM handles owned by the session toolbar nested inside the input panel. */
export interface SessionToolbarElements {
  modeDropdown: HTMLElement;
  modelDropdown: HTMLElement;
  configOptionsContainer: HTMLElement;
  contextUsageRing: HTMLDivElement;
  /**
   * Layout handles. Optional because older test fixtures build a minimal
   * toolbar without the single-line strip; the component falls back to an
   * independent `getElementById` lookup per field.
   */
  optionsBar?: HTMLElement | null;
  leftOptions?: HTMLElement | null;
  rightOptions?: HTMLElement | null;
  attachImageBtn?: HTMLElement | null;
  sessionSettingsDropdown?: HTMLElement | null;
}

/** DOM handles owned by the input panel component. */
export interface InputPanelElements {
  inputEl: HTMLElement;
  commandAutocomplete: HTMLElement;
  historyPopup: HTMLElement;
  attachImageBtn: HTMLButtonElement;
  imagePreviewPopover: HTMLElement;
  sendBtn: HTMLButtonElement;
  stopBtn: HTMLButtonElement;
  toolbar: SessionToolbarElements;
}

/** DOM handles for secondary panels rendered around the main chat flow. */
export interface AuxiliaryPanelElements {
  planContainer: HTMLElement;
  diffSummaryContainer: HTMLElement;
}

/**
 * Top-level webview component handles.
 *
 * The nested component fields are the preferred ownership boundaries.  The
 * flat fields are compatibility aliases while controller responsibilities are
 * migrated out of `main.ts`; new code should prefer the nested fields.
 */
export interface WebviewElements {
  messageList: MessageListElements;
  inputPanel: InputPanelElements;
  sessionToolbar: SessionToolbarElements;
  auxiliaryPanels: AuxiliaryPanelElements;

  messagesContainerEl: HTMLElement;
  messagesEl: HTMLElement;
  inputEl: HTMLElement;
  attachImageBtn: HTMLButtonElement;
  imagePreviewPopover: HTMLElement;
  sendBtn: HTMLButtonElement;
  stopBtn: HTMLButtonElement;
  modeDropdown: HTMLElement;
  modelDropdown: HTMLElement;
  configOptionsContainer: HTMLElement;
  contextUsageRing: HTMLDivElement;
  welcomeView: HTMLElement;
  commandAutocomplete: HTMLElement;
  planContainer: HTMLElement;
  typingIndicatorEl: HTMLElement;
  diffSummaryContainer: HTMLElement;
}

// ---------------------------------------------------------------------------
// Scroll helpers
// ---------------------------------------------------------------------------

/** Direction of the user's most recent scroll gesture. */
export type UserScrollDirection = "none" | "up" | "down" | "unknown";
