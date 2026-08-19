/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from "assert";
import * as vscode from "vscode";
import { JSDOM } from "jsdom";
import { ChatViewProvider } from "../views/chat";
import { WebviewController } from "../views/webview/main";
import type { VsCodeApi } from "../views/webview/types";

// ---------------------------------------------------------------------------
// Shared mocks
// ---------------------------------------------------------------------------

class MockMemento implements vscode.Memento {
  private data = new Map<string, any>();
  get<T>(key: string): T | undefined {
    return this.data.get(key);
  }
  update(key: string, value: any): Promise<void> {
    this.data.set(key, value);
    return Promise.resolve();
  }
  keys(): readonly string[] {
    return Array.from(this.data.keys());
  }
}

class MockWebview {
  public messages: any[] = [];
  async postMessage(message: any) {
    // Clone via JSON to emulate VS Code's structured clone — otherwise later
    // mutations of the source object (e.g. fork reusing `realSessionTab`) would
    // be visible in the recorded message.
    this.messages.push(JSON.parse(JSON.stringify(message)));
    return true;
  }
  onDidReceiveMessage = new vscode.EventEmitter<any>().event;
  asWebviewUri(uri: vscode.Uri) {
    return uri;
  }
  cspSource = "";
  options = {};
  html = "";
}

class MockWebviewView implements vscode.WebviewView {
  public webview = new MockWebview() as any;
  public viewType = "test";
  public onDidChangeVisibility = new vscode.EventEmitter<void>().event;
  public onDidDispose = new vscode.EventEmitter<void>().event;
  public title = "test";
  public description = "test";
  public visible = true;
  public badge = undefined;
  public show() {}
}

async function waitForProviderQueues(
  provider: ChatViewProvider
): Promise<void> {
  await (provider as any).sessionUpdateNotifier.waitForIdle();
  await (provider as any).webviewPostNotifier.waitForIdle();
}

// ---------------------------------------------------------------------------
// Fork client factory
// ---------------------------------------------------------------------------

interface ForkClientOpts {
  loadSession: boolean;
  /** Whether fork RPC itself replays a partial chunk before returning (simulates opencode). */
  forkPartialReplay?: boolean;
  /** Delay for loadSession to allow close-while-loading race. */
  loadDelayMs?: number;
}

function createForkClient(opts: ForkClientOpts) {
  const sessionUpdateListeners: Array<(n: any) => any> = [];
  const calls: string[] = [];
  let currentSessionId: string | null = "orig-session";

  const client: any = {
    setAgent: () => {},
    getAgentId: () => "test-agent",
    getAgentName: () => "Test Agent",
    getState: () => "connected",
    getCurrentSessionId: () => currentSessionId,
    getAgentCapabilities: () => ({
      loadSession: opts.loadSession,
      sessionCapabilities: { fork: {}, close: {} },
    }),
    getNesDocumentCapabilities: () => ({
      didOpen: false,
      didChange: null,
      didClose: false,
      didSave: false,
      didFocus: false,
    }),
    getSessionMetadata: () => ({
      modes: null,
      models: null,
      genericConfigOptions: [],
      commands: null,
      lastUsageUpdate: null,
    }),
    getLastUsageUpdate: () => null,
    clearLastUsageUpdate: () => {},
    setOnStateChange: () => () => {},
    setOnSessionUpdate: (cb: any) => {
      sessionUpdateListeners.push(cb);
      return () => {
        const idx = sessionUpdateListeners.indexOf(cb);
        if (idx >= 0) sessionUpdateListeners.splice(idx, 1);
      };
    },
    setOnStderr: () => () => {},
    setOnReadTextFile: () => {},
    setOnWriteTextFile: () => {},
    setOnCreateTerminal: () => {},
    setOnTerminalOutput: () => {},
    setOnWaitForTerminalExit: () => {},
    setOnKillTerminalCommand: () => {},
    setOnReleaseTerminal: () => {},
    setOnPermissionRequest: () => {},
    setOnElicitationRequest: () => {},
    setOnElicitationComplete: () => {},
    isConnected: () => true,
    connect: async () => {},
    newSession: async () => ({ sessionId: "new-session" }),
    forkSession: async (params: { sessionId: string }) => {
      calls.push(`fork:${params.sessionId}`);
      // Simulate opencode partial replay: push a chunk that would appear before clear
      if (opts.forkPartialReplay) {
        for (const cb of sessionUpdateListeners) {
          // fork replay is for the new session, but we emit with no sessionId so it
          // goes to activeSessionId (which is pending-fork at that moment, then migrated)
          // For test determinism we emit directly as if for new session after migration;
          // the host will have already done waitForIdle before clear, so this chunk
          // will be queued before clear.
          await cb({
            sessionId: "forked-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "PARTIAL_FORK_REPLAY" },
            },
          });
        }
      }
      currentSessionId = "forked-session-1";
      return { sessionId: "forked-session-1" };
    },
    loadSession: async (params: { sessionId: string }) => {
      calls.push(`load:${params.sessionId}`);
      if (opts.loadDelayMs) {
        await new Promise((r) => setTimeout(r, opts.loadDelayMs));
      }
      // Full history replay
      for (const cb of sessionUpdateListeners) {
        await cb({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "FULL_HISTORY" },
          },
        });
      }
      for (const cb of sessionUpdateListeners) {
        await cb({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            status: "completed",
            kind: "read",
            title: "Read file",
            rawInput: { path: "/tmp/a.txt" },
          },
        });
      }
    },
    closeSession: async (params: { sessionId: string }) => {
      calls.push(`close:${params.sessionId}`);
      if (params.sessionId === currentSessionId) currentSessionId = null;
    },
    cancel: async () => {
      calls.push("cancel");
    },
    listSessions: async () => ({ sessions: [] }),
    dispose: () => {},
    calls,
    _sessionUpdateListeners: sessionUpdateListeners,
  };
  return client;
}

// ---------------------------------------------------------------------------
// Webview helper
// ---------------------------------------------------------------------------

const html = `<!DOCTYPE html>
<html><head></head><body>
  <div id="welcome-view" class="welcome-view"></div>
  <div id="agent-plan-container"></div>
  <div id="messages-container"><div id="messages"></div></div>
  <div id="typing-indicator"><div class="zed-loader"><div></div><div></div><div></div></div></div>
  <div id="diff-summary-container"></div>
  <div id="chat-input-area">
    <div id="input-container"><div id="command-autocomplete"></div><div id="input" contenteditable="true"></div></div>
    <div id="options-bar">
      <div id="left-options">
        <button id="attach-image"></button>
        <div class="custom-dropdown" id="mode-dropdown"><div class="dropdown-trigger"><span class="selected-label"></span></div><div class="dropdown-popover"></div></div>
        <div class="custom-dropdown" id="model-dropdown"><div class="dropdown-trigger"><span class="selected-label"></span></div><div class="dropdown-popover"></div></div>
        <div id="config-options-container"></div>
        <div id="context-usage-ring" class="context-usage" hidden><svg></svg></div>
      </div>
      <div id="right-options"><button id="send"></button><button id="stop"></button></div>
    </div>
  </div>
  <div id="image-preview-popover"><img src=""></div>
</body></html>`;

function createMockController() {
  const dom = new JSDOM(html, { url: "http://localhost" });
  const document = dom.window.document;
  const window = dom.window as unknown as Window;
  (window as any).requestAnimationFrame = (cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  (window as any).cancelAnimationFrame = (id: number) => clearTimeout(id);
  const messages: any[] = [];
  const mockVsCode: VsCodeApi & { _getMessages: () => any[] } = {
    postMessage: (msg: any) => messages.push(msg),
    getState: () => undefined,
    setState: (s) => s,
    _getMessages: () => messages,
  };
  const controller = new WebviewController(mockVsCode, document, window);
  return { dom, document, window, controller, mockVsCode };
}

// ---------------------------------------------------------------------------
// Suite: ChatViewProvider fork
// ---------------------------------------------------------------------------

suite("Fork Session Unified Clear & Reload", () => {
  test("fork without loadSession: clears and stays empty, hides Forking placeholder", async () => {
    const memento = new MockMemento();
    const client = createForkClient({
      loadSession: false,
      forkPartialReplay: true,
    });
    const provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/test"),
      client as any,
      memento
    );
    const mockView = new MockWebviewView();
    (provider as any).view = mockView;
    (provider as any).openSessions.set("orig-session", {
      sessionId: "orig-session",
      agentId: "test-agent",
      agentName: "Test Agent",
      title: "Original",
      isLoading: false,
    });
    (provider as any).activeSessionId = "orig-session";

    await provider.forkSession("orig-session");
    await waitForProviderQueues(provider);

    // fork RPC called, load should NOT be called
    assert.ok(client.calls.includes("fork:orig-session"));
    assert.ok(!client.calls.some((c: string) => c.startsWith("load:")));

    // Webview messages: sessionCreated (pending), sessionIdChanged (real, isLoading:true), sessionClear, sessionLoaded
    const types = mockView.webview.messages.map((m: any) => m.type);
    assert.ok(types.includes("sessionCreated"));
    assert.ok(types.includes("sessionIdChanged"));
    assert.ok(
      types.includes("sessionClear"),
      "should post sessionClear for unified empty state"
    );
    assert.ok(
      types.includes("sessionLoaded"),
      "should hide Forking placeholder via sessionLoaded"
    );

    // sessionIdChanged must keep isLoading:true with Forking title
    const changed = mockView.webview.messages.find(
      (m: any) => m.type === "sessionIdChanged"
    );
    assert.strictEqual(changed.session.isLoading, true);
    assert.strictEqual(changed.session.loadingTitle, "Forking session...");

    // sessionClear must target the new forked id
    const clear = mockView.webview.messages.find(
      (m: any) => m.type === "sessionClear"
    );
    assert.strictEqual(clear.sessionId, "forked-session-1");

    // The new tab should be not loading and empty
    const newTab = (provider as any).openSessions.get("forked-session-1");
    assert.ok(newTab);
    assert.strictEqual(newTab.isLoading, false);
  });

  test("fork with loadSession: clears partial replay then replays full history", async () => {
    const memento = new MockMemento();
    const client = createForkClient({
      loadSession: true,
      forkPartialReplay: true,
    });
    const provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/test"),
      client as any,
      memento
    );
    const mockView = new MockWebviewView();
    (provider as any).view = mockView;
    (provider as any).openSessions.set("orig-session", {
      sessionId: "orig-session",
      agentId: "test-agent",
      agentName: "Test Agent",
      title: "Original Long Conversation",
      isLoading: false,
    });
    (provider as any).activeSessionId = "orig-session";

    await provider.forkSession("orig-session");
    await waitForProviderQueues(provider);

    assert.ok(client.calls.includes("fork:orig-session"));
    assert.ok(client.calls.includes("load:forked-session-1"));

    const msgs = mockView.webview.messages;
    const clearIdx = msgs.findIndex((m: any) => m.type === "sessionClear");
    const loadChunkIdx = msgs.findIndex(
      (m: any) => m.type === "streamChunk" && m.text === "FULL_HISTORY"
    );
    const partialIdx = msgs.findIndex(
      (m: any) => m.type === "streamChunk" && m.text === "PARTIAL_FORK_REPLAY"
    );
    const loadedIdx = msgs.findIndex(
      (m: any) =>
        m.type === "sessionLoaded" && m.sessionId === "forked-session-1"
    );

    assert.notStrictEqual(clearIdx, -1, "sessionClear must be posted");
    assert.notStrictEqual(
      loadChunkIdx,
      -1,
      "full history must be replayed via loadSession"
    );
    assert.ok(clearIdx < loadChunkIdx, "clear must happen before load replay");
    assert.ok(
      loadChunkIdx < loadedIdx,
      "load replay must happen before sessionLoaded"
    );
    // Partial fork replay, if any, is wiped by the unified clear — it should not survive
    // after clear. It may have been posted before clear but must be before clearIdx.
    if (partialIdx !== -1) {
      assert.ok(
        partialIdx < clearIdx,
        "partial fork replay must be before clear and thus wiped"
      );
    }

    // Forked tab title keeps "(fork)" suffix and loading was preserved until load finished
    const changed = msgs.find((m: any) => m.type === "sessionIdChanged");
    assert.ok(changed.session.title.includes("(fork)"));
    assert.strictEqual(changed.session.loadingTitle, "Forking session...");
  });

  test("closing fork tab while loadSession is in-flight prevents ghost messages", async () => {
    const memento = new MockMemento();
    const client = createForkClient({ loadSession: true, loadDelayMs: 80 });
    const provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/test"),
      client as any,
      memento
    );
    const mockView = new MockWebviewView();
    (provider as any).view = mockView;
    (provider as any).openSessions.set("orig-session", {
      sessionId: "orig-session",
      agentId: "test-agent",
      agentName: "Test Agent",
      title: "Original",
      isLoading: false,
    });
    (provider as any).activeSessionId = "orig-session";

    const forkPromise = provider.forkSession("orig-session");
    // Wait until fork has created the real tab and started load
    await new Promise((r) => setTimeout(r, 30));
    // Close the new fork tab while load is delayed
    const hasNewTab = (provider as any).openSessions.has("forked-session-1");
    if (hasNewTab) {
      await provider.closeSession("test-agent", "forked-session-1");
    }
    await forkPromise.catch(() => {});
    await waitForProviderQueues(provider);

    // No sessionLoaded/streamEnd for the closed fork tab
    const loadedForClosed = mockView.webview.messages.filter(
      (m: any) =>
        m.type === "sessionLoaded" && m.sessionId === "forked-session-1"
    );
    assert.strictEqual(
      loadedForClosed.length,
      0,
      "should not post sessionLoaded for closed tab"
    );

    // Remote close should have been attempted for the forked session
    assert.ok(
      client.calls.includes("close:forked-session-1") ||
        client.calls.includes("cancel")
    );
  });

  test("fork does not wipe original session transcript", async () => {
    const memento = new MockMemento();
    const client = createForkClient({ loadSession: true });
    const provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/test"),
      client as any,
      memento
    );
    const mockView = new MockWebviewView();
    (provider as any).view = mockView;
    (provider as any).openSessions.set("orig-session", {
      sessionId: "orig-session",
      agentId: "test-agent",
      agentName: "Test Agent",
      title: "Original",
      isLoading: false,
    });
    (provider as any).activeSessionId = "orig-session";
    // Simulate a buffered user message for original (should survive)
    (provider as any).userMessageBuffers.set("orig-session", {
      buffer: "hello",
      images: [],
    });

    await provider.forkSession("orig-session");
    await waitForProviderQueues(provider);

    // Original buffer must still exist; only fork target was cleared
    assert.ok((provider as any).userMessageBuffers.has("orig-session"));
    assert.strictEqual(
      (provider as any).userMessageBuffers.get("orig-session").buffer,
      "hello"
    );
    // New session buffer should be empty (cleared before load, then flushed)
    assert.ok(
      !(provider as any).userMessageBuffers.get("forked-session-1")?.buffer
    );
  });
});

// ---------------------------------------------------------------------------
// Suite: Webview sessionClear
// ---------------------------------------------------------------------------

suite("Webview sessionClear", () => {
  test("sessionClear wipes messages but keeps Forking placeholder when still loading", async () => {
    const { controller, document } = createMockController();
    await controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId: "fork-1",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Orig (fork)",
        isLoading: true,
        loadingTitle: "Forking session...",
      },
    });
    // Add a message that should be wiped
    await controller.handleMessage({
      type: "userMessage",
      sessionId: "fork-1",
      text: "old message",
    });
    // Simulate plan/diff that should also be wiped by sessionClear via SessionStore
    await controller.handleMessage({
      type: "plan",
      sessionId: "fork-1",
      plan: {
        entries: [{ content: "step", priority: "high", status: "pending" }],
      },
    } as any);
    await controller.handleMessage({
      type: "diffSummary",
      sessionId: "fork-1",
      changes: [
        {
          path: "/a",
          relativePath: "a",
          oldText: null,
          newText: "x",
          status: "added",
        },
      ],
    } as any);

    // Now unified clear — host keeps Forking placeholder until load finishes,
    // so it sends isLoading:true even though the preceding userMessage hid it.
    await controller.handleMessage({
      type: "sessionClear",
      sessionId: "fork-1",
      isLoading: true,
      loadingTitle: "Forking session...",
    } as any);

    // Message list container should be empty except preserved loading placeholder
    const placeholder = document.querySelector(".session-loading-placeholder");
    assert.ok(placeholder, "Forking placeholder must be preserved");
    assert.strictEqual(
      placeholder.textContent?.includes("Forking session"),
      true
    );
    const messages = document.querySelectorAll(".message");
    assert.strictEqual(messages.length, 0, "messages should be wiped");

    // SessionStore auxiliary state should be cleared
    const store = controller.sessionStore.get("fork-1");
    assert.ok(store);
    assert.strictEqual(store.plan, null);
    assert.deepStrictEqual(store.diffChanges, []);
  });

  test("sessionIdChanged with isLoading:true keeps Forking placeholder", async () => {
    const { controller, document } = createMockController();
    await controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId: "pending-fork-1",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Orig (fork)",
        isLoading: true,
        loadingTitle: "Forking session...",
      },
    });
    assert.ok(document.querySelector(".session-loading-placeholder"));

    await controller.handleMessage({
      type: "sessionIdChanged",
      oldSessionId: "pending-fork-1",
      newSessionId: "real-fork-1",
      session: {
        sessionId: "real-fork-1",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Orig (fork)",
        isLoading: true,
        loadingTitle: "Forking session...",
      },
    });

    const placeholder = document.querySelector(".session-loading-placeholder");
    assert.ok(
      placeholder,
      "placeholder should survive isLoading:true migration"
    );
    const tab = document.querySelector(
      '.tab-item[data-session-id="real-fork-1"]'
    );
    assert.ok(tab);
    const spinner = tab.querySelector(
      ".tab-generating-indicator"
    ) as HTMLElement;
    assert.strictEqual(spinner.style.display, "inline-block");
  });
});
