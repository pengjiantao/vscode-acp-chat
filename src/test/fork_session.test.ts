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
  /** Delay inside forkSession RPC to allow close-while-forking race. */
  forkDelayMs?: number;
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
      if (opts.forkDelayMs) {
        await new Promise((r) => setTimeout(r, opts.forkDelayMs));
      }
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
    <div id="input-container"><div id="command-autocomplete"></div><div id="history-popup"></div><div id="input" contenteditable="true"></div></div>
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

suite("Fork Session Frontend Copy", () => {
  function setupProvider(client: any) {
    const memento = new MockMemento();
    const provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/test"),
      client,
      memento
    );
    // fork/close require the source agent's client to already exist in the pool
    (provider as any).agentPool.getDefaultClient("test-agent");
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
    return { provider, mockView };
  }

  test("fork without loadSession capability: clears then copies frontend data, never calls session/load", async () => {
    const client = createForkClient({
      loadSession: false,
      forkPartialReplay: true,
    });
    const { provider, mockView } = setupProvider(client as any);

    await provider.forkSession("orig-session");
    await waitForProviderQueues(provider);

    // fork RPC called, load must NOT be called
    assert.ok(client.calls.includes("fork:orig-session"));
    assert.ok(
      !client.calls.some((c: string) => c.startsWith("load:")),
      "session/load must not be called during fork"
    );

    // Webview messages: sessionCreated (pending), sessionIdChanged (real),
    // sessionClear, sessionCopy, sessionLoaded
    const types = mockView.webview.messages.map((m: any) => m.type);
    assert.ok(types.includes("sessionCreated"));
    assert.ok(types.includes("sessionIdChanged"));
    assert.ok(
      types.includes("sessionClear"),
      "should post sessionClear for unified empty state"
    );
    assert.ok(
      types.includes("sessionCopy"),
      "should post sessionCopy for frontend copy"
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

    // Ordering: clear → copy → loaded
    const msgs = mockView.webview.messages;
    const clearIdx = msgs.findIndex((m: any) => m.type === "sessionClear");
    const copyIdx = msgs.findIndex((m: any) => m.type === "sessionCopy");
    const loadedIdx = msgs.findIndex(
      (m: any) =>
        m.type === "sessionLoaded" && m.sessionId === "forked-session-1"
    );
    assert.ok(clearIdx < copyIdx, "clear must be delivered before copy");
    assert.ok(copyIdx < loadedIdx, "copy must precede sessionLoaded");

    // sessionCopy carries correct source/target ids
    const copy = msgs.find((m: any) => m.type === "sessionCopy");
    assert.strictEqual(copy.sourceSessionId, "orig-session");
    assert.strictEqual(copy.targetSessionId, "forked-session-1");

    // The new tab should be not loading
    const newTab = (provider as any).openSessions.get("forked-session-1");
    assert.ok(newTab);
    assert.strictEqual(newTab.isLoading, false);
  });

  test("fork WITH loadSession capability: still uses frontend copy, no replay", async () => {
    const client = createForkClient({
      loadSession: true,
      forkPartialReplay: true,
    });
    const { provider, mockView } = setupProvider(client as any);

    await provider.forkSession("orig-session");
    await waitForProviderQueues(provider);

    // Even when the agent advertises loadSession, fork must NOT trigger a
    // history replay — frontend copy replaces it.
    assert.ok(client.calls.includes("fork:orig-session"));
    assert.ok(
      !client.calls.some((c: string) => c.startsWith("load:")),
      "loadSession must not be invoked even if advertised"
    );
    const copy = mockView.webview.messages.find(
      (m: any) => m.type === "sessionCopy"
    );
    assert.ok(copy, "sessionCopy must be posted");
    assert.strictEqual(copy.sourceSessionId, "orig-session");
    assert.strictEqual(copy.targetSessionId, "forked-session-1");

    // No FULL_HISTORY replay chunks should reach the webview
    const replayChunk = mockView.webview.messages.find(
      (m: any) => m.type === "streamChunk" && m.text === "FULL_HISTORY"
    );
    assert.strictEqual(replayChunk, undefined, "no loadSession replay chunks");

    // Partial fork RPC replay is wiped by the clear that precedes the copy
    const msgs = mockView.webview.messages;
    const clearIdx = msgs.findIndex((m: any) => m.type === "sessionClear");
    const partialIdx = msgs.findIndex(
      (m: any) => m.type === "streamChunk" && m.text === "PARTIAL_FORK_REPLAY"
    );
    if (partialIdx !== -1) {
      assert.ok(partialIdx < clearIdx, "partial replay must be before clear");
    }

    // Forked tab title keeps "(fork)" suffix
    const changed = msgs.find((m: any) => m.type === "sessionIdChanged");
    assert.ok(changed.session.title.includes("(fork)"));
    assert.strictEqual(changed.session.loadingTitle, "Forking session...");
  });

  test("closing pending fork tab while fork RPC is in-flight rolls back remote session", async () => {
    const client = createForkClient({ loadSession: true, forkDelayMs: 80 });
    const { provider, mockView } = setupProvider(client as any);

    const forkPromise = provider.forkSession("orig-session");
    // Wait until the temp pending tab exists and the RPC is delayed
    await new Promise((r) => setTimeout(r, 30));
    const tempId = Array.from(
      ((provider as any).openSessions as Map<string, any>).keys()
    ).find((id) => id.startsWith("pending-fork-"));
    if (tempId) {
      await provider.closeSession("test-agent", tempId);
    }
    await forkPromise.catch(() => {});
    await waitForProviderQueues(provider);

    // No sessionLoaded for the abandoned fork tab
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
    const client = createForkClient({ loadSession: true });
    const { provider } = setupProvider(client as any);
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
    // New session buffer should be empty (cleared before copy)
    assert.ok(
      !(provider as any).userMessageBuffers.get("forked-session-1")?.buffer
    );
  });

  test("fork inherits plan slots so plan_removed works in the forked session", async () => {
    const client = createForkClient({ loadSession: false });
    const { provider, mockView } = setupProvider(client as any);

    (provider as any).plansBySession.set("orig-session", [
      {
        planId: "p1",
        entries: [{ content: "Step 1", priority: "high", status: "pending" }],
      },
    ]);

    await provider.forkSession("orig-session");
    await waitForProviderQueues(provider);

    // The transient clear during fork must not wipe the inherited slots.
    const forkedSlots = (provider as any).plansBySession.get(
      "forked-session-1"
    );
    assert.ok(forkedSlots, "forked session must inherit plan slots");
    assert.strictEqual(forkedSlots.length, 1);
    assert.strictEqual(forkedSlots[0].planId, "p1");

    // plan_removed targeting the inherited slot hides the plan panel.
    mockView.webview.messages.length = 0;
    await (provider as any).handleSessionUpdate("test-agent", client as any, {
      sessionId: "forked-session-1",
      update: { sessionUpdate: "plan_removed", planId: "p1" },
    });
    await waitForProviderQueues(provider);
    const planComplete = mockView.webview.messages.find(
      (m: any) => m.type === "planComplete"
    );
    assert.ok(
      planComplete,
      "plan_removed in forked session should post planComplete"
    );
  });

  test("rejects fork when session is marked as newSession in openSessions", async () => {
    const client = createForkClient({ loadSession: false });
    const { provider } = setupProvider(client as any);

    const tab = (provider as any).openSessions.get("orig-session");
    tab.newSession = true;

    await assert.rejects(
      async () => {
        await provider.forkSession("orig-session");
      },
      (err: Error) => {
        assert.match(
          err.message,
          /Cannot fork a new session. Please send some messages before forking./
        );
        return true;
      }
    );
  });

  test("rejects fork when session is marked as newSession in sessionManager", async () => {
    const client = createForkClient({ loadSession: false });
    const { provider } = setupProvider(client as any);

    // Tab does not explicitly have newSession: true, but stored record has newSession: true
    await (provider as any).sessionManager.recordSession(
      "test-agent",
      "orig-session",
      "/test",
      "Original",
      { newSession: true }
    );

    await assert.rejects(
      async () => {
        await provider.forkSession("orig-session");
      },
      (err: Error) => {
        assert.match(
          err.message,
          /Cannot fork a new session. Please send some messages before forking./
        );
        return true;
      }
    );
  });
});

// ---------------------------------------------------------------------------
// Suite: Webview sessionCopy (frontend fork copy)
// ---------------------------------------------------------------------------

suite("Webview sessionCopy", () => {
  test("sessionCopy clones source transcript DOM into target container independently", async () => {
    const { controller, document } = createMockController();
    // Source session with content
    await controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId: "orig",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Original",
      },
    } as any);
    await controller.handleMessage({
      type: "userMessage",
      sessionId: "orig",
      text: "hello world",
    } as any);

    // Pending fork tab with loading placeholder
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
    } as any);

    const messageList = (controller as any).messageList;
    const origState = messageList.sessionStates.get("orig");
    const forkState = messageList.sessionStates.get("fork-1");
    assert.ok(origState);
    assert.ok(forkState);
    assert.strictEqual(
      origState.containerEl.querySelectorAll(".message").length,
      1,
      "source should have one message before copy"
    );
    assert.strictEqual(
      forkState.containerEl.querySelectorAll(".message").length,
      0,
      "target should be empty before copy"
    );

    await controller.handleMessage({
      type: "sessionCopy",
      sourceSessionId: "orig",
      targetSessionId: "fork-1",
    } as any);

    // Target now holds a clone of the source content
    const cloned = forkState.containerEl.querySelectorAll(".message");
    assert.strictEqual(cloned.length, 1, "target should hold cloned message");
    assert.ok(
      cloned[0].textContent?.includes("hello world"),
      "cloned message text matches"
    );
    // The cloned node must not be the same node as the source's
    const origMsg = origState.containerEl.querySelector(".message");
    assert.notStrictEqual(
      cloned[0],
      origMsg,
      "clone must be an independent node"
    );

    // Mutating the target must not affect the source
    cloned[0].remove();
    assert.strictEqual(
      origState.containerEl.querySelectorAll(".message").length,
      1,
      "source transcript unaffected by target mutation"
    );
    assert.ok(document.contains(forkState.containerEl));
  });

  test("sessionCopy deep-copies metadata into SessionStore without sharing references", async () => {
    const { controller } = createMockController();
    await controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId: "orig",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Original",
      },
    } as any);
    await controller.handleMessage({
      type: "sessionMetadata",
      sessionId: "orig",
      modes: {
        availableModes: [{ id: "code", name: "Code" }],
        currentModeId: "code",
      },
      models: {
        availableModels: [{ modelId: "m1", name: "Model 1" }],
        currentModelId: "m1",
      },
      commands: [{ name: "review", description: "Review code" }],
      starredModels: ["m1"],
    } as any);
    await controller.handleMessage({
      type: "plan",
      sessionId: "orig",
      plan: {
        entries: [{ content: "step", priority: "high", status: "pending" }],
      },
    } as any);
    await controller.handleMessage({
      type: "diffSummary",
      sessionId: "orig",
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

    await controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId: "fork-1",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Orig (fork)",
      },
    } as any);
    await controller.handleMessage({
      type: "sessionCopy",
      sourceSessionId: "orig",
      targetSessionId: "fork-1",
    } as any);

    const src = controller.sessionStore.get("orig")!;
    const dst = controller.sessionStore.get("fork-1")!;

    // Copied values match
    assert.strictEqual(dst.modes?.currentModeId, "code");
    assert.strictEqual(dst.models?.currentModelId, "m1");
    assert.strictEqual(dst.commands.length, 1);
    assert.strictEqual(dst.plan?.entries.length, 1);
    assert.strictEqual(dst.diffChanges.length, 1);
    assert.deepStrictEqual(dst.starredModels, ["m1"]);

    // Deep copies — mutating the target must not leak into the source
    dst.commands.push({ name: "extra" });
    dst.diffChanges.push({
      path: "/b",
      relativePath: "b",
      oldText: null,
      newText: "y",
      status: "added",
    });
    dst.plan!.entries[0].content = "mutated";
    dst.starredModels.push("extra");
    assert.strictEqual(src.commands.length, 1);
    assert.strictEqual(src.diffChanges.length, 1);
    assert.strictEqual(src.plan!.entries[0].content, "step");
    assert.deepStrictEqual(src.starredModels, ["m1"]);

    // inputState is deliberately NOT copied
    assert.strictEqual(dst.inputState, undefined);
  });

  test("sessionCopy with missing source leaves target empty without throwing", async () => {
    const { controller } = createMockController();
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
    } as any);

    await controller.handleMessage({
      type: "sessionCopy",
      sourceSessionId: "missing-session",
      targetSessionId: "fork-1",
    } as any);

    const messageList = (controller as any).messageList;
    const forkState = messageList.sessionStates.get("fork-1");
    assert.ok(forkState);
    assert.strictEqual(
      forkState.containerEl.querySelectorAll(".message").length,
      0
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
      agentId: "test-agent",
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
