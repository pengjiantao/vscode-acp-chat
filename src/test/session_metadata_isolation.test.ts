/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from "assert";
import { JSDOM } from "jsdom";
import { WebviewController } from "../views/webview/main";
import type { AvailableCommand } from "../views/webview/types";
import type { VsCodeApi } from "../views/webview/types";

suite("Session Metadata Isolation Test Suite", () => {
  let dom: JSDOM;
  let document: Document;
  let window: Window;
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

    const mockVsCode: VsCodeApi = {
      postMessage: () => undefined,
      getState: () => undefined,
      setState: (s) => s,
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

  function createSession(sessionId: string, agentId: string): void {
    controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId,
        agentId,
        agentName: agentId,
        title: sessionId,
      },
    });
  }

  function metadataFor(
    sessionId: string,
    agentId: string,
    overrides: Partial<any> = {}
  ): any {
    return {
      type: "sessionMetadata",
      sessionId,
      agentId,
      modes: {
        availableModes: [{ id: "mode-1", name: "Mode One" }],
        currentModeId: "mode-1",
      },
      models: {
        availableModels: [{ modelId: "model-1", name: "Model One" }],
        currentModelId: "model-1",
      },
      genericConfigOptions: [
        {
          id: "thought_level",
          name: "Thought Level",
          category: "thought_level",
          options: [
            { value: "high", name: "High" },
            { value: "low", name: "Low" },
          ],
          currentValue: "high",
        },
      ],
      commands: [{ name: "cmd-one" }] as AvailableCommand[],
      starredModels: [],
      ...overrides,
    };
  }

  function visibleLabels(): { mode: string | null; model: string | null } {
    const mode = document.querySelector(
      "#mode-dropdown .selected-label"
    ) as HTMLElement | null;
    const model = document.querySelector(
      "#model-dropdown .selected-label"
    ) as HTMLElement | null;
    return {
      mode: mode?.textContent ?? null,
      model: model?.textContent ?? null,
    };
  }

  function activeCommands(): string[] {
    const autocomplete = (controller.inputPanel as any).autocomplete;
    return (autocomplete.availableCommands as AvailableCommand[]).map(
      (c) => c.name
    );
  }

  test("background sessionMetadata does not overwrite the active session's toolbar and is restored on switch", () => {
    // Session 1 is active and its toolbar is populated.
    createSession("session-1", "agent-one");
    controller.handleMessage(metadataFor("session-1", "agent-one"));
    assert.deepStrictEqual(visibleLabels(), {
      mode: "Mode One",
      model: "Model One",
    });

    // A second tab is created (becomes active) and the user switches back
    // to session 1 — exactly the state while agent-two is still starting.
    createSession("session-2", "agent-two");
    controller.switchActiveSession("session-1");

    // Session 2's metadata arrives while session 1 is active (background).
    controller.handleMessage(
      metadataFor("session-2", "agent-two", {
        modes: {
          availableModes: [{ id: "mode-2", name: "Mode Two" }],
          currentModeId: "mode-2",
        },
        models: {
          availableModels: [{ modelId: "model-2", name: "Model Two" }],
          currentModelId: "model-2",
        },
        genericConfigOptions: [],
        commands: [{ name: "cmd-two" }],
      })
    );

    // The visible toolbar must still show session 1's metadata.
    assert.deepStrictEqual(visibleLabels(), {
      mode: "Mode One",
      model: "Model One",
    });
    assert.ok(
      document.querySelector(
        '#config-options-container [data-config-id="thought_level"]'
      ),
      "session 1's generic config option must remain rendered"
    );

    // Switching to session 2 must render session 2's cached metadata.
    controller.switchActiveSession("session-2");
    assert.deepStrictEqual(visibleLabels(), {
      mode: "Mode Two",
      model: "Model Two",
    });
    assert.strictEqual(
      document.querySelector(
        '#config-options-container [data-config-id="thought_level"]'
      ),
      null,
      "session 2 has no generic config options"
    );
  });

  test("background sessionMetadata commands do not overwrite the active session's command list", () => {
    createSession("session-1", "agent-one");
    controller.handleMessage(metadataFor("session-1", "agent-one"));
    assert.deepStrictEqual(activeCommands(), ["cmd-one"]);

    createSession("session-2", "agent-two");
    controller.switchActiveSession("session-1");

    controller.handleMessage(
      metadataFor("session-2", "agent-two", {
        commands: [{ name: "cmd-two" }],
      })
    );

    assert.deepStrictEqual(
      activeCommands(),
      ["cmd-one"],
      "background session commands must not leak into the active session"
    );
  });

  test("standalone availableCommands from a background session does not overwrite the active session's command list", () => {
    createSession("session-1", "agent-one");
    controller.handleMessage(metadataFor("session-1", "agent-one"));
    assert.deepStrictEqual(activeCommands(), ["cmd-one"]);

    createSession("session-2", "agent-two");
    controller.switchActiveSession("session-1");

    controller.handleMessage({
      type: "availableCommands",
      sessionId: "session-2",
      agentId: "agent-two",
      commands: [{ name: "cmd-two" }],
    });

    assert.deepStrictEqual(activeCommands(), ["cmd-one"]);
  });

  test("switching tabs restores each session's cached slash commands without waiting for the host", () => {
    createSession("session-1", "agent-one");
    controller.handleMessage(metadataFor("session-1", "agent-one"));

    // Session 2 receives its own metadata while it is active.
    createSession("session-2", "agent-two");
    controller.handleMessage(
      metadataFor("session-2", "agent-two", {
        commands: [{ name: "cmd-two" }],
      })
    );
    assert.deepStrictEqual(activeCommands(), ["cmd-two"]);

    // Switching back to session 1 must restore session 1's commands…
    controller.switchActiveSession("session-1");
    assert.deepStrictEqual(activeCommands(), ["cmd-one"]);

    // …and switching to session 2 must restore session 2's commands.
    controller.switchActiveSession("session-2");
    assert.deepStrictEqual(activeCommands(), ["cmd-two"]);
  });

  test("errors carrying a background sessionId are appended to that session's transcript, not the active one", () => {
    createSession("session-1", "agent-one");
    createSession("session-2", "agent-two");
    controller.switchActiveSession("session-1");

    controller.handleMessage({
      type: "error",
      sessionId: "session-2",
      agentId: "agent-two",
      text: "Failed to create session: boom",
    });

    const session1Container = document.querySelector(
      '.session-messages-content[data-session-id="session-1"]'
    );
    const session2Container = document.querySelector(
      '.session-messages-content[data-session-id="session-2"]'
    );

    assert.ok(session2Container, "session 2 container must exist");
    assert.ok(
      session2Container.textContent?.includes("Failed to create session: boom"),
      "error must land in the session it belongs to"
    );
    assert.ok(
      !session1Container?.textContent?.includes(
        "Failed to create session: boom"
      ),
      "active session transcript must not show another session's error"
    );
  });

  test("agentError carrying a background sessionId is appended to that session's transcript, not the active one", () => {
    createSession("session-1", "agent-one");
    createSession("session-2", "agent-two");
    controller.switchActiveSession("session-1");

    controller.handleMessage({
      type: "agentError",
      agentId: "agent-two",
      sessionId: "session-2",
      text: "[agent-two] fatal: boom",
    });

    const session1Container = document.querySelector(
      '.session-messages-content[data-session-id="session-1"]'
    );
    const session2Container = document.querySelector(
      '.session-messages-content[data-session-id="session-2"]'
    );

    assert.ok(session2Container, "session 2 container must exist");
    assert.ok(
      session2Container.textContent?.includes("fatal: boom"),
      "agentError must land in the session it belongs to"
    );
    assert.ok(
      !session1Container?.textContent?.includes("fatal: boom"),
      "active session transcript must not show another session's agentError"
    );
  });

  test("agentError without a sessionId still lands in the active session's transcript", () => {
    createSession("session-1", "agent-one");

    controller.handleMessage({
      type: "agentError",
      agentId: "agent-one",
      text: "[agent-one] fatal: boom",
    });

    const session1Container = document.querySelector(
      '.session-messages-content[data-session-id="session-1"]'
    );
    assert.ok(
      session1Container?.textContent?.includes("fatal: boom"),
      "sessionId-less agentError falls back to the active session"
    );
  });
});
