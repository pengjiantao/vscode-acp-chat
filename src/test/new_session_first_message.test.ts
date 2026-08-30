/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from "assert";
import { JSDOM } from "jsdom";
import { WebviewController } from "../views/webview/main";
import type { VsCodeApi } from "../views/webview/types";

suite("New session first message visibility", () => {
  let dom: JSDOM;
  let document: Document;
  let window: Window;
  let mockVsCode: VsCodeApi & { _getMessages: () => any[] };
  let controller: WebviewController;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
</head>
<body>
  <div id="welcome-view" class="welcome-view">
    <div class="welcome-logo" role="img" aria-label="VSCode ACP Logo"></div>
    <h3>Welcome to VSCode ACP</h3>
  </div>

  <div id="agent-plan-container"></div>

  <div id="messages-container">
    <div id="messages"></div>
  </div>

  <div id="typing-indicator">
    <div class="zed-loader">
      <div></div><div></div><div></div><div></div>
    </div>
  </div>

  <div id="diff-summary-container"></div>

  <div id="chat-input-area">
    <div id="input-container">
      <div id="command-autocomplete" role="listbox"></div>
      <div id="history-popup" role="listbox"></div>
      <div id="input" contenteditable="true"></div>
    </div>
    <div id="options-bar">
      <div id="left-options">
        <button id="attach-image">Attach</button>
        <div class="custom-dropdown" id="mode-dropdown">
          <div class="dropdown-trigger">
            <span class="selected-label"></span>
          </div>
          <div class="dropdown-popover"></div>
        </div>
        <div class="custom-dropdown" id="model-dropdown">
          <div class="dropdown-trigger">
            <span class="selected-label"></span>
          </div>
          <div class="dropdown-popover"></div>
        </div>
        <div id="config-options-container"></div>
        <div id="context-usage-ring" class="context-usage" hidden>
          <svg viewBox="0 0 18 18" width="18" height="18" role="img">
            <circle class="context-usage__bg" cx="9" cy="9" r="7"></circle>
            <circle class="context-usage__fg" cx="9" cy="9" r="7" transform="rotate(-90 9 9)"></circle>
          </svg>
        </div>
      </div>
      <div id="right-options">
        <button id="send">Send</button>
        <button id="stop">Stop</button>
      </div>
    </div>
  </div>
  <div id="image-preview-popover">
    <img src="">
  </div>
</body>
</html>`;

  setup(() => {
    dom = new JSDOM(html, {
      url: "http://localhost",
      runScripts: "dangerously",
    });
    document = dom.window.document;
    window = dom.window as unknown as Window;

    const messages: any[] = [];
    mockVsCode = {
      postMessage: (msg: any) => messages.push(msg),
      getState: () => undefined,
      setState: (s) => s,
      _getMessages: () => messages,
    };

    (window as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
      return setTimeout(() => cb(Date.now()), 0) as unknown as number;
    };
    (window as any).cancelAnimationFrame = (id: number) => clearTimeout(id);

    controller = new WebviewController(mockVsCode, document, window);
  });

  teardown(() => {
    dom.window.close();
  });

  /** Inner per-session transcript container of the given session. */
  function sessionContainer(sessionId: string): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      `.session-messages-content[data-session-id="${sessionId}"]`
    );
  }

  test("first message in brand-new session is visible", async () => {
    // --- Host: user clicks "+" → createNewSession → posts sessionCreated
    await controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId: "pending-t1",
        agentId: "claude",
        agentName: "Claude",
        title: "New session",
        isLoading: true,
        loadingTitle: "Starting agent...",
        newSession: true,
      },
    } as any);

    // Webview auto-selects the temp tab (tab-bar onTabSelect) — verify.
    const posted = mockVsCode._getMessages();
    assert.ok(
      posted.some(
        (m) => m.type === "switchSession" && m.sessionId === "pending-t1"
      ),
      "webview should switch to the new temp tab"
    );

    // --- Host: agent session created → posts sessionIdChanged
    await controller.handleMessage({
      type: "sessionIdChanged",
      oldSessionId: "pending-t1",
      newSessionId: "real-1",
      session: {
        sessionId: "real-1",
        agentId: "claude",
        agentName: "Claude",
        title: "Session real-1",
        isLoading: false,
        newSession: true,
      },
    } as any);

    // Regression guard: the migrated container must be visible right after
    // the id migration (it was display:none under the temp key when the
    // store's watchActive toggled visibility ahead of the DOM migration).
    assert.strictEqual(
      sessionContainer("real-1")?.style.display,
      "flex",
      "migrated session container must be visible"
    );
    assert.strictEqual(
      document.querySelectorAll(".session-messages-content").length,
      1,
      "exactly one transcript container after migration"
    );

    // --- Host: user's send resolved → sessionUpdated + userMessage + stream
    await controller.handleMessage({
      type: "sessionUpdated",
      agentId: "claude",
      sessionId: "real-1",
      title: "hello",
      newSession: false,
    } as any);
    await controller.handleMessage({
      type: "userMessage",
      agentId: "claude",
      sessionId: "real-1",
      text: "hello world",
    } as any);

    await controller.handleMessage({
      type: "streamStart",
      agentId: "claude",
      sessionId: "real-1",
    } as any);
    await controller.handleMessage({
      type: "streamChunk",
      agentId: "claude",
      sessionId: "real-1",
      text: "Hi there!",
      messageId: "m1",
    } as any);
    await controller.handleMessage({
      type: "streamEnd",
      agentId: "claude",
      sessionId: "real-1",
      stopReason: "end_turn",
    } as any);

    // The user message must sit in a fully visible chain: welcome hidden,
    // outer container shown, and its session container shown.
    const welcome = document.getElementById("welcome-view")!;
    const outer = document.getElementById("messages-container")!;
    const userMsg = Array.from(
      document.querySelectorAll(".message.user")
    ) as HTMLElement[];
    assert.strictEqual(userMsg.length, 1, "one user message in DOM");
    assert.strictEqual(welcome.style.display, "none", "welcome view hidden");
    assert.strictEqual(outer.style.display, "flex", "outer container visible");

    const inner = userMsg[0].closest(
      ".session-messages-content"
    ) as HTMLElement;
    assert.ok(inner, "user message inside a session container");
    assert.strictEqual(inner.getAttribute("data-session-id"), "real-1");
    assert.strictEqual(
      inner.style.display,
      "flex",
      "session container visible"
    );
  });
});
