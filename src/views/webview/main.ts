import { TooltipManager } from "./widget/tooltip";
import { PermissionDialog } from "./widget/permission-dialog";
import { isEditableElement, isClickOnSelection } from "./widget/dom";
import { AuxiliaryPanelsComponent } from "./component/auxiliary-panels";
import { InputPanelComponent } from "./component/input-panel";
import { MessageListComponent } from "./component/message-list";
import { SessionToolbarComponent } from "./component/session-toolbar";
import { ChipRendererComponent } from "./component/chip-renderer";
import { WebviewRootComponent } from "./component/webview-root";
import { TabBarComponent } from "./component/tab-bar";
import { SessionStore } from "./session-store";
import { MessageRouter, type MessageHandler } from "./message-router";
import { StatePersistenceService } from "./state-persistence";
import { EventBus } from "./event-bus";
import { AsyncSerialQueue } from "../../utils/async-queue";
import type { WebviewContext } from "./context";
import type { VsCodeApi, ExtensionMessage, WebviewEventMap } from "./types";

declare function acquireVsCodeApi(): VsCodeApi;

/**
 * Orchestration layer for the webview that wires components, multi-tab bar,
 * and per-session state caching together.
 */
export class WebviewController implements MessageHandler {
  private ctx: WebviewContext;
  private messageRouter: MessageRouter;
  private stateService: StatePersistenceService;
  private incomingNotifier = new AsyncSerialQueue();

  readonly messageList: MessageListComponent;
  readonly inputPanel: InputPanelComponent;
  readonly sessionToolbar: SessionToolbarComponent;
  readonly auxiliaryPanels: AuxiliaryPanelsComponent;
  readonly chipRenderer: ChipRendererComponent;
  readonly tabBar: TabBarComponent;
  readonly sessionStore: SessionStore;

  private permissionDialog: PermissionDialog;
  private isConnected = false;

  constructor(vscode: VsCodeApi, doc: Document, win: Window) {
    this.messageRouter = new MessageRouter();
    this.stateService = new StatePersistenceService(vscode);
    // The store must be constructed before every component: it self-registers
    // on the router so per-session data is committed before handlers render.
    this.sessionStore = new SessionStore(this.messageRouter);

    const eventBus = new EventBus<WebviewEventMap>();

    // Session-bound controls resolve the active tab's ids through ctx so all
    // components share one provider. `undefined` means no tab exists yet
    // (e.g. the last tab just closed and the host is auto-creating a
    // replacement) — consumers no-op instead of throwing into a DOM event
    // callback.
    const sessionContextProvider = ():
      | {
          sessionId: string;
          agentId: string;
        }
      | undefined => {
      const sessionId = this.sessionStore.getActiveSessionId();
      if (!sessionId) return undefined;
      return {
        sessionId,
        agentId: this.sessionStore.get(sessionId)?.agentId || "default",
      };
    };

    this.ctx = {
      vscode,
      doc,
      win,
      stateService: this.stateService,
      messageRouter: this.messageRouter,
      eventBus,
      sessionStore: this.sessionStore,
      getSessionContext: sessionContextProvider,
    };

    const root = new WebviewRootComponent(this.ctx);
    this.chipRenderer = root.chipRenderer;
    this.messageList = root.messageList;
    this.inputPanel = root.inputPanel;
    this.sessionToolbar = root.sessionToolbar;
    this.auxiliaryPanels = root.auxiliaryPanels;

    // Multi-tab bar
    this.tabBar = new TabBarComponent(this.ctx, {
      onTabSelect: (sessionId, agentId) => {
        this.switchActiveSession(sessionId);
        this.ctx.vscode.postMessage({
          type: "switchSession",
          sessionId,
          agentId,
        });
      },
    });

    // Insert tab bar at the top of the body
    doc.body.insertBefore(this.tabBar.containerEl, doc.body.firstChild);

    this.permissionDialog = new PermissionDialog(
      this.ctx,
      (toolCallId) => this.messageList.getToolBlockManager(toolCallId),
      () => this.messageList.scrollToBottom()
    );

    // Wire cross-component dependencies
    // Pull this agent's recorded prompt history on every active-session
    // switch so ArrowUp recall has data; responses are keyed by agentId
    // inside the input panel.
    this.sessionStore.watchActive((sessionId) => {
      const next = sessionId ? this.sessionStore.get(sessionId) : undefined;
      if (!next) return;
      this.ctx.vscode.postMessage({
        type: "getPromptHistory",
        agentId: next.agentId,
      });
    });

    this.messageList.onCopyToInput = (text) => {
      this.inputPanel.setTextAndFocus(text);
      this.stateService.flush();
      this.inputPanel.updateInputState();
    };

    this.restoreState();
    this.setupEventListeners();
    this.messageList.updateViewState();
    this.inputPanel.adjustHeight();
    this.inputPanel.updateInputState();
    vscode.postMessage({ type: "ready" });
    new TooltipManager(doc, win).setup();

    // Delegated message-list handlers
    this.messageList.setupCodeCopyHandler();
    this.messageList.setupFileLinkHandler();
    this.messageList.setupDiffHeaderClickHandler();
    this.messageList.setupBlockFocusHandler();
    this.messageList.setupMessageFocusNavigation();
  }

  // -------------------------------------------------------------------
  // Multi-session Management
  // -------------------------------------------------------------------

  switchActiveSession(sessionId: string): void {
    const prev = this.sessionStore.getActiveSessionId();
    if (sessionId === prev) return;

    // 1. Save the outgoing session's input state
    if (prev) {
      this.sessionStore.saveInputState(prev, this.inputPanel.saveInputState());
    }

    // 2. Activate the new session. Every subscriber (message list, input
    //    panel, toolbar, auxiliary panels, tab bar) restores its own view
    //    from the store via watchActive.
    this.sessionStore.setActiveSessionId(sessionId);
  }

  // -------------------------------------------------------------------
  // MessageHandler — unified synchronous dispatch
  // -------------------------------------------------------------------

  handleMessage(
    msg: ExtensionMessage
  ): boolean | void | Promise<boolean | void> {
    // 1. Handle top-level messages in this controller
    const topResult = this.handleTopLevelMessage(msg);

    // 2. SessionStore ingests per-session data via its own router
    //    registration (it runs first) and notifies its watchers.

    // 3. Dispatch to component handlers. Handlers that render
    //    active-session-only state derive it from SessionStore subscriptions
    //    (gated on the active session there), so every routed message can be
    //    delivered to every registered handler unfiltered.
    const handlers = this.messageRouter.getHandlers(msg.type);
    if (handlers.length === 0) return topResult;

    const results: (boolean | void | Promise<boolean | void>)[] = [topResult];
    for (const handler of handlers) {
      try {
        results.push(handler.handleMessage(msg));
      } catch (error) {
        console.error(
          `[WebviewController] Error in handler for "${msg.type}":`,
          error
        );
      }
    }

    const hasAsync = results.some(
      (r) =>
        r !== null &&
        r !== undefined &&
        typeof (r as Promise<unknown>).then === "function"
    );
    if (!hasAsync) return;

    return Promise.all(results.map((r) => Promise.resolve(r))).then(() => {});
  }

  private handleTopLevelMessage(
    msg: ExtensionMessage
  ): boolean | void | Promise<boolean | void> {
    switch (msg.type) {
      case "connectionState":
        if (msg.state) {
          this.isConnected = msg.state === "connected";
          this.messageList.updateViewState();
          this.stateService.update("isConnected", this.isConnected);
        }
        return;

      case "sessionIdChanged":
        // The SessionStore migrates the record (and the active pointer) when
        // this message is dispatched to it; the input panel and the rest of
        // the UI follow via watchActive. Preserve the outgoing draft first
        // so it stays attached to the old session.
        if (
          msg.oldSessionId &&
          this.sessionStore.getActiveSessionId() === msg.oldSessionId
        ) {
          this.sessionStore.saveInputState(
            msg.oldSessionId,
            this.inputPanel.saveInputState()
          );
        }
        return;

      case "sessionClosed":
        if (msg.sessionId) {
          const wasActive =
            this.sessionStore.getActiveSessionId() === msg.sessionId;
          // Removal notifies the tab bar and message list through their
          // store subscriptions; the controller only decides what becomes
          // active next.
          this.sessionStore.remove(msg.sessionId);
          this.messageList.removeSession(msg.sessionId);

          if (wasActive) {
            const remaining = this.sessionStore.getAll();
            if (remaining.length > 0) {
              this.switchActiveSession(
                remaining[remaining.length - 1].sessionId
              );
            } else {
              this.sessionStore.setActiveSessionId(null);
              this.resetChatState();
            }
          }
          // Derive send-button availability from ctx; refresh now that the
          // active tab may have changed.
          this.inputPanel.updateInputState();
        }
        return;

      case "error":
        // Creation/load failures report the failing session's id — route the
        // transcript entry there instead of the visible tab. Resetting the
        // store flags resets every subscriber (tab spinner, input panel)
        // together.
        if (msg.text) {
          this.messageList.addMessageForSession(
            msg.sessionId,
            msg.text,
            "error"
          );
        }
        const errorTarget =
          msg.sessionId || this.sessionStore.getActiveSessionId();
        if (errorTarget) {
          this.sessionStore.update(errorTarget, {
            isGenerating: false,
            isLoading: false,
          });
        }
        if (
          !msg.sessionId ||
          msg.sessionId === this.sessionStore.getActiveSessionId()
        ) {
          this.inputPanel.setGenerating(false);
          this.inputPanel.setLoading(false);
          this.inputPanel.focus();
        }
        return;

      case "agentError":
        // Stderr is process-global: it can surface while another tab is
        // active and carry that session's id — route it like "error".
        if (msg.text) {
          this.messageList.addMessageForSession(
            msg.sessionId,
            msg.text,
            "error"
          );
        }
        const agentErrorTarget =
          msg.sessionId || this.sessionStore.getActiveSessionId();
        if (agentErrorTarget) {
          this.sessionStore.update(agentErrorTarget, { isLoading: false });
        }
        if (
          !msg.sessionId ||
          msg.sessionId === this.sessionStore.getActiveSessionId()
        ) {
          this.inputPanel.setLoading(false);
        }
        return;

      case "chatCleared": {
        // Transcript clearing happens in resetChatState; also drop the
        // session's committed plan/diff so the panels stay consistent with
        // the store when the session is revisited.
        const clearedId =
          (msg.sessionId as string | undefined) ||
          this.sessionStore.getActiveSessionId();
        if (clearedId) {
          this.sessionStore.update(clearedId, { plan: null, diffChanges: [] });
        }
        this.resetChatState();
        return;
      }

      case "permissionRequest":
        if (msg.requestId && msg.toolCall && msg.options) {
          this.permissionDialog.show(
            msg.requestId,
            msg.toolCall,
            msg.options,
            msg.toolCallId
          );
        }
        return;

      case "permissionCleared":
        this.permissionDialog.dismiss();
        return;

      case "promptHistory":
        if (msg.agentId && Array.isArray(msg.entries)) {
          this.inputPanel.setHistory(msg.agentId, msg.entries);
        }
        return;
    }
  }

  // -------------------------------------------------------------------
  // State persistence
  // -------------------------------------------------------------------

  private restoreState(): void {
    const previousState = this.stateService.restore();
    if (previousState) {
      this.isConnected = previousState.isConnected;
    }
  }

  // -------------------------------------------------------------------
  // Event listeners
  // -------------------------------------------------------------------

  private setupEventListeners(): void {
    this.ctx.win.addEventListener(
      "message",
      (e: MessageEvent<ExtensionMessage>) =>
        this.incomingNotifier.enqueue(async () => {
          try {
            await this.handleMessage(e.data);
          } catch (error) {
            console.error("[Webview] Error handling extension message:", error);
          }
        })
    );

    this.ctx.doc.addEventListener("contextmenu", (e: MouseEvent) => {
      if (isEditableElement(e.target) || isClickOnSelection(e, this.ctx.win)) {
        return;
      }
      e.preventDefault();
    });
  }

  private resetChatState(): void {
    this.messageList.clear();
    this.inputPanel.autocomplete.hide();
    this.auxiliaryPanels.hidePlan();
    this.auxiliaryPanels.clearDiff();
    this.messageList.updateViewState();
  }

  getIsConnected(): boolean {
    return this.isConnected;
  }

  getTools() {
    return this.messageList.getToolsSnapshot();
  }
}

/**
 * Entry point for initializing the webview controller.
 */
export function initWebview(
  vscode: VsCodeApi,
  doc: Document,
  win: Window
): WebviewController {
  return new WebviewController(vscode, doc, win);
}

if (typeof acquireVsCodeApi !== "undefined") {
  const vscode = acquireVsCodeApi();
  initWebview(vscode, document, window);
}
