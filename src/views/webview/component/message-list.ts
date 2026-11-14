import { sessionIdOf } from "../message-utils";
import type {
  AvailableCommand,
  CompactionChunkMessage,
  CompactionUpdateMessage,
  ElicitationCompleteMessage,
  ElicitationRequestMessage,
  ExtensionMessage,
  Mention,
  MessageListElements,
  NoticeMessage,
  StreamChunkMessage,
  ThoughtChunkMessage,
  Tool,
  ToolCallCompleteMessage,
  ToolCallStartMessage,
  ToolKind,
  UserMessageMessage,
} from "../types";
import type { WebviewContext } from "../context";
import type { MessageHandler } from "../message-router";
import { ChipRendererComponent } from "./chip-renderer";
import { BlockManager } from "../block/block-manager";
import { TextBlock } from "../block/text-block";
import { ToolBlock } from "../block/tool-block";
import { ElicitationBlock } from "../block/elicitation-block";
import { CompactionBlock } from "../block/compaction-block";
import { NoticeBlock } from "../block/notice-block";
import { renderUserMarkdown } from "../user-markdown";

/**
 * The wire `kind` string from the host is unconstrained (SDK type), while
 * `ToolKind` only names the kinds the webview treats specially. This is a
 * type seam: unknown kinds pass through unchanged and fall back to the
 * tool-block's default rendering.
 */
function toToolKind(kind: string | undefined): ToolKind | undefined {
  return kind as ToolKind | undefined;
}
import { BlockActionsComponent } from "./block-actions";
import { ScrollFadeController } from "../widget/scroll-fade";
import { getRequiredElement } from "../widget/dom";

const NESTED_SCROLL_SELECTOR =
  ".diff-content, .tool-output, .diff-summary-list, .detail-input, .thought-content";

/**
 * Maximum number of notice blocks kept per session. Notices are transient
 * hints, so the oldest is dropped once the cap is reached to keep a bursty
 * agent from flooding the transcript.
 */
const MAX_NOTICE_BLOCKS = 5;

type MessageType = "user" | "assistant" | "error";

/**
 * One streaming assistant message. Each distinct ACP `messageId` owns a
 * message element and an independent {@link BlockManager}, so interleaved
 * streams (e.g. concurrent subagents) never share blocks.
 */
export type MessageStream = {
  messageId: string;
  messageEl: HTMLElement;
  blockManager: BlockManager;
};

export interface MessageListSessionState {
  nodes: Node[];
  streams: Map<string, MessageStream>;
  currentStreamId: string | null;
  elicitationBlocks: Map<string, ElicitationBlock>;
  compactionBlocks: Map<string, CompactionBlock>;
  availableCommands: AvailableCommand[];
}

export interface SessionMessageState {
  sessionId: string;
  containerEl: HTMLElement;
  streams: Map<string, MessageStream>;
  currentStreamId: string | null;
  elicitationBlocks: Map<string, ElicitationBlock>;
  compactionBlocks: Map<string, CompactionBlock>;
  isLoading?: boolean;
  loadingPlaceholderEl?: HTMLElement | null;
  availableCommands: AvailableCommand[];
}

/**
 * Owns the chat transcript surface: message DOM, streaming block lifecycle,
 * list-level event delegation, keyboard navigation, and auto-scroll state.
 *
 * Implements {@link MessageHandler} to self-register for all streaming and
 * message-related extension messages across all sessions. Each session maintains
 * its own DOM container and {@link MessageStream} map so background session
 * streaming is never lost.
 */
export class MessageListComponent implements MessageHandler {
  readonly elements: MessageListElements;
  private blockActions: BlockActionsComponent;
  private chipRenderer: ChipRendererComponent;
  private sessionStates = new Map<string, SessionMessageState>();
  private activeSessionId: string | null = null;
  private focusedBlockEl: HTMLElement | null = null;

  private scrollFade: ScrollFadeController;

  private availableCommands: AvailableCommand[] = [];
  private hasAvailableAgents = false;

  /** Callback for "copy to input" action button. */
  onCopyToInput?: (text: string) => void;

  constructor(
    private ctx: WebviewContext,
    options?: {
      elements?: MessageListElements;
      chipRenderer: ChipRendererComponent;
    }
  ) {
    this.elements = options?.elements ?? {
      containerEl: getRequiredElement(ctx.doc, "messages-container"),
      messagesEl: getRequiredElement(ctx.doc, "messages"),
      typingIndicatorEl: getRequiredElement(ctx.doc, "typing-indicator"),
      welcomeView: getRequiredElement(ctx.doc, "welcome-view"),
    };
    this.hasAvailableAgents =
      this.elements.welcomeView.dataset?.hasAvailableAgents === "true";

    this.chipRenderer = options?.chipRenderer ?? new ChipRendererComponent(ctx);
    this.blockActions = new BlockActionsComponent(ctx);

    this.scrollFade = new ScrollFadeController(
      ctx.doc,
      this.elements.messagesEl,
      {
        fill: true,
        paintBump: true,
        nestedScrollSelector: NESTED_SCROLL_SELECTOR,
      }
    );

    // Register for all streaming, message, and session lifecycle messages.
    ctx.messageRouter.registerMany(
      [
        "userMessage",
        "streamStart",
        "streamChunk",
        "streamEnd",
        "thoughtChunk",
        "toolCallStart",
        "toolCallComplete",
        "notice",
        "compactionUpdate",
        "compactionChunk",
        "elicitationRequest",
        "elicitationComplete",
        "elicitationCleared",
        "allSessions",
        "sessionCreated",
        "sessionClosed",
        "agentAvailabilityChanged",
        "sessionIdChanged",
        "sessionLoaded",
        "sessionLoadFailed",
        "sessionClear",
        "sessionCopy",
      ],
      this
    );

    // Scroll to bottom when a user message is sent.
    ctx.eventBus.on("messageSent", () => {
      this.scrollToBottom(true);
    });

    // Follow active-session switches driven through the SessionStore, and
    // restore the session's cached commands for command-chip rendering.
    ctx.sessionStore.watchActive((sessionId) => {
      if (!sessionId) {
        this.activeSessionId = null;
        this.updateViewState();
        return;
      }
      this.setActiveSession(sessionId);
      this.setAvailableCommands(
        ctx.sessionStore.get(sessionId)?.commands ?? []
      );
    });
    // Live command updates for the active session (background sessions'
    // commands stay in the store and load on switch).
    ctx.sessionStore.watch("commands", (sessionId, commands) => {
      if (sessionId !== ctx.sessionStore.getActiveSessionId()) return;
      this.setAvailableCommands(commands);
    });
    // Generation state is store-owned: the typing indicator follows the
    // active session's committed isGenerating changes.
    ctx.sessionStore.watch("isGenerating", (sessionId, isGenerating) => {
      if (sessionId !== (this.activeSessionId || "default")) return;
      const state = this.getOrCreateSessionState(sessionId);
      if (isGenerating) {
        this.showTypingIndicator(state);
        this.scrollToBottom(true);
      } else {
        this.hideTypingIndicator();
      }
    });
  }

  // -------------------------------------------------------------------
  // Multi-session container management
  // -------------------------------------------------------------------

  private getOrCreateSessionState(sessionId?: string): SessionMessageState {
    const targetId = sessionId || this.activeSessionId || "default";
    let state = this.sessionStates.get(targetId);
    if (!state) {
      const containerEl = this.ctx.doc.createElement("div");
      containerEl.className = "session-messages-content";
      containerEl.setAttribute("data-session-id", targetId);
      const isVisible = targetId === (this.activeSessionId || "default");
      containerEl.style.display = isVisible ? "flex" : "none";
      containerEl.style.flexDirection = "column";
      containerEl.style.gap = "12px";
      containerEl.style.width = "100%";
      this.elements.messagesEl.appendChild(containerEl);

      state = {
        sessionId: targetId,
        containerEl,
        streams: new Map(),
        currentStreamId: null,
        elicitationBlocks: new Map(),
        compactionBlocks: new Map(),
        availableCommands: [...this.availableCommands],
      };
      this.sessionStates.set(targetId, state);
    }
    return state;
  }

  setActiveSession(sessionId: string): void {
    this.activeSessionId = sessionId;
    const activeState = this.getOrCreateSessionState(sessionId);

    for (const state of this.sessionStates.values()) {
      state.containerEl.style.display =
        state.sessionId === sessionId ? "flex" : "none";
    }

    // Generation state lives in the SessionStore.
    if (this.ctx.sessionStore.get(sessionId)?.isGenerating) {
      this.showTypingIndicator(activeState);
    } else {
      this.hideTypingIndicator();
    }

    this.updateViewState();
    // Re-pin the newly active session to the bottom and re-enable auto-scroll,
    // regardless of how the previous session was scrolled.
    this.scrollToBottom(true);
  }

  removeSession(sessionId: string): void {
    const state = this.sessionStates.get(sessionId);
    if (state) {
      state.containerEl.remove();
      this.sessionStates.delete(sessionId);
    }
    this.updateViewState();
  }

  showLoading(sessionId: string, title = "Starting agent..."): void {
    const session = this.getOrCreateSessionState(sessionId);
    session.isLoading = true;
    if (!session.loadingPlaceholderEl) {
      const doc = this.ctx.doc;
      const placeholder = doc.createElement("div");
      placeholder.className = "session-loading-placeholder";
      placeholder.setAttribute("role", "status");
      placeholder.setAttribute("aria-live", "polite");

      const spinner = doc.createElement("div");
      spinner.className = "session-loading-spinner";
      placeholder.appendChild(spinner);

      const text = doc.createElement("div");
      text.className = "session-loading-text";
      text.textContent = title;
      placeholder.appendChild(text);

      session.loadingPlaceholderEl = placeholder;
      session.containerEl.appendChild(placeholder);
    } else {
      const text = session.loadingPlaceholderEl.querySelector<HTMLElement>(
        ".session-loading-text"
      );
      if (text) text.textContent = title;
    }
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.updateViewState();
    }
  }

  hideLoading(sessionId: string): void {
    const session = this.sessionStates.get(sessionId);
    if (!session) return;
    session.isLoading = false;
    if (session.loadingPlaceholderEl) {
      session.loadingPlaceholderEl.remove();
      session.loadingPlaceholderEl = null;
    }
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.updateViewState();
    }
  }

  /**
   * Unified clear for fork: wipe transcript but optionally keep the loading
   * placeholder. The host sends `sessionClear` with `isLoading:true` when the
   * fork tab must stay in "Forking session..." until the optional `loadSession`
   * replay finishes. A preceding partial fork replay may have already hidden
   * the placeholder via `hideLoading`, so we must be able to re-create it.
   */
  clearSessionMessages(
    sessionId: string,
    keepLoading?: boolean,
    loadingTitle?: string
  ): void {
    const state = this.sessionStates.get(sessionId);
    if (!state) return;
    const placeholder = state.loadingPlaceholderEl;
    const wasLoading = state.isLoading;
    const shouldKeep = keepLoading ?? wasLoading;
    state.containerEl.innerHTML = "";
    if (shouldKeep) {
      // Re-use the existing placeholder if we have one, otherwise create a
      // fresh one via `showLoading`. This covers the case where a partial
      // fork replay hid the placeholder before the unified clear.
      if (placeholder) {
        state.loadingPlaceholderEl = placeholder;
        state.containerEl.appendChild(placeholder);
        if (loadingTitle) {
          const text = placeholder.querySelector<HTMLElement>(
            ".session-loading-text"
          );
          if (text) text.textContent = loadingTitle;
        }
        state.isLoading = true;
      } else {
        // No placeholder to preserve — create one. Use the title supplied by
        // the host (fork) or the default.
        state.isLoading = true;
        const title = loadingTitle || "Forking session...";
        // `showLoading` will set isLoading and append a new placeholder; we
        // have already cleared the container, so just delegate.
        // Avoid double-clear: temporarily clear the reference so showLoading
        // creates a new element.
        state.loadingPlaceholderEl = null;
        this.showLoading(sessionId, title);
        // `showLoading` already appended; `state` now has the new placeholder.
      }
    } else {
      state.loadingPlaceholderEl = null;
      state.isLoading = false;
    }
    this.resetStreams(state);
    state.elicitationBlocks.clear();
    state.compactionBlocks.clear();
    if (sessionId === (this.activeSessionId || "default")) {
      this.hideTypingIndicator();
      this.updateViewState();
    }
  }

  // -------------------------------------------------------------------
  // MessageHandler
  // -------------------------------------------------------------------

  /**
   * Handle extension → webview messages for the transcript surface.
   *
   * `sessionIdChanged` is the pivot for `createNewSession` / `forkSession`.
   * Fork uses a two-phase flow:
   *  1) `forkSession` RPC creates `newSessionId` but agents may partially
   *     replay chunks during the RPC itself.
   *  2) Host wipes the new tab with `sessionClear`, then posts `sessionCopy`
   *     telling the webview to clone the original session's transcript DOM
   *     into the new tab — no agent-side history replay (`session/load`) is
   *     involved.
   *
   * This branch therefore distinguishes:
   *  - `shouldKeepLoading === true` (fork): migrate the DOM container,
   *    preserve `loadingPlaceholderEl` and `isLoading`, and only refresh the
   *    title text. `hideLoading` is deliberately NOT called — the placeholder
   *    is dismissed by the following `sessionLoaded`.
   *  - `shouldKeepLoading === false` (normal new-session):
   *    migrate then `hideLoading` which removes the placeholder, clears
   *    `isLoading`, and updates the welcome view. This restores the previous
   *    behaviour for non-fork flows.
   *
   * Ordering matters: the DOM migration must happen before `activeSessionId`
   * is updated, but `hideLoading` / `updateViewState` must run after the
   * active id has switched so they target the new session. `state` may be
   * absent if the webview was reloaded — in that case we only update the
   * active id and let `hideLoading` no-op.
   */
  handleMessage(msg: ExtensionMessage): boolean | void {
    if (msg.type === "sessionIdChanged") {
      if (msg.oldSessionId && msg.newSessionId) {
        const state = this.sessionStates.get(msg.oldSessionId);
        // `isLoading:true` signals that the host will keep the Forking
        // placeholder until the optional `loadSession` replay finishes.
        // See `ChatViewProvider.forkSession` → unified clear → conditional load.
        const shouldKeepLoading = msg.session?.isLoading === true;
        if (state) {
          // Migrate the existing DOM container (which already holds the
          // "Forking session..." placeholder created for the pending tab) to
          // the real id. Preserve tab order by re-inserting under the new key
          // and drop any stale container that might collide on the new id.
          state.sessionId = msg.newSessionId;
          state.containerEl.setAttribute("data-session-id", msg.newSessionId);
          this.sessionStates.delete(msg.oldSessionId);
          const existing = this.sessionStates.get(msg.newSessionId);
          if (existing && existing !== state) {
            existing.containerEl.remove();
          }
          this.sessionStates.set(msg.newSessionId, state);
          // The store's watchActive (which runs ahead of this router
          // callback) already switched the active pointer and toggled
          // visibility: every state still keyed oldSessionId was hidden and
          // a fresh empty container was created for newSessionId — the one
          // removed above. Re-derive the surviving container's visibility
          // from the new key, or it stays display:none and every message
          // appended afterwards is invisible until the next session switch.
          state.containerEl.style.display =
            msg.newSessionId === (this.activeSessionId || "default")
              ? "flex"
              : "none";
          if (shouldKeepLoading) {
            // Keep the placeholder — `clearSessionMessages` and later
            // `sessionLoaded` are responsible for dismissing it.
            state.isLoading = true;
            if (msg.session?.loadingTitle && state.loadingPlaceholderEl) {
              const text =
                state.loadingPlaceholderEl.querySelector<HTMLElement>(
                  ".session-loading-text"
                );
              if (text) text.textContent = msg.session.loadingTitle;
            }
          }
        }
        if (this.activeSessionId === msg.oldSessionId) {
          this.activeSessionId = msg.newSessionId;
        }
        if (shouldKeepLoading) {
          // Placeholder stays; just ensure view state reflects the migrated
          // container (welcome remains hidden while loading).
          if (
            state &&
            state.sessionId === (this.activeSessionId || "default")
          ) {
            this.updateViewState();
          }
        } else {
          // Normal completion — placeholder is no longer needed.
          this.hideLoading(msg.newSessionId);
        }
      }
      return;
    }

    if (msg.type === "allSessions") {
      if (typeof msg.hasAvailableAgents === "boolean") {
        this.hasAvailableAgents = msg.hasAvailableAgents;
      }
      this.updateViewState();
      return;
    }

    if (msg.type === "agentAvailabilityChanged") {
      this.hasAvailableAgents = msg.hasAvailableAgents;
      this.updateViewState();
      return;
    }

    if (msg.type === "sessionClosed") {
      this.updateViewState();
      return;
    }

    if (msg.type === "sessionCreated") {
      if (typeof msg.hasAvailableAgents === "boolean") {
        this.hasAvailableAgents = msg.hasAvailableAgents;
      }
      if (msg.session?.isLoading) {
        this.showLoading(
          msg.session.sessionId,
          msg.session.loadingTitle || "Starting agent..."
        );
      } else {
        this.updateViewState();
      }
      return;
    }

    if (msg.type === "sessionClear") {
      const target = msg.sessionId || this.activeSessionId || "default";
      this.clearSessionMessages(
        target,
        msg.isLoading ?? undefined,
        msg.loadingTitle
      );
      return;
    }

    if (msg.type === "sessionCopy") {
      if (msg.sourceSessionId && msg.targetSessionId) {
        const target = this.getOrCreateSessionState(msg.targetSessionId);
        const source = this.sessionStates.get(msg.sourceSessionId);
        // The host already sent `sessionClear`; clear again defensively, then
        // clone the source transcript. A static clone is sufficient: fork is
        // only allowed on idle sessions (host-side busy check), so every
        // source stream is complete and no stream object needs to survive —
        // future chunks in the forked session create fresh streams appended
        // to the target container. New ACP sessions use fresh message ids,
        // so a cloned block is never resumed by a later stream.
        target.containerEl.innerHTML = "";
        if (source) {
          for (const node of Array.from(source.containerEl.childNodes)) {
            if (node === source.loadingPlaceholderEl) continue;
            // Notices are live hints, not transcript content — a forked
            // session must not inherit them.
            if ((node as HTMLElement).classList?.contains("block-notice")) {
              continue;
            }
            target.containerEl.appendChild(node.cloneNode(true));
          }
          target.availableCommands = [...source.availableCommands];
        }
      }
      return;
    }

    const sessionId = sessionIdOf(msg) || this.activeSessionId || "default";
    const session = this.getOrCreateSessionState(sessionId);

    switch (msg.type) {
      case "sessionLoaded":
        this.hideLoading(msg.sessionId || this.activeSessionId || "default");
        return;
      case "sessionLoadFailed": {
        const failId = msg.sessionId || this.activeSessionId || "default";
        this.hideLoading(failId);
        if (msg.error) {
          const failSession = this.getOrCreateSessionState(failId);
          this.addMessageToSession(failSession, msg.error, "error");
        }
        return;
      }
      case "userMessage":
        return this.handleUserMessage(session, msg);
      case "streamStart":
        return this.handleStreamStart(session);
      case "streamChunk":
        return this.handleStreamChunk(session, msg);
      case "streamEnd":
        return this.handleStreamEnd(session);
      case "thoughtChunk":
        return this.handleThoughtChunk(session, msg);
      case "toolCallStart":
        return this.handleToolCallStart(session, msg);
      case "toolCallComplete":
        return this.handleToolCallComplete(session, msg);
      case "notice":
        return this.handleNotice(session, msg);
      case "compactionUpdate":
        return this.handleCompactionUpdate(session, msg);
      case "compactionChunk":
        return this.handleCompactionChunk(session, msg);
      case "elicitationRequest":
        return this.handleElicitationRequest(session, msg);
      case "elicitationComplete":
        return this.handleElicitationComplete(session, msg);
      case "elicitationCleared":
        return this.handleElicitationCleared(session);
    }
  }

  // -------------------------------------------------------------------
  // Message handlers
  // -------------------------------------------------------------------

  private handleUserMessage(
    session: SessionMessageState,
    msg: UserMessageMessage
  ): void {
    // Always reset assistant state before a new turn
    this.resetStreams(session);
    if (session.isLoading) {
      this.hideLoading(session.sessionId);
    }

    if (msg.text || (msg.images && msg.images.length > 0)) {
      this.addMessageToSession(session, msg.text || "", "user", msg.mentions);
    }
  }

  private handleStreamStart(session: SessionMessageState): void {
    this.resetStreams(session);
    if (session.isLoading) {
      this.hideLoading(session.sessionId);
    }
  }

  private handleStreamChunk(
    session: SessionMessageState,
    msg: StreamChunkMessage
  ): void {
    if (!msg.text) return;
    if (session.isLoading) {
      this.hideLoading(session.sessionId);
    }
    const stream = this.ensureStream(session, msg.messageId ?? null);
    const block = stream.blockManager.ensureBlock(
      "text",
      stream.messageEl,
      this.elements.typingIndicatorEl
    ) as TextBlock;
    block.appendContent(msg.text);
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.scrollToBottom();
    }
  }

  private handleStreamEnd(session: SessionMessageState): void {
    this.finalizeAllStreams(session);
    session.currentStreamId = null;
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.scrollToBottom();
    }
  }

  private handleThoughtChunk(
    session: SessionMessageState,
    msg: ThoughtChunkMessage
  ): void {
    if (!msg.text) return;
    if (session.isLoading) {
      this.hideLoading(session.sessionId);
    }
    const stream = this.ensureStream(session, msg.messageId ?? null);
    const block = stream.blockManager.ensureBlock(
      "thought",
      stream.messageEl,
      this.elements.typingIndicatorEl
    );
    block.appendContent(msg.text);
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.scrollToBottom();
    }
  }

  private handleToolCallStart(
    session: SessionMessageState,
    msg: ToolCallStartMessage
  ): void {
    if (!msg.toolCallId || !msg.name) return;
    if (session.isLoading) {
      this.hideLoading(session.sessionId);
    }
    const stream =
      this.getToolBlockStream(session, msg.toolCallId) ??
      this.ensureStream(session, session.currentStreamId);
    this.applyToolCallStart(
      stream.blockManager.ensureToolBlock(
        msg.toolCallId,
        stream.messageEl,
        this.elements.typingIndicatorEl
      ),
      msg
    );
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.scrollToBottom();
    }
  }

  private applyToolCallStart(
    block: ToolBlock,
    msg: ToolCallStartMessage
  ): void {
    if (!msg.toolCallId || !msg.name) return;
    if (msg.kind) block.kind = toToolKind(msg.kind);
    if (msg.name) block.title = msg.name;

    block.updateSummary({
      toolCallId: msg.toolCallId,
      title: msg.name || block.title || "Tool",
      kind: toToolKind(msg.kind),
      status: "in_progress",
      rawInput: msg.rawInput,
    });
  }

  private handleToolCallComplete(
    session: SessionMessageState,
    msg: ToolCallCompleteMessage
  ): void {
    if (!msg.toolCallId) return;
    const stream =
      this.getToolBlockStream(session, msg.toolCallId) ??
      this.ensureStream(session, session.currentStreamId);
    const block = stream.blockManager.ensureToolBlock(
      msg.toolCallId,
      stream.messageEl,
      this.elements.typingIndicatorEl
    );
    if (block) {
      if (msg.kind) block.kind = toToolKind(msg.kind);
      if (msg.title) block.title = msg.title;
      if (msg.status) block.status = msg.status;

      const finalTitle = msg.title || block.title || block.toolId || "Tool";

      block.removeSpinner();

      block.updateSummary({
        toolCallId: msg.toolCallId,
        title: finalTitle,
        kind: toToolKind(msg.kind) || block.kind,
        status: msg.status || "completed",
        locations: msg.locations,
        rawInput: msg.rawInput,
        duration: msg.duration,
      });

      if (msg.status === "failed") {
        block.markFailed();
      }

      block.updateDetails({
        toolCallId: msg.toolCallId,
        title: finalTitle,
        kind: toToolKind(msg.kind) || block.kind,
        status: msg.status || "completed",
        locations: msg.locations,
        rawInput: msg.rawInput,
        rawOutput: msg.rawOutput,
        content: msg.content,
        duration: msg.duration,
        terminalOutput: msg.terminalOutput,
      });

      stream.blockManager.finalizeBlock(block);
      if (session.sessionId === (this.activeSessionId || "default")) {
        this.scrollToBottom();
      }
    }
  }

  // -------------------------------------------------------------------
  // Notice blocks
  // -------------------------------------------------------------------

  /**
   * Append a transient notice block to the session transcript.
   *
   * Notices are live, non-history hints: they are not stored in the session
   * state, are never replayed by `session/load`, and vanish with the
   * container on `sessionClear`. Once a session holds {@link MAX_NOTICE_BLOCKS}
   * blocks, the oldest is removed so a chatty agent cannot flood the view.
   */
  private handleNotice(session: SessionMessageState, msg: NoticeMessage): void {
    const existing = session.containerEl.querySelectorAll(".block-notice");
    if (existing.length >= MAX_NOTICE_BLOCKS) {
      existing[0].remove();
    }

    const block = new NoticeBlock(this.ctx, () => {
      // Dismissing the only content must bring the welcome view back, so the
      // container visibility has to be recomputed here too.
      if (session.sessionId === (this.activeSessionId || "default")) {
        this.updateViewState();
      }
    });
    session.containerEl.appendChild(block.element);
    const isActive = session.sessionId === (this.activeSessionId || "default");
    if (isActive) {
      // A notice can be the very first content of a session. Reveal the
      // container before filling the live region, otherwise the text is
      // written into a `display:none` subtree and may not be announced.
      this.updateViewState();
    }
    block.setContent({
      severity: msg.severity,
      title: msg.title,
      description: msg.description,
    });
    if (isActive) {
      // Never force: a hint must not yank the user out of scrollback or
      // re-enable auto-scroll while they are reading history.
      this.scrollToBottom();
    }
  }

  // -------------------------------------------------------------------
  // Compaction blocks
  // -------------------------------------------------------------------

  /**
   * Create or patch the compaction block for an ACP `compaction_update`.
   * Each compaction id gets its own block at the timeline position where
   * the first update arrived; later updates patch it in place.
   */
  private handleCompactionUpdate(
    session: SessionMessageState,
    msg: CompactionUpdateMessage
  ): void {
    let block = session.compactionBlocks.get(msg.compactionId);
    if (!block) {
      block = new CompactionBlock(this.ctx, msg.compactionId);
      session.compactionBlocks.set(msg.compactionId, block);
      session.containerEl.appendChild(block.element);
      if (session.sessionId === (this.activeSessionId || "default")) {
        this.scrollToBottom(true);
      }
    }
    block.setSummary(msg.summary);
    block.setStatus(msg.status, msg.error);
  }

  /**
   * Append one streamed summary chunk to the compaction block it belongs
   * to. Chunks only arrive between the in_progress and terminal updates of
   * the same id; a missing block means a stale or out-of-order event.
   */
  private handleCompactionChunk(
    session: SessionMessageState,
    msg: CompactionChunkMessage
  ): void {
    const block = session.compactionBlocks.get(msg.compactionId);
    if (!block) {
      console.warn(
        `[Chat] compaction chunk for unknown compaction ${msg.compactionId} dropped`
      );
      return;
    }
    block.appendContent(msg.text);
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.scrollToBottom();
    }
  }

  // -------------------------------------------------------------------
  // Elicitation blocks
  // -------------------------------------------------------------------

  /**
   * Render an inline elicitation block for an agent request. Each request
   * gets its own block keyed by request id, so concurrent requests never
   * replace each other.
   */
  private handleElicitationRequest(
    session: SessionMessageState,
    msg: ElicitationRequestMessage
  ): void {
    if (!msg.requestId) return;
    const block = new ElicitationBlock(this.ctx, {
      requestId: msg.requestId,
      message: msg.message,
      mode: msg.mode,
      schema: msg.schema,
      url: msg.url,
      elicitationId: msg.elicitationId,
    });
    session.elicitationBlocks.set(msg.requestId, block);
    session.containerEl.appendChild(block.element);
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.updateViewState();
      this.scrollToBottom(true);
    }
  }

  /**
   * Close the elicitation block whose elicitation id matches. Unknown ids
   * (already resolved) are ignored, so a stale notification can never close
   * a different request's block.
   */
  private handleElicitationComplete(
    session: SessionMessageState,
    msg: ElicitationCompleteMessage
  ): void {
    if (!msg.elicitationId) return;
    for (const [requestId, block] of session.elicitationBlocks) {
      if (block.elicitationId === msg.elicitationId) {
        block.remove();
        session.elicitationBlocks.delete(requestId);
        if (session.sessionId === (this.activeSessionId || "default")) {
          this.updateViewState();
        }
        return;
      }
    }
  }

  /** Remove every open elicitation block (stop / clear / session switch). */
  private handleElicitationCleared(session: SessionMessageState): void {
    for (const block of session.elicitationBlocks.values()) {
      block.remove();
    }
    session.elicitationBlocks.clear();
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.updateViewState();
    }
  }

  // -------------------------------------------------------------------
  // Assistant message management
  // -------------------------------------------------------------------

  /**
   * Ensure the current assistant message element exists. Creates a new
   * empty assistant message if needed.
   * Public so the controller can create assistant messages for block
   * operations like showThinking.
   */
  ensureAssistantMessage(sessionId?: string): HTMLElement {
    const session = this.getOrCreateSessionState(sessionId);
    const stream = this.ensureStream(session, session.currentStreamId);
    if (
      session.sessionId === (this.activeSessionId || "default") &&
      this.elements.typingIndicatorEl.classList.contains("visible")
    ) {
      stream.messageEl.appendChild(this.elements.typingIndicatorEl);
    }
    return stream.messageEl;
  }

  // -------------------------------------------------------------------
  // Public API (used by controller and other components)
  // -------------------------------------------------------------------

  /** Set the available commands for mention/command rendering. */
  setAvailableCommands(commands: AvailableCommand[]): void {
    this.availableCommands = commands;
    for (const session of this.sessionStates.values()) {
      session.availableCommands = [...commands];
    }
  }

  /**
   * Return the block manager for the current stream. If no stream is active
   * yet, one is created (which appends an empty assistant message element).
   */
  getBlockManager(sessionId?: string): BlockManager {
    const session = this.getOrCreateSessionState(sessionId);
    return this.ensureStream(session, session.currentStreamId).blockManager;
  }

  /** Locate the stream owning a tool call id (active stream first). */
  private getToolBlockStream(
    session: SessionMessageState,
    toolCallId: string
  ): MessageStream | undefined {
    if (session.currentStreamId !== null) {
      const current = session.streams.get(session.currentStreamId);
      if (current?.blockManager.getToolBlock(toolCallId)) {
        return current;
      }
    }
    for (const stream of session.streams.values()) {
      if (stream.blockManager.getToolBlock(toolCallId)) {
        return stream;
      }
    }
    return undefined;
  }

  /**
   * Resolve the block manager owning a tool call id, scanning the active
   * stream first, then all streams. Used by the permission dialog so
   * embedded permissions find tool blocks across concurrent streams.
   */
  getToolBlockManager(
    toolCallId: string,
    sessionId?: string
  ): BlockManager | undefined {
    if (sessionId) {
      const session = this.sessionStates.get(sessionId);
      if (session) {
        return this.getToolBlockStream(session, toolCallId)?.blockManager;
      }
    }
    const active = this.getOrCreateSessionState();
    const activeStream = this.getToolBlockStream(active, toolCallId);
    if (activeStream) return activeStream.blockManager;

    for (const session of this.sessionStates.values()) {
      const stream = this.getToolBlockStream(session, toolCallId);
      if (stream) return stream.blockManager;
    }
    return undefined;
  }

  /** Aggregate tool snapshots across all active streams. */
  getToolsSnapshot(sessionId?: string): Record<string, Tool> {
    const tools: Record<string, Tool> = {};
    if (sessionId) {
      const session = this.sessionStates.get(sessionId);
      if (session) {
        for (const stream of session.streams.values()) {
          Object.assign(tools, stream.blockManager.getToolsSnapshot());
        }
      }
      return tools;
    }
    const active = this.getOrCreateSessionState();
    for (const stream of active.streams.values()) {
      Object.assign(tools, stream.blockManager.getToolsSnapshot());
    }
    return tools;
  }

  // -------------------------------------------------------------------
  // Stream lifecycle
  // -------------------------------------------------------------------

  /**
   * Get or create the stream for an ACP `messageId`. A new messageId starts
   * a new assistant message and finalizes the previous stream, so interleaved
   * streams never share blocks. An empty or absent messageId continues the
   * current stream (backward-compatible fallback).
   */
  private ensureStream(
    session: SessionMessageState,
    messageId: string | null
  ): MessageStream {
    if (messageId !== null && messageId !== "") {
      const existing = session.streams.get(messageId);
      if (existing) {
        session.currentStreamId = messageId;
        return existing;
      }
      if (session.currentStreamId !== null) {
        this.finalizeStream(session, session.currentStreamId);
      }
      return this.createStream(session, messageId);
    }

    if (session.currentStreamId !== null) {
      const current = session.streams.get(session.currentStreamId);
      if (current) return current;
    }
    return this.createStream(session, "");
  }

  private createStream(
    session: SessionMessageState,
    messageId: string
  ): MessageStream {
    const messageEl = this.addMessageToSession(session, "", "assistant");
    if (
      session.sessionId === (this.activeSessionId || "default") &&
      this.elements.typingIndicatorEl.classList.contains("visible")
    ) {
      messageEl.appendChild(this.elements.typingIndicatorEl);
    }
    const stream: MessageStream = {
      messageId,
      messageEl,
      blockManager: new BlockManager(this.ctx),
    };
    session.streams.set(messageId, stream);
    session.currentStreamId = messageId;
    return stream;
  }

  /**
   * Finalize a stream: collapse its blocks. The stream stays tracked (and
   * DOM) until the next turn resets, so resumed chunks and getTools()
   * lookups keep working.
   */
  private finalizeStream(session: SessionMessageState, streamId: string): void {
    const stream = session.streams.get(streamId);
    if (!stream) return;
    stream.blockManager.finalizeAll();
  }

  /**
   * Turn-end finalize: clear stale tool spinners first (only here, so a
   * running tool in one stream is not marked completed merely because
   * another stream started), then finalize every stream.
   */
  private finalizeAllStreams(session: SessionMessageState): void {
    for (const id of Array.from(session.streams.keys())) {
      const stream = session.streams.get(id);
      if (!stream) continue;
      stream.blockManager.clearStaleRunningToolIndicators();
      this.finalizeStream(session, id);
    }
  }

  private resetStreams(session: SessionMessageState): void {
    this.dismissBlockFocus();
    session.streams.clear();
    session.currentStreamId = null;
  }

  /**
   * Appends a message to the specified session's container.
   */
  addMessageToSession(
    session: SessionMessageState,
    text = "",
    type: MessageType = "user",
    mentions?: Mention[]
  ): HTMLElement {
    if (session.isLoading) {
      this.hideLoading(session.sessionId);
    }
    const { doc } = this.ctx;
    const messageEl = doc.createElement("div");
    messageEl.className = "message " + type;
    messageEl.setAttribute("role", "article");
    messageEl.setAttribute("tabindex", "0");

    const label =
      type === "user"
        ? "Your message"
        : type === "assistant"
          ? "Agent response"
          : "Error message";
    messageEl.setAttribute("aria-label", label);

    if (text) {
      messageEl.appendChild(
        this.renderMessageText(text, type, mentions, session.availableCommands)
      );
    }

    session.containerEl.appendChild(messageEl);
    if (session.sessionId === (this.activeSessionId || "default")) {
      this.scrollToBottom(type === "user");
      if (text) {
        this.announceToScreenReader(label + ": " + text.substring(0, 100));
      }
      this.updateViewState();
    }
    return messageEl;
  }

  /**
   * Appends a message to the active session's container.
   */
  addMessage(
    text = "",
    type: MessageType = "user",
    mentions?: Mention[]
  ): HTMLElement {
    return this.addMessageToSession(
      this.getOrCreateSessionState(),
      text,
      type,
      mentions
    );
  }

  /**
   * Appends a message to a specific session's container, falling back to the
   * active session when no sessionId is given. Used for messages that target
   * a background session (e.g. a failed session creation while another tab
   * is visible).
   */
  addMessageForSession(
    sessionId: string | undefined,
    text: string,
    type: MessageType
  ): HTMLElement {
    return this.addMessageToSession(
      this.getOrCreateSessionState(sessionId),
      text,
      type
    );
  }

  updateViewState(): void {
    const active = this.sessionStates.get(this.activeSessionId || "default");
    const hasLoading = Boolean(active?.isLoading);
    const hasMessages = Boolean(
      active &&
      Array.from(active.containerEl.children).some(
        (el) =>
          !(el as HTMLElement).classList.contains("session-loading-placeholder")
      )
    );
    const showContainer = hasLoading || hasMessages;
    this.elements.welcomeView.style.display = !showContainer ? "flex" : "none";
    this.elements.containerEl.style.display = showContainer ? "flex" : "none";

    const welcomeActions = this.elements.welcomeView.querySelector(
      ".welcome-actions"
    ) as HTMLElement | null;
    if (welcomeActions) {
      const hasOpenSession =
        this.ctx.sessionStore.getAll().length > 0 &&
        Boolean(this.ctx.sessionStore.getActiveSessionId());
      welcomeActions.style.display =
        this.hasAvailableAgents && hasOpenSession ? "none" : "";
    }
  }

  clear(sessionId?: string): void {
    if (!sessionId) {
      this.elements.messagesEl.innerHTML = "";
      for (const state of this.sessionStates.values()) {
        this.resetStreams(state);
        state.elicitationBlocks.clear();
        state.compactionBlocks.clear();
        state.isLoading = false;
        if (state.loadingPlaceholderEl) {
          state.loadingPlaceholderEl.remove();
          state.loadingPlaceholderEl = null;
        }
      }
      this.sessionStates.clear();
      this.hideTypingIndicator();
      this.updateViewState();
      return;
    }
    const state = this.sessionStates.get(sessionId);
    if (state) {
      state.containerEl.innerHTML = "";
      this.resetStreams(state);
      state.elicitationBlocks.clear();
      state.isLoading = false;
      if (state.loadingPlaceholderEl) {
        state.loadingPlaceholderEl.remove();
        state.loadingPlaceholderEl = null;
      }
    }
    if (sessionId === (this.activeSessionId || "default")) {
      this.hideTypingIndicator();
      this.updateViewState();
    }
  }

  showTypingIndicator(session?: SessionMessageState): void {
    const targetSession = session || this.getOrCreateSessionState();
    if (
      targetSession.sessionId !== (this.activeSessionId || "default") &&
      this.activeSessionId !== null
    ) {
      return;
    }
    this.elements.typingIndicatorEl.classList.add("visible");
    const stream =
      targetSession.currentStreamId !== null
        ? targetSession.streams.get(targetSession.currentStreamId)
        : undefined;
    if (stream) {
      stream.messageEl.appendChild(this.elements.typingIndicatorEl);
    } else {
      targetSession.containerEl.appendChild(this.elements.typingIndicatorEl);
    }
  }

  hideTypingIndicator(): void {
    this.elements.typingIndicatorEl.classList.remove("visible");
    this.elements.typingIndicatorEl.remove();
  }

  scrollToBottom(force = false): void {
    this.scrollFade.scrollToBottom(force);
  }

  disableAutoScroll(): void {
    this.scrollFade.disableAutoScroll();
  }

  scrollToTop(): void {
    this.scrollFade.scrollToTop();
  }

  scrollToPreviousUserMessage(messageEl: HTMLElement): void {
    const active = this.getOrCreateSessionState();
    const allMessages = Array.from(
      active.containerEl.querySelectorAll(".message")
    );
    const currentIdx = allMessages.indexOf(messageEl);
    if (currentIdx <= 0) return;

    for (let index = currentIdx - 1; index >= 0; index--) {
      if (allMessages[index].classList.contains("user")) {
        this.scrollFade.scrollToElement(allMessages[index] as HTMLElement);
        break;
      }
    }
  }

  // -------------------------------------------------------------------
  // Event delegation (called from controller / setupEventListeners)
  // -------------------------------------------------------------------

  setupCodeCopyHandler(): void {
    this.elements.messagesEl.addEventListener("click", async (event) => {
      const target = event.target as HTMLElement;
      const copyBtn = target.closest(".code-copy-btn") as HTMLButtonElement;
      if (!copyBtn) return;

      event.preventDefault();
      event.stopPropagation();

      const wrapper = copyBtn.closest(".code-block-wrapper");
      if (!wrapper) return;

      const pre = wrapper.querySelector("pre");
      if (!pre) return;

      const textToCopy = pre.textContent || "";

      try {
        await navigator.clipboard.writeText(textToCopy);

        const icon = copyBtn.querySelector(".codicon");
        if (icon) {
          icon.classList.remove("codicon-copy");
          icon.classList.add("codicon-check");
          copyBtn.classList.add("copied");
          copyBtn.setAttribute("acp-title", "Copied!");
        }

        setTimeout(() => {
          if (icon) {
            icon.classList.remove("codicon-check");
            icon.classList.add("codicon-copy");
            copyBtn.classList.remove("copied");
            const wrapper = copyBtn.closest(".code-block-wrapper");
            if (wrapper) {
              const pre = wrapper.querySelector("pre");
              if (pre && pre.classList.contains("detail-input")) {
                copyBtn.setAttribute("acp-title", "Copy input");
              } else if (pre && pre.classList.contains("tool-output")) {
                copyBtn.setAttribute("acp-title", "Copy output");
              } else {
                copyBtn.setAttribute("acp-title", "Copy code");
              }
            }
          }
        }, 1500);
      } catch (error) {
        console.error("Failed to copy:", error);
      }
    });
  }

  setupFileLinkHandler(): void {
    this.elements.messagesEl.addEventListener("click", (event) => {
      const target = (event.target as HTMLElement).closest(
        "a"
      ) as HTMLAnchorElement | null;
      if (!target) return;

      const href = target.getAttribute("href");
      if (!href) return;

      if (href.startsWith("#")) return;
      if (/^[a-zA-Z][a-zA-Z0-9.+-]*:/.test(href) && !href.startsWith("file:"))
        return;

      event.preventDefault();
      event.stopPropagation();
      this.ctx.vscode.postMessage({
        type: "openFile",
        href,
      });
    });
  }

  setupDiffHeaderClickHandler(): void {
    this.elements.messagesEl.addEventListener("click", (event) => {
      const target = (event.target as HTMLElement).closest(
        ".diff-header"
      ) as HTMLElement | null;
      if (!target) return;

      const path = target.getAttribute("data-file-path");
      if (!path) return;

      event.preventDefault();
      event.stopPropagation();
      this.ctx.vscode.postMessage({
        type: "openFile",
        path,
        checkExists: true,
      });
    });
  }

  /**
   * Reveals the floating action buttons for a text block. Mouse users
   * double-click the block; keyboard users Tab to a message and press
   * Enter/Space. Clicking anywhere outside the focused block dismisses it.
   */
  setupBlockFocusHandler(): void {
    const { messagesEl } = this.elements;

    messagesEl.addEventListener("dblclick", (event) => {
      const target = event.target as HTMLElement;
      if (target.closest("button, a, .block-actions")) return;
      const block = target.closest(".block-text") as HTMLElement | null;
      if (!block) return;
      event.preventDefault();
      event.stopPropagation();
      this.focusBlock(block);
    });

    // Keyboard path: Enter/Space on a focused message reveals the actions for
    // its first text block (the buttons themselves are tabbable).
    messagesEl.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const active = this.ctx.doc.activeElement as HTMLElement | null;
      if (!active || !active.classList.contains("message")) return;
      const block = active.querySelector(".block-text") as HTMLElement | null;
      if (!block) return;
      event.preventDefault();
      this.focusBlock(block);
    });

    // Clicking anywhere outside the focused block dismisses it. Listens on the
    // document so clicks on the input panel, container, etc. also close.
    this.ctx.doc.addEventListener("click", (event) => {
      if (!this.focusedBlockEl) return;
      const target = event.target as HTMLElement;
      if (this.focusedBlockEl.contains(target)) return;
      this.dismissBlockFocus();
    });
  }

  private focusBlock(blockEl: HTMLElement): void {
    if (this.focusedBlockEl === blockEl) return;
    this.dismissBlockFocus();
    this.focusedBlockEl = blockEl;
    blockEl.classList.add("focused");
    this.blockActions.render(blockEl, {
      onCopyToInput: (text) => this.onCopyToInput?.(text),
      scrollToTop: () => this.scrollToTop(),
      scrollToPreviousUserMessage: (el) => this.scrollToPreviousUserMessage(el),
    });
  }

  private dismissBlockFocus(): void {
    if (!this.focusedBlockEl) return;
    this.focusedBlockEl.classList.remove("focused");
    this.focusedBlockEl.querySelector(".block-actions")?.remove();
    this.focusedBlockEl = null;
  }

  /**
   * Keyboard navigation between messages. Scroll-intent marking is owned by
   * the {@link ScrollFadeController}, so this only moves focus.
   */
  setupMessageFocusNavigation(): void {
    const { messagesEl } = this.elements;

    messagesEl.addEventListener("keydown", (event) => {
      const messages = Array.from(messagesEl.querySelectorAll(".message"));
      const currentIndex = messages.indexOf(
        this.ctx.doc.activeElement as Element
      );

      if (event.key === "ArrowDown" && currentIndex < messages.length - 1) {
        event.preventDefault();
        (messages[currentIndex + 1] as HTMLElement).focus();
      } else if (event.key === "ArrowUp" && currentIndex > 0) {
        event.preventDefault();
        (messages[currentIndex - 1] as HTMLElement).focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        (messages[0] as HTMLElement)?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        (messages[messages.length - 1] as HTMLElement)?.focus();
      }
    });
  }

  /**
   * Wire action buttons inside the Welcome view (e.g. Install / Select Agent).
   */
  setupWelcomeActionHandler(): void {
    this.elements.welcomeView.addEventListener("click", (event) => {
      const btn = (event.target as HTMLElement).closest(
        "[data-welcome-action]"
      ) as HTMLElement | null;
      if (!btn) return;
      const action = btn.getAttribute("data-welcome-action");
      if (action === "installAgents") {
        this.ctx.vscode.postMessage({ type: "installAgents" });
      } else if (action === "selectAgent") {
        this.ctx.vscode.postMessage({ type: "selectAgent" });
      }
    });
  }

  // -------------------------------------------------------------------
  // Message text rendering
  // -------------------------------------------------------------------

  private renderMessageText(
    text: string,
    type: MessageType,
    mentions?: Mention[],
    commands: AvailableCommand[] = []
  ): HTMLElement {
    const textEl = this.ctx.doc.createElement("div");
    textEl.className = "message-content-text";

    if (type === "user") {
      textEl.classList.add("markdown-body");
      renderUserMarkdown(textEl, text, {
        mentions,
        commands,
        chipRenderer: this.chipRenderer,
      });
      return textEl;
    }

    this.renderPlainMessageText(textEl, text, mentions);
    return textEl;
  }

  /**
   * Plain-text rendering for error/system messages. User messages go through
   * the Markdown pipeline instead.
   */
  private renderPlainMessageText(
    textEl: HTMLElement,
    text: string,
    mentions?: Mention[]
  ): void {
    const { doc } = this.ctx;
    const placeholderRegex = /__MENTION_(\d+)__/g;

    let match: RegExpExecArray | null;
    let lastIndex = 0;

    while ((match = placeholderRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        textEl.appendChild(
          doc.createTextNode(text.substring(lastIndex, match.index))
        );
      }

      const mention = mentions?.[parseInt(match[1], 10)];
      if (mention) {
        textEl.appendChild(this.chipRenderer.renderMentionChip(mention, true));
      }

      lastIndex = placeholderRegex.lastIndex;
    }

    if (lastIndex < text.length) {
      textEl.appendChild(doc.createTextNode(text.substring(lastIndex)));
    }
  }

  // -------------------------------------------------------------------
  // Multi-session State Serialization
  // -------------------------------------------------------------------

  saveSessionState(sessionId?: string): MessageListSessionState {
    const session = this.getOrCreateSessionState(sessionId);
    return {
      nodes: Array.from(session.containerEl.childNodes),
      streams: new Map(session.streams),
      currentStreamId: session.currentStreamId,
      elicitationBlocks: new Map(session.elicitationBlocks),
      compactionBlocks: new Map(session.compactionBlocks),
      availableCommands: [...session.availableCommands],
    };
  }

  restoreSessionState(
    state?: MessageListSessionState,
    sessionId?: string
  ): void {
    const session = this.getOrCreateSessionState(sessionId);
    session.containerEl.innerHTML = "";
    this.resetStreams(session);
    session.elicitationBlocks.clear();
    session.compactionBlocks.clear();
    if (state) {
      for (const node of state.nodes) {
        session.containerEl.appendChild(node);
      }
      session.streams = new Map(state.streams);
      session.currentStreamId = state.currentStreamId;
      session.elicitationBlocks = new Map(state.elicitationBlocks);
      session.compactionBlocks = new Map(state.compactionBlocks);
      session.availableCommands = [...state.availableCommands];
    }
    if (session.sessionId === (this.activeSessionId || "default")) {
      // Generation state is store-owned; reflect it for the active session.
      if (this.ctx.sessionStore.get(session.sessionId)?.isGenerating) {
        this.showTypingIndicator(session);
      } else {
        this.hideTypingIndicator();
      }
      this.updateViewState();
      this.scrollToBottom();
    }
  }

  // -------------------------------------------------------------------
  // Screen-reader helpers
  // -------------------------------------------------------------------

  private announceToScreenReader(message: string): void {
    const { doc } = this.ctx;
    const announcement = doc.createElement("div");
    announcement.setAttribute("role", "status");
    announcement.setAttribute("aria-live", "polite");
    announcement.className = "sr-only";
    announcement.textContent = message;
    doc.body.appendChild(announcement);
    setTimeout(() => announcement.remove(), 1000);
  }
}
