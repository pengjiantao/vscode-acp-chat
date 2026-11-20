/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { JSDOM } from "jsdom";
import { ChatViewProvider, CAN_FORK_SESSION_CONTEXT } from "../views/chat";
import { AgentPool } from "../acp/agent-pool";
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

/** Polls until `predicate` is true so tests never depend on wall-clock sleeps. */
async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 2000
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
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
  /** Blocks the fork RPC until resolved. */
  forkGate?: Promise<void>;
  /** Initial connection state. Default: connected. */
  connected?: boolean;
  /** Advertise `sessionCapabilities.fork`. Default: true. */
  fork?: boolean;
  /** Set to false to mimic a client whose `initialize` never completed (caps === null). */
  hasCapabilities?: boolean;
  /** Returns a gate that blocks `sendMessage`, so tests can observe the turn in flight. */
  sendGate?: () => Promise<void>;
  /** Blocks the session/load RPC until resolved. */
  loadGate?: Promise<void>;
  /** Make the session/load RPC fail. */
  loadFails?: boolean;
}

function createForkClient(opts: ForkClientOpts) {
  const sessionUpdateListeners: Array<(n: any) => any> = [];
  const stateListeners: Array<(state: string) => void> = [];
  const calls: string[] = [];
  let currentSessionId: string | null = "orig-session";
  let connected = opts.connected ?? true;
  const capabilities =
    opts.hasCapabilities === false
      ? null
      : {
          loadSession: opts.loadSession,
          sessionCapabilities:
            opts.fork === false ? { close: {} } : { fork: {}, close: {} },
        };

  const client: any = {
    setAgent: () => {},
    getAgentId: () => "test-agent",
    getAgentName: () => "Test Agent",
    getState: () => (connected ? "connected" : "disconnected"),
    getCurrentSessionId: () => currentSessionId,
    getAgentCapabilities: () => capabilities,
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
    setOnStateChange: (cb: (state: string) => void) => {
      stateListeners.push(cb);
      return () => {
        const idx = stateListeners.indexOf(cb);
        if (idx >= 0) stateListeners.splice(idx, 1);
      };
    },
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
    isConnected: () => connected,
    connect: async () => {
      connected = true;
    },
    newSession: async () => ({ sessionId: "new-session" }),
    sendMessage: async () => {
      calls.push("send");
      const gate = opts.sendGate?.();
      if (gate) {
        await gate;
      }
      return { stopReason: "end_turn" };
    },
    forkSession: async (params: { sessionId: string }) => {
      if (opts.forkGate) {
        await opts.forkGate;
      }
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
      if (opts.loadGate) {
        await opts.loadGate;
      }
      if (opts.loadDelayMs) {
        await new Promise((r) => setTimeout(r, opts.loadDelayMs));
      }
      if (opts.loadFails) {
        throw new Error("session/load failed");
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
    /** Test-only: flip the reported connection state without emitting. */
    _setConnected: (value: boolean) => {
      connected = value;
    },
    /** Test-only: flip state and notify `setOnStateChange` subscribers. */
    _emitState: (state: string) => {
      if (state === "connected") connected = true;
      else if (state === "disconnected" || state === "error") connected = false;
      for (const cb of [...stateListeners]) cb(state);
    },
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

// ---------------------------------------------------------------------------
// Suite: Dynamic Fork Button Context
// ---------------------------------------------------------------------------

const NOOP_NOTIFICATION_SPEC = {
  execute: async () => ({ success: true as const, data: "skipped" as const }),
};

interface ContextTabOptions {
  sessionId: string;
  agentId?: string;
  newSession?: boolean;
  isLoading?: boolean;
  error?: string;
}

interface ContextProviderOptions {
  client?: any;
  pool?: AgentPool;
  tabs?: ContextTabOptions[];
  activeSessionId?: string | null;
}

/** Providers created by `createContextProvider`, disposed between tests. */
const contextProviders: ChatViewProvider[] = [];

/** Captures every `setContext` call so tests can assert the exact value sequence. */
function createContextProvider(options: ContextProviderOptions) {
  const values: boolean[] = [];
  const keys: string[] = [];
  const provider = ChatViewProvider.createForTest(
    vscode.Uri.file("/test"),
    (options.pool ?? options.client) as any,
    new MockMemento(),
    NOOP_NOTIFICATION_SPEC,
    (key: string, value: boolean) => {
      keys.push(key);
      values.push(value);
    }
  );
  contextProviders.push(provider);

  const agentId = options.tabs?.[0]?.agentId ?? "test-agent";
  if (!options.pool) {
    // Seed the shared client so `getSessionClientSync` resolves for the agent.
    (provider as any).agentPool.getDefaultClient(agentId);
  }

  for (const tab of options.tabs ?? []) {
    (provider as any).openSessions.set(tab.sessionId, {
      sessionId: tab.sessionId,
      agentId: tab.agentId ?? agentId,
      agentName: "Test Agent",
      title: tab.sessionId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      isLoading: tab.isLoading ?? false,
      newSession: tab.newSession,
      error: tab.error,
    });
  }
  (provider as any).activeSessionId = options.activeSessionId ?? null;
  (provider as any).syncForkContext();

  let handler: ((message: any) => Promise<void>) | undefined;
  const fakeView: any = {
    webview: {
      options: {},
      html: "",
      onDidReceiveMessage: (cb: (message: any) => Promise<void>) => {
        handler = cb;
        return {
          dispose: () => {
            handler = undefined;
          },
        };
      },
      asWebviewUri: (uri: vscode.Uri) => uri,
      cspSource: "",
      postMessage: async () => true,
    },
    onDidChangeVisibility: new vscode.EventEmitter<void>().event,
    onDidDispose: new vscode.EventEmitter<void>().event,
    visible: true,
    show: () => {},
  };
  provider.resolveWebviewView(fakeView, {} as any, {} as any);

  return {
    provider,
    values,
    keys,
    last: () => values[values.length - 1],
    send: async (message: any) => {
      await handler?.(message);
    },
  };
}

suite("Dynamic Fork Button Context", () => {
  teardown(() => {
    // Every provider wires a text-document provider, pool callbacks and (via
    // the view) a message subscription; release them between tests.
    for (const provider of contextProviders.splice(0)) {
      try {
        provider.dispose();
      } catch {
        // ignore
      }
    }
  });

  test("initializes the context key to false and uses the exported key", () => {
    const { values, keys } = createContextProvider({
      client: createForkClient({ loadSession: false }),
    });

    assert.deepStrictEqual(values, [false]);
    assert.ok(
      keys.every((key) => key === CAN_FORK_SESSION_CONTEXT),
      "all updates must target vscode-acp-chat.canForkSession"
    );
  });

  test("stays hidden while a new session is created and before its first turn", async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const client = createForkClient({
      loadSession: false,
      sendGate: () => sendGate,
    });
    const { provider, values, last } = createContextProvider({ client });

    const created = await provider.createNewSession("test-agent");
    assert.strictEqual(created.newSession, true);
    assert.strictEqual(last(), false, "new session must not be forkable");
    assert.ok(
      values.every((value) => value === false),
      "creation must never briefly show the button"
    );

    const marker = values.length;
    const sending = provider.handleUserMessage(
      "test-agent",
      created.sessionId,
      "hello"
    );
    await waitFor(() => client.calls.includes("send"), "the turn to start");
    assert.strictEqual(last(), false, "hidden while generating");

    releaseSend();
    await sending;
    assert.deepStrictEqual(
      values.slice(marker),
      [true],
      "button appears exactly once, when the turn ends"
    );
  });

  test("never shows for an agent without sessionCapabilities.fork", async () => {
    const client = createForkClient({ loadSession: false, fork: false });
    const { provider, values } = createContextProvider({
      client,
      tabs: [{ sessionId: "s1", newSession: true }],
      activeSessionId: "s1",
    });

    await provider.handleUserMessage("test-agent", "s1", "hello");
    assert.ok(
      values.every((value) => value === false),
      "non-forkable agent must keep the button hidden"
    );
  });

  test("hides while generating, hides on disconnect, and restores when idle", async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const client = createForkClient({
      loadSession: false,
      sendGate: () => sendGate,
    });
    const { provider, last } = createContextProvider({
      client,
      tabs: [{ sessionId: "s1" }],
      activeSessionId: "s1",
    });
    assert.strictEqual(last(), true);

    const sending = provider.handleUserMessage("test-agent", "s1", "again");
    await waitFor(() => client.calls.includes("send"), "the turn to start");
    assert.strictEqual(last(), false, "hidden while a turn is running");

    releaseSend();
    await sending;
    assert.strictEqual(last(), true, "restored when the turn ends");

    client._emitState("disconnected");
    assert.strictEqual(last(), false, "hidden once the agent disconnects");

    client._emitState("connected");
    assert.strictEqual(last(), true, "restored when the agent reconnects");
  });

  test("a stopped turn does not clear the next turn's generating flag", async () => {
    const releases: Array<() => void> = [];
    const client = createForkClient({
      loadSession: false,
      sendGate: () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
    });
    const { provider, last, send } = createContextProvider({
      client,
      tabs: [{ sessionId: "s1" }],
      activeSessionId: "s1",
    });

    const first = provider.handleUserMessage("test-agent", "s1", "first");
    await waitFor(() => releases.length === 1, "the first turn to start");

    await send({ type: "stop", agentId: "test-agent", sessionId: "s1" });

    const second = provider.handleUserMessage("test-agent", "s1", "second");
    await waitFor(() => releases.length === 2, "the second turn to start");
    assert.strictEqual(last(), false, "the new turn hides the button");

    // Unwind the stopped turn while the second one is still running.
    releases[0]();
    await first;
    assert.strictEqual(
      last(),
      false,
      "the stopped turn must not re-enable the button under the new turn"
    );

    releases[1]();
    await second;
    assert.strictEqual(last(), true, "restored once the live turn ends");
  });

  test("a stopped turn does not release the next turn's dispatch window", async () => {
    const releases: Array<() => void> = [];
    const client = createForkClient({
      loadSession: false,
      sendGate: () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
    });
    const { provider, last, send } = createContextProvider({
      client,
      tabs: [{ sessionId: "s1" }],
      activeSessionId: "s1",
    });
    const pool = (provider as any).agentPool;
    const originalGetSessionClient = pool.getSessionClient.bind(pool);

    const first = provider.handleUserMessage("test-agent", "s1", "first");
    await waitFor(() => releases.length === 1, "the first turn to start");

    await send({ type: "stop", agentId: "test-agent", sessionId: "s1" });

    // Freeze the replacement turn inside its dispatch window: the session is
    // no longer generating, but `pendingPromptStarts` still hides the button.
    let releaseDispatch!: () => void;
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    pool.getSessionClient = async (...args: any[]) => {
      await dispatchGate;
      return originalGetSessionClient(...args);
    };

    try {
      const second = provider.handleUserMessage("test-agent", "s1", "second");
      await waitFor(
        () => (provider as any).pendingPromptStarts.has("s1"),
        "the second turn to enter its dispatch window"
      );
      assert.strictEqual(last(), false, "dispatch window hides the button");

      // The stopped turn unwinds while the replacement is still dispatching.
      releases[0]();
      await first;
      assert.strictEqual(
        last(),
        false,
        "the stopped turn must not release the replacement's dispatch window"
      );

      releaseDispatch();
      await waitFor(() => releases.length === 2, "the second send to start");
      releases[1]();
      await second;
      assert.strictEqual(last(), true, "restored once the live turn ends");
    } finally {
      pool.getSessionClient = originalGetSessionClient;
    }
  });

  test("does not flash while a disconnected session reconnects to send", async () => {
    const client = createForkClient({ loadSession: true, loadDelayMs: 40 });
    const { provider, values, last } = createContextProvider({
      client,
      tabs: [{ sessionId: "s1" }],
      activeSessionId: "s1",
    });
    assert.strictEqual(last(), true);

    client._emitState("disconnected");
    assert.strictEqual(last(), false);

    const marker = values.length;
    await provider.handleUserMessage("test-agent", "s1", "hello again");
    assert.deepStrictEqual(
      values.slice(marker),
      [true],
      "pendingPromptStarts must suppress the reconnect-driven true"
    );
  });

  test("follows the active tab across forkable, empty, and non-forkable sessions", async () => {
    const forkClient = createForkClient({ loadSession: false });
    const noForkClient = createForkClient({ loadSession: false, fork: false });
    const pool = new AgentPool({
      clientFactory: (config) =>
        config.id === "no-fork-agent" ? noForkClient : forkClient,
    });
    await pool.getSessionClient("test-agent", "/test", "a");
    await pool.getSessionClient("no-fork-agent", "/test", "c");

    const { last, send } = createContextProvider({
      pool,
      tabs: [
        { sessionId: "a", agentId: "test-agent" },
        { sessionId: "b", agentId: "test-agent", newSession: true },
        { sessionId: "c", agentId: "no-fork-agent" },
      ],
      activeSessionId: "a",
    });
    assert.strictEqual(last(), true);

    await send({ type: "switchSession", sessionId: "b" });
    assert.strictEqual(last(), false, "empty session is not forkable");

    await send({ type: "switchSession", sessionId: "c" });
    assert.strictEqual(last(), false, "non-forkable agent is not forkable");

    await send({ type: "switchSession", sessionId: "a" });
    assert.strictEqual(last(), true, "back to a forkable session");
  });

  test("background sessions finishing do not change the active tab context", async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const client = createForkClient({
      loadSession: false,
      sendGate: () => sendGate,
    });
    const { provider, values } = createContextProvider({
      client,
      tabs: [{ sessionId: "a" }, { sessionId: "b" }],
      activeSessionId: "a",
    });
    assert.strictEqual(values[values.length - 1], true);

    const marker = values.length;
    const sending = provider.handleUserMessage(
      "test-agent",
      "b",
      "background work"
    );
    await waitFor(() => client.calls.includes("send"), "the turn to start");
    assert.deepStrictEqual(
      values.slice(marker),
      [],
      "a running background tab must not change the active tab's value"
    );

    releaseSend();
    await sending;
    assert.deepStrictEqual(
      values.slice(marker),
      [],
      "the active tab keeps its value while a background tab completes"
    );
  });

  test("isolated process mode reflects each session's own client", async () => {
    const clients: any[] = [];
    const pool = new AgentPool({
      clientFactory: () => {
        const client = createForkClient({ loadSession: false });
        clients.push(client);
        return client;
      },
      agentConfigResolver: (agentId) => ({
        id: agentId,
        name: agentId,
        command: "mock",
        args: [],
        processMode: "isolated",
      }),
    });
    await pool.getSessionClient("iso", "/test", "t1");
    await pool.getSessionClient("iso", "/test", "t2");
    assert.strictEqual(clients.length, 2);

    // First tab's process died; the second is still healthy.
    clients[0]._setConnected(false);

    const { provider, last, send, values } = createContextProvider({
      pool,
      tabs: [
        { sessionId: "t1", agentId: "iso" },
        { sessionId: "t2", agentId: "iso" },
      ],
      activeSessionId: "t1",
    });
    assert.strictEqual(last(), false, "disconnected isolated client");

    await send({ type: "switchSession", sessionId: "t2" });
    assert.strictEqual(last(), true, "connected isolated client");

    // Closing the active tab must not overshoot: no `true -> false -> true`.
    const marker = values.length;
    await provider.closeSession("iso", "t2");
    assert.deepStrictEqual(
      values.slice(marker),
      [false],
      "switch to the remaining (disconnected) tab in one step"
    );
    provider.dispose();
    pool.dispose();
  });

  test("stays hidden while a history session loads and mirrors fork support after", async () => {
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const client = createForkClient({ loadSession: true, loadGate });
    const { provider, last, values } = createContextProvider({ client });
    const marker = values.length;

    const loading = provider.loadHistorySession("h1", "test-agent");
    await waitFor(() => client.calls.includes("load:h1"), "the load RPC");
    const tab = (provider as any).openSessions.get("h1");
    assert.ok(tab?.isLoading, "tab is created and still loading");
    assert.strictEqual(last(), false, "hidden during the load");

    releaseLoad();
    await loading;
    assert.deepStrictEqual(
      values.slice(marker),
      [true],
      "exactly one transition, once the load succeeded"
    );
  });

  test("stays hidden when the history load fails and records the tab error", async () => {
    const client = createForkClient({ loadSession: true, loadFails: true });
    const { provider, last } = createContextProvider({ client });

    await provider.loadHistorySession("h1", "test-agent");

    const tab = (provider as any).openSessions.get("h1");
    assert.ok(tab.error, "failed load must set tab.error");
    assert.strictEqual(last(), false, "failed load must not enable the button");
  });

  test("closing the last tab clears the active session and hides the button", async () => {
    const client = createForkClient({ loadSession: false });
    const { provider, last, values } = createContextProvider({
      client,
      tabs: [{ sessionId: "only" }],
      activeSessionId: "only",
    });
    assert.strictEqual(last(), true);

    // Keep the auto-created replacement out of the picture so the empty state
    // (activeSessionId === null) stays observable.
    (provider as any).createNewSession = async () => ({ sessionId: "stub" });

    const marker = values.length;
    await provider.closeSession("test-agent", "only");
    assert.strictEqual((provider as any).activeSessionId, null);
    assert.strictEqual((provider as any).openSessions.size, 0);
    assert.deepStrictEqual(values.slice(marker), [false]);
  });

  test("deleting the active history session switches to the remaining tab", async () => {
    const forkClient = createForkClient({ loadSession: false });
    const noForkClient = createForkClient({ loadSession: false, fork: false });
    const pool = new AgentPool({
      clientFactory: (config) =>
        config.id === "no-fork-agent" ? noForkClient : forkClient,
    });
    await pool.getSessionClient("test-agent", "/test", "b");
    await pool.getSessionClient("no-fork-agent", "/test", "a");

    const { provider, last, values } = createContextProvider({
      pool,
      tabs: [
        { sessionId: "a", agentId: "no-fork-agent" },
        { sessionId: "b", agentId: "test-agent" },
      ],
      activeSessionId: "b",
    });
    assert.strictEqual(last(), true);

    const marker = values.length;
    await provider.deleteHistorySession("test-agent", "b");
    assert.strictEqual((provider as any).activeSessionId, "a");
    assert.deepStrictEqual(values.slice(marker), [false]);
    pool.dispose();
  });

  test("deleting a history session that is not open leaves the context untouched", async () => {
    const client = createForkClient({ loadSession: false });
    const { provider, last, values } = createContextProvider({
      client,
      tabs: [{ sessionId: "a" }],
      activeSessionId: "a",
    });
    assert.strictEqual(last(), true);

    const marker = values.length;
    await provider.deleteHistorySession("test-agent", "never-opened");
    assert.strictEqual(last(), true);
    assert.strictEqual(values.length, marker);
  });

  test("fork reconnects a disconnected but initialized client", async () => {
    const client = createForkClient({ loadSession: false, connected: false });
    const { provider, last } = createContextProvider({
      client,
      tabs: [{ sessionId: "orig-session" }],
      activeSessionId: "orig-session",
    });
    // No live connection, so the button stays hidden...
    assert.strictEqual(last(), false);

    // ...but `forkSession()` intentionally tolerates a reconnect-on-demand.
    await provider.forkSession("orig-session");
    assert.ok(
      client.calls.includes("fork:orig-session"),
      "fork must run after the client reconnected"
    );
  });

  test("hides during fork, restores the source tab, and rejects concurrent forks", async () => {
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    const client = createForkClient({ loadSession: false, forkGate });
    const { provider, last, send } = createContextProvider({
      client,
      tabs: [{ sessionId: "orig-session" }],
      activeSessionId: "orig-session",
    });
    assert.strictEqual(last(), true);

    const forking = provider.forkSession("orig-session");
    await waitFor(
      () => (provider as any).pendingForks.has("orig-session"),
      "the fork RPC to start"
    );
    assert.strictEqual(last(), false, "hidden while forking");

    await assert.rejects(async () => {
      await provider.forkSession("orig-session");
    }, /Session is busy|No session available to fork/);

    releaseFork();
    await forking;
    assert.strictEqual(last(), false, "the fresh fork tab is a new session");

    const forked = Array.from(
      ((provider as any).openSessions as Map<string, any>).keys()
    ).find((id) => id === "forked-session-1");
    assert.ok(forked, "forked tab must be open");
    assert.strictEqual(
      (provider as any).openSessions.get("forked-session-1").newSession,
      true
    );

    await send({ type: "switchSession", sessionId: "orig-session" });
    assert.strictEqual(last(), true, "source tab is forkable again");
  });

  test("survives a setContextFn that throws synchronously", () => {
    let calls = 0;
    const provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/test"),
      createForkClient({ loadSession: false }) as any,
      new MockMemento(),
      NOOP_NOTIFICATION_SPEC,
      () => {
        calls += 1;
        throw new Error("setContext unavailable");
      }
    );
    contextProviders.push(provider);
    (provider as any).agentPool.getDefaultClient("test-agent");
    (provider as any).openSessions.set("s1", {
      sessionId: "s1",
      agentId: "test-agent",
      agentName: "Test Agent",
      title: "s1",
      isLoading: false,
    });
    (provider as any).activeSessionId = "s1";

    assert.doesNotThrow(() => (provider as any).syncForkContext());
    assert.strictEqual(calls, 2, "initial false plus the forkable true");
  });

  test("reports a not-connected agent for an uninitialized client, not missing fork support", async () => {
    const client = createForkClient({
      loadSession: false,
      connected: false,
      hasCapabilities: false,
    });
    const { provider } = createContextProvider({
      client,
      tabs: [{ sessionId: "orig-session" }],
      activeSessionId: "orig-session",
    });

    await assert.rejects(async () => {
      await provider.forkSession("orig-session");
    }, /Agent "test-agent" is not connected/);
  });

  test("deduplicates unchanged values and stops after dispose", async () => {
    const client = createForkClient({ loadSession: false });
    const { provider, values, last, send } = createContextProvider({
      client,
      tabs: [{ sessionId: "a" }, { sessionId: "b", newSession: true }],
      activeSessionId: "a",
    });
    assert.strictEqual(last(), true);

    const marker = values.length;
    await send({ type: "switchSession", sessionId: "a" });
    assert.strictEqual(values.length, marker, "same value must not re-emit");

    provider.dispose();
    (provider as any).activeSessionId = "b";
    (provider as any).syncForkContext();
    assert.strictEqual(values.length, marker, "no updates after dispose");
  });

  test("resolveWebviewView tolerates a minimal WebviewView mock and syncs the first frame", () => {
    const client = createForkClient({ loadSession: false });
    const values: boolean[] = [];
    const provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/test"),
      client as any,
      new MockMemento(),
      NOOP_NOTIFICATION_SPEC,
      (_key: string, value: boolean) => {
        values.push(value);
      }
    );
    (provider as any).agentPool.getDefaultClient("test-agent");
    (provider as any).openSessions.set("s1", {
      sessionId: "s1",
      agentId: "test-agent",
      agentName: "Test Agent",
      title: "s1",
      isLoading: false,
    });
    (provider as any).activeSessionId = "s1";

    // `chat.test.ts` passes a view without onDidChangeVisibility/onDidDispose.
    const fakeView: any = {
      webview: {
        options: {},
        html: "",
        onDidReceiveMessage: () => ({ dispose() {} }),
        asWebviewUri: (uri: vscode.Uri) => uri,
        cspSource: "mock-csp",
      },
    };

    assert.doesNotThrow(() =>
      provider.resolveWebviewView(fakeView, {} as any, {} as any)
    );
    assert.strictEqual(values[values.length - 1], true);
  });

  test("package.json gates the view/title Fork button on canForkSession", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")
    );
    const titleEntry = pkg.contributes.menus["view/title"].find(
      (item: any) => item.command === "vscode-acp-chat.forkSession"
    );
    assert.ok(titleEntry, "view/title entry must exist");
    assert.strictEqual(
      titleEntry.when,
      "view == vscode-acp-chat.chatView && vscode-acp-chat.canForkSession"
    );

    const paletteEntry = pkg.contributes.menus.commandPalette.find(
      (item: any) => item.command === "vscode-acp-chat.forkSession"
    );
    assert.strictEqual(
      paletteEntry?.when,
      "true",
      "command palette entry stays discoverable"
    );
  });
});
