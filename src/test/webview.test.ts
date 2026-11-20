/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { JSDOM, DOMWindow } from "jsdom";
import { WebviewController, initWebview } from "../views/webview/main";
import {
  getRequiredElement,
  isEditableElement,
  isClickOnSelection,
} from "../views/webview/widget/dom";
import { StatePersistenceService } from "../views/webview/state-persistence";
import { renderDiff } from "../views/webview/widget/diff-render";
import type {
  VsCodeApi,
  WebviewElements,
  Mention,
  CompactionUpdateMessage,
  NoticeMessage,
  ElicitationRequestMessage,
} from "../views/webview/types";
import { ansiToHtml, hasAnsiCodes } from "../views/webview/ansi-render";
import { escapeHtml } from "../views/webview/html-utils";
import {
  renderToolSummary,
  renderToolDetails,
  getToolKindIcon,
} from "../views/webview/tool-render";
import { computeLineDiff } from "../utils/diff";
import { EventBus } from "../views/webview/event-bus";
import { TooltipManager } from "../views/webview/widget/tooltip";
import {
  hasUnclosedFence,
  highlightCodeBlocks,
  marked,
} from "../views/webview/marked-config";

function createMockVsCodeApi(): VsCodeApi & {
  _getMessages: () => unknown[];
  _clearMessages: () => void;
} {
  let state: Record<string, unknown> = {};
  const messages: unknown[] = [];

  return {
    postMessage: (message: unknown) => {
      messages.push(message);
    },
    getState: <T>() => state as T,
    setState: <T>(newState: T) => {
      state = newState as Record<string, unknown>;
      return newState;
    },
    _getMessages: () => messages,
    _clearMessages: () => {
      messages.length = 0;
    },
  };
}

function createWebviewHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
</head>
<body>
  <div id="welcome-view" class="welcome-view">
    <div class="welcome-logo" style="mask-image: url(logo.svg); -webkit-mask-image: url(logo.svg);" role="img" aria-label="VSCode ACP Logo"></div>
    <h3>Welcome to VSCode ACP</h3>
    <div class="welcome-actions">
      <button type="button" class="welcome-action-btn" data-welcome-action="installAgents">Install / Manage Agents</button>
      <button type="button" class="welcome-action-btn" data-welcome-action="selectAgent">Select Agent</button>
    </div>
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
}

function getElements(doc: Document): WebviewElements {
  const messageList = {
    containerEl: getRequiredElement(doc, "messages-container"),
    messagesEl: getRequiredElement(doc, "messages"),
    typingIndicatorEl: getRequiredElement(doc, "typing-indicator"),
    welcomeView: getRequiredElement(doc, "welcome-view"),
  };

  const sessionToolbar = {
    modeDropdown: getRequiredElement(doc, "mode-dropdown"),
    modelDropdown: getRequiredElement(doc, "model-dropdown"),
    configOptionsContainer: getRequiredElement(doc, "config-options-container"),
    contextUsageRing: getRequiredElement<HTMLDivElement>(
      doc,
      "context-usage-ring"
    ),
  };

  const inputPanel = {
    inputEl: getRequiredElement(doc, "input"),
    commandAutocomplete: getRequiredElement(doc, "command-autocomplete"),
    historyPopup: getRequiredElement(doc, "history-popup"),
    attachImageBtn: getRequiredElement<HTMLButtonElement>(doc, "attach-image"),
    imagePreviewPopover: getRequiredElement(doc, "image-preview-popover"),
    sendBtn: getRequiredElement<HTMLButtonElement>(doc, "send"),
    stopBtn: getRequiredElement<HTMLButtonElement>(doc, "stop"),
    toolbar: sessionToolbar,
  };

  const auxiliaryPanels = {
    planContainer: getRequiredElement(doc, "agent-plan-container"),
    diffSummaryContainer: getRequiredElement(doc, "diff-summary-container"),
  };

  return {
    messageList,
    inputPanel,
    sessionToolbar,
    auxiliaryPanels,

    messagesContainerEl: messageList.containerEl,
    messagesEl: messageList.messagesEl,
    inputEl: inputPanel.inputEl,
    attachImageBtn: inputPanel.attachImageBtn,
    imagePreviewPopover: inputPanel.imagePreviewPopover,
    sendBtn: inputPanel.sendBtn,
    stopBtn: inputPanel.stopBtn,
    modeDropdown: sessionToolbar.modeDropdown,
    modelDropdown: sessionToolbar.modelDropdown,
    configOptionsContainer: sessionToolbar.configOptionsContainer,
    contextUsageRing: sessionToolbar.contextUsageRing,
    welcomeView: messageList.welcomeView,
    commandAutocomplete: inputPanel.commandAutocomplete,
    planContainer: auxiliaryPanels.planContainer,
    typingIndicatorEl: messageList.typingIndicatorEl,
    diffSummaryContainer: auxiliaryPanels.diffSummaryContainer,
  };
}

suite("Webview", () => {
  function setupController() {
    const dom = new JSDOM(createWebviewHTML(), {
      runScripts: "dangerously",
      url: "https://localhost",
    });
    const doc = dom.window.document;
    const window = dom.window;
    const mockVsCode = createMockVsCodeApi();
    const elements = getElements(doc);
    (global as any).Node = window.Node;
    (global as any).NodeFilter = window.NodeFilter;
    const controller = new WebviewController(
      mockVsCode,
      doc,
      window as unknown as Window
    );
    return { controller, elements, doc, window, mockVsCode };
  }

  /** Simulate the host creating the first session so session-bound messages carry definite ids. */
  function establishSession(controller: WebviewController): void {
    controller.handleMessage({
      type: "sessionCreated",
      session: {
        sessionId: "session-1",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Test Session",
      },
    });
  }

  suite("escapeHtml", () => {
    test("escapes ampersands", () => {
      assert.strictEqual(escapeHtml("foo & bar"), "foo &amp; bar");
    });

    test("escapes less than", () => {
      assert.strictEqual(escapeHtml("a < b"), "a &lt; b");
    });

    test("escapes greater than", () => {
      assert.strictEqual(escapeHtml("a > b"), "a &gt; b");
    });

    test("escapes all special characters together", () => {
      assert.strictEqual(
        escapeHtml("<script>alert('xss')</script>"),
        "&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"
      );
    });

    test("escapes double quotes", () => {
      assert.strictEqual(
        escapeHtml('a "quoted" string'),
        "a &quot;quoted&quot; string"
      );
    });

    test("escapes single quotes", () => {
      assert.strictEqual(escapeHtml("it's"), "it&#39;s");
    });

    test("returns empty string for empty input", () => {
      assert.strictEqual(escapeHtml(""), "");
    });

    test("preserves normal text", () => {
      assert.strictEqual(escapeHtml("Hello World"), "Hello World");
    });
  });

  suite("EventBus", () => {
    test("on/emit invokes handler with correct payload", () => {
      const bus = new EventBus<{ test: string }>();
      let received = "";
      bus.on("test", (payload) => {
        received = payload;
      });
      bus.emit("test", "hello");
      assert.strictEqual(received, "hello");
    });

    test("emit with no listeners does not throw", () => {
      const bus = new EventBus<{ test: string }>();
      assert.doesNotThrow(() => bus.emit("test", "hello"));
    });

    test("multiple handlers are all invoked", () => {
      const bus = new EventBus<{ test: number }>();
      const calls: number[] = [];
      bus.on("test", (v) => calls.push(v));
      bus.on("test", (v) => calls.push(v + 1));
      bus.emit("test", 10);
      assert.deepStrictEqual(calls, [10, 11]);
    });

    test("off removes a specific handler", () => {
      const bus = new EventBus<{ test: string }>();
      const calls: string[] = [];
      const handler1 = (v: string) => calls.push("h1:" + v);
      const handler2 = (v: string) => calls.push("h2:" + v);
      bus.on("test", handler1);
      bus.on("test", handler2);
      bus.off("test", handler1);
      bus.emit("test", "x");
      assert.deepStrictEqual(calls, ["h2:x"]);
    });

    test("off for unregistered handler is a no-op", () => {
      const bus = new EventBus<{ test: string }>();
      assert.doesNotThrow(() => bus.off("test", () => {}));
    });

    test("same handler is only added once (Set)", () => {
      const bus = new EventBus<{ test: number }>();
      let count = 0;
      const handler = () => {
        count++;
      };
      bus.on("test", handler);
      bus.on("test", handler);
      bus.emit("test", 0);
      assert.strictEqual(count, 1);
    });

    test("different events are independent", () => {
      const bus = new EventBus<{ a: string; b: string }>();
      const calls: string[] = [];
      bus.on("a", (v) => calls.push("a:" + v));
      bus.on("b", (v) => calls.push("b:" + v));
      bus.emit("a", "1");
      assert.deepStrictEqual(calls, ["a:1"]);
    });

    test("handlers are invoked synchronously in registration order", () => {
      const bus = new EventBus<{ test: number }>();
      const order: number[] = [];
      bus.on("test", () => order.push(1));
      bus.on("test", () => order.push(2));
      bus.on("test", () => order.push(3));
      bus.emit("test", 0);
      assert.deepStrictEqual(order, [1, 2, 3]);
    });
  });

  suite("renderToolSummary", () => {
    test("renders running tool summary without spinner (spinner managed in DOM)", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "bash",
        kind: "execute",
        status: "in_progress",
      });
      // Spinner is now managed separately in the DOM, not in renderToolSummary
      assert.ok(!html.includes("codicon-loading"));
      assert.ok(html.includes("bash"));
    });

    test("renders completed tool without status icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "read_file",
        kind: "read",
        status: "completed",
        rawInput: { path: "path/to/file" },
      });
      assert.ok(!html.includes("codicon-check"));
      assert.ok(!html.includes("codicon-close"));
      assert.ok(html.includes("Read:"));
      assert.ok(html.includes("path/to/file"));
    });

    test("renders failed tool summary without status icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "write_file",
        kind: "edit",
        status: "failed",
        rawInput: { path: "test.txt" },
      });
      assert.ok(!html.includes("codicon-check"));
      assert.ok(!html.includes("codicon-close"));
      assert.ok(html.includes("Edit:"));
    });

    test("escapes tool title to prevent XSS", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "<script>alert(1)</script>",
        status: "in_progress",
      });
      assert.ok(html.includes("&lt;script&gt;"));
      assert.ok(!html.includes("<script>alert"));
    });

    test("shows duration when provided", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "test",
        kind: "execute",
        status: "completed",
        duration: 1500,
      });
      assert.ok(html.includes("1.5s"));
    });

    test("renders edit tool with correct label", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "src/file.ts",
        kind: "edit",
        status: "completed",
        rawInput: { path: "src/file.ts" },
      });
      assert.ok(html.includes("<strong>Edit:</strong>"));
      assert.ok(html.includes("src/file.ts"));
    });

    test("renders read tool with correct label", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "config.json",
        kind: "read",
        status: "completed",
        rawInput: { path: "config.json" },
      });
      assert.ok(html.includes("<strong>Read:</strong>"));
      assert.ok(html.includes("config.json"));
    });

    test("renders read tool with line range from offset and limit", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "main.ts",
        kind: "read",
        status: "completed",
        rawInput: { path: "main.ts", offset: 100, limit: 100 },
      });
      assert.ok(html.includes("(lines 101-200)"));
      assert.ok(!html.includes("(100 lines)"));
    });

    test("renders read tool with limit only", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "main.ts",
        kind: "read",
        status: "completed",
        rawInput: { path: "main.ts", limit: 50 },
      });
      assert.ok(html.includes("(lines 1-50)"));
    });

    test("renders read tool without offset or limit", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "main.ts",
        kind: "read",
        status: "completed",
        rawInput: { path: "main.ts" },
      });
      assert.ok(html.includes("<strong>Read:</strong>"));
      assert.ok(!html.includes("lines"));
    });

    test("renders read tool without line range when limit is 0", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "main.ts",
        kind: "read",
        status: "completed",
        rawInput: { path: "main.ts", limit: 0 },
      });
      assert.ok(html.includes("<strong>Read:</strong>"));
      assert.ok(!html.includes("lines"));
    });

    test("renders search tool with correct label", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "function test",
        kind: "search",
        status: "completed",
        rawInput: { pattern: "function test" },
      });
      assert.ok(html.includes("<strong>Search:</strong>"));
      assert.ok(html.includes('"function test"'));
    });
  });

  suite("renderToolDetails", () => {
    test("renders tool details panel", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "test tool",
        kind: "execute",
        status: "completed",
        rawInput: { command: "npm test", description: "Run tests" },
      });
      assert.ok(html.includes('<div class="io-block">'));
      assert.ok(html.includes("$ npm test"));
    });

    test("renders input parameters in details", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "test",
        kind: "execute",
        status: "completed",
        rawInput: { command: "npm test", cwd: "/project" },
      });
      assert.ok(html.includes('<div class="io-block">'));
      assert.ok(html.includes("$ npm test"));
      assert.ok(html.includes("cwd:"));
    });

    test("renders output in details", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "test",
        kind: "execute",
        status: "completed",
        rawOutput: { output: "All tests passed" },
      });
      assert.ok(html.includes('<div class="io-block">'));
      assert.ok(html.includes("All tests passed"));
    });

    test("renders rawOutput string as output", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "test",
        kind: "execute",
        status: "completed",
        rawOutput: "hello world\n",
      });
      assert.ok(html.includes('<div class="io-block">'));
      assert.ok(html.includes("hello world"));
    });

    test("renders rawOutput text field as output", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "test",
        kind: "execute",
        status: "completed",
        rawOutput: { text: "command output here" },
      });
      assert.ok(html.includes('<div class="io-block">'));
      assert.ok(html.includes("command output here"));
    });

    test("renders terminal output with ANSI support", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "terminal",
        kind: "execute",
        status: "completed",
        terminalOutput: "\x1b[32m✓ Tests passed\x1b[0m",
      });
      assert.ok(html.includes('<div class="io-block">'));
      assert.ok(html.includes('class="tool-output terminal"'));
      assert.ok(html.includes('class="ansi-green"'));
      assert.ok(html.includes("✓ Tests passed"));
    });

    test("escapes HTML in plain output", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "cat",
        kind: "read",
        status: "completed",
        rawOutput: { output: "<script>alert('xss')</script>" },
      });
      assert.ok(html.includes("&lt;script&gt;"));
      assert.ok(!html.includes("<script>"));
    });

    test("renders empty details panel when only locations provided", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "file",
        kind: "read",
        status: "completed",
        locations: [{ path: "/src/test.ts", line: 42 }],
      });
      assert.ok(html.includes("tool-details-panel"));
    });

    test("renders intent/description in details", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "test",
        kind: "execute",
        status: "completed",
        rawInput: { description: "Running unit tests" },
      });
      // Execute tools should use IO block
      assert.ok(html.includes('<div class="io-block">'));
      assert.ok(html.includes("Running unit tests"));
    });

    test("edit tool: does not duplicate output when both content and terminalOutput are provided", () => {
      const html = renderToolDetails({
        toolCallId: "tool-edit-1",
        title: "Edit: /src/file.ts",
        kind: "edit",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Successfully edited file: /src/file.ts",
            },
          },
        ],
        terminalOutput: "Successfully edited file: /src/file.ts",
        rawOutput: "Successfully edited file: /src/file.ts",
      });

      assert.ok(html.includes("Successfully edited file: /src/file.ts"));
      // Should only contain one instance of the code-block-wrapper
      const matches = html.match(/class="code-block-wrapper"/g);
      assert.strictEqual(matches ? matches.length : 0, 1);
    });

    test("edit tool: falls back to terminalOutput or rawOutput when content text is absent", () => {
      const html = renderToolDetails({
        toolCallId: "tool-edit-2",
        title: "Edit: /src/file.ts",
        kind: "edit",
        status: "completed",
        terminalOutput: "Successfully edited file via fallback",
      });

      assert.ok(html.includes("Successfully edited file via fallback"));
      const matches = html.match(/class="code-block-wrapper"/g);
      assert.strictEqual(matches ? matches.length : 0, 1);
    });

    test("renders rawOutput as beautified JSON when arbitrary object is provided", () => {
      const html = renderToolDetails({
        toolCallId: "tool-json-1",
        title: "custom tool",
        kind: "other",
        status: "completed",
        rawOutput: { success: true, count: 42, items: ["foo", "bar"] },
      });

      assert.ok(html.includes("&quot;success&quot;: true"));
      assert.ok(html.includes("&quot;count&quot;: 42"));
      assert.ok(html.includes("&quot;foo&quot;"));
    });

    test("edit tool: renders rawOutput as beautified JSON fallback when arbitrary object is provided", () => {
      const html = renderToolDetails({
        toolCallId: "tool-edit-json",
        title: "Edit: /src/file.ts",
        kind: "edit",
        status: "completed",
        rawOutput: { modified: true, linesChanged: 10 },
      });

      assert.ok(html.includes("&quot;modified&quot;: true"));
      assert.ok(html.includes("&quot;linesChanged&quot;: 10"));
      const matches = html.match(/class="code-block-wrapper"/g);
      assert.strictEqual(matches ? matches.length : 0, 1);
    });

    test("renders rawOutput with formatted_output field when present", () => {
      const html = renderToolDetails({
        toolCallId: "tool-formatted",
        title: "test tool",
        kind: "other",
        status: "completed",
        rawOutput: { formatted_output: "Formatted output text" },
      });

      assert.ok(html.includes("Formatted output text"));
    });

    test("renders scalar rawOutput (number and boolean)", () => {
      const htmlNumber = renderToolDetails({
        toolCallId: "tool-num",
        title: "count tool",
        kind: "other",
        status: "completed",
        rawOutput: 12345,
      });
      assert.ok(htmlNumber.includes("12345"));

      const htmlBool = renderToolDetails({
        toolCallId: "tool-bool",
        title: "check tool",
        kind: "other",
        status: "completed",
        rawOutput: false,
      });
      assert.ok(htmlBool.includes("false"));
    });
  });

  suite("TooltipManager", () => {
    test("measures a new tooltip from a neutral position", () => {
      const dom = new JSDOM("<!DOCTYPE html><body></body>", {
        url: "https://localhost",
      });
      const doc = dom.window.document;
      const action = doc.createElement("button");
      const dropdown = doc.createElement("button");
      action.setAttribute("acp-title", "Copy response");
      dropdown.setAttribute(
        "acp-title",
        "Reasoning effort\nHow much reasoning effort the model should use"
      );
      doc.body.append(action, dropdown);

      const originalSetTimeout = global.setTimeout;
      (global as typeof globalThis).setTimeout = ((callback: () => void) => {
        callback();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;

      try {
        new TooltipManager(doc, dom.window as unknown as Window).setup();
        const tooltip = doc.querySelector(".acp-tooltip") as HTMLElement;
        let measuredLeft = "";
        tooltip.getBoundingClientRect = () => {
          measuredLeft = tooltip.style.left;
          return { width: 180, height: 40 } as DOMRect;
        };
        action.getBoundingClientRect = () =>
          ({ left: 20, top: 20, width: 40, height: 20, bottom: 40 }) as DOMRect;
        dropdown.getBoundingClientRect = () =>
          ({
            left: 300,
            top: 300,
            width: 80,
            height: 20,
            bottom: 320,
          }) as DOMRect;

        action.dispatchEvent(
          new dom.window.MouseEvent("mouseover", { bubbles: true })
        );
        tooltip.style.left = "120px";
        dropdown.dispatchEvent(
          new dom.window.MouseEvent("mouseover", { bubbles: true })
        );

        assert.strictEqual(measuredLeft, "0px");
      } finally {
        global.setTimeout = originalSetTimeout;
      }
    });

    test("does not show tooltip if acp-title is removed before 400ms timer fires", () => {
      const dom = new JSDOM("<!DOCTYPE html><body></body>", {
        url: "https://localhost",
      });
      const doc = dom.window.document;
      const button = doc.createElement("button");
      button.setAttribute("acp-title", "Test Title");
      doc.body.appendChild(button);

      let pendingTimerCallback: (() => void) | undefined;
      const originalSetTimeout = global.setTimeout;
      (global as typeof globalThis).setTimeout = ((callback: () => void) => {
        pendingTimerCallback = callback;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;

      try {
        const manager = new TooltipManager(
          doc,
          dom.window as unknown as Window
        );
        manager.setup();

        button.dispatchEvent(
          new dom.window.MouseEvent("mouseover", { bubbles: true })
        );
        assert.ok(pendingTimerCallback, "Timer callback should be scheduled");

        // Simulate acp-title being removed before timer callback fires (e.g. dropdown open)
        button.removeAttribute("acp-title");
        pendingTimerCallback();

        const tooltip = doc.querySelector(".acp-tooltip");
        assert.strictEqual(
          tooltip?.classList.contains("visible"),
          false,
          "Tooltip should not be visible when acp-title was removed before timer callback"
        );
        manager.destroy();
      } finally {
        global.setTimeout = originalSetTimeout;
      }
    });

    test("hides active tooltip on mousedown and unbinds listeners on destroy", () => {
      const dom = new JSDOM("<!DOCTYPE html><body></body>", {
        url: "https://localhost",
      });
      const doc = dom.window.document;
      const button = doc.createElement("button");
      button.setAttribute("acp-title", "Test Title");
      doc.body.appendChild(button);

      const originalSetTimeout = global.setTimeout;
      (global as typeof globalThis).setTimeout = ((callback: () => void) => {
        callback();
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;

      try {
        const manager = new TooltipManager(
          doc,
          dom.window as unknown as Window
        );
        manager.setup();

        button.dispatchEvent(
          new dom.window.MouseEvent("mouseover", { bubbles: true })
        );

        const tooltip = doc.querySelector(".acp-tooltip");
        assert.strictEqual(tooltip?.classList.contains("visible"), true);

        // Dispatch mousedown -> should hide tooltip
        doc.dispatchEvent(
          new dom.window.MouseEvent("mousedown", { bubbles: true })
        );
        assert.strictEqual(tooltip?.classList.contains("visible"), false);

        // Test destroy
        manager.destroy();
        assert.strictEqual(
          doc.querySelector(".acp-tooltip"),
          null,
          "Tooltip element should be removed from DOM on destroy"
        );
      } finally {
        global.setTimeout = originalSetTimeout;
      }
    });

    test("adds acp-title to markdown links for tooltip", () => {
      const markdown1 = "[file link](file:///path/to/file.ts:10-20)";
      const html1 = marked.parse(markdown1) as string;
      assert.ok(html1.includes('acp-title="file:///path/to/file.ts:10-20"'));

      const markdown2 = '[web link](https://example.com "Custom Title")';
      const html2 = marked.parse(markdown2) as string;
      assert.ok(html2.includes('acp-title="Custom Title"'));
    });

    test("escapes attributes in markdown links to prevent XSS", () => {
      const markdown = '[test](https://example.com/foo"bar)';
      const html = marked.parse(markdown) as string;
      assert.ok(!html.includes('href="https://example.com/foo"bar"'));
      assert.ok(html.includes("&quot;"));
    });

    test("filters dangerous URI schemes in markdown links", () => {
      const jsMarkdown = "[click me](javascript:alert(1))";
      const jsHtml = marked.parse(jsMarkdown) as string;
      assert.ok(!jsHtml.includes("<a "));
      assert.ok(jsHtml.includes("click me"));

      const dataMarkdown =
        "[click me](data:text/html,<script>alert(1)</script>)";
      const dataHtml = marked.parse(dataMarkdown) as string;
      assert.ok(!dataHtml.includes("<a "));
      assert.ok(dataHtml.includes("click me"));
    });

    test("filters dangerous URI schemes in markdown images", () => {
      const jsHtml = marked.parse("![alt text](javascript:alert(1))") as string;
      assert.ok(!jsHtml.includes("<img "));
      assert.ok(jsHtml.includes("alt text"));

      const dataHtml = marked.parse(
        "![alt text](data:image/png;base64,abc)"
      ) as string;
      assert.ok(dataHtml.includes("<img "));
      assert.ok(dataHtml.includes('src="data:image/png;base64,abc"'));
    });

    test("emits plain tagged code and highlights closed blocks once", () => {
      const dom = new JSDOM("<!DOCTYPE html><body></body>", {
        url: "https://localhost",
      });
      const doc = dom.window.document;
      const host = doc.createElement("div");
      doc.body.appendChild(host);

      // Unique code text so the module-level highlight cache cannot be
      // pre-warmed by another test.
      const codeText = "const uniquelyNamedVar = 1;";
      const render = (md: string) => {
        host.innerHTML = marked.parse(md) as string;
        highlightCodeBlocks(host, { skipLast: hasUnclosedFence(md) });
        return host.querySelector("pre code") as HTMLElement;
      };

      // Closed fence with a language: highlighted on first render.
      const first = render(`~~~js\n${codeText}\n~~~`);
      assert.strictEqual(first.dataset.acpLang, "js");
      assert.ok(
        first.innerHTML.includes("hljs-"),
        "closed block should be syntax highlighted"
      );
      const highlighted = first.innerHTML;

      // Streaming growth re-parses the whole message; the closed block must
      // replay the cached highlight instead of re-running hljs.
      const second = render(`~~~js\n${codeText}\n~~~\n\nMore prose`);
      assert.strictEqual(second.innerHTML, highlighted);
    });

    test("defers highlighting while the trailing fence is open", () => {
      const dom = new JSDOM("<!DOCTYPE html><body></body>", {
        url: "https://localhost",
      });
      const doc = dom.window.document;
      const host = doc.createElement("div");
      doc.body.appendChild(host);

      const md = "~~~js\nconst openFenceProbe = 1;";
      host.innerHTML = marked.parse(md) as string;
      highlightCodeBlocks(host, { skipLast: true });

      const codeEl = host.querySelector("pre code") as HTMLElement;
      assert.ok(codeEl);
      assert.strictEqual(
        codeEl.dataset.acpLang,
        "js",
        "open block should still be tagged for later highlighting"
      );
      assert.strictEqual(
        codeEl.querySelector(".hljs-keyword"),
        null,
        "open block should not be highlighted mid-stream"
      );

      // Closing the fence highlights it on the next render.
      host.innerHTML = marked.parse(`${md}\n~~~`) as string;
      highlightCodeBlocks(host, { skipLast: false });
      const closed = host.querySelector("pre code") as HTMLElement;
      assert.ok(
        closed.innerHTML.includes("hljs-"),
        "closed block should be highlighted once the fence closes"
      );
    });
  });

  suite("WebviewController", () => {
    let dom: JSDOM;
    let document: Document;
    let window: DOMWindow;
    let mockVsCode: ReturnType<typeof createMockVsCodeApi>;
    let elements: WebviewElements;
    let controller: WebviewController;

    setup(() => {
      dom = new JSDOM(createWebviewHTML(), {
        runScripts: "dangerously",
        url: "https://localhost",
      });
      document = dom.window.document;
      window = dom.window;
      mockVsCode = createMockVsCodeApi();
      elements = getElements(document);
      (global as any).Node = window.Node;
      (global as any).NodeFilter = window.NodeFilter;

      // Polyfill DataTransfer and ClipboardEvent for JSDOM clipboard testing
      if (!(window as any).DataTransfer) {
        (window as any).DataTransfer = class DataTransfer {
          dropEffect: string = "copy";
          effectAllowed: string = "all";
          files: FileList = {
            length: 0,
            item: () => null,
            [Symbol.iterator]: () => [][Symbol.iterator](),
          } as FileList;
          items: DataTransferItemList = {
            length: 0,
            add: () => {},
            remove: () => {},
            clear: () => {},
            0: {
              type: "",
              kind: "string",
              getAsFile: () => null,
              getAsString: () => {},
            },
            [Symbol.iterator]: () => [][Symbol.iterator](),
          } as any;
          types: string[] = [];
          constructor() {
            this.items = [] as any;
            this.types = [];
          }
          setData(_format: string, _data: string): void {}
          getData(format: string): string {
            return (this as any)._getData?.(format) ?? "";
          }
          clearData(_format?: string): void {}
          getAsFile(): File | null {
            return null;
          }
        };
      }
      if (!(window as any).ClipboardEvent) {
        (window as any).ClipboardEvent = class ClipboardEvent extends Event {
          clipboardData: DataTransfer;
          constructor(
            type: string,
            props?: {
              bubbles?: boolean;
              cancelable?: boolean;
              clipboardData?: DataTransfer;
            }
          ) {
            super(type, {
              bubbles: props?.bubbles ?? false,
              cancelable: props?.cancelable ?? false,
            });
            this.clipboardData =
              props?.clipboardData ?? new (window as any).DataTransfer();
          }
        };
      }

      // Polyfill FileReader for JSDOM image paste tests
      // Uses a minimal sync-like implementation that fires onload immediately
      const frClass = class FileReader {
        readyState: number = 0;
        result: string | ArrayBuffer | null = null;
        error: Error | null = null;
        onload: ((event: ProgressEvent) => void) | null = null;
        onerror: ((event: ProgressEvent) => void) | null = null;
        onloadend: ((event: ProgressEvent) => void) | null = null;
        readAsDataURL(_blob: Blob): void {
          // Synchronously call onload with a minimal valid data URL
          // This is sufficient for tests that only verify the image handling path
          this.result = "data:image/png;base64,";
          this.readyState = 2;
          if (this.onload) this.onload({} as ProgressEvent);
          if (this.onloadend) this.onloadend({} as ProgressEvent);
        }
        readAsText(_blob: Blob): void {
          this.result = "";
          this.readyState = 2;
          if (this.onload) this.onload({} as ProgressEvent);
          if (this.onloadend) this.onloadend({} as ProgressEvent);
        }
        abort(): void {}
        addEventListener(_type: string, _listener: EventListener): void {}
        removeEventListener(_type: string, _listener: EventListener): void {}
      };
      // Set on both window and globalThis so compiled code can access it either way
      (window as any).FileReader = frClass;
      (globalThis as any).FileReader = frClass;

      controller = new WebviewController(
        mockVsCode,
        document,
        window as unknown as Window
      );
    });

    teardown(() => {
      dom.window.close();
    });

    function installAnimationFrameQueue() {
      let nextFrameId = 1;
      const frames: Array<{ id: number; callback: FrameRequestCallback }> = [];
      (window as any).requestAnimationFrame = (
        callback: FrameRequestCallback
      ) => {
        const id = nextFrameId++;
        frames.push({ id, callback });
        return id;
      };
      (window as any).cancelAnimationFrame = (id: number) => {
        const index = frames.findIndex((frame) => frame.id === id);
        if (index >= 0) {
          frames.splice(index, 1);
        }
      };

      return {
        frames,
        runNextFrame: () => {
          const frame = frames.shift();
          assert.ok(frame, "expected a queued animation frame");
          frame.callback(Date.now());
        },
        runAllFrames: () => {
          while (frames.length > 0) {
            const frame = frames.shift();
            assert.ok(frame, "expected a queued animation frame");
            frame.callback(Date.now());
          }
        },
      };
    }

    test("sends ready message on initialization", () => {
      const messages = mockVsCode._getMessages();
      assert.ok(
        messages.some((m: unknown) => (m as { type: string }).type === "ready")
      );
    });

    suite("prompt history recall", () => {
      function findMessage(type: string): Record<string, any> | undefined {
        return mockVsCode
          ._getMessages()
          .find((m: unknown) => (m as { type: string }).type === type) as
          Record<string, any> | undefined;
      }

      const recalledEntry = {
        ts: 1,
        segments: [
          {
            kind: "command",
            command: "/review",
            description: "Review changes",
          },
          { kind: "text", text: "check " },
          {
            kind: "mention",
            mention: { name: "a.ts", path: "/w/a.ts", type: "file" },
          },
        ],
      };

      function deliverHistory(): void {
        controller.handleMessage({
          type: "promptHistory",
          agentId: "test-agent",
          entries: [recalledEntry],
        } as never);
      }

      function pressKey(key: string): void {
        elements.inputEl.dispatchEvent(
          new window.KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          })
        );
      }

      function popup(): HTMLElement {
        return elements.inputPanel.historyPopup;
      }

      test("activating a session requests that agent's history", () => {
        establishSession(controller);
        const request = findMessage("getPromptHistory");
        assert.ok(request, "getPromptHistory posted");
        assert.strictEqual(request.agentId, "test-agent");
      });

      test("send() records an entry with faithful segments", () => {
        establishSession(controller);
        // Build the input DOM directly — chip insertion points depend on
        // live selection state, which JSDOM does not model like a browser.
        elements.inputEl.appendChild(document.createTextNode("fix "));
        elements.inputEl.appendChild(
          controller.chipRenderer.renderMentionChip(
            {
              name: "test.ts",
              path: "/path/to/test.ts",
              type: "file",
              content: "console.log('test')",
            },
            false
          )
        );
        elements.inputEl.appendChild(document.createTextNode(" "));
        controller.inputPanel.send();

        const sent = findMessage("sendMessage");
        assert.ok(sent, "sendMessage posted");
        assert.strictEqual(sent.text, "fix __MENTION_0__");
        assert.strictEqual(sent.history.segments.length, 3);
        assert.deepStrictEqual(sent.history.segments[0], {
          kind: "text",
          text: "fix ",
        });
        assert.strictEqual(sent.history.segments[1].kind, "mention");
        assert.strictEqual(
          sent.history.segments[1].mention.path,
          "/path/to/test.ts"
        );
        assert.deepStrictEqual(sent.history.segments[2], {
          kind: "text",
          text: " ",
        });
      });

      test("ArrowUp opens the popup and Enter recalls the entry with chips restored", () => {
        establishSession(controller);
        deliverHistory();

        pressKey("ArrowUp");
        assert.ok(popup().classList.contains("visible"), "popup visible");
        assert.strictEqual(popup().querySelectorAll(".history-item").length, 1);

        pressKey("Enter");

        assert.ok(
          !popup().classList.contains("visible"),
          "popup closed after recall"
        );
        assert.ok(
          !findMessage("sendMessage"),
          "recall must not send the message"
        );

        const commandChip = elements.inputEl.querySelector(
          ".command-chip"
        ) as HTMLElement;
        assert.ok(commandChip, "command chip restored");
        assert.strictEqual(commandChip.dataset.command, "/review");

        const mentionChip = elements.inputEl.querySelector(
          ".mention-chip"
        ) as HTMLElement;
        assert.ok(mentionChip, "mention chip restored");
        assert.strictEqual(mentionChip.dataset.name, "a.ts");
        assert.strictEqual(mentionChip.dataset.path, "/w/a.ts");
        assert.ok(
          elements.inputEl.textContent!.includes("check"),
          "text segment restored"
        );

        // Round trip: sending the recalled content reproduces the entry
        // (plus the trailing space node that follows every chip).
        controller.inputPanel.send();
        const sent = findMessage("sendMessage");
        assert.ok(sent, "recalled content can be sent again");
        assert.strictEqual(sent.text, "/review check __MENTION_0__");
        assert.strictEqual(sent.history.segments.length, 4);
        assert.deepStrictEqual(sent.history.segments[0], {
          kind: "command",
          command: "/review",
          description: "Review changes",
        });
        assert.deepStrictEqual(sent.history.segments[3], {
          kind: "text",
          text: " ",
        });
      });

      test("popup lists newest first and starts on the newest entry", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "promptHistory",
          agentId: "test-agent",
          entries: [
            { ts: 1, segments: [{ kind: "text", text: "oldest message" }] },
            { ts: 2, segments: [{ kind: "text", text: "middle message" }] },
            { ts: 3, segments: [{ kind: "text", text: "newest message" }] },
          ],
        } as never);

        pressKey("ArrowUp");
        const items = popup().querySelectorAll(".history-item");
        assert.strictEqual(items.length, 3);
        assert.strictEqual(
          items[0]!.getAttribute("title"),
          "newest message",
          "top item is the newest entry"
        );
        assert.ok(
          items[0]!.classList.contains("selected"),
          "newest entry starts selected"
        );

        pressKey("Enter");
        assert.strictEqual(elements.inputEl.textContent, "newest message");

        // Reopen, step down to the next-older entry, recall it.
        pressKey("ArrowUp");
        pressKey("ArrowDown");
        pressKey("Enter");
        assert.strictEqual(elements.inputEl.textContent, "middle message");
      });

      test("Escape closes the popup without clearing the input", () => {
        establishSession(controller);
        deliverHistory();
        elements.inputEl.appendChild(document.createTextNode("keep me"));

        pressKey("ArrowUp");
        assert.ok(popup().classList.contains("visible"), "popup visible");

        pressKey("Escape");
        assert.ok(!popup().classList.contains("visible"), "popup closed");
        assert.strictEqual(elements.inputEl.textContent, "keep me");
      });

      test("typing closes the popup", () => {
        establishSession(controller);
        deliverHistory();

        pressKey("ArrowUp");
        assert.ok(popup().classList.contains("visible"), "popup visible");

        elements.inputEl.dispatchEvent(
          new window.Event("input", { bubbles: true })
        );
        assert.ok(!popup().classList.contains("visible"), "popup closed");
      });

      test("delayed promptHistory response does not overwrite locally sent prompts", () => {
        establishSession(controller);
        // User sends a message while getPromptHistory was in-flight
        elements.inputEl.appendChild(
          document.createTextNode("locally sent prompt")
        );
        controller.inputPanel.send();

        // Host delayed response arrives with older history
        controller.handleMessage({
          type: "promptHistory",
          agentId: "test-agent",
          entries: [
            { ts: 10, segments: [{ kind: "text", text: "remote prompt 1" }] },
            { ts: 20, segments: [{ kind: "text", text: "remote prompt 2" }] },
          ],
        } as never);

        pressKey("ArrowUp");
        const items = popup().querySelectorAll(".history-item");
        assert.strictEqual(
          items.length,
          3,
          "both remote and locally sent prompts should be present"
        );
        assert.strictEqual(
          items[0]!.getAttribute("title"),
          "locally sent prompt",
          "locally sent prompt should be the newest entry"
        );
      });

      test("promptHistory response does not duplicate entries with clamped timestamps", () => {
        establishSession(controller);
        // User sends a message which has local timestamp Date.now()
        elements.inputEl.appendChild(document.createTextNode("clamped prompt"));
        controller.inputPanel.send();

        // Host response arrives with the same prompt whose timestamp was clamped to a future/monotonic value
        controller.handleMessage({
          type: "promptHistory",
          agentId: "test-agent",
          entries: [
            {
              ts: Date.now() + 10000,
              segments: [{ kind: "text", text: "clamped prompt" }],
            },
          ],
        } as never);

        pressKey("ArrowUp");
        const items = popup().querySelectorAll(".history-item");
        assert.strictEqual(
          items.length,
          1,
          "should not duplicate the prompt when host adjusted its timestamp"
        );
        assert.strictEqual(items[0]!.getAttribute("title"), "clamped prompt");
      });

      test("older prompt with identical segments does not swallow newly sent prompt", () => {
        establishSession(controller);
        const now = Date.now();
        // User sends a message that happens to be identical to an older prompt
        elements.inputEl.appendChild(
          document.createTextNode("repeated prompt")
        );
        controller.inputPanel.send();

        // Host returns older history containing the identical prompt from the past (ts < now)
        controller.handleMessage({
          type: "promptHistory",
          agentId: "test-agent",
          entries: [
            {
              ts: now - 3600000,
              segments: [{ kind: "text", text: "repeated prompt" }],
            },
          ],
        } as never);

        pressKey("ArrowUp");
        const items = popup().querySelectorAll(".history-item");
        assert.strictEqual(
          items.length,
          2,
          "both the older prompt and the just-sent prompt must be present"
        );
        assert.strictEqual(
          items[0]!.getAttribute("title"),
          "repeated prompt",
          "top entry should be the newly sent prompt"
        );
      });

      test("handles prompts with large image dataUrls efficiently", () => {
        establishSession(controller);
        const largeDataUrl = `data:image/png;base64,${"A".repeat(500 * 1024)}`;
        const mention = {
          name: "large.png",
          type: "image" as const,
          dataUrl: largeDataUrl,
        };
        elements.inputEl.appendChild(
          controller.chipRenderer.renderMentionChip(mention, false)
        );
        controller.inputPanel.send();

        controller.handleMessage({
          type: "promptHistory",
          agentId: "test-agent",
          entries: [
            {
              ts: Date.now() + 1000,
              segments: [
                {
                  kind: "mention",
                  mention,
                },
              ],
            },
          ],
        } as never);

        pressKey("ArrowUp");
        const items = popup().querySelectorAll(".history-item");
        assert.strictEqual(items.length, 1);
      });
    });

    suite("addMessage", () => {
      test("adds user message to DOM", () => {
        controller.messageList.addMessage("Hello!", "user");
        const msgs = elements.messagesEl.querySelectorAll(".message.user");
        assert.strictEqual(msgs.length, 1);
        assert.strictEqual(msgs[0].textContent, "Hello!");
      });

      test("adds assistant message to DOM", () => {
        controller.messageList.addMessage("Hi there!", "assistant");
        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 1);
        assert.strictEqual(msgs[0].textContent, "Hi there!");
      });

      test("adds error message to DOM", () => {
        controller.messageList.addMessage("Error occurred", "error");
        const msgs = elements.messagesEl.querySelectorAll(".message.error");
        assert.strictEqual(msgs.length, 1);
      });

      test("sets accessibility attributes", () => {
        const msg = controller.messageList.addMessage("Test", "user");
        assert.strictEqual(msg.getAttribute("role"), "article");
        assert.strictEqual(msg.getAttribute("tabindex"), "0");
        assert.strictEqual(msg.getAttribute("aria-label"), "Your message");
      });

      test("returns the created element", () => {
        const msg = controller.messageList.addMessage("Test", "user");
        assert.ok(msg instanceof dom.window.HTMLElement);
        assert.strictEqual(msg.textContent, "Test");
      });
    });

    suite("user message markdown", () => {
      function sendUserMessage(
        text: string,
        options: {
          mentions?: Mention[];
          commands?: { name: string; description?: string }[];
        } = {}
      ): HTMLElement {
        establishSession(controller);
        if (options.commands) {
          controller.handleMessage({
            type: "availableCommands",
            sessionId: "session-1",
            agentId: "test-agent",
            commands: options.commands,
          });
        }
        controller.handleMessage({
          type: "userMessage",
          text,
          sessionId: "session-1",
          agentId: "test-agent",
          mentions: options.mentions,
        });
        const messages = elements.messagesEl.querySelectorAll(".message.user");
        return messages[messages.length - 1] as HTMLElement;
      }

      test("preserves plain text content exactly", () => {
        const msg = sendUserMessage("Hello!");
        assert.strictEqual(msg.textContent, "Hello!");
      });

      test("renders inline markdown", () => {
        const msg = sendUserMessage("This is **bold** and `code`.");
        assert.ok(msg.querySelector("strong"));
        assert.ok(msg.querySelector("code"));
      });

      test("renders headings, lists, and fenced code blocks", () => {
        const msg = sendUserMessage(
          [
            "# Title",
            "",
            "- one",
            "- two",
            "",
            "```ts",
            "const x = 1;",
            "```",
          ].join("\n")
        );
        assert.ok(msg.querySelector("h1"));
        assert.strictEqual(msg.querySelectorAll("ul > li").length, 2);
        assert.ok(msg.querySelector("pre code"));
        assert.ok(msg.querySelector(".code-copy-btn"));
      });

      test("renders GFM tables", () => {
        const msg = sendUserMessage(
          ["| a | b |", "| - | - |", "| 1 | 2 |"].join("\n")
        );
        assert.ok(msg.querySelector("table"));
        assert.strictEqual(msg.querySelectorAll("th").length, 2);
        assert.strictEqual(msg.querySelectorAll("td").length, 2);
      });

      test("renders GFM task lists", () => {
        const msg = sendUserMessage("- [ ] todo");
        assert.ok(msg.querySelector('input[type="checkbox"]'));
      });

      test("renders a single newline as br", () => {
        const msg = sendUserMessage("line1\nline2");
        assert.ok(msg.querySelector("br"));
      });

      test("renders mention chips inside emphasis", () => {
        const msg = sendUserMessage("**__MENTION_0__**", {
          mentions: [
            { name: "test.ts", path: "/path/to/test.ts", type: "file" },
          ],
        });
        const chip = msg.querySelector("strong .mention-chip");
        assert.ok(chip);
        assert.strictEqual(chip?.textContent, "test.ts");
      });

      test("keeps unresolved mention placeholders literal", () => {
        const msg = sendUserMessage("Check __MENTION_0__");
        assert.strictEqual(msg.querySelector(".mention-chip"), null);
        assert.ok(msg.textContent?.includes("__MENTION_0__"));
      });

      test("downgrades mentions inside inline code", () => {
        const msg = sendUserMessage("`__MENTION_0__`", {
          mentions: [
            { name: "test.ts", path: "/path/to/test.ts", type: "file" },
          ],
        });
        const code = msg.querySelector("code");
        assert.ok(code);
        assert.strictEqual(code?.textContent, "test.ts");
        assert.strictEqual(code?.querySelector(".mention-chip"), null);
      });

      test("resolves a mention in a link target", () => {
        const msg = sendUserMessage("[open](__MENTION_0__)", {
          mentions: [
            { name: "test.ts", path: "/path/to/test.ts", type: "file" },
          ],
        });
        const anchor = msg.querySelector("a");
        assert.ok(anchor);
        assert.strictEqual(anchor?.getAttribute("href"), "/path/to/test.ts");
        assert.strictEqual(anchor?.getAttribute("acp-title"), "test.ts");
      });

      test("resolves an image mention in an image target", () => {
        const msg = sendUserMessage("![alt](__MENTION_0__)", {
          mentions: [
            {
              name: "pic.png",
              type: "image",
              dataUrl: "data:image/png;base64,abc",
            },
          ],
        });
        const img = msg.querySelector("img");
        assert.ok(img);
        assert.strictEqual(
          img?.getAttribute("src"),
          "data:image/png;base64,abc"
        );
      });

      test("removes unresolved attributes instead of leaking sentinels", () => {
        const msg = sendUserMessage("[open](__MENTION_0__)");
        const anchor = msg.querySelector("a");
        assert.ok(anchor);
        assert.strictEqual(anchor?.hasAttribute("href"), false);
        assert.strictEqual(anchor?.hasAttribute("acp-title"), false);
      });

      test("renders command chips outside code", () => {
        const msg = sendUserMessage("/explain this code", {
          commands: [{ name: "explain", description: "Explain code" }],
        });
        const chip = msg.querySelector(".command-chip");
        assert.ok(chip);
        assert.strictEqual(chip?.textContent, "/explain");
      });

      test("does not render command chips inside code blocks", () => {
        const msg = sendUserMessage(["```", "/explain", "```"].join("\n"), {
          commands: [{ name: "explain", description: "Explain code" }],
        });
        assert.strictEqual(msg.querySelector(".command-chip"), null);
        assert.ok(msg.querySelector("code")?.textContent?.includes("/explain"));
      });

      test("does not render unknown commands as chips", () => {
        const msg = sendUserMessage("/unknown", {
          commands: [{ name: "explain", description: "Explain code" }],
        });
        assert.strictEqual(msg.querySelector(".command-chip"), null);
        assert.ok(msg.textContent?.includes("/unknown"));
      });

      test("escapes raw HTML", () => {
        const msg = sendUserMessage('<b onclick="alert(1)">hi</b>');
        assert.strictEqual(msg.querySelector("b"), null);
        assert.ok(msg.textContent?.includes('<b onclick="alert(1)">hi</b>'));
      });

      test("rejects javascript link URLs", () => {
        const msg = sendUserMessage("[x](javascript:alert(1))");
        assert.strictEqual(msg.querySelector("a"), null);
        assert.ok(msg.textContent?.includes("x"));
      });

      test("rejects javascript image URLs", () => {
        const msg = sendUserMessage("![x](javascript:alert(1))");
        assert.strictEqual(msg.querySelector("img"), null);
        assert.ok(msg.textContent?.includes("x"));
      });

      test("does not decode entity-encoded javascript URLs", () => {
        const msg = sendUserMessage(
          "[x](&#106;avascript:alert(1)) ![y](&#106;avascript:alert(1))"
        );
        assert.strictEqual(
          msg.querySelector("a")?.getAttribute("href"),
          "&#106;avascript:alert(1)"
        );
        assert.strictEqual(
          msg.querySelector("img")?.getAttribute("src"),
          "&#106;avascript:alert(1)"
        );
      });

      test("leaves error messages as plain text", () => {
        const msg = controller.messageList.addMessage("**x**", "error");
        assert.strictEqual(msg.querySelector("strong"), null);
        assert.strictEqual(msg.textContent, "**x**");
      });
    });

    suite("updateStatus", () => {
      test("saves state after update", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "connectionState",
          agentId: "test-agent",
          state: "connected",
        });
        const state = mockVsCode.getState<{ isConnected: boolean }>();
        assert.strictEqual(state?.isConnected, true);
      });
    });

    suite("showThinking/hideThinking", () => {
      test("showThinking adds thinking element", () => {
        const parentEl = controller.messageList.ensureAssistantMessage();
        controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        const thinking = elements.messagesEl.querySelector(".agent-thought");
        assert.ok(thinking);
        assert.strictEqual(thinking?.getAttribute("open"), "");
      });

      test("hideThinking closes thinking element", () => {
        const parentEl = controller.messageList.ensureAssistantMessage();
        controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        const block = controller.messageList.getBlockManager().getActiveBlock();
        if (block && block.blockType === "thought") {
          controller.messageList.getBlockManager().finalizeBlock(block);
        }
        const thinking = elements.messagesEl.querySelector(".agent-thought");
        assert.strictEqual(thinking?.getAttribute("open"), null);
      });
    });

    suite("handleMessage", () => {
      test("handles userMessage", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "userMessage",
          text: "Hello",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        const msgs = elements.messagesEl.querySelectorAll(".message.user");
        assert.strictEqual(msgs.length, 1);
      });

      test("handles userMessage with mentions", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "userMessage",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Check this file __MENTION_0__",
          mentions: [
            {
              name: "test.ts",
              path: "/path/to/test.ts",
              type: "file",
              content: "console.log('test')",
            },
          ],
        });
        const msgs = elements.messagesEl.querySelectorAll(".message.user");
        assert.strictEqual(msgs.length, 1);
        // Check that mention chip is rendered
        const mentionChip = msgs[0].querySelector(".mention-chip");
        assert.ok(mentionChip !== null, "Mention chip should be rendered");
        assert.strictEqual(mentionChip.textContent, "test.ts");
      });

      test("handles userMessage with slash commands", () => {
        establishSession(controller);
        // Set up available commands first
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: [
            { name: "explain", description: "Explain the code" },
            { name: "fix", description: "Fix the bug" },
          ],
        });

        controller.handleMessage({
          type: "userMessage",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "/explain this code",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.user");
        assert.strictEqual(msgs.length, 1);

        const commandChip = msgs[0].querySelector(".command-chip");
        assert.ok(commandChip !== null, "Command chip should be rendered");
        assert.strictEqual(commandChip.textContent, "/explain");
        assert.strictEqual(commandChip.querySelector(".chip-icon"), null);
        assert.strictEqual(
          commandChip.querySelector(".chip-prefix")?.textContent,
          "/"
        );
        assert.strictEqual(
          (commandChip as HTMLElement).getAttribute("acp-title"),
          "Explain the code"
        );
        assert.ok(
          msgs[0].textContent.includes(" this code"),
          "Remaining text should be present"
        );
      });

      test("handles userMessage with image mentions", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "userMessage",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Look at this image __MENTION_0__",
          mentions: [
            {
              name: "screenshot.png",
              type: "image",
              dataUrl: "data:image/png;base64,abc123",
            },
          ],
        });
        const msgs = elements.messagesEl.querySelectorAll(".message.user");
        assert.strictEqual(msgs.length, 1);
        // Check that image mention chip is rendered (readonly mode shows icon, not img directly)
        const mentionChip = msgs[0].querySelector(
          ".mention-chip"
        ) as HTMLElement;
        assert.ok(
          mentionChip !== null,
          "Image mention chip should be rendered"
        );
        assert.strictEqual(
          mentionChip.dataset?.type,
          "image",
          "Chip type should be image"
        );
        assert.strictEqual(
          mentionChip.dataset?.name,
          "screenshot.png",
          "Chip name should match"
        );
        assert.ok(
          mentionChip.querySelector(".file-type-icon"),
          "Image icon should exist"
        );
      });

      test("does not render javascript image URLs in assistant messages", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "![x](javascript:alert(1))",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        const assistant =
          elements.messagesEl.querySelector(".message.assistant");
        assert.strictEqual(assistant?.querySelector("img"), null);
        assert.ok(assistant?.textContent?.includes("x"));
      });

      test("handles connectionState", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "connectionState",
          agentId: "test-agent",
          state: "connected",
        });
        assert.strictEqual(controller.getIsConnected(), true);
      });

      test("handles error", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "error",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Something went wrong",
        });
        const msgs = elements.messagesEl.querySelectorAll(".message.error");
        assert.strictEqual(msgs.length, 1);
      });

      test("handles sessionMetadata with modes", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: {
            availableModes: [
              { id: "code", name: "Code" },
              { id: "architect", name: "Architect" },
            ],
            currentModeId: "code",
          },
          models: null,
        });
        assert.strictEqual(elements.modeDropdown.style.display, "flex");
        const label = elements.modeDropdown.querySelector(".selected-label");
        assert.strictEqual(label?.textContent, "Code");
      });

      suite("contextUsage", () => {
        const RADIUS = 7;
        const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

        function getFg() {
          return elements.contextUsageRing.querySelector(
            ".context-usage__fg"
          ) as SVGCircleElement | null;
        }
        function getTooltip() {
          return elements.contextUsageRing.getAttribute("acp-title") ?? "";
        }

        test("first valid payload reveals ring and applies usage-low tier", () => {
          establishSession(controller);
          controller.handleMessage({
            type: "contextUsage",
            sessionId: "session-1",
            agentId: "test-agent",
            used: 100,
            size: 1000,
            cost: null,
          });
          assert.strictEqual(
            elements.contextUsageRing.hasAttribute("hidden"),
            false
          );
          assert.ok(elements.contextUsageRing.classList.contains("usage-low"));
          const fg = getFg();
          assert.ok(fg);
          const expected = `${0.1 * CIRCUMFERENCE} ${CIRCUMFERENCE}`;
          assert.strictEqual(fg.style.strokeDasharray, expected);
          const tooltip = getTooltip();
          assert.ok(tooltip.includes("100"));
          assert.ok(tooltip.includes("1000"));
          assert.ok(tooltip.includes("10.0%"));
        });

        test("applies correct tier at each threshold", () => {
          establishSession(controller);
          const cases: Array<{ ratio: number; tier: string }> = [
            { ratio: 0.59, tier: "usage-low" },
            { ratio: 0.6, tier: "usage-medium" },
            { ratio: 0.84, tier: "usage-medium" },
            { ratio: 0.85, tier: "usage-high" },
            { ratio: 0.99, tier: "usage-high" },
            { ratio: 1.0, tier: "usage-full" },
            { ratio: 1.5, tier: "usage-full" },
          ];
          for (const c of cases) {
            const used = Math.round(c.ratio * 1000);
            controller.handleMessage({
              type: "contextUsage",
              sessionId: "session-1",
              agentId: "test-agent",
              used,
              size: 1000,
              cost: null,
            });
            assert.strictEqual(
              elements.contextUsageRing.classList.contains(c.tier),
              true,
              `ratio ${c.ratio} should map to ${c.tier}`
            );
          }
        });

        test("null payload hides the ring", () => {
          establishSession(controller);
          controller.handleMessage({
            type: "contextUsage",
            sessionId: "session-1",
            agentId: "test-agent",
            used: 500,
            size: 1000,
            cost: null,
          });
          assert.strictEqual(
            elements.contextUsageRing.hasAttribute("hidden"),
            false
          );
          controller.handleMessage({
            type: "contextUsage",
            sessionId: "session-1",
            agentId: "test-agent",
            used: null,
            size: null,
            cost: null,
          });
          assert.strictEqual(
            elements.contextUsageRing.hasAttribute("hidden"),
            true
          );
          assert.strictEqual(
            elements.contextUsageRing.hasAttribute("acp-title"),
            false
          );
        });

        test("includes cost in tooltip when present", () => {
          establishSession(controller);
          controller.handleMessage({
            type: "contextUsage",
            sessionId: "session-1",
            agentId: "test-agent",
            used: 1000,
            size: 10000,
            cost: { amount: 0.0012, currency: "USD" },
          });
          const tooltip = getTooltip();
          assert.ok(tooltip.includes("Cost:"));
        });

        test("strokeDasharray is clamped to 100% for overage", () => {
          establishSession(controller);
          controller.handleMessage({
            type: "contextUsage",
            sessionId: "session-1",
            agentId: "test-agent",
            used: 2000,
            size: 1000,
            cost: null,
          });
          const fg = getFg();
          assert.ok(fg);
          const expected = `${CIRCUMFERENCE} ${CIRCUMFERENCE}`;
          assert.strictEqual(fg.style.strokeDasharray, expected);
        });
      });

      test("handles chatCleared", () => {
        establishSession(controller);
        // Set up some state that should persist
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: {
            availableModes: [{ id: "code", name: "Code" }],
            currentModeId: "code",
          },
          models: null,
        });
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: [{ name: "help", description: "Show help" }],
        });

        controller.messageList.addMessage("Test", "user");
        controller.handleMessage({ type: "chatCleared" });

        // Messages should be cleared
        assert.strictEqual(elements.messagesEl.children.length, 0);
        // Mode dropdown should still be visible
        assert.strictEqual(elements.modeDropdown.style.display, "flex");
        // Commands should still be available
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("/");
        assert.strictEqual(result.length, 1);
      });

      test("handles toolCallStart", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-1",
          name: "bash",
        });
        const tools = controller.getTools();
        assert.ok(tools["tool-1"]);
        assert.strictEqual(tools["tool-1"].status, "running");
      });

      test("handles toolCallComplete", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-1",
          name: "bash",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-1",
          status: "completed",
          rawInput: { command: "ls -la" },
          rawOutput: { output: "file1\nfile2" },
        });
        const tools = controller.getTools();
        assert.strictEqual(tools["tool-1"].status, "completed");
        assert.strictEqual(tools["tool-1"].input, "ls -la");
      });

      test("handles toolCallComplete and uses cached title if missing in message", () => {
        establishSession(controller);
        // Start tool call with a name and kind
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-cache-test",
          name: "Original Descriptive Name",
          kind: "execute",
        });

        // Complete tool call WITHOUT title (common in incremental updates)
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-cache-test",
          status: "completed",
          rawInput: { command: "ls -la" },
        });

        const tools = controller.getTools();
        // Should use cached title because it's descriptive
        assert.strictEqual(
          tools["tool-cache-test"].name,
          "Run: Original Descriptive Name"
        );
      });

      test("streamEnd clears stale running tool indicators", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-stale-running",
          name: "Editing files",
          kind: "edit",
        });

        assert.strictEqual(
          controller.getTools()["tool-stale-running"].status,
          "running"
        );

        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const tools = controller.getTools();
        assert.strictEqual(tools["tool-stale-running"].status, "completed");
        assert.strictEqual(
          elements.messagesEl.querySelectorAll(".tool-status.running").length,
          0
        );
      });

      test("keeps multiple concurrent tool blocks expanded while running", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        // Start multiple tool calls concurrently
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-1",
          name: "Read file",
          kind: "read",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-2",
          name: "Search files",
          kind: "search",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-3",
          name: "Run command",
          kind: "execute",
        });

        // All tool blocks should be expanded (have open attribute)
        const toolBlocks = elements.messagesEl.querySelectorAll(".tool-item");
        assert.strictEqual(toolBlocks.length, 3);
        assert.strictEqual(
          toolBlocks[0].getAttribute("open"),
          "",
          "First tool should be expanded"
        );
        assert.strictEqual(
          toolBlocks[1].getAttribute("open"),
          "",
          "Second tool should be expanded"
        );
        assert.strictEqual(
          toolBlocks[2].getAttribute("open"),
          "",
          "Third tool should be expanded"
        );

        // All should show running status
        const runningStatuses = elements.messagesEl.querySelectorAll(
          ".tool-status.running"
        );
        assert.strictEqual(
          runningStatuses.length,
          3,
          "All tools should show running status"
        );
      });

      test("explicit in_progress status keeps tool block expanded", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        // Start a tool and explicitly set in_progress status
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-in-progress-1",
          name: "Read file",
          kind: "read",
        });

        // Start another tool to trigger finalizeActiveBlocksExcept
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-in-progress-2",
          name: "Search",
          kind: "search",
        });

        // Both tools should be expanded
        const toolBlocks = elements.messagesEl.querySelectorAll(".tool-item");
        assert.strictEqual(toolBlocks.length, 2);
        assert.strictEqual(
          toolBlocks[0].getAttribute("open"),
          "",
          "Explicit in_progress tool should stay expanded"
        );
        assert.strictEqual(
          toolBlocks[1].getAttribute("open"),
          "",
          "Second tool should be expanded"
        );
      });

      test("completed non-special tool blocks are closed after completion", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        // Start a read tool (non-special type)
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-read-1",
          name: "Read file",
          kind: "read",
        });

        // Tool should be expanded while running
        let toolBlock = elements.messagesEl.querySelector(".tool-item");
        assert.strictEqual(
          toolBlock?.getAttribute("open"),
          "",
          "Tool should be expanded while running"
        );

        // Complete the tool
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-read-1",
          status: "completed",
          rawOutput: { output: "file content" },
        });

        // Non-special completed tool should be closed
        toolBlock = elements.messagesEl.querySelector(".tool-item");
        assert.strictEqual(
          toolBlock?.getAttribute("open"),
          null,
          "Completed read tool should be closed"
        );
      });

      test("completed edit/write/execute tool blocks stay expanded", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        // Start and complete an edit tool
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-edit-1",
          name: "Edit file",
          kind: "edit",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-edit-1",
          status: "completed",
        });

        // Start and complete a write tool
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-write-1",
          name: "Write file",
          kind: "write",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-write-1",
          status: "completed",
        });

        // Start and complete an execute tool
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-exec-1",
          name: "Run command",
          kind: "execute",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-exec-1",
          status: "completed",
        });

        // All special tools should stay expanded
        const toolBlocks = elements.messagesEl.querySelectorAll(".tool-item");
        assert.strictEqual(toolBlocks.length, 3);
        assert.strictEqual(
          toolBlocks[0].getAttribute("open"),
          "",
          "Edit tool should stay expanded"
        );
        assert.strictEqual(
          toolBlocks[1].getAttribute("open"),
          "",
          "Write tool should stay expanded"
        );
        assert.strictEqual(
          toolBlocks[2].getAttribute("open"),
          "",
          "Execute tool should stay expanded"
        );
      });

      test("failed tool blocks stay expanded regardless of type", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        // Start and fail a read tool
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-fail-1",
          name: "Read file",
          kind: "read",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-fail-1",
          status: "failed",
          rawOutput: { output: "Error: file not found" },
        });

        // Failed tool should stay expanded
        const toolBlock = elements.messagesEl.querySelector(".tool-item");
        assert.strictEqual(
          toolBlock?.getAttribute("open"),
          "",
          "Failed tool should stay expanded"
        );
        assert.ok(
          toolBlock?.classList.contains("tool-failed"),
          "Failed tool should have tool-failed class"
        );
      });

      test("handles streaming", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Hello ",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "World",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 1);
        assert.strictEqual(msgs[0].textContent.trim(), "Hello World");
      });

      test("coalesces stream chunks into a single render per frame", () => {
        establishSession(controller);
        const { frames, runAllFrames } = installAnimationFrameQueue();
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "a",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "b",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "c",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        assert.ok(frames.length >= 1, "a render frame should be scheduled");
        const block = elements.messagesEl.querySelectorAll(
          ".block-text"
        )[0] as HTMLElement;
        assert.ok(block, "block container is attached immediately");
        assert.strictEqual(
          block.dataset.rawContent,
          undefined,
          "content should not re-render for every chunk"
        );

        runAllFrames();

        assert.strictEqual(
          block.dataset.rawContent,
          "abc",
          "buffered chunks should render in one frame"
        );
      });

      test("merges text chunks from different sources into one block", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Alpha ",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Beta ",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "one",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "two",
        });

        const blocks = elements.messagesEl.querySelectorAll(".block-text");
        assert.strictEqual(blocks.length, 1);
        assert.strictEqual(
          (blocks[0] as HTMLElement).dataset.rawContent,
          "Alpha Beta onetwo"
        );
      });

      test("closes thought when text starts regardless of source", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Planning ",
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Checking ",
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "layout",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Answer",
        });

        const thoughts = elements.messagesEl.querySelectorAll(".agent-thought");
        assert.strictEqual(thoughts.length, 1);
        assert.strictEqual(
          thoughts[0].querySelector(".thought-content")?.textContent?.trim(),
          "Planning Checking layout"
        );
        assert.strictEqual(thoughts[0].getAttribute("open"), null);
      });

      test("closes legacy thought when a new tool starts", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Checking before running a command.",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "legacy-tool",
          name: "Read file",
        });

        const thought = elements.messagesEl.querySelector(".agent-thought");
        assert.ok(thought);
        assert.strictEqual(thought.getAttribute("open"), null);
        assert.strictEqual(
          thought.querySelector(".thought-title")?.textContent,
          "Thought Process"
        );
      });

      test("keeps legacy thought active when an existing tool update arrives", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "legacy-tool",
          name: "Read file",
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Checking the file ",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "legacy-tool",
          status: "completed",
          rawOutput: { output: "done" },
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "before continuing.",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const thoughts = elements.messagesEl.querySelectorAll(".agent-thought");
        assert.strictEqual(thoughts.length, 1);
        assert.strictEqual(
          thoughts[0].querySelector(".thought-content")?.textContent?.trim(),
          "Checking the file before continuing."
        );
        assert.strictEqual(thoughts[0].getAttribute("open"), null);
        assert.strictEqual(
          thoughts[0].querySelector(".thought-title")?.textContent,
          "Thought Process"
        );
      });

      test("keeps legacy text active when an existing tool update arrives", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "legacy-tool",
          name: "Read file",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Final ",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "legacy-tool",
          status: "completed",
          rawOutput: { output: "done" },
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "answer",
        });

        const textBlocks = elements.messagesEl.querySelectorAll(".block-text");
        assert.strictEqual(textBlocks.length, 1);
        assert.strictEqual(
          (textBlocks[0] as HTMLElement).dataset.rawContent,
          "Final answer"
        );
      });

      test("coalesces automatic bottom scrolling before settling over frames", () => {
        const { runAllFrames } = installAnimationFrameQueue();
        establishSession(controller);
        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          value: 600,
        });

        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Hello ",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "World",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        assert.notStrictEqual(elements.messagesEl.scrollTop, 600);

        // Frames: one coalesced text-block render, one coalesced bottom
        // scroll, then the paint invalidation settle.
        runAllFrames();

        assert.strictEqual(elements.messagesEl.scrollTop, 600);
        assert.ok(elements.messagesEl.dataset.paintBump);
      });

      test("invalidates message paint on scroll events", () => {
        const { frames, runNextFrame } = installAnimationFrameQueue();
        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          value: 1000,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          value: 300,
        });
        elements.messagesEl.scrollTop = 200;

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));

        assert.strictEqual(frames.length, 1);

        runNextFrame();

        assert.strictEqual(elements.messagesEl.dataset.paintBump, "1");
      });

      test("keeps bottom pin when content growth fires scroll before the next frame", () => {
        const { runAllFrames } = installAnimationFrameQueue();
        establishSession(controller);
        let scrollHeight = 1000;
        let scrollTop = 800;
        const clientHeight = 200;

        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          get: () => clientHeight,
        });
        Object.defineProperty(elements.messagesEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));

        scrollHeight = 2400;
        controller.handleMessage({
          type: "streamChunk",
          text: "Large output",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        runAllFrames();

        assert.strictEqual(scrollTop, 2400);
      });

      test("does not auto-scroll after the user wheels up from the bottom", () => {
        establishSession(controller);
        const { runAllFrames } = installAnimationFrameQueue();
        let scrollHeight = 1000;
        let scrollTop = 800;
        const clientHeight = 200;

        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          get: () => clientHeight,
        });
        Object.defineProperty(elements.messagesEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        elements.messagesEl.dispatchEvent(
          new window.WheelEvent("wheel", { deltaY: -120, bubbles: true })
        );
        scrollTop = 500;
        elements.messagesEl.dispatchEvent(new window.Event("scroll"));

        scrollHeight = 2400;
        controller.handleMessage({
          type: "streamChunk",
          text: "More output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        runAllFrames();

        assert.strictEqual(scrollTop, 500);
      });

      test("does not auto-scroll after a pointer drag scrolls away from the bottom", () => {
        establishSession(controller);
        const { runAllFrames } = installAnimationFrameQueue();
        let scrollHeight = 1000;
        let scrollTop = 800;
        const clientHeight = 200;

        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          get: () => clientHeight,
        });
        Object.defineProperty(elements.messagesEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        elements.messagesEl.dispatchEvent(
          new window.Event("pointerdown", { bubbles: true })
        );
        scrollTop = 500;
        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        window.dispatchEvent(new window.Event("pointerup"));

        scrollHeight = 2400;
        controller.handleMessage({
          type: "streamChunk",
          text: "More output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        runAllFrames();

        assert.strictEqual(scrollTop, 500);
      });

      test("does not auto-scroll after a touch gesture scrolls away from the bottom", () => {
        establishSession(controller);
        const { runAllFrames } = installAnimationFrameQueue();
        let scrollHeight = 1000;
        let scrollTop = 800;
        const clientHeight = 200;

        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          get: () => clientHeight,
        });
        Object.defineProperty(elements.messagesEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        elements.messagesEl.dispatchEvent(
          new window.Event("touchstart", { bubbles: true })
        );
        elements.messagesEl.dispatchEvent(
          new window.Event("touchmove", { bubbles: true })
        );
        scrollTop = 500;
        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        window.dispatchEvent(new window.Event("touchend"));

        scrollHeight = 2400;
        controller.handleMessage({
          type: "streamChunk",
          text: "More output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        runAllFrames();

        assert.strictEqual(scrollTop, 500);
      });

      test("re-enables auto-scroll when a user message is added", () => {
        const { runAllFrames } = installAnimationFrameQueue();
        let scrollHeight = 1000;
        let scrollTop = 800;
        const clientHeight = 200;

        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          get: () => clientHeight,
        });
        Object.defineProperty(elements.messagesEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        elements.messagesEl.dispatchEvent(
          new window.WheelEvent("wheel", { deltaY: -120, bubbles: true })
        );
        scrollTop = 500;
        elements.messagesEl.dispatchEvent(new window.Event("scroll"));

        scrollHeight = 2400;
        controller.messageList.addMessage("Next question", "user");
        runAllFrames();

        assert.strictEqual(scrollTop, 2400);
      });

      test("ignores wheel intent from nested scrollable message content", () => {
        const { runAllFrames } = installAnimationFrameQueue();
        establishSession(controller);
        let scrollHeight = 1000;
        let scrollTop = 800;
        const clientHeight = 200;
        const nestedOutput = document.createElement("pre");
        nestedOutput.className = "tool-output";
        elements.messagesEl.appendChild(nestedOutput);

        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          get: () => clientHeight,
        });
        Object.defineProperty(elements.messagesEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        nestedOutput.dispatchEvent(
          new window.WheelEvent("wheel", { deltaY: -120, bubbles: true })
        );

        scrollHeight = 2400;
        controller.handleMessage({
          type: "streamChunk",
          text: "More output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        runAllFrames();

        assert.strictEqual(scrollTop, 2400);
      });

      test("ignores wheel intent from nested thought content", () => {
        const { runAllFrames } = installAnimationFrameQueue();
        establishSession(controller);
        let scrollHeight = 1000;
        let scrollTop = 800;
        const clientHeight = 200;
        const nestedThought = document.createElement("div");
        nestedThought.className = "thought-content";
        elements.messagesEl.appendChild(nestedThought);

        Object.defineProperty(elements.messagesEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(elements.messagesEl, "clientHeight", {
          configurable: true,
          get: () => clientHeight,
        });
        Object.defineProperty(elements.messagesEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        nestedThought.dispatchEvent(
          new window.WheelEvent("wheel", { deltaY: -120, bubbles: true })
        );

        scrollHeight = 2400;
        controller.handleMessage({
          type: "streamChunk",
          text: "More output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        elements.messagesEl.dispatchEvent(new window.Event("scroll"));
        runAllFrames();

        assert.strictEqual(scrollTop, 2400);
      });

      test("handles streamEnd with HTML", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "**bold**",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          sessionId: "session-1",
          agentId: "test-agent",
          stopReason: "end_turn",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.ok(msgs[0].innerHTML.includes("<strong>"));
      });
    });

    suite("Block Focus and Copy Logic", () => {
      function dispatchDoubleClick(el: Element): void {
        el.dispatchEvent(
          new dom.window.MouseEvent("dblclick", {
            bubbles: true,
            cancelable: true,
          })
        );
      }

      test("does not render action buttons after streamEnd", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Final output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const assistantMsg =
          elements.messagesEl.querySelector(".message.assistant");
        assert.ok(assistantMsg);
        assert.strictEqual(
          assistantMsg.querySelector(".message-actions"),
          null,
          "No auto-rendered actions after streamEnd"
        );
        assert.strictEqual(
          elements.messagesEl.querySelector(".block-actions"),
          null
        );
      });

      test("double-clicking a text block focuses it and shows floating actions", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Final output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const block = elements.messagesEl.querySelector(
          ".block-text"
        ) as HTMLElement;
        assert.ok(block, "expected a text block");

        dispatchDoubleClick(block);

        assert.ok(
          block.classList.contains("focused"),
          "block should be focused"
        );
        const actions = block.querySelector(".block-actions");
        assert.ok(actions, "floating actions should be present");

        const buttons = actions.querySelectorAll(".action-btn");
        assert.strictEqual(buttons.length, 4, "Should have 4 action buttons");
        assert.ok(
          actions.querySelector(".block-actions-divider"),
          "Should group content and scroll actions with a divider"
        );

        // Check acp-title for tooltips and aria-label for accessibility
        assert.strictEqual(
          buttons[0].getAttribute("acp-title"),
          "Copy response"
        );
        assert.strictEqual(
          buttons[0].getAttribute("aria-label"),
          "Copy response"
        );
        assert.strictEqual(
          buttons[1].getAttribute("acp-title"),
          "Copy to input"
        );
        assert.strictEqual(
          buttons[2].getAttribute("acp-title"),
          "Scroll to top"
        );
        assert.strictEqual(
          buttons[3].getAttribute("acp-title"),
          "Scroll to user question"
        );
      });

      test("clicking outside dismisses the focused block", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Text",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const block = elements.messagesEl.querySelector(
          ".block-text"
        ) as HTMLElement;
        dispatchDoubleClick(block);
        assert.ok(block.classList.contains("focused"));

        elements.messagesEl.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
          })
        );

        assert.ok(
          !block.classList.contains("focused"),
          "focus should be removed on outside click"
        );
        assert.strictEqual(block.querySelector(".block-actions"), null);
      });

      test("clicking outside the messages container dismisses the focused block", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Text",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const block = elements.messagesEl.querySelector(
          ".block-text"
        ) as HTMLElement;
        dispatchDoubleClick(block);
        assert.ok(block.classList.contains("focused"));

        // Click on the input panel (outside #messages entirely).
        elements.inputEl.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
          })
        );

        assert.ok(
          !block.classList.contains("focused"),
          "focus should be removed when clicking outside the messages list"
        );
        assert.strictEqual(block.querySelector(".block-actions"), null);
      });

      test("keyboard Enter on a focused message reveals the actions", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Output",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const messageEl = elements.messagesEl.querySelector(
          ".message.assistant"
        ) as HTMLElement;
        const block = elements.messagesEl.querySelector(
          ".block-text"
        ) as HTMLElement;
        assert.ok(messageEl && block);

        (messageEl as HTMLElement).focus();
        messageEl.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          })
        );

        assert.ok(
          block.classList.contains("focused"),
          "Enter on a focused message should reveal actions"
        );
        assert.ok(block.querySelector(".block-actions"));
      });

      test("double-clicking a link does not focus the block", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "See [file](file:///x)",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const link = elements.messagesEl.querySelector(
          "a[href^='file://']"
        ) as HTMLElement;
        assert.ok(link, "expected a markdown link");

        dispatchDoubleClick(link);

        assert.strictEqual(
          elements.messagesEl.querySelector(".block-text.focused"),
          null,
          "links should not trigger block focus"
        );
        assert.strictEqual(
          elements.messagesEl.querySelector(".block-actions"),
          null
        );
      });

      test("double-clicking a second block moves the focus", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Alpha",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Beta",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const blocks = elements.messagesEl.querySelectorAll(".block-text");
        assert.strictEqual(blocks.length, 2);

        dispatchDoubleClick(blocks[0]);
        assert.ok(blocks[0].classList.contains("focused"));

        dispatchDoubleClick(blocks[1]);
        assert.ok(
          !blocks[0].classList.contains("focused"),
          "first block loses focus"
        );
        assert.ok(blocks[1].classList.contains("focused"));
        assert.strictEqual(blocks[0].querySelector(".block-actions"), null);
        assert.ok(blocks[1].querySelector(".block-actions"));
      });

      test("a new turn dismisses a focused block", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Alpha",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const block = elements.messagesEl.querySelector(
          ".block-text"
        ) as HTMLElement;
        dispatchDoubleClick(block);
        assert.ok(block.classList.contains("focused"));

        controller.handleMessage({
          type: "userMessage",
          text: "next",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        assert.ok(
          !block.classList.contains("focused"),
          "focus should be cleared on a new turn"
        );
        assert.strictEqual(block.querySelector(".block-actions"), null);
      });

      test("Copy to input action uses the focused block text", async () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Internal state",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "t2",
          name: "ls",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "t2",
          status: "completed",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Public result",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const blocks = elements.messagesEl.querySelectorAll(".block-text");
        assert.strictEqual(blocks.length, 2, "expected text + tool + text");
        const lastBlock = blocks[blocks.length - 1] as HTMLElement;
        dispatchDoubleClick(lastBlock);

        const pasteBtn = lastBlock.querySelector(
          '.action-btn[acp-title="Copy to input"]'
        ) as HTMLElement;
        assert.ok(pasteBtn, "expected a Copy to input button");

        pasteBtn.click();

        // Wait for next tick
        await new Promise((resolve) => setTimeout(resolve, 0));

        assert.strictEqual(elements.inputEl.textContent, "Public result");
      });

      test("Scroll to top button scrolls messages container to top", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Some response",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const block = elements.messagesEl.querySelector(
          ".block-text"
        ) as HTMLElement;
        dispatchDoubleClick(block);

        const originalScrollTo = elements.messagesEl.scrollTo;
        try {
          let scrolledTo: any = null;
          elements.messagesEl.scrollTo = (options: any) => {
            scrolledTo = options;
          };

          const topBtn = block.querySelector(
            '.action-btn[acp-title="Scroll to top"]'
          ) as HTMLElement;
          assert.ok(topBtn, "expected Scroll to top button");
          topBtn.click();

          assert.deepStrictEqual(scrolledTo, { top: 0, behavior: "smooth" });
        } finally {
          if (originalScrollTo) {
            elements.messagesEl.scrollTo = originalScrollTo;
          } else {
            delete (elements.messagesEl as any).scrollTo;
          }
        }
      });

      test("Scroll to user question button scrolls messages container", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "userMessage",
          text: "My question",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "My answer",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const block = elements.messagesEl.querySelector(
          ".message.assistant .block-text"
        ) as HTMLElement;
        assert.ok(block, "expected assistant block");
        dispatchDoubleClick(block);

        const originalScrollTo = elements.messagesEl.scrollTo;
        try {
          let scrolledTo: any = null;
          elements.messagesEl.scrollTo = (options: any) => {
            scrolledTo = options;
          };

          const userBtn = block.querySelector(
            '.action-btn[acp-title="Scroll to user question"]'
          ) as HTMLElement;
          assert.ok(userBtn, "expected Scroll to user question button");
          userBtn.click();

          assert.ok(scrolledTo !== null, "expected scrollTo to be called");
          assert.strictEqual(scrolledTo.behavior, "smooth");
        } finally {
          if (originalScrollTo) {
            elements.messagesEl.scrollTo = originalScrollTo;
          } else {
            delete (elements.messagesEl as any).scrollTo;
          }
        }
      });

      test("Clicking a file:// link posts an openFile message to vscode", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Here is [filename](file:///home/fiyqkrc/Documents/project/vscode-acp/src/extension.ts#L10-L20) and [relative](src/extension.ts) and [external](https://github.com) and [anchor](#L10)",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const fileLink = elements.messagesEl.querySelector(
          'a[href^="file://"]'
        ) as HTMLAnchorElement;
        const relativeLink = elements.messagesEl.querySelector(
          'a[href="src/extension.ts"]'
        ) as HTMLAnchorElement;
        const externalLink = elements.messagesEl.querySelector(
          'a[href^="https://"]'
        ) as HTMLAnchorElement;
        const anchorLink = elements.messagesEl.querySelector(
          'a[href^="#"]'
        ) as HTMLAnchorElement;

        assert.ok(fileLink, "expected a file link");
        assert.ok(relativeLink, "expected a relative link");
        assert.ok(externalLink, "expected an external link");
        assert.ok(anchorLink, "expected an anchor link");

        // Test file:// link
        mockVsCode._clearMessages();
        fileLink.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
          })
        );
        let messages = mockVsCode._getMessages();
        assert.strictEqual(messages.length, 1);
        assert.deepStrictEqual(messages[0], {
          type: "openFile",
          href: "file:///home/fiyqkrc/Documents/project/vscode-acp/src/extension.ts#L10-L20",
        });

        // Test relative path link
        mockVsCode._clearMessages();
        relativeLink.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
          })
        );
        messages = mockVsCode._getMessages();
        assert.strictEqual(messages.length, 1);
        assert.deepStrictEqual(messages[0], {
          type: "openFile",
          href: "src/extension.ts",
        });

        // Test external link (should not post openFile message)
        mockVsCode._clearMessages();
        externalLink.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
          })
        );
        messages = mockVsCode._getMessages();
        assert.strictEqual(messages.length, 0);

        // Test anchor link (should not post openFile message)
        mockVsCode._clearMessages();
        anchorLink.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
          })
        );
        messages = mockVsCode._getMessages();
        assert.strictEqual(messages.length, 0);
      });

      test("Clicking a diff-header posts an openFile message with path and checkExists", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-diff-test",
          name: "write",
          kind: "write",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-diff-test",
          status: "completed",
          title: "Write file",
          content: [
            {
              type: "diff",
              path: "/home/fiyqkrc/Documents/project/vscode-acp/src/extension.ts",
              oldText: "old content",
              newText: "new content",
            },
          ],
        });

        const diffHeader = elements.messagesEl.querySelector(
          ".diff-header"
        ) as HTMLElement;
        assert.ok(diffHeader, "expected a diff-header");

        mockVsCode._clearMessages();
        diffHeader.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
          })
        );
        const messages = mockVsCode._getMessages();
        assert.strictEqual(messages.length, 1);
        assert.deepStrictEqual(messages[0], {
          type: "openFile",
          path: "/home/fiyqkrc/Documents/project/vscode-acp/src/extension.ts",
          checkExists: true,
        });
      });

      test("Turn separation: each turn gets its own container", () => {
        establishSession(controller);
        // First Turn
        controller.handleMessage({
          type: "userMessage",
          text: "Question 1",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Answer 1",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        // Second Turn
        controller.handleMessage({
          type: "userMessage",
          text: "Question 2",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Answer 2",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const assistantMsgs =
          elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(
          assistantMsgs.length,
          2,
          "Should have 2 separate assistant messages"
        );

        assert.strictEqual(
          assistantMsgs[0].querySelector(".message-actions"),
          null,
          "Turn 1 should not auto-render a toolbar"
        );
        assert.strictEqual(
          assistantMsgs[1].querySelector(".message-actions"),
          null,
          "Turn 2 should not auto-render a toolbar"
        );

        assert.strictEqual(
          assistantMsgs[0].textContent.includes("Answer 1"),
          true
        );
        assert.strictEqual(
          assistantMsgs[0].textContent.includes("Answer 2"),
          false
        );
        assert.strictEqual(
          assistantMsgs[1].textContent.includes("Answer 2"),
          true
        );
      });
    });

    suite("model selection with starring and grouping", () => {
      const testModels = {
        availableModels: [
          { modelId: "model-1", name: "Model 1" },
          { modelId: "model-2", name: "Model 2" },
        ],
        currentModelId: "model-1",
      };

      test("handles sessionMetadata with models", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          models: testModels,
          modes: null,
        });
        assert.strictEqual(elements.modelDropdown.style.display, "flex");
        const label = elements.modelDropdown.querySelector(".selected-label");
        assert.strictEqual(label?.textContent, "Model 1");
      });

      test("renders models in dropdown", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          models: testModels,
          modes: null,
        });

        // Open dropdown
        elements.modelDropdown
          .querySelector(".dropdown-trigger")
          ?.dispatchEvent(new window.MouseEvent("click"));

        const popover =
          elements.modelDropdown.querySelector(".dropdown-popover")!;
        const items = popover.querySelectorAll(".dropdown-item");
        assert.strictEqual(items.length, 2);
      });

      test("starring a model sends toggleModelStar message and renders groups after sessionMetadata update", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          models: testModels,
          modes: null,
        });

        // Open dropdown
        elements.modelDropdown
          .querySelector(".dropdown-trigger")
          ?.dispatchEvent(new window.MouseEvent("click"));
        const popover =
          elements.modelDropdown.querySelector(".dropdown-popover")!;

        // Find star icon for model-2 and click it
        const model2Item = popover.querySelector('[data-id="model-2"]')!;
        const starIcon = model2Item.querySelector(
          ".dropdown-item-star"
        ) as HTMLElement;
        assert.ok(starIcon);
        starIcon.click();

        // Verify toggleModelStar message was sent to Extension
        const messages = mockVsCode._getMessages();
        const toggleMsg = messages.find(
          (m: any) => m.type === "toggleModelStar"
        );
        assert.ok(toggleMsg, "should send toggleModelStar message");
        assert.strictEqual((toggleMsg as any).modelId, "model-2");
        assert.strictEqual((toggleMsg as any).isStarred, true);
        assert.strictEqual((toggleMsg as any).sessionId, "session-1");
        assert.strictEqual((toggleMsg as any).agentId, "test-agent");

        // Simulate Extension replying with updated sessionMetadata
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          models: testModels,
          modes: null,
          starredModels: ["model-2"],
        });

        // Dropdown should now show Starred and All Models groups
        const headers = popover.querySelectorAll(".dropdown-header");
        assert.strictEqual(headers.length, 2);
        assert.strictEqual(headers[0].textContent, "Starred");
        assert.strictEqual(headers[1].textContent, "All Models");

        // Should have model-2 in Starred group and both in All Models group
        const allItems = popover.querySelectorAll(".dropdown-item");
        assert.strictEqual(allItems.length, 3); // 1 starred + 2 all

        assert.strictEqual(allItems[0].getAttribute("data-id"), "model-2");
        assert.strictEqual(allItems[1].getAttribute("data-id"), "model-1");
        assert.strictEqual(allItems[2].getAttribute("data-id"), "model-2");
      });
    });

    suite("input handling", () => {
      test("Enter key sends message", () => {
        establishSession(controller);
        mockVsCode._clearMessages();
        elements.inputEl.innerHTML = "Test message";
        const event = new window.KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: false,
        });
        elements.inputEl.dispatchEvent(event);

        const messages = mockVsCode._getMessages();
        const sent = messages.find(
          (m: unknown) =>
            (m as { type: string; text?: string }).type === "sendMessage" &&
            (m as { type: string; text?: string }).text === "Test message"
        );
        assert.ok(sent, "expected sendMessage with text");
        assert.strictEqual(
          (sent as { sessionId?: string }).sessionId,
          "session-1"
        );
        assert.strictEqual(
          (sent as { agentId?: string }).agentId,
          "test-agent"
        );
      });

      test("Shift+Enter does not send message", () => {
        mockVsCode._clearMessages();
        elements.inputEl.innerHTML = "Test message";
        const event = new window.KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: true,
        });
        elements.inputEl.dispatchEvent(event);

        const messages = mockVsCode._getMessages();
        assert.ok(
          !messages.some(
            (m: unknown) => (m as { type: string }).type === "sendMessage"
          )
        );
      });

      test("empty input does not send message", () => {
        mockVsCode._clearMessages();
        elements.inputEl.innerHTML = "   ";
        const event = new window.KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: false,
        });
        elements.inputEl.dispatchEvent(event);

        const messages = mockVsCode._getMessages();
        assert.ok(
          !messages.some(
            (m: unknown) => (m as { type: string }).type === "sendMessage"
          )
        );
      });

      test("command chips are serialized to plain text in sendMessage", () => {
        establishSession(controller);
        mockVsCode._clearMessages();

        // Simulate a command chip followed by text
        const commandChip = controller.chipRenderer.renderCommandChip(
          "/explain",
          "Explain this"
        );
        elements.inputEl.appendChild(commandChip);
        elements.inputEl.appendChild(document.createTextNode(" this code"));

        const event = new window.KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: false,
        });
        elements.inputEl.dispatchEvent(event);

        const messages = mockVsCode._getMessages();
        const sentMsg = messages.find(
          (m: any) => (m as any).type === "sendMessage"
        ) as any;
        assert.ok(sentMsg, "Message should be sent");
        assert.strictEqual(
          sentMsg.text,
          "/explain this code",
          "Command chip should be serialized to plain text"
        );
        assert.strictEqual(sentMsg.sessionId, "session-1");
        assert.strictEqual(sentMsg.agentId, "test-agent");
        assert.strictEqual(commandChip.textContent?.startsWith("/"), true);
        assert.strictEqual(commandChip.querySelector(".chip-icon"), null);
      });

      test("Escape clears input", () => {
        elements.inputEl.innerHTML = "Test message";
        const event = new window.KeyboardEvent("keydown", { key: "Escape" });
        elements.inputEl.dispatchEvent(event);
        assert.strictEqual(elements.inputEl.textContent, "");
      });
    });

    suite("paste handling", () => {
      /**
       * Helper that calls the inputPanel.handlePaste method with a mock event object.
       * The mock clipboardData matches the shape the handler expects.
       */
      function simulatePaste(clipboardData: {
        items: Array<{ type: string; getAsFile?: () => File | null }>;
        getData: (type: string) => string;
      }): void {
        controller.inputPanel.handlePaste(
          {
            clipboardData,
            preventDefault: () => {},
          },
          (file) =>
            controller.inputPanel.handleImageAttachment(file, (mention) =>
              controller.inputPanel.insertMentionChip(mention)
            )
        );
        controller.inputPanel.updateInputState();
      }

      test("paste plain text inserts text content only", () => {
        mockVsCode._clearMessages();
        elements.inputEl.focus();

        const plainText = "Hello world from paste";
        simulatePaste({
          items: [],
          getData: (type: string) => (type === "text/plain" ? plainText : ""),
        });

        // Verify plain text was inserted
        assert.strictEqual(elements.inputEl.textContent, plainText);
        // Ensure no HTML tags were inserted
        assert.strictEqual(
          elements.inputEl.querySelectorAll("div, span, p, b, i").length,
          0
        );
      });

      test("paste rich HTML from web page extracts plain text only", () => {
        mockVsCode._clearMessages();
        elements.inputEl.focus();

        // Simulate pasting from a webpage with rich formatting
        const richHtml =
          "<p>Hello <b>world</b> with <i>formatting</i></p>" +
          '<a href="http://example.com">a link</a>' +
          "<script>alert('xss')</script>";
        const plainTextFromHtml = "Hello world with formatting";

        simulatePaste({
          items: [{ type: "text/html" }],
          getData: (type: string) => {
            if (type === "text/plain") return plainTextFromHtml;
            if (type === "text/html") return richHtml;
            return "";
          },
        });

        // Should have extracted only the plain text, no HTML tags
        assert.strictEqual(elements.inputEl.textContent, plainTextFromHtml);
        // Verify no dangerous HTML elements were inserted
        assert.strictEqual(
          elements.inputEl.querySelectorAll("p, b, i, a, script").length,
          0
        );
      });

      test("paste XSS attempt does not inject script elements", () => {
        mockVsCode._clearMessages();
        elements.inputEl.focus();

        // Attempt XSS via script injection
        const xssHtml =
          '<div>Hello</div><script>document.body.innerHTML="hacked"</script>';
        const safeText = "Hello";

        simulatePaste({
          items: [{ type: "text/html" }],
          getData: (type: string) => {
            if (type === "text/plain") return safeText;
            if (type === "text/html") return xssHtml;
            return "";
          },
        });

        // Should have extracted plain text, no script tags
        assert.strictEqual(elements.inputEl.textContent, safeText);
        assert.strictEqual(
          elements.inputEl.querySelectorAll("script").length,
          0,
          "script element should not be present after paste"
        );
        assert.strictEqual(
          elements.inputEl.querySelectorAll("div").length,
          0,
          "no div elements should be present"
        );
      });

      test("paste image triggers image attachment", () => {
        mockVsCode._clearMessages();
        elements.inputEl.focus();

        // Create a fake image blob
        const fakeImageBlob = new Blob(["fake-image-data"], {
          type: "image/png",
        });
        const fakeFile = new File([fakeImageBlob], "screenshot.png", {
          type: "image/png",
        });

        // Spy on insertMentionChip to detect image handling
        const originalInsertMentionChip =
          controller.inputPanel.insertMentionChip.bind(controller.inputPanel);
        let imageInserted = false;
        controller.inputPanel.insertMentionChip = function (mention: Mention) {
          if (mention.type === "image") {
            imageInserted = true;
          }
          return originalInsertMentionChip(mention);
        };

        simulatePaste({
          items: [{ type: "image/png", getAsFile: () => fakeFile }],
          getData: () => "",
        });

        // Restore original method
        controller.inputPanel.insertMentionChip = originalInsertMentionChip;

        assert.strictEqual(
          imageInserted,
          true,
          "image attachment should have been triggered"
        );
      });

      test("paste updates input state after paste", () => {
        establishSession(controller);
        mockVsCode._clearMessages();
        elements.inputEl.focus();

        const plainText = "state update test";
        simulatePaste({
          items: [],
          getData: (type: string) => (type === "text/plain" ? plainText : ""),
        });

        // Send button should be enabled after pasting non-empty text
        assert.strictEqual(elements.sendBtn.disabled, false);
      });

      test("paste with no matching listener does not throw", () => {
        mockVsCode._clearMessages();
        elements.inputEl.focus();

        // Empty clipboard data - should be handled gracefully
        assert.doesNotThrow(() => {
          simulatePaste({
            items: [],
            getData: () => "",
          });
        });
      });
    });

    suite("slash command autocomplete", () => {
      const testCommands = [
        { name: "help", description: "Show help" },
        { name: "history", description: "Show history" },
        { name: "clear", description: "Clear chat" },
      ];

      test("getFilteredCommands returns empty for non-slash input", () => {
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("hello");
        assert.deepStrictEqual(result, []);
      });

      test("getFilteredCommands returns empty for plain slash", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("/");
        assert.strictEqual(result.length, 3);
      });

      test("getFilteredCommands filters by prefix", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("/he");
        assert.strictEqual(result.length, 1);
        assert.ok(result.some((c) => c.name === "help"));
      });

      test("getFilteredCommands filters by description", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("/chat");
        assert.strictEqual(result.length, 1);
        assert.strictEqual(result[0].name, "clear");
      });

      test("hideAutocomplete clears and hides", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });
        elements.inputEl.textContent = "/";
        // Simulate input and manual render if needed, but here we just test hide
        elements.commandAutocomplete.innerHTML =
          '<div class="command-item"></div>';
        elements.commandAutocomplete.classList.add("visible");

        controller.inputPanel.autocomplete.hide();
        assert.ok(!elements.commandAutocomplete.classList.contains("visible"));
        assert.strictEqual(elements.commandAutocomplete.innerHTML, "");
      });

      test("command autocomplete items render without command icon", () => {
        const html = controller.inputPanel.autocomplete.renderCommandItem(
          testCommands[0],
          0
        );
        const wrapper = document.createElement("div");
        wrapper.innerHTML = html;
        const item = wrapper.querySelector(".command-item");

        assert.ok(item, "Command item should be rendered");
        assert.strictEqual(item.querySelector(".command-icon"), null);
        assert.strictEqual(
          item.querySelector(".trigger-char")?.textContent,
          "/"
        );
      });

      test("selectAutocomplete fills input with command", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });

        elements.inputEl.textContent = "/he";

        // Mock range and selection
        const range = {
          setStart: () => {},
          setStartAfter: () => {},
          deleteContents: () => {
            elements.inputEl.textContent = "";
          },
          insertNode: (node: Node) => {
            elements.inputEl.textContent += node.textContent;
          },
          startContainer: {
            textContent: "/he",
          },
          startOffset: 3,
          collapse: () => {},
        };

        window.getSelection = () =>
          ({
            rangeCount: 1,
            getRangeAt: () => range,
            collapseToEnd: () => {},
            collapse: () => {},
          }) as any;

        // Trigger updateAutocomplete to set mode and trigger pos
        elements.inputEl.dispatchEvent(new window.Event("input"));

        // Manual render for test purposes if needed, but selectAutocomplete doesn't check visibility
        // but it does check autocompleteMode
        const item = document.createElement("div");
        item.className = "command-item";
        item.setAttribute("data-index", "0");
        elements.commandAutocomplete.appendChild(item);

        item.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        assert.ok(elements.inputEl.textContent.includes("help "));
      });

      test("availableCommands message updates commands", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("/");
        assert.strictEqual(result.length, 3);
      });

      test("sessionMetadata with commands updates commands", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
          modes: null,
          models: null,
        });
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("/");
        assert.strictEqual(result.length, 3);
      });

      test("chatCleared does not clear commands", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });
        controller.handleMessage({ type: "chatCleared" });
        const result =
          controller.inputPanel.autocomplete.getFilteredCommands("/");
        assert.strictEqual(result.length, 3);
      });

      test("Tab key selects command when autocomplete visible", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });
        elements.inputEl.textContent = "/he";
        elements.commandAutocomplete.classList.add("visible");

        const tabEvent = new window.KeyboardEvent("keydown", { key: "Tab" });
        elements.inputEl.dispatchEvent(tabEvent);

        assert.ok(elements.inputEl.textContent.startsWith("/he"));
      });

      test("ArrowDown navigates commands", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "availableCommands",
          sessionId: "session-1",
          agentId: "test-agent",
          commands: testCommands,
        });

        // Mock range and selection for input event
        const range = {
          startContainer: {
            textContent: "/h",
          },
          startOffset: 2,
        };
        window.getSelection = () =>
          ({
            rangeCount: 1,
            getRangeAt: () => range,
          }) as any;

        elements.inputEl.textContent = "/h";
        elements.inputEl.dispatchEvent(new window.Event("input"));

        const downEvent = new window.KeyboardEvent("keydown", {
          key: "ArrowDown",
        });
        elements.inputEl.dispatchEvent(downEvent);

        assert.ok(
          elements.commandAutocomplete.querySelector(".command-item.selected")
        );
      });
    });

    suite("file autocomplete", () => {
      test("replaces the @ query with the selected file chip", () => {
        mockVsCode._clearMessages();

        const queryNode = document.createTextNode("@auto");
        elements.inputEl.appendChild(queryNode);

        const range = document.createRange();
        range.setStart(queryNode, queryNode.length);
        range.collapse(true);

        const selection = window.getSelection();
        assert.ok(selection);
        selection.removeAllRanges();
        selection.addRange(range);

        elements.inputEl.dispatchEvent(new window.Event("input"));

        assert.deepStrictEqual(mockVsCode._getMessages(), [
          { type: "searchFiles", text: "auto" },
        ]);

        controller.handleMessage({
          type: "fileSearchResults",
          results: [
            {
              name: "autocomplete.ts",
              path: "src/views/webview/component/autocomplete.ts",
              dir: "src/views/webview/component",
              type: "file",
              fsPath: "/repo/src/views/webview/component/autocomplete.ts",
            },
          ],
        });

        assert.ok(
          elements.commandAutocomplete.classList.contains("visible"),
          "file autocomplete should be visible"
        );

        elements.inputEl.dispatchEvent(
          new window.KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          })
        );

        const chip = elements.inputEl.querySelector(
          ".mention-chip"
        ) as HTMLElement | null;
        assert.ok(chip, "selected file should be inserted as a chip");
        assert.strictEqual(chip.dataset.name, "autocomplete.ts");
        assert.strictEqual(
          chip.dataset.path,
          "/repo/src/views/webview/component/autocomplete.ts"
        );
        assert.strictEqual(elements.inputEl.textContent, "autocomplete.ts ");
      });
    });

    suite("agent plan display", () => {
      const testPlan = {
        entries: [
          {
            content: "Read files",
            priority: "high" as const,
            status: "completed" as const,
          },
          {
            content: "Analyze code",
            priority: "medium" as const,
            status: "in_progress" as const,
          },
          {
            content: "Generate report",
            priority: "low" as const,
            status: "pending" as const,
          },
        ],
      };

      test("showPlan creates plan element", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.ok(planEl);
      });

      test("showPlan displays all entries", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        const entries = elements.planContainer.querySelectorAll(".plan-entry");
        assert.strictEqual(entries.length, 3);
      });

      test("showPlan shows progress count", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        const progress = elements.planContainer.querySelector(".plan-counter");
        assert.ok(progress);
        assert.strictEqual(progress?.textContent, "1/3");
      });

      test("showPlan applies status classes", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        const completed = elements.planContainer.querySelector(
          ".plan-entry-completed"
        );
        const inProgress = elements.planContainer.querySelector(
          ".plan-entry-in_progress"
        );
        const pending = elements.planContainer.querySelector(
          ".plan-entry-pending"
        );
        assert.ok(completed);
        assert.ok(inProgress);
        assert.ok(pending);
      });

      test("showPlan applies priority classes", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        const high = elements.planContainer.querySelector(
          ".plan-priority-high"
        );
        const medium = elements.planContainer.querySelector(
          ".plan-priority-medium"
        );
        const low = elements.planContainer.querySelector(".plan-priority-low");
        assert.ok(high);
        assert.ok(medium);
        assert.ok(low);
      });

      test("showPlan is collapsed by default", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        const planEntries =
          elements.planContainer.querySelector(".plan-entries");
        assert.ok(planEntries?.classList.contains("collapsed"));
      });

      test("showPlan header is clickable", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        const header = elements.planContainer.querySelector(".plan-header");
        assert.ok(header);
        // Verify it has the collapsed state initially
        const toggleIcon = header?.querySelector(".plan-toggle-icon");
        assert.ok(toggleIcon?.classList.contains("collapsed"));
      });

      test("plan header click toggles expand/collapse", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        let header = elements.planContainer.querySelector(
          ".plan-header"
        ) as HTMLElement;
        let planEntries = elements.planContainer.querySelector(".plan-entries");

        // Initially collapsed
        assert.ok(planEntries?.classList.contains("collapsed"));

        // Click to expand
        if (header) {
          header.click();
        }

        // Re-query after click since DOM is re-rendered
        planEntries = elements.planContainer.querySelector(".plan-entries");

        // Should now be expanded
        assert.ok(!planEntries?.classList.contains("collapsed"));
      });

      test("hidePlan removes plan element", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        controller.auxiliaryPanels.hidePlan();
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.strictEqual(planEl, null);
      });

      test("plan message updates display", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "plan",
          sessionId: "session-1",
          agentId: "test-agent",
          plan: testPlan,
        });
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.ok(planEl);
      });

      test("planComplete message removes display", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "plan",
          plan: testPlan,
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "planComplete",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.strictEqual(planEl, null);
      });

      test("plan message with planId displays", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "plan",
          sessionId: "session-1",
          agentId: "test-agent",
          plan: { entries: testPlan.entries, planId: "p1" },
        });
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.ok(planEl);
        const entryCount =
          elements.planContainer.querySelectorAll(".plan-entry").length;
        assert.strictEqual(entryCount, 3);
      });

      test("planComplete with sessionId removes plan", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "plan",
          sessionId: "session-1",
          agentId: "test-agent",
          plan: { entries: testPlan.entries, planId: "p1" },
        });
        controller.handleMessage({
          type: "planComplete",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.strictEqual(planEl, null);
      });

      test("chatCleared removes plan", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "plan",
          plan: testPlan,
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({ type: "chatCleared" });
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.strictEqual(planEl, null);
      });

      test("showPlan with empty entries hides plan", () => {
        controller.auxiliaryPanels.showPlan(testPlan.entries);
        controller.auxiliaryPanels.showPlan([]);
        const planEl =
          elements.planContainer.querySelector(".agent-plan-sticky");
        assert.strictEqual(planEl, null);
      });
    });

    suite("generic config options dropdown", () => {
      const thoughtLevel = {
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        currentValue: "medium",
        options: [
          { value: "off", name: "Off" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      };
      const otherOption = {
        id: "custom_knob",
        name: "Custom Knob",
        category: null,
        currentValue: "a",
        options: [
          { value: "a", name: "A" },
          { value: "b", name: "B" },
        ],
      };

      test("renders one dropdown per generic config option", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [thoughtLevel, otherOption],
        });

        const wrappers =
          elements.configOptionsContainer.querySelectorAll(".custom-dropdown");
        assert.strictEqual(wrappers.length, 2);
        assert.ok(
          elements.configOptionsContainer.querySelector(
            '[data-config-id="thought_level"]'
          )
        );
        assert.ok(
          elements.configOptionsContainer.querySelector(
            '[data-config-id="custom_knob"]'
          )
        );
      });

      test("thought_level option gets lightbulb icon, others do not", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [thoughtLevel, otherOption],
        });

        const thoughtWrapper =
          elements.configOptionsContainer.querySelector<HTMLElement>(
            '[data-config-id="thought_level"]'
          )!;
        const customWrapper =
          elements.configOptionsContainer.querySelector<HTMLElement>(
            '[data-config-id="custom_knob"]'
          )!;
        assert.ok(
          thoughtWrapper.querySelector(".codicon-lightbulb"),
          "thought_level should have a lightbulb icon"
        );
        assert.strictEqual(
          customWrapper.querySelector(".dropdown-icon"),
          null,
          "non-thought_level options should not have an icon"
        );
      });

      test("uses option.name as the selected label", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [thoughtLevel],
        });

        const label = elements.configOptionsContainer
          .querySelector('[data-config-id="thought_level"]')
          ?.querySelector(".selected-label");
        assert.strictEqual(label?.textContent, "Medium");
      });

      test("sets acp-title to generic config option name and description", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [
            {
              ...thoughtLevel,
              description: "Controls the thinking budget",
            },
          ],
        });

        const wrapper = elements.configOptionsContainer.querySelector(
          '[data-config-id="thought_level"]'
        );
        assert.strictEqual(
          wrapper?.getAttribute("acp-title"),
          "Thought Level\nControls the thinking budget"
        );
      });

      test("sets acp-title to generic config option name only if description is absent", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [
            {
              ...thoughtLevel,
              description: undefined,
            },
          ],
        });

        const wrapper = elements.configOptionsContainer.querySelector(
          '[data-config-id="thought_level"]'
        );
        assert.strictEqual(wrapper?.getAttribute("acp-title"), "Thought Level");
      });

      test("selecting a value posts selectConfigOption with configId and value", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [thoughtLevel],
        });

        const wrapper =
          elements.configOptionsContainer.querySelector<HTMLElement>(
            '[data-config-id="thought_level"]'
          )!;
        wrapper
          .querySelector(".dropdown-trigger")
          ?.dispatchEvent(new window.MouseEvent("click"));
        const popover = wrapper.querySelector(".dropdown-popover")!;
        const items = popover.querySelectorAll(".dropdown-item");
        assert.ok(items.length >= 3);
        const last = items[items.length - 1] as HTMLElement;
        last.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

        const messages = mockVsCode._getMessages();
        const select = messages.find(
          (m): m is { type: string; configId: string; value: string } =>
            typeof m === "object" &&
            m !== null &&
            (m as { type?: unknown }).type === "selectConfigOption"
        );
        assert.ok(select, "expected a selectConfigOption postMessage");
        assert.strictEqual(select!.configId, "thought_level");
        assert.strictEqual(select!.value, "high");
        assert.strictEqual(
          (select as { sessionId?: string }).sessionId,
          "session-1"
        );
        assert.strictEqual(
          (select as { agentId?: string }).agentId,
          "test-agent"
        );
      });

      test("displays item description popover on item mouseenter", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [
            {
              id: "test_option",
              name: "Test Option",
              category: null,
              currentValue: "v1",
              options: [
                {
                  value: "v1",
                  name: "Option 1",
                  description: "Desc for option 1",
                },
                { value: "v2", name: "Option 2", description: null },
              ],
            },
          ],
        });

        const wrapper =
          elements.configOptionsContainer.querySelector<HTMLElement>(
            '[data-config-id="test_option"]'
          )!;
        wrapper
          .querySelector(".dropdown-trigger")
          ?.dispatchEvent(new window.MouseEvent("click"));

        const popover = wrapper.querySelector(".dropdown-popover")!;
        const items = popover.querySelectorAll(".dropdown-item");

        // Hover first item (has description)
        items[0].dispatchEvent(
          new window.MouseEvent("mouseenter", { bubbles: true })
        );
        const descPopover = window.document.querySelector<HTMLElement>(
          ".acp-dropdown-item-desc-popover"
        );
        assert.ok(descPopover, "Expected item desc popover element to exist");
        assert.strictEqual(descPopover?.textContent, "Desc for option 1");
        assert.ok(descPopover?.classList.contains("visible"));

        // Hover second item (no description)
        items[1].dispatchEvent(
          new window.MouseEvent("mouseenter", { bubbles: true })
        );
        assert.strictEqual(descPopover?.classList.contains("visible"), false);
      });

      test("removes dropdown when option no longer present", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [thoughtLevel],
        });
        assert.ok(
          elements.configOptionsContainer.querySelector(
            '[data-config-id="thought_level"]'
          )
        );

        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: null,
          models: null,
          genericConfigOptions: [],
        });
        assert.strictEqual(
          elements.configOptionsContainer.querySelector(
            '[data-config-id="thought_level"]'
          ),
          null
        );
      });
    });

    suite("single-line toolbar compatibility", () => {
      test("creates the overflow settings entry right after the config container", () => {
        establishSession(controller);
        const entry = document.getElementById("session-settings-dropdown");
        assert.ok(entry, "legacy fixtures get the entry injected");
        assert.strictEqual(
          elements.configOptionsContainer.nextElementSibling,
          entry
        );
        assert.ok(document.getElementById("session-settings-btn"));
        // No layout metrics in JSDOM: the entry stays hidden.
        assert.strictEqual(entry!.style.display, "none");
      });

      test("orders attributes and folds nothing without layout metrics", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "sessionMetadata",
          sessionId: "session-1",
          agentId: "test-agent",
          modes: {
            availableModes: [{ id: "ask", name: "Ask" }],
            currentModeId: "ask",
          },
          models: {
            availableModels: [{ modelId: "m1", name: "Model 1" }],
            currentModelId: "m1",
          },
          genericConfigOptions: [
            {
              id: "custom_env",
              name: "Environment",
              category: null,
              options: [{ value: "local", name: "Local" }],
              currentValue: "local",
            },
            {
              id: "thought_level",
              name: "Thought Level",
              category: "thought_level",
              options: [{ value: "high", name: "High" }],
              currentValue: "high",
            },
          ],
        });

        const ids = Array.from(
          elements.configOptionsContainer.querySelectorAll("[data-config-id]")
        ).map((element) => element.getAttribute("data-config-id"));
        assert.deepStrictEqual(ids, ["thought_level", "custom_env"]);
        assert.strictEqual(
          document.querySelectorAll(".is-overflow-hidden").length,
          0
        );
        assert.strictEqual(
          elements.modeDropdown.querySelector(".selected-label")?.textContent,
          "Ask"
        );
        assert.strictEqual(
          elements.modelDropdown.querySelector(".selected-label")?.textContent,
          "Model 1"
        );
      });
    });

    suite("interleaved message streams (messageId)", () => {
      test("new messageId creates a second assistant message without mixing text", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Alpha ",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Beta",
          messageId: "m2",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Gamma",
          messageId: "m1",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 2);
        const first = msgs[0].textContent || "";
        const second = msgs[1].textContent || "";
        assert.ok(first.includes("Alpha"), "first message holds Alpha");
        assert.ok(first.includes("Gamma"), "first message holds Gamma");
        assert.ok(second.includes("Beta"), "second message holds Beta");
        assert.ok(!first.includes("Beta"), "no cross-stream bleed into first");
        assert.ok(
          !second.includes("Alpha"),
          "no cross-stream bleed into second"
        );
      });

      test("interleaved thought and text messageIds do not corrupt blocks", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Answer A",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Reason B",
          messageId: "m2",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Answer C",
          messageId: "m1",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 2);
        assert.strictEqual(
          msgs[0].querySelectorAll(".agent-thought").length,
          0,
          "text stream must not contain thought blocks"
        );
        assert.strictEqual(
          msgs[1].querySelectorAll(".block-text").length,
          0,
          "thought stream must not contain text blocks"
        );
        const first = msgs[0].textContent || "";
        const second = msgs[1].textContent || "";
        assert.ok(first.includes("Answer A"));
        assert.ok(first.includes("Answer C"));
        assert.ok(second.includes("Reason B"));
      });

      test("duplicate messageId appends without creating a new element", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Alpha",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Beta",
          messageId: "m1",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 1);
        assert.strictEqual((msgs[0].textContent || "").trim(), "AlphaBeta");
      });

      test("streamEnd without messageId finalizes every active stream", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "One",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Two",
          messageId: "m2",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 2);
        assert.strictEqual(
          elements.messagesEl.querySelector(".message-actions"),
          null,
          "streamEnd must not auto-render action buttons"
        );
        assert.strictEqual(
          controller.sessionStore.get("session-1")?.isGenerating ?? false,
          false
        );
      });

      test("tool calls attach to the most recent stream", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Note",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-1",
          name: "Read file",
          kind: "read",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-1",
          status: "completed",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 1);
        assert.ok(msgs[0].querySelector(".tool-item"));
        const tools = controller.getTools();
        assert.ok(tools["tool-1"]);
        assert.strictEqual(tools["tool-1"].status, "completed");
      });

      test("getToolsSnapshot aggregates tools across streams", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "One",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-1",
          name: "Read",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Two",
          messageId: "m2",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-2",
          name: "Search",
        });

        assert.strictEqual(
          elements.messagesEl.querySelectorAll(".tool-item").length,
          2
        );
        const tools = controller.getTools();
        assert.ok(tools["tool-1"], "tool from first stream");
        assert.ok(tools["tool-2"], "tool from second stream");
      });

      test("tool completion after a stream switch updates the original block", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "One",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-x",
          name: "Read file",
          kind: "read",
        });
        // Another stream's text switches the current stream mid-tool.
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Two",
          messageId: "m2",
        });
        controller.handleMessage({
          type: "toolCallComplete",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-x",
          status: "completed",
        });

        assert.strictEqual(
          elements.messagesEl.querySelectorAll(".tool-item").length,
          1,
          "no duplicate tool block across streams"
        );
        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.ok(msgs[0].querySelector(".tool-item"));
        assert.strictEqual(controller.getTools()["tool-x"].status, "completed");
      });

      test("unkeyed chunks after streamEnd start a fresh message", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "First",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          text: "Second",
          sessionId: "session-1",
          agentId: "test-agent",
        });

        const msgs = elements.messagesEl.querySelectorAll(".message.assistant");
        assert.strictEqual(msgs.length, 2);
        assert.ok((msgs[0].textContent || "").includes("First"));
        assert.ok((msgs[1].textContent || "").includes("Second"));
      });

      test("a running tool keeps its spinner when another stream starts", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "One",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "toolCallStart",
          sessionId: "session-1",
          agentId: "test-agent",
          toolCallId: "tool-run",
          name: "Run command",
          kind: "execute",
        });
        // A new stream's first chunk finalizes m1's blocks; the running
        // tool must NOT be marked completed by that transition.
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Two",
          messageId: "m2",
        });

        assert.strictEqual(
          controller.getTools()["tool-run"].status,
          "running",
          "tool in the previous stream stays running"
        );
        assert.strictEqual(
          elements.messagesEl.querySelectorAll(".tool-status.running").length,
          1
        );
      });

      test("new messageId finalizes the previous stream", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Old thinking",
          messageId: "m1",
        });
        controller.handleMessage({
          type: "streamChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "New answer",
          messageId: "m2",
        });

        const thoughts = elements.messagesEl.querySelectorAll(".agent-thought");
        assert.strictEqual(thoughts.length, 1);
        assert.strictEqual(
          thoughts[0].getAttribute("open"),
          null,
          "previous stream's thought should be collapsed"
        );
        assert.strictEqual(
          thoughts[0].querySelector(".thought-title")?.textContent,
          "Thought Process"
        );
      });
    });

    suite("agent thought display", () => {
      test("thoughtChunk message creates thought element", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Let me think...",
        });
        const thoughtEl = elements.messagesEl.querySelector(".agent-thought");
        assert.ok(thoughtEl);
      });

      test("thoughtChunk accumulates text", () => {
        establishSession(controller);
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "First part. ",
        });
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Second part.",
        });
        const contentEl = elements.messagesEl.querySelector(".thought-content");
        assert.ok(contentEl);
        assert.ok(contentEl?.textContent?.includes("First part."));
        assert.ok(contentEl?.textContent?.includes("Second part."));
      });

      test("appendThought creates details element", () => {
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        block.appendContent("Thinking about this...");
        const thoughtEl = elements.messagesEl.querySelector(
          "details.agent-thought"
        );
        assert.ok(thoughtEl);
        assert.strictEqual(thoughtEl?.getAttribute("open"), "");
      });

      test("appendThought includes ARIA accessibility attributes", () => {
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        block.appendContent("Thinking...");
        const thoughtEl = elements.messagesEl.querySelector(
          "details.agent-thought"
        );
        assert.ok(thoughtEl);
        assert.strictEqual(thoughtEl?.getAttribute("role"), "status");
        assert.strictEqual(thoughtEl?.getAttribute("aria-live"), "polite");
        assert.strictEqual(
          thoughtEl?.getAttribute("aria-label"),
          "Assistant is thinking"
        );
      });

      test("hideThought closes thought element", () => {
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        block.appendContent("Some thought");
        const activeBlock = controller.messageList
          .getBlockManager()
          .getActiveBlock();
        if (activeBlock && activeBlock.blockType === "thought") {
          controller.messageList.getBlockManager().finalizeBlock(activeBlock);
          controller.messageList.getBlockManager().clearActiveBlock();
        }
        const thoughtEl = elements.messagesEl.querySelector(".agent-thought");
        assert.ok(thoughtEl);
        assert.strictEqual(thoughtEl?.getAttribute("open"), null);
      });

      test("streamStart starts new assistant message", () => {
        establishSession(controller);
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        block.appendContent("Old thought");
        controller.handleMessage({
          type: "streamStart",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        // Old thought stays in previous message
        const thoughtEl = elements.messagesEl.querySelector(".agent-thought");
        assert.ok(thoughtEl);
      });

      test("streamEnd finalizes thought", () => {
        establishSession(controller);
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        block.appendContent("Thinking...");
        controller.handleMessage({
          type: "streamEnd",
          stopReason: "end_turn",
          sessionId: "session-1",
          agentId: "test-agent",
        });
        const thoughtEl = elements.messagesEl.querySelector(".agent-thought");
        assert.ok(thoughtEl);
        assert.strictEqual(thoughtEl?.getAttribute("open"), null);
      });

      test("chatCleared removes thought", () => {
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        block.appendContent("Some thought");
        controller.handleMessage({ type: "chatCleared" });
        const thoughtEl = elements.messagesEl.querySelector(".agent-thought");
        assert.strictEqual(thoughtEl, null);
      });

      test("thought content is wrapped in a scroll-fade container", () => {
        establishSession(controller);
        const { runAllFrames } = installAnimationFrameQueue();
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Let me think...",
        });
        const contentEl = elements.messagesEl.querySelector(
          ".thought-content"
        ) as HTMLElement;
        assert.ok(contentEl);
        const wrapper = contentEl.parentElement;
        assert.ok(wrapper?.classList.contains("scroll-fade"));
        assert.ok(wrapper?.querySelector(".scroll-fade-top"));
        assert.ok(wrapper?.querySelector(".scroll-fade-bottom"));
        assert.ok(contentEl.classList.contains("scroll-fade-content"));
        assert.strictEqual(contentEl.style.overflowY, "auto");
        assert.ok(contentEl.style.maxHeight);
        runAllFrames();
      });

      test("scroll-fade fades respond to scroll position", () => {
        establishSession(controller);
        const { runAllFrames } = installAnimationFrameQueue();
        controller.handleMessage({
          type: "thoughtChunk",
          sessionId: "session-1",
          agentId: "test-agent",
          text: "Let me think...",
        });
        const contentEl = elements.messagesEl.querySelector(
          ".thought-content"
        ) as HTMLElement;
        assert.ok(contentEl);
        const wrapper = contentEl.parentElement as HTMLElement;
        const topFade = wrapper.querySelector(".scroll-fade-top");
        const bottomFade = wrapper.querySelector(".scroll-fade-bottom");
        assert.ok(topFade);
        assert.ok(bottomFade);
        runAllFrames();

        const setScrollMetrics = (scrollTop: number, height: number) => {
          Object.defineProperty(contentEl, "scrollHeight", {
            configurable: true,
            get: () => height,
          });
          Object.defineProperty(contentEl, "clientHeight", {
            configurable: true,
            get: () => 100,
          });
          Object.defineProperty(contentEl, "scrollTop", {
            configurable: true,
            get: () => scrollTop,
          });
          contentEl.dispatchEvent(new window.Event("scroll"));
        };

        setScrollMetrics(0, 100);
        assert.strictEqual(topFade?.classList.contains("visible"), false);
        assert.strictEqual(bottomFade?.classList.contains("visible"), false);

        setScrollMetrics(0, 300);
        assert.strictEqual(topFade?.classList.contains("visible"), false);
        assert.strictEqual(bottomFade?.classList.contains("visible"), true);

        setScrollMetrics(100, 300);
        assert.strictEqual(topFade?.classList.contains("visible"), true);
        assert.strictEqual(bottomFade?.classList.contains("visible"), true);

        setScrollMetrics(200, 300);
        assert.strictEqual(topFade?.classList.contains("visible"), true);
        assert.strictEqual(bottomFade?.classList.contains("visible"), false);
      });

      test("thought content auto-scrolls to the bottom after appending content", () => {
        const { runAllFrames } = installAnimationFrameQueue();
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        const contentEl = elements.messagesEl.querySelector(
          ".thought-content"
        ) as HTMLElement;
        assert.ok(contentEl);

        let scrollTop = 0;
        Object.defineProperty(contentEl, "scrollHeight", {
          configurable: true,
          get: () => 600,
        });
        Object.defineProperty(contentEl, "clientHeight", {
          configurable: true,
          get: () => 200,
        });
        Object.defineProperty(contentEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        block.appendContent("First part. ");
        block.appendContent("Second part.");

        runAllFrames();

        assert.strictEqual(scrollTop, 600);
      });

      test("does not auto-scroll thought after the user wheels up", () => {
        const { runAllFrames } = installAnimationFrameQueue();
        const parentEl = controller.messageList.ensureAssistantMessage();
        const block = controller.messageList
          .getBlockManager()
          .ensureBlock("thought", parentEl, elements.typingIndicatorEl);
        const contentEl = elements.messagesEl.querySelector(
          ".thought-content"
        ) as HTMLElement;
        assert.ok(contentEl);

        let scrollHeight = 1000;
        let scrollTop = 800;
        Object.defineProperty(contentEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(contentEl, "clientHeight", {
          configurable: true,
          get: () => 200,
        });
        Object.defineProperty(contentEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        });

        contentEl.dispatchEvent(new window.Event("scroll"));
        contentEl.dispatchEvent(
          new window.WheelEvent("wheel", { deltaY: -120, bubbles: true })
        );
        scrollTop = 500;
        contentEl.dispatchEvent(new window.Event("scroll"));

        scrollHeight = 2400;
        block.appendContent("More output");
        runAllFrames();

        assert.strictEqual(scrollTop, 500);
      });
    });

    suite("state persistence", () => {
      test("restores input value from state", () => {
        mockVsCode.setState({ isConnected: false, inputValue: "saved text" });
        new WebviewController(
          mockVsCode,
          document,
          window as unknown as Window
        );
        assert.strictEqual(elements.inputEl.textContent, "saved text");
      });

      test("restores connection state from state", () => {
        mockVsCode.setState({ isConnected: true, inputValue: "" });
        const restoredController = new WebviewController(
          mockVsCode,
          document,
          window as unknown as Window
        );
        assert.strictEqual(restoredController.getIsConnected(), true);
      });
    });
  });

  suite("initWebview", () => {
    let dom: JSDOM;

    setup(() => {
      dom = new JSDOM(createWebviewHTML(), {
        runScripts: "dangerously",
        url: "https://localhost",
      });
    });

    teardown(() => {
      dom.window.close();
    });

    test("creates and returns WebviewController", () => {
      const mockVsCode = createMockVsCodeApi();
      const controller = initWebview(
        mockVsCode,
        dom.window.document,
        dom.window as unknown as Window
      );
      assert.ok(controller instanceof WebviewController);
    });
  });

  suite("hasAnsiCodes", () => {
    test("returns true for text with ANSI escape codes", () => {
      assert.strictEqual(hasAnsiCodes("\x1b[31mred\x1b[0m"), true);
    });

    test("returns true for text with bold ANSI code", () => {
      assert.strictEqual(hasAnsiCodes("\x1b[1mbold\x1b[0m"), true);
    });

    test("returns false for plain text", () => {
      assert.strictEqual(hasAnsiCodes("plain text"), false);
    });

    test("returns false for plain plus-bracket text", () => {
      assert.strictEqual(hasAnsiCodes("array +[value]"), false);
    });

    test("returns false for empty string", () => {
      assert.strictEqual(hasAnsiCodes(""), false);
    });

    test("returns true for multiple ANSI codes", () => {
      assert.strictEqual(
        hasAnsiCodes("\x1b[1;31;42mbold red on green\x1b[0m"),
        true
      );
    });

    test("returns true for plus-bracket ANSI codes", () => {
      assert.strictEqual(hasAnsiCodes("+[31mred+[0m"), true);
    });

    test("returns true for plus-bracket bold ANSI code", () => {
      assert.strictEqual(hasAnsiCodes("+[1mbold+[0m"), true);
    });

    test("returns true for terminal cursor and erase control codes", () => {
      assert.strictEqual(hasAnsiCodes("\x1b[2K\x1b[1Gready"), true);
    });
  });

  suite("ansiToHtml", () => {
    test("returns plain text unchanged", () => {
      assert.strictEqual(ansiToHtml("hello world"), "hello world");
    });

    test("escapes HTML in plain text", () => {
      assert.strictEqual(ansiToHtml("<script>"), "&lt;script&gt;");
    });

    test("preserves plain plus-bracket text", () => {
      assert.strictEqual(ansiToHtml("array +[value]"), "array +[value]");
    });

    test("converts red foreground color", () => {
      const result = ansiToHtml("\x1b[31mred text\x1b[0m");
      assert.ok(result.includes('class="ansi-red"'));
      assert.ok(result.includes("red text"));
    });

    test("converts green foreground color", () => {
      const result = ansiToHtml("\x1b[32mgreen\x1b[0m");
      assert.ok(result.includes('class="ansi-green"'));
    });

    test("converts bold style", () => {
      const result = ansiToHtml("\x1b[1mbold\x1b[0m");
      assert.ok(result.includes('class="ansi-bold"'));
      assert.ok(result.includes("bold"));
    });

    test("converts dim style", () => {
      const result = ansiToHtml("\x1b[2mdim\x1b[0m");
      assert.ok(result.includes('class="ansi-dim"'));
    });

    test("converts italic style", () => {
      const result = ansiToHtml("\x1b[3mitalic\x1b[0m");
      assert.ok(result.includes('class="ansi-italic"'));
    });

    test("converts underline style", () => {
      const result = ansiToHtml("\x1b[4munderline\x1b[0m");
      assert.ok(result.includes('class="ansi-underline"'));
    });

    test("converts bright red color", () => {
      const result = ansiToHtml("\x1b[91mbright red\x1b[0m");
      assert.ok(result.includes('class="ansi-bright-red"'));
    });

    test("converts background color", () => {
      const result = ansiToHtml("\x1b[44mblue background\x1b[0m");
      assert.ok(result.includes('class="ansi-bg-blue"'));
    });

    test("handles combined styles", () => {
      const result = ansiToHtml("\x1b[1;31mbold red\x1b[0m");
      assert.ok(result.includes("ansi-bold"));
      assert.ok(result.includes("ansi-red"));
    });

    test("resets styles on code 0", () => {
      const result = ansiToHtml("\x1b[31mred\x1b[0m normal");
      assert.ok(result.includes('class="ansi-red"'));
      assert.ok(result.includes("normal"));
      assert.ok(!result.includes('class="ansi-red">normal'));
    });

    test("handles text before first escape code", () => {
      const result = ansiToHtml("prefix \x1b[32mgreen\x1b[0m");
      assert.ok(result.includes("prefix "));
      assert.ok(result.includes('class="ansi-green"'));
    });

    test("handles text after last escape code", () => {
      const result = ansiToHtml("\x1b[31mred\x1b[0m suffix");
      assert.ok(result.includes("suffix"));
    });

    test("replaces foreground color when new one is set", () => {
      const result = ansiToHtml("\x1b[31mred\x1b[32mgreen\x1b[0m");
      assert.ok(result.includes('class="ansi-red"'));
      assert.ok(result.includes('class="ansi-green"'));
    });

    test("replaces background color when new one is set", () => {
      const result = ansiToHtml("\x1b[41mred bg\x1b[42mgreen bg\x1b[0m");
      assert.ok(result.includes('class="ansi-bg-red"'));
      assert.ok(result.includes('class="ansi-bg-green"'));
    });

    test("handles empty input", () => {
      assert.strictEqual(ansiToHtml(""), "");
    });

    test("handles escape code at end of string", () => {
      const result = ansiToHtml("text\x1b[0m");
      assert.strictEqual(result, "text");
    });

    test("escapes HTML within colored text", () => {
      const result = ansiToHtml("\x1b[31m<b>test</b>\x1b[0m");
      assert.ok(result.includes("&lt;b&gt;test&lt;/b&gt;"));
    });

    test("converts plus-bracket red foreground color", () => {
      const result = ansiToHtml("+[31mred text+[0m");
      assert.ok(result.includes('class="ansi-red"'));
      assert.ok(result.includes("red text"));
    });

    test("converts plus-bracket green foreground color", () => {
      const result = ansiToHtml("+[32mgreen+[0m");
      assert.ok(result.includes('class="ansi-green"'));
    });

    test("converts plus-bracket bold style", () => {
      const result = ansiToHtml("+[1mbold+[0m");
      assert.ok(result.includes('class="ansi-bold"'));
      assert.ok(result.includes("bold"));
    });

    test("normalizes vitest-style terminal control sequences", () => {
      const result = ansiToHtml(
        [
          "\x1b[?25l\x1b[36m DEV \x1b[39m /repo",
          "\x1b[2K\x1b[1G\x1b[31m> src/test/webview.test.ts\x1b[39m (0 test)",
          "progress 10%\rprogress 100%",
          "\x1b[?25h",
        ].join("\n")
      );

      assert.ok(result.includes('class="ansi-cyan"'));
      assert.ok(result.includes(" DEV "));
      assert.ok(result.includes('class="ansi-red"'));
      assert.ok(result.includes("&gt; src/test/webview.test.ts"));
      assert.ok(result.includes("progress 100%"));
      assert.ok(!result.includes("progress 10%"));
      assert.ok(!result.includes("[2K"));
      assert.ok(!result.includes("[1G"));
      assert.ok(!result.includes("?25"));
      assert.ok(!result.includes("\x1b"));
    });
  });

  suite("renderToolDetails with ANSI and XSS", () => {
    test("escapes HTML in plain output", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "cat",
        kind: "read",
        status: "completed",
        rawOutput: { output: "<script>alert('xss')</script>" },
      });
      assert.ok(html.includes("&lt;script&gt;"));
      assert.ok(!html.includes("<script>"));
    });

    test("handles ANSI output with HTML characters", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "grep",
        kind: "search",
        status: "failed",
        terminalOutput: "\x1b[31m<error>\x1b[0m",
      });
      assert.ok(html.includes("&lt;error&gt;"));
      assert.ok(html.includes('class="ansi-red"'));
    });

    test("renders terminal output with non-color control codes safely", () => {
      const html = renderToolDetails({
        toolCallId: "tool-1",
        title: "test",
        kind: "execute",
        status: "completed",
        terminalOutput: "\x1b[2K\x1b[1Gdone",
      });

      assert.ok(html.includes('class="tool-output terminal"'));
      assert.ok(html.includes("done"));
      assert.ok(!html.includes("[2K"));
      assert.ok(!html.includes("[1G"));
      assert.ok(!html.includes("\x1b"));
    });
  });

  suite("tool output typography CSS", () => {
    test("keeps terminal output on the monospace command-output font stack", () => {
      const css = fs.readFileSync(
        path.resolve(__dirname, "..", "..", "media", "main.css"),
        "utf8"
      );
      const dom = new JSDOM(
        `<!DOCTYPE html><style>${css}</style><pre class="tool-output terminal">abc</pre>`
      );
      const output = dom.window.document.querySelector(".tool-output.terminal");
      assert.ok(output);

      const fontFamily = dom.window.getComputedStyle(output).fontFamily;
      assert.ok(fontFamily.includes("--vscode-editor-font-family"));
      assert.ok(fontFamily.includes("monospace"));
    });

    test("keeps input chips vertically aligned with text", () => {
      const css = fs.readFileSync(
        path.resolve(__dirname, "..", "..", "media", "main.css"),
        "utf8"
      );
      const dom = new JSDOM(
        `<!DOCTYPE html><style>${css}</style><div id="input">hello <span class="mention-chip">file.ts</span> <span class="command-chip">/build</span></div>`
      );
      const chips = dom.window.document.querySelectorAll(
        ".mention-chip, .command-chip"
      );
      assert.strictEqual(chips.length, 2);

      chips.forEach((chip) => {
        const style = dom.window.getComputedStyle(chip);
        assert.strictEqual(style.lineHeight, "1.2");
        assert.strictEqual(style.verticalAlign, "middle");
        assert.strictEqual(style.top, "0px");
      });
    });

    test("lets markdown tables fill the container and shrink columns to fit", () => {
      const css = fs.readFileSync(
        path.resolve(__dirname, "..", "..", "media", "main.css"),
        "utf8"
      );
      const dom = new JSDOM(
        `<!DOCTYPE html><style>${css}</style><div class="block block-text"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>`
      );
      const table = dom.window.document.querySelector(
        ".block-text table"
      ) as HTMLElement;
      assert.ok(table);

      const style = dom.window.getComputedStyle(table);
      assert.strictEqual(style.width, "100%");
      assert.notStrictEqual(style.overflowX, "auto");

      const cell = dom.window.document.querySelector(
        ".block-text td"
      ) as HTMLElement;
      const cellStyle = dom.window.getComputedStyle(cell);
      assert.strictEqual(cellStyle.padding, "6px 12px");
      assert.strictEqual(cellStyle.overflowWrap, "anywhere");
    });
  });

  suite("getToolKindIcon", () => {
    test("returns read icon for read kind", () => {
      assert.strictEqual(getToolKindIcon("read"), "codicon codicon-file-text");
    });

    test("returns edit icon for edit kind", () => {
      assert.strictEqual(getToolKindIcon("edit"), "codicon codicon-edit");
    });

    test("returns delete icon for delete kind", () => {
      assert.strictEqual(getToolKindIcon("delete"), "codicon codicon-trash");
    });

    test("returns execute icon for execute kind", () => {
      assert.strictEqual(
        getToolKindIcon("execute"),
        "codicon codicon-terminal"
      );
    });

    test("returns search icon for search kind", () => {
      assert.strictEqual(getToolKindIcon("search"), "codicon codicon-search");
    });

    test("returns fetch icon for fetch kind", () => {
      assert.strictEqual(getToolKindIcon("fetch"), "codicon codicon-globe");
    });

    test("returns move icon for move kind", () => {
      assert.strictEqual(getToolKindIcon("move"), "codicon codicon-references");
    });

    test("returns think icon for think kind", () => {
      assert.strictEqual(getToolKindIcon("think"), "codicon codicon-lightbulb");
    });

    test("returns switch_mode icon for switch_mode kind", () => {
      assert.strictEqual(
        getToolKindIcon("switch_mode"),
        "codicon codicon-sync"
      );
    });

    test("returns other icon for other kind", () => {
      assert.strictEqual(getToolKindIcon("other"), "codicon codicon-tools");
    });

    test("returns empty string for undefined kind", () => {
      assert.strictEqual(getToolKindIcon(undefined), "");
    });
  });

  suite("renderToolSummary with tool kinds", () => {
    test("renders tool kind icon when kind is provided", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "file.txt",
        kind: "read",
        status: "completed",
        rawInput: { path: "file.txt" },
      });
      assert.ok(html.includes('class="codicon codicon-file-text"'));
    });

    test("renders execute kind icon for command tools", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "npm test",
        kind: "execute",
        status: "completed",
        rawInput: { command: "npm test" },
      });
      assert.ok(html.includes('class="codicon codicon-terminal"'));
    });

    test("execute tool prefers intent (description) over locations path in summary", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "bash",
        kind: "execute",
        status: "completed",
        locations: [{ path: "/home/user/project" }],
        rawInput: {
          command: "cd /home/user/project && git status",
          description: "Check git status and recent commits",
        },
      });
      assert.ok(html.includes("Check git status and recent commits"));
      assert.ok(!html.includes("/home/user/project"));
    });

    test("execute tool prefers intent over command when no locations", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "bash",
        kind: "execute",
        status: "completed",
        rawInput: {
          command: "npm test --coverage",
          description: "Run tests with coverage",
        },
      });
      assert.ok(html.includes("Run tests with coverage"));
      assert.ok(!html.includes("npm test --coverage"));
    });

    test("execute tool falls back to command when no intent", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "bash",
        kind: "execute",
        status: "completed",
        rawInput: { command: "npm test" },
      });
      assert.ok(html.includes("npm test"));
    });

    test("execute tool falls back to locations path when no intent or command", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "bash",
        kind: "execute",
        status: "completed",
        locations: [{ path: "/home/user/project" }],
      });
      assert.ok(html.includes("/home/user/project"));
    });

    test("does not render kind icon when kind is undefined", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "unknown_tool",
        status: "in_progress",
      });
      // No specific tool-kind-icon when kind is undefined; spinner is managed in DOM
      assert.ok(!html.includes("tool-kind-icon"));
      assert.ok(html.includes("unknown_tool"));
    });

    test("renders edit tool with edit icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "file.txt",
        kind: "edit",
        status: "completed",
        rawInput: { path: "file.txt" },
      });
      assert.ok(html.includes('class="codicon codicon-edit"'));
      assert.ok(html.includes("<strong>Edit:</strong>"));
    });

    test("renders delete tool with trash icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "old-file.txt",
        kind: "delete",
        status: "completed",
        rawInput: { path: "old-file.txt" },
      });
      assert.ok(html.includes('class="codicon codicon-trash"'));
    });

    test("renders search tool with search icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "pattern",
        kind: "search",
        status: "completed",
        rawInput: { pattern: "pattern" },
      });
      assert.ok(html.includes('class="codicon codicon-search"'));
    });

    test("renders fetch tool with globe icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "https://example.com",
        kind: "fetch",
        status: "completed",
        rawInput: { url: "https://example.com" },
      });
      assert.ok(html.includes('class="codicon codicon-globe"'));
    });

    test("renders think tool with lightbulb icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "thinking",
        kind: "think",
        status: "completed",
      });
      assert.ok(html.includes('class="codicon codicon-lightbulb"'));
    });

    test("renders switch_mode tool with sync icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "switching",
        kind: "switch_mode",
        status: "completed",
      });
      assert.ok(html.includes('class="codicon codicon-sync"'));
    });

    test("renders other tool with gear icon", () => {
      const html = renderToolSummary({
        toolCallId: "tool-1",
        title: "custom tool",
        kind: "other",
        status: "completed",
      });
      assert.ok(html.includes('class="codicon codicon-tools"'));
    });
  });

  suite("diffSummary", () => {
    test("renders diff summary when changes are present", () => {
      const { controller, elements } = setupController();
      establishSession(controller);
      const changes = [
        {
          path: "/test/file1.ts",
          relativePath: "file1.ts",
          oldText: "line1\n",
          newText: "line1\nline2\n",
          status: "pending",
        },
      ];

      controller.handleMessage({
        type: "diffSummary",
        changes,
      } as any);

      assert.strictEqual(elements.diffSummaryContainer.style.display, "block");
      assert.ok(
        elements.diffSummaryContainer.innerHTML.includes("1 files modified")
      );
      assert.ok(elements.diffSummaryContainer.innerHTML.includes("+1"));
      assert.ok(elements.diffSummaryContainer.innerHTML.includes("-0"));
    });

    test("hides diff summary when no changes", () => {
      const { controller, elements } = setupController();
      establishSession(controller);
      controller.handleMessage({
        type: "diffSummary",
        changes: [],
      } as any);

      assert.strictEqual(elements.diffSummaryContainer.style.display, "none");
    });

    test("expands diff summary when toggle button is clicked", () => {
      const { controller, elements } = setupController();
      establishSession(controller);
      const changes = [
        {
          path: "/test/file1.ts",
          relativePath: "file1.ts",
          oldText: "old",
          newText: "new",
          status: "pending",
        },
      ];

      controller.handleMessage({
        type: "diffSummary",
        changes,
      } as any);

      const toggleBtn = elements.diffSummaryContainer.querySelector(
        ".toggle-expand"
      ) as HTMLButtonElement;
      toggleBtn.click();

      assert.ok(
        elements.diffSummaryContainer.innerHTML.includes("diff-summary-list")
      );
      assert.ok(elements.diffSummaryContainer.innerHTML.includes("file1.ts"));
    });

    test("restores diff changes from persisted state", () => {
      const changes = [
        {
          path: "/test/file1.ts",
          relativePath: "file1.ts",
          oldText: "old",
          newText: "new",
          status: "pending",
        },
      ];
      const dom = new JSDOM(createWebviewHTML(), {
        runScripts: "dangerously",
        url: "https://localhost",
      });
      const doc = dom.window.document;
      const win = dom.window;
      const mockVsCode = createMockVsCodeApi();
      (global as any).Node = win.Node;
      (global as any).NodeFilter = win.NodeFilter;

      mockVsCode.setState({
        isConnected: false,
        inputValue: "",
        diffChanges: changes,
      });

      const elements = getElements(doc);
      new WebviewController(mockVsCode, doc, win as unknown as Window);

      assert.strictEqual(elements.diffSummaryContainer.style.display, "block");
      assert.ok(
        elements.diffSummaryContainer.innerHTML.includes("1 files modified")
      );
      dom.window.close();
    });

    test("styles diff action buttons with transparent base, semantic icon colors, and toolbar hover/active", () => {
      const vscodeCss = fs.readFileSync(
        path.resolve(__dirname, "..", "..", "media", "vscode.css"),
        "utf8"
      );
      const mainCss = fs.readFileSync(
        path.resolve(__dirname, "..", "..", "media", "main.css"),
        "utf8"
      );

      const html = `<!DOCTYPE html>
<html>
<head>
  <style>${vscodeCss}</style>
  <style>${mainCss}</style>
</head>
<body class="vscode-light">
  <button class="diff-action-btn accept-all">
    <span class="codicon codicon-check"></span>
  </button>
  <button class="diff-action-btn rollback-all">
    <span class="codicon codicon-discard"></span>
  </button>
  <button class="diff-item-btn review">
    <span class="codicon codicon-diff"></span>
  </button>
  <button class="diff-item-btn accept">
    <span class="codicon codicon-check"></span>
  </button>
  <button class="diff-item-btn rollback">
    <span class="codicon codicon-discard"></span>
  </button>
</body>
</html>`;

      const dom = new JSDOM(html);
      const doc = dom.window.document;
      const acceptBtn = doc.querySelector(
        ".diff-action-btn.accept-all"
      ) as HTMLElement;
      const acceptIcon = doc.querySelector(
        ".accept-all .codicon"
      ) as HTMLElement;
      const rollbackIcon = doc.querySelector(
        ".rollback-all .codicon"
      ) as HTMLElement;
      const itemAcceptIcon = doc.querySelector(
        ".diff-item-btn.accept .codicon"
      ) as HTMLElement;
      const itemRollbackIcon = doc.querySelector(
        ".diff-item-btn.rollback .codicon"
      ) as HTMLElement;

      // 1. Base rule: asserted at declaration level on purpose. JSDOM drops
      // `var()` declarations, so a computed backgroundColor check would report
      // "transparent" even with the base rule deleted -- it cannot catch the
      // regression this rule exists for.
      const baseMatch = mainCss.match(
        /\.diff-action-btn,\s*\.diff-item-btn\s*\{([^}]+)\}/
      );
      assert.ok(baseMatch, "diff buttons need a shared base rule");
      const baseBody = baseMatch[1];
      assert.ok(
        baseBody.includes("background: transparent"),
        "base rule must override vscode.css button background with transparent"
      );
      assert.ok(
        !baseBody.includes("var(--vscode-button-background)"),
        "base rule must not inherit the vscode button background"
      );

      // Exact string rather than substring checks: `includes("color")` would
      // also match vscode.css's default `background-color 0.1s ease`.
      const transition = dom.window
        .getComputedStyle(acceptBtn)
        .transition.replace(/\s+/g, " ")
        .trim();
      assert.strictEqual(
        transition,
        "background-color 0.15s ease, color 0.15s ease",
        "diff buttons should animate both background and icon color"
      );

      // Computed icon colors do resolve the cascade: without the selectors
      // below, the codicon would inherit var(--vscode-button-foreground).
      assert.strictEqual(
        dom.window.getComputedStyle(acceptIcon).color,
        "var(--vscode-testing-iconPassed)",
        "accept-all icon should have passed test icon color"
      );
      assert.strictEqual(
        dom.window.getComputedStyle(rollbackIcon).color,
        "var(--vscode-errorForeground)",
        "rollback-all icon should have error foreground color"
      );
      assert.strictEqual(
        dom.window.getComputedStyle(itemAcceptIcon).color,
        "var(--vscode-testing-iconPassed)",
        "per-file accept icon should have passed test icon color"
      );
      assert.strictEqual(
        dom.window.getComputedStyle(itemRollbackIcon).color,
        "var(--vscode-errorForeground)",
        "per-file rollback icon should have error foreground color"
      );

      // 2. Declaration-level assertions for pseudo-classes that JSDOM cannot simulate
      const hoverMatch = mainCss.match(
        /\.diff-action-btn:hover:not\(:disabled\)[^{]*\{([^}]+)\}/
      );
      assert.ok(hoverMatch, "hover rule must include :not(:disabled)");
      const hoverBody = hoverMatch[1];
      assert.ok(
        hoverBody.includes("--vscode-toolbar-hoverBackground"),
        "hover rule must use --vscode-toolbar-hoverBackground"
      );
      assert.ok(
        hoverBody.includes("rgba(128, 128, 128, 0.15)"),
        "hover rule must provide light/dark neutral fallback"
      );
      assert.ok(
        hoverBody.includes("color: var(--vscode-foreground)"),
        "hover rule must set foreground color"
      );
      assert.ok(
        !hoverBody.includes("!important"),
        "hover rule should not need !important"
      );

      const activeMatch = mainCss.match(
        /\.diff-action-btn:active:not\(:disabled\)[^{]*\{([^}]+)\}/
      );
      assert.ok(activeMatch, "active rule must include :not(:disabled)");
      const activeBody = activeMatch[1];
      assert.ok(
        activeBody.includes("--vscode-toolbar-activeBackground"),
        "active rule must use --vscode-toolbar-activeBackground"
      );
      assert.ok(
        !activeBody.includes("!important"),
        "active rule should not need !important"
      );

      dom.window.close();
    });
  });

  suite("user message bubble CSS", () => {
    test("styles user messages with soft theme accent tint, softened border, and high-contrast fallback", () => {
      const mainCss = fs.readFileSync(
        path.resolve(__dirname, "..", "..", "media", "main.css"),
        "utf8"
      );

      const userRuleMatch = mainCss.match(/\.message\.user\s*\{([^}]+)\}/);
      assert.ok(userRuleMatch, ".message.user rule must exist");
      const userBody = userRuleMatch[1];

      assert.ok(
        userBody.includes("color-mix(") &&
          userBody.includes("--vscode-button-background") &&
          userBody.includes("--vscode-sideBar-background"),
        "user message background should softly mix --vscode-button-background with --vscode-sideBar-background"
      );
      assert.ok(
        !userBody.includes("background: transparent"),
        "user message background must not remain transparent"
      );
      assert.ok(
        userBody.includes("color: var(--vscode-foreground)"),
        "user message foreground must stay --vscode-foreground for markdown readability"
      );
      assert.ok(
        !userBody.includes("--vscode-panel-border"),
        "user message should replace harsh --vscode-panel-border with a softer tinted border"
      );
      assert.ok(
        userBody.includes("border-radius: 12px") &&
          userBody.includes("border-bottom-right-radius: 4px"),
        "user message should refine bubble corner radii"
      );

      const hcMatch = mainCss.match(
        /body\.vscode-high-contrast\s+\.message\.user,\s*body\.vscode-high-contrast-light\s+\.message\.user\s*\{([^}]+)\}/
      );
      assert.ok(hcMatch, "high-contrast .message.user rule must exist");
      assert.ok(
        hcMatch[1].includes("--vscode-contrastBorder"),
        "high-contrast rule must restore --vscode-contrastBorder"
      );
    });
  });

  suite("block actions toolbar CSS", () => {
    test("styles .block-actions with elevated surface, focusBorder frame, high-contrast buttons, and high-contrast theme fallback", () => {
      const mainCss = fs.readFileSync(
        path.resolve(__dirname, "..", "..", "media", "main.css"),
        "utf8"
      );

      const containerMatch = mainCss.match(/\.block-actions\s*\{([^}]+)\}/);
      assert.ok(containerMatch, ".block-actions rule must exist");
      const containerBody = containerMatch[1];

      assert.ok(
        containerBody.includes("--vscode-editorWidget-background") &&
          containerBody.includes("--vscode-focusBorder"),
        ".block-actions should use an elevated widget surface tinted with --vscode-focusBorder"
      );
      assert.ok(
        containerBody.includes("border:") &&
          containerBody.includes("--vscode-focusBorder"),
        ".block-actions must have a crisp border tied to --vscode-focusBorder"
      );
      assert.ok(
        containerBody.includes("box-shadow:") &&
          !containerBody.includes("filter: drop-shadow"),
        ".block-actions should use layered box-shadow instead of blurry drop-shadow"
      );
      assert.ok(
        containerBody.includes("z-index: 20"),
        ".block-actions should stack above code-copy-btn and sticky plan headers"
      );

      const btnMatch = mainCss.match(
        /\.block-actions\s+\.action-btn\s*\{([^}]+)\}/
      );
      assert.ok(btnMatch, ".block-actions .action-btn rule must exist");
      const btnBody = btnMatch[1];

      assert.ok(
        btnBody.includes("color: var(--vscode-foreground)"),
        "action buttons should use full --vscode-foreground instead of dim descriptionForeground"
      );
      assert.ok(
        btnBody.includes("width: 28px") && btnBody.includes("height: 28px"),
        "action buttons should provide a comfortable 28x28 hit target"
      );

      const hoverMatch = mainCss.match(
        /\.block-actions\s+\.action-btn:hover:not\(:disabled\)\s*\{([^}]+)\}/
      );
      assert.ok(
        hoverMatch,
        ".block-actions .action-btn:hover:not(:disabled) rule must exist"
      );
      assert.ok(
        !hoverMatch[1].includes("!important"),
        "hover rule should override vscode.css via specificity without !important"
      );

      const copiedMatch = mainCss.match(
        /\.block-actions\s+\.action-btn\.copied\s*\{([^}]+)\}/
      );
      assert.ok(
        copiedMatch,
        ".block-actions .action-btn.copied rule must exist"
      );
      assert.ok(
        copiedMatch[1].includes("--vscode-testing-iconPassed"),
        "copied state should highlight with --vscode-testing-iconPassed"
      );

      const hcMatch = mainCss.match(
        /body\.vscode-high-contrast\s+\.block-actions,\s*body\.vscode-high-contrast-light\s+\.block-actions\s*\{([^}]+)\}/
      );
      assert.ok(hcMatch, "high-contrast .block-actions rule must exist");
      assert.ok(
        hcMatch[1].includes("--vscode-contrastBorder"),
        "high-contrast rule must use --vscode-contrastBorder"
      );
    });
  });

  suite("StatePersistenceService", () => {
    test("update() before restore() preserves existing state", () => {
      const mockVsCode = createMockVsCodeApi();
      mockVsCode.setState({ isConnected: true, inputValue: "hello" });

      const service = new StatePersistenceService(mockVsCode);

      // Call update() before restore() — should not clobber isConnected
      service.update("inputValue", "world");

      const state = service.restore();
      assert.strictEqual(state?.isConnected, true);
      assert.strictEqual(state?.inputValue, "world");
    });

    test("update() merges into restored state", () => {
      const mockVsCode = createMockVsCodeApi();
      mockVsCode.setState({
        isConnected: true,
        inputValue: "hello",
        diffChanges: [
          {
            path: "/a.ts",
            relativePath: "a.ts",
            oldText: null,
            newText: "x",
            status: "pending",
          },
        ],
      });

      const service = new StatePersistenceService(mockVsCode);
      service.restore(); // populate cache

      service.update("inputValue", "updated");

      const state = service.restore();
      assert.strictEqual(state?.isConnected, true);
      assert.strictEqual(state?.inputValue, "updated");
      assert.strictEqual(state?.diffChanges?.length, 1);
    });

    test("restore() is memoized", () => {
      const mockVsCode = createMockVsCodeApi();
      mockVsCode.setState({ isConnected: false, inputValue: "cached" });

      const service = new StatePersistenceService(mockVsCode);
      const first = service.restore();
      // Mutate the underlying store — second call should still return cached
      mockVsCode.setState({ isConnected: true, inputValue: "changed" });
      const second = service.restore();

      assert.strictEqual(first, second);
      assert.strictEqual(second?.inputValue, "cached");
    });
  });

  suite("computeLineDiff", () => {
    test("returns empty array for empty inputs", () => {
      const result = computeLineDiff("", "");
      assert.strictEqual(result.length, 0);
    });

    test("marks all lines as add for new file", () => {
      const result = computeLineDiff(null, "line1\nline2");
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].type, "add");
      assert.strictEqual(result[0].line, "line1");
      assert.strictEqual(result[1].type, "add");
      assert.strictEqual(result[1].line, "line2");
    });

    test("marks all lines as remove for deleted file", () => {
      const result = computeLineDiff("line1\nline2", null);
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].type, "remove");
      assert.strictEqual(result[1].type, "remove");
    });

    test("marks old as remove and new as add for modified file", () => {
      const result = computeLineDiff("old", "new");
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].type, "remove");
      assert.strictEqual(result[0].line, "old");
      assert.strictEqual(result[1].type, "add");
      assert.strictEqual(result[1].line, "new");
    });

    test("groups consecutive replacements instead of interleaving", () => {
      const oldText = "Line 1\nLine 2";
      const newText = "New 1\nNew 2";
      const result = computeLineDiff(oldText, newText);

      // Should be: [-Line 1, -Line 2, +New 1, +New 2]
      // instead of: [-Line 1, +New 1, -Line 2, +New 2]
      assert.strictEqual(result.length, 4);
      assert.strictEqual(result[0].type, "remove");
      assert.strictEqual(result[0].line, "Line 1");
      assert.strictEqual(result[1].type, "remove");
      assert.strictEqual(result[1].line, "Line 2");
      assert.strictEqual(result[2].type, "add");
      assert.strictEqual(result[2].line, "New 1");
      assert.strictEqual(result[3].type, "add");
      assert.strictEqual(result[3].line, "New 2");
    });

    test("handles small change in large file correctly", () => {
      const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`);
      const oldText = lines.join("\n");
      const newLines = [...lines];
      newLines[100] = "MODIFIED";
      const newText = newLines.join("\n");

      const result = computeLineDiff(oldText, newText);
      const removes = result.filter((r) => r.type === "remove");
      const adds = result.filter((r) => r.type === "add");
      const context = result.filter((r) => r.type === "context");

      assert.strictEqual(result.length, 201, "should have 201 total lines");
      assert.strictEqual(removes.length, 1, "should have exactly 1 removal");
      assert.strictEqual(removes[0].line, "line 100");
      assert.strictEqual(adds.length, 1, "should have exactly 1 addition");
      assert.strictEqual(adds[0].line, "MODIFIED");
      assert.strictEqual(context.length, 199, "should have 199 context lines");
    });

    test("handles duplicate lines in input", () => {
      const result = computeLineDiff("a\na\na", "a\na");
      const removes = result.filter((r) => r.type === "remove");
      const adds = result.filter((r) => r.type === "add");
      const context = result.filter((r) => r.type === "context");

      assert.strictEqual(removes.length, 1, "should remove only 1 duplicate");
      assert.strictEqual(adds.length, 0, "no additions");
      assert.strictEqual(context.length, 2, "should keep 2 as context");
    });

    test("handles duplicate lines with mid-file change", () => {
      const oldText = "a\nb\na\nb\na";
      const newText = "a\nb\nMODIFIED\nb\na";
      const result = computeLineDiff(oldText, newText);
      const removes = result.filter((r) => r.type === "remove");
      const adds = result.filter((r) => r.type === "add");
      const context = result.filter((r) => r.type === "context");

      assert.strictEqual(removes.length, 1);
      assert.strictEqual(removes[0].line, "a");
      assert.strictEqual(adds.length, 1);
      assert.strictEqual(adds[0].line, "MODIFIED");
      assert.strictEqual(
        context.length,
        4,
        "should keep surrounding lines as context"
      );
    });

    test("handles insertion at beginning of large file", () => {
      const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
      const oldText = lines.join("\n");
      const newText = "INSERTED\n" + lines.join("\n");

      const result = computeLineDiff(oldText, newText);
      const adds = result.filter((r) => r.type === "add");
      const removes = result.filter((r) => r.type === "remove");

      assert.strictEqual(adds.length, 1, "should have 1 addition");
      assert.strictEqual(adds[0].line, "INSERTED");
      assert.strictEqual(removes.length, 0, "should have 0 removals");
    });

    test("handles multiple scattered changes in large file", () => {
      const lines = Array.from({ length: 150 }, (_, i) => `line ${i}`);
      const oldText = lines.join("\n");
      const newLines = [...lines];
      newLines[10] = "CHANGED_10";
      newLines[50] = "CHANGED_50";
      newLines[120] = "CHANGED_120";
      const newText = newLines.join("\n");

      const result = computeLineDiff(oldText, newText);
      const removes = result.filter((r) => r.type === "remove");
      const adds = result.filter((r) => r.type === "add");

      assert.strictEqual(removes.length, 3, "should have 3 removals");
      assert.strictEqual(adds.length, 3, "should have 3 additions");
    });

    test("handles append at end of large file", () => {
      const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
      const oldText = lines.join("\n");
      const newText = lines.join("\n") + "\nAPPENDED";

      const result = computeLineDiff(oldText, newText);
      const adds = result.filter((r) => r.type === "add");
      const removes = result.filter((r) => r.type === "remove");

      assert.strictEqual(adds.length, 1, "should have 1 addition");
      assert.strictEqual(adds[0].line, "APPENDED");
      assert.strictEqual(removes.length, 0, "should have 0 removals");
    });
  });

  suite("renderDiff", () => {
    test("returns no changes message for empty diff", () => {
      const result = renderDiff(undefined, "", "");
      assert.ok(result.includes("diff-container"));
      assert.ok(result.includes("No changes"));
    });

    test("renders file path header when provided", () => {
      const result = renderDiff("/path/to/file.ts", null, "new content");
      assert.ok(result.includes("diff-header"));
      assert.ok(result.includes('data-file-path="/path/to/file.ts"'));
      assert.ok(result.includes("/path/to/file.ts"));
    });

    test("renders additions with diff-add class", () => {
      const result = renderDiff(undefined, null, "added line");
      assert.ok(result.includes("diff-add"));
      assert.ok(result.includes('class="diff-line-prefix">+</span>'));
      assert.ok(result.includes('class="diff-line-code">added line</span>'));
    });

    test("renders deletions with diff-remove class", () => {
      const result = renderDiff(undefined, "removed line", null);
      assert.ok(result.includes("diff-remove"));
      assert.ok(result.includes('class="diff-line-prefix">-</span>'));
      assert.ok(result.includes('class="diff-line-code">removed line</span>'));
    });

    test("escapes HTML in diff content", () => {
      const result = renderDiff(
        undefined,
        null,
        "<script>alert('xss')</script>"
      );
      assert.ok(result.includes("&lt;script&gt;"));
      assert.ok(!result.includes("<script>alert"));
    });

    test("omits large sections of unmodified context", () => {
      const oldText = ["match1", ...Array(20).fill("context"), "match2"].join(
        "\n"
      );
      const newText = ["mod1", ...Array(20).fill("context"), "mod2"].join("\n");
      const result = renderDiff(undefined, oldText, newText);
      assert.ok(result.includes("diff-hunk-separator"));
      assert.ok(result.includes("..."));
      assert.ok(result.includes("mod1"));
      assert.ok(result.includes("mod2"));
    });

    test("renders change lines with prefixes", () => {
      const result = renderDiff(undefined, "old line", "new line");
      assert.ok(result.includes('class="diff-line-prefix">-</span>'));
      assert.ok(result.includes('class="diff-line-prefix">+</span>'));
      assert.ok(!result.includes("diff-hunk-header"));
    });

    test("renders multiple hunks with separator only when gaps exist", () => {
      const oldText = ["match1", ...Array(20).fill("context"), "match2"].join(
        "\n"
      );
      const newText = ["mod1", ...Array(20).fill("context"), "mod2"].join("\n");
      const result = renderDiff(undefined, oldText, newText);
      const separators = result.match(/class="diff-hunk-separator"/g);
      assert.ok(separators);
      assert.ok(separators.length >= 1);
      assert.ok(!result.includes("diff-hunk-header"));
    });

    test("no separator between adjacent hunks", () => {
      const oldText = "line1\nline2\nline3";
      const newText = "mod1\nmod2\nmod3";
      const result = renderDiff(undefined, oldText, newText);
      assert.ok(!result.includes("diff-hunk-separator"));
    });

    test("renders change block without clickability or data attributes", () => {
      const result = renderDiff("/test/file.ts", "old line", "new line");
      assert.ok(!result.includes("diff-clickable"));
      assert.ok(!result.includes("data-diff-path"));
      assert.ok(!result.includes("data-diff-start"));
      assert.ok(!result.includes("data-diff-end"));
      assert.ok(result.includes("diff-change-block"));
    });
  });

  suite("Elicitation Blocks", () => {
    let dom: JSDOM;
    let document: Document;
    let window: DOMWindow;
    let mockVsCode: ReturnType<typeof createMockVsCodeApi>;
    let controller: WebviewController;

    setup(() => {
      dom = new JSDOM(createWebviewHTML(), {
        runScripts: "dangerously",
        url: "https://localhost",
      });
      document = dom.window.document;
      window = dom.window;
      mockVsCode = createMockVsCodeApi();
      (global as any).Node = window.Node;
      (global as any).NodeFilter = window.NodeFilter;
      controller = new WebviewController(
        mockVsCode,
        document,
        window as unknown as Window
      );
    });

    teardown(() => {
      dom.window.close();
    });

    function getMessages(): unknown[] {
      return mockVsCode._getMessages();
    }

    function block(): HTMLElement | null {
      return document.querySelector(".message.elicitation");
    }

    function blocks(): NodeListOf<HTMLElement> {
      return document.querySelectorAll(".message.elicitation");
    }

    function formRequest(): ElicitationRequestMessage {
      return {
        type: "elicitationRequest",
        agentId: "test-agent",
        requestId: "elic-1",
        message: "Please configure the deployment",
        mode: "form",
        schema: {
          type: "object",
          title: "Deploy Details",
          properties: {
            target: {
              type: "string",
              title: "Target",
              enum: ["staging", "prod"],
            },
            count: {
              type: "integer",
              title: "Count",
              minimum: 1,
              maximum: 5,
              default: 2,
            },
            dryRun: { type: "boolean", title: "Dry run" },
            tags: {
              type: "array",
              title: "Tags",
              items: { enum: ["a", "b", "c"] },
              default: ["a"],
            },
          },
          required: ["target", "count"],
        },
      };
    }

    function urlRequest(): ElicitationRequestMessage {
      return {
        type: "elicitationRequest",
        agentId: "test-agent",
        requestId: "elic-url",
        message: "Complete the OAuth flow",
        mode: "url",
        url: "https://example.com/oauth",
        elicitationId: "url-1",
      };
    }

    test("renders an inline block with form fields from the schema", () => {
      controller.handleMessage(formRequest());

      assert.ok(block(), "an elicitation block should be inserted");
      const message = document.querySelector(".elicitation-message");
      assert.strictEqual(
        message?.textContent,
        "Please configure the deployment"
      );

      // string enum → radio group
      const radioGroup = document.querySelector(".elicitation-radio-group");
      assert.ok(radioGroup, "string enum should render a radio group");
      const radios = document.querySelectorAll(
        '.elicitation-radio-group input[type="radio"]'
      ) as NodeListOf<HTMLInputElement>;
      assert.strictEqual(radios.length, 2);
      assert.strictEqual(radios[0].value, "staging");
      assert.strictEqual(radios[1].value, "prod");

      // integer → number input with min/max/step and default
      const count = document.querySelector(
        'input[type="number"]'
      ) as HTMLInputElement;
      assert.ok(count, "integer should render a number input");
      assert.strictEqual(count.min, "1");
      assert.strictEqual(count.max, "5");
      assert.strictEqual(count.step, "1");
      assert.strictEqual(count.value, "2");

      // boolean → checkbox
      const dryRun = Array.from(
        document.querySelectorAll('input[type="checkbox"]')
      ).find((el) => (el as HTMLInputElement).id === "elic-elic-1-dryRun");
      assert.ok(dryRun, "boolean should render a checkbox");

      // array → checkbox group with enum options
      const tagBoxes = document.querySelectorAll(
        '.elicitation-checkbox-group input[type="checkbox"]'
      );
      assert.strictEqual(tagBoxes.length, 3);

      // required markers
      assert.strictEqual(
        document.querySelectorAll(".elicitation-field-required").length,
        2
      );
    });

    test("renders field and option description text when present", () => {
      establishSession(controller);
      controller.handleMessage({
        type: "elicitationRequest",
        agentId: "test-agent",
        requestId: "elic-desc",
        message: "Questionnaire",
        mode: "form",
        schema: {
          type: "object",
          properties: {
            lang: {
              type: "string",
              title: "Language",
              description: "Select primary communication language",
              oneOf: [
                { const: "zh", title: "Chinese", description: "Use Chinese" },
                { const: "en", title: "English", description: "Use English" },
              ],
            },
          },
        },
      });

      const fieldDesc = document.querySelector(".elicitation-field-desc");
      assert.strictEqual(
        fieldDesc?.textContent,
        "Select primary communication language"
      );

      const optionDescs = Array.from(
        document.querySelectorAll(".elicitation-option-desc")
      ).map((el) => el.textContent);
      assert.deepStrictEqual(optionDescs, ["Use Chinese", "Use English"]);
    });

    test("blocks submit when required radio field is not selected", () => {
      establishSession(controller);
      controller.handleMessage({
        type: "elicitationRequest",
        agentId: "test-agent",
        requestId: "elic-req-radio",
        message: "Select option",
        mode: "form",
        schema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              title: "Mode",
              oneOf: [
                { const: "a", title: "A" },
                { const: "b", title: "B" },
              ],
            },
          },
          required: ["mode"],
        },
      });
      mockVsCode._clearMessages();

      const submitBtn = document.querySelector(
        ".elicitation-btn-primary"
      ) as HTMLButtonElement;
      submitBtn.click();

      const responses = getMessages().filter(
        (m) => (m as { type: string }).type === "elicitationResponse"
      );
      assert.strictEqual(
        responses.length,
        0,
        "no response should be sent when required radio is unselected"
      );
      const err = document.querySelector(".elicitation-error");
      assert.ok(err, "validation error should be displayed");
      assert.strictEqual(err?.textContent, '"Mode" is required.');
    });

    test("renders concurrent requests as separate blocks", () => {
      controller.handleMessage(formRequest());
      controller.handleMessage({
        ...formRequest(),
        requestId: "elic-2",
        message: "Second request",
      });
      controller.handleMessage(urlRequest());

      assert.strictEqual(blocks().length, 3);
      const texts = Array.from(
        document.querySelectorAll(".elicitation-message")
      )
        .map((el) => el.textContent)
        .filter((t): t is string => t !== null);
      assert.deepStrictEqual(texts, [
        "Please configure the deployment",
        "Second request",
        "Complete the OAuth flow",
      ]);
    });

    test("blocks submit when required fields are missing", () => {
      controller.handleMessage(formRequest());
      mockVsCode._clearMessages();

      const submitBtn = document.querySelector(
        ".elicitation-btn-primary"
      ) as HTMLButtonElement;
      submitBtn.click();

      const responses = getMessages().filter(
        (m) => (m as { type: string }).type === "elicitationResponse"
      );
      assert.strictEqual(responses.length, 0, "no response should be sent");
      assert.ok(
        document.querySelector(".elicitation-error"),
        "validation error should be shown"
      );
      assert.ok(block(), "block stays after failed validation");
    });

    test("submits accept with content and removes the block", () => {
      controller.handleMessage(formRequest());

      const prodRadio = document.querySelector(
        '.elicitation-radio-group input[value="prod"]'
      ) as HTMLInputElement;
      prodRadio.checked = true;
      prodRadio.dispatchEvent(new window.Event("change"));
      mockVsCode._clearMessages();

      const submitBtn = document.querySelector(
        ".elicitation-btn-primary"
      ) as HTMLButtonElement;
      submitBtn.click();

      const response = getMessages().find(
        (m) => (m as { type: string }).type === "elicitationResponse"
      ) as {
        type: string;
        requestId: string;
        elicitationAction: string;
        elicitationContent: Record<string, unknown>;
      };
      assert.ok(response, "accept response should be sent");
      assert.strictEqual(response.requestId, "elic-1");
      assert.strictEqual(response.elicitationAction, "accept");
      assert.strictEqual(response.elicitationContent.target, "prod");
      assert.strictEqual(response.elicitationContent.count, 2);
      assert.strictEqual(response.elicitationContent.dryRun, false);
      assert.deepStrictEqual(response.elicitationContent.tags, ["a"]);
      assert.strictEqual(block(), null, "block removed after submit");
    });

    test("omits empty optional fields from the accepted content", () => {
      controller.handleMessage({
        ...formRequest(),
        schema: {
          type: "object",
          properties: {
            optionalNum: { type: "integer", title: "Optional count" },
            optionalText: { type: "string", title: "Optional note" },
          },
          required: [],
        },
      });
      mockVsCode._clearMessages();

      const submitBtn = document.querySelector(
        ".elicitation-btn-primary"
      ) as HTMLButtonElement;
      submitBtn.click();

      const response = getMessages().find(
        (m) => (m as { type: string }).type === "elicitationResponse"
      ) as {
        elicitationContent: Record<string, unknown>;
      };
      assert.deepStrictEqual(response.elicitationContent, {});
    });

    test("sends decline on cancel button and removes the block", () => {
      controller.handleMessage(formRequest());
      mockVsCode._clearMessages();

      const cancelBtn = Array.from(
        document.querySelectorAll(".elicitation-btn")
      ).find((el) => el.textContent === "Cancel") as HTMLButtonElement;
      cancelBtn.click();

      const response = getMessages().find(
        (m) => (m as { type: string }).type === "elicitationResponse"
      ) as { type: string; elicitationAction: string };
      assert.ok(response);
      assert.strictEqual(response.elicitationAction, "decline");
      assert.strictEqual(block(), null);
    });

    test("url mode renders a link and accepts on Done", () => {
      controller.handleMessage(urlRequest());

      assert.ok(block());
      const link = document.querySelector(
        ".elicitation-url-link"
      ) as HTMLAnchorElement;
      assert.ok(link);
      assert.strictEqual(
        link.getAttribute("href"),
        "https://example.com/oauth"
      );
      assert.strictEqual(link.textContent, "https://example.com/oauth");

      mockVsCode._clearMessages();
      const doneBtn = Array.from(
        document.querySelectorAll(".elicitation-btn")
      ).find((el) => el.textContent === "Done") as HTMLButtonElement;
      doneBtn.click();

      const response = getMessages().find(
        (m) => (m as { type: string }).type === "elicitationResponse"
      ) as { type: string; elicitationAction: string };
      assert.ok(response);
      assert.strictEqual(response.elicitationAction, "accept");
      assert.strictEqual(block(), null);
    });

    test("closes only the matching block on elicitationComplete", () => {
      controller.handleMessage(formRequest());
      controller.handleMessage(urlRequest());
      assert.strictEqual(blocks().length, 2);

      controller.handleMessage({
        type: "elicitationComplete",
        elicitationId: "url-1",
      });

      assert.strictEqual(blocks().length, 1, "form block stays");
      const remaining = block();
      assert.ok(remaining);
      assert.ok(
        remaining.querySelector(".elicitation-form"),
        "the form block is the remaining one"
      );
    });

    test("ignores complete notifications with unknown elicitation ids", () => {
      controller.handleMessage(formRequest());
      controller.handleMessage(urlRequest());

      controller.handleMessage({
        type: "elicitationComplete",
        elicitationId: "stale-id",
      });

      assert.strictEqual(blocks().length, 2, "no block should be removed");
    });

    test("removes all blocks on elicitationCleared", () => {
      establishSession(controller);
      controller.handleMessage(formRequest());
      controller.handleMessage(urlRequest());
      assert.strictEqual(blocks().length, 2);

      controller.handleMessage({
        type: "elicitationCleared",
        sessionId: "session-1",
      });

      assert.strictEqual(blocks().length, 0);
    });
  });

  suite("Compaction Blocks", () => {
    let dom: JSDOM;
    let document: Document;
    let window: DOMWindow;
    let mockVsCode: ReturnType<typeof createMockVsCodeApi>;
    let controller: WebviewController;

    setup(() => {
      dom = new JSDOM(createWebviewHTML(), {
        runScripts: "dangerously",
        url: "https://localhost",
      });
      document = dom.window.document;
      window = dom.window;
      mockVsCode = createMockVsCodeApi();
      (global as any).Node = window.Node;
      (global as any).NodeFilter = window.NodeFilter;
      controller = new WebviewController(
        mockVsCode,
        document,
        window as unknown as Window
      );
    });

    teardown(() => {
      dom.window.close();
    });

    /** Mirrors the harness in the main suite: queue rAF callbacks manually. */
    function installAnimationFrameQueue() {
      let nextFrameId = 1;
      const frames: Array<{ id: number; callback: FrameRequestCallback }> = [];
      (window as any).requestAnimationFrame = (
        callback: FrameRequestCallback
      ) => {
        const id = nextFrameId++;
        frames.push({ id, callback });
        return id;
      };
      (window as any).cancelAnimationFrame = (id: number) => {
        const index = frames.findIndex((frame) => frame.id === id);
        if (index >= 0) {
          frames.splice(index, 1);
        }
      };
      return {
        runAllFrames: () => {
          while (frames.length > 0) {
            const frame = frames.shift();
            assert.ok(frame, "expected a queued animation frame");
            frame.callback(Date.now());
          }
        },
      };
    }

    function block(): HTMLElement | null {
      return document.querySelector(".block-compaction");
    }

    function compactionUpdate(
      overrides: Partial<CompactionUpdateMessage>
    ): CompactionUpdateMessage {
      return {
        type: "compactionUpdate",
        agentId: "test-agent",
        sessionId: "session-1",
        compactionId: "c-1",
        status: "in_progress",
        ...overrides,
      };
    }

    test("creates an expanded block with spinner on in_progress", () => {
      establishSession(controller);
      controller.handleMessage(compactionUpdate({}));

      const el = block();
      assert.ok(el, "a compaction block should be inserted");
      const details = el.querySelector("details");
      assert.ok(details?.hasAttribute("open"), "block should be expanded");
      assert.strictEqual(
        el.querySelector(".compaction-title")?.textContent,
        "Compacting context…"
      );
      assert.ok(
        el.querySelector(".compaction-icon .codicon-loading"),
        "icon should be the loading spinner"
      );
    });

    test("appends chunk content with markdown rendering", () => {
      const { runAllFrames } = installAnimationFrameQueue();
      establishSession(controller);
      controller.handleMessage(compactionUpdate({}));
      controller.handleMessage({
        type: "compactionChunk",
        agentId: "test-agent",
        sessionId: "session-1",
        compactionId: "c-1",
        text: "Summary with **bold**",
      });
      runAllFrames();

      const content = block()?.querySelector(".compaction-content");
      assert.ok(content?.innerHTML.includes("<strong>bold</strong>"));
    });

    test("completed replaces summary and collapses the block", () => {
      const { runAllFrames } = installAnimationFrameQueue();
      establishSession(controller);
      controller.handleMessage(compactionUpdate({}));
      controller.handleMessage({
        type: "compactionChunk",
        agentId: "test-agent",
        sessionId: "session-1",
        compactionId: "c-1",
        text: "streamed draft",
      });
      controller.handleMessage(
        compactionUpdate({
          status: "completed",
          summary: ["Final summary"],
        })
      );
      runAllFrames();

      const el = block();
      assert.ok(el);
      const details = el.querySelector("details");
      assert.ok(!details?.hasAttribute("open"), "block should be collapsed");
      assert.strictEqual(
        el.querySelector(".compaction-title")?.textContent,
        "Context Compacted"
      );
      assert.strictEqual(
        el.querySelector(".compaction-content")?.innerHTML.trim(),
        "<p>Final summary</p>"
      );
    });

    test("omitted summary keeps content, null clears it", () => {
      const { runAllFrames } = installAnimationFrameQueue();
      establishSession(controller);
      controller.handleMessage(compactionUpdate({}));
      controller.handleMessage({
        type: "compactionChunk",
        agentId: "test-agent",
        sessionId: "session-1",
        compactionId: "c-1",
        text: "draft text",
      });
      controller.handleMessage(compactionUpdate({ status: "in_progress" }));
      runAllFrames();
      assert.ok(
        block()
          ?.querySelector(".compaction-content")
          ?.innerHTML.includes("draft text"),
        "omitted summary must keep current content"
      );

      controller.handleMessage(
        compactionUpdate({ status: "in_progress", summary: null })
      );
      runAllFrames();
      assert.strictEqual(
        block()?.querySelector(".compaction-content")?.innerHTML,
        "",
        "null summary must clear content"
      );

      controller.handleMessage({
        type: "compactionChunk",
        agentId: "test-agent",
        sessionId: "session-1",
        compactionId: "c-1",
        text: "fresh draft",
      });
      controller.handleMessage(
        compactionUpdate({ status: "in_progress", summary: [] })
      );
      runAllFrames();
      assert.strictEqual(
        block()?.querySelector(".compaction-content")?.innerHTML,
        "",
        "empty array summary must clear content"
      );
    });

    test("failed keeps the block open and shows the error", () => {
      establishSession(controller);
      controller.handleMessage(
        compactionUpdate({ status: "failed", error: "context too large" })
      );

      const el = block();
      assert.ok(el);
      assert.ok(
        el.querySelector("details")?.hasAttribute("open"),
        "failed block should stay open"
      );
      assert.strictEqual(
        el.querySelector(".compaction-title")?.textContent,
        "Compaction Failed"
      );
      assert.strictEqual(
        el.querySelector(".compaction-error")?.textContent,
        "context too large"
      );
    });

    test("chunks for an unknown compaction id do not create a block", () => {
      establishSession(controller);
      controller.handleMessage({
        type: "compactionChunk",
        agentId: "test-agent",
        sessionId: "session-1",
        compactionId: "unknown",
        text: "orphan",
      });

      assert.strictEqual(block(), null);
    });

    test("cancelled collapses the block without error", () => {
      establishSession(controller);
      controller.handleMessage(compactionUpdate({ status: "cancelled" }));

      const el = block();
      assert.ok(el);
      assert.ok(!el.querySelector("details")?.hasAttribute("open"));
      assert.strictEqual(
        el.querySelector(".compaction-title")?.textContent,
        "Compaction Cancelled"
      );
      assert.strictEqual(
        (el.querySelector(".compaction-error") as HTMLElement).hidden,
        true
      );
    });
  });

  suite("Notice Blocks", () => {
    let dom: JSDOM;
    let document: Document;
    let window: DOMWindow;
    let controller: WebviewController;

    setup(() => {
      dom = new JSDOM(createWebviewHTML(), {
        runScripts: "dangerously",
        url: "https://localhost",
      });
      document = dom.window.document;
      window = dom.window;
      (global as any).Node = window.Node;
      (global as any).NodeFilter = window.NodeFilter;
      controller = new WebviewController(
        createMockVsCodeApi(),
        document,
        window as unknown as Window
      );
    });

    teardown(() => {
      dom.window.close();
    });

    function establishSession(): void {
      controller.handleMessage({
        type: "sessionCreated",
        session: {
          sessionId: "session-1",
          agentId: "test-agent",
          agentName: "Test Agent",
          title: "Test Session",
        },
      });
    }

    function noticeBlocks(): NodeListOf<HTMLElement> {
      return document.querySelectorAll(".block-notice");
    }

    function notice(overrides: Partial<NoticeMessage>): NoticeMessage {
      return {
        type: "notice",
        agentId: "test-agent",
        sessionId: "session-1",
        severity: "info",
        title: "Heads up",
        ...overrides,
      };
    }

    test("renders title and description as plain text", () => {
      establishSession();
      controller.handleMessage(
        notice({
          title: "<img src=x onerror=alert(1)>",
          description: "<b>not bold</b>\nsecond line",
        })
      );

      const blocks = noticeBlocks();
      assert.strictEqual(blocks.length, 1);
      const el = blocks[0];
      assert.strictEqual(
        el.querySelector(".notice-title")?.textContent,
        "<img src=x onerror=alert(1)>"
      );
      assert.strictEqual(
        el.querySelector(".notice-description")?.textContent,
        "<b>not bold</b>\nsecond line"
      );
      assert.strictEqual(
        el.querySelector(".notice-title img"),
        null,
        "agent-supplied HTML must never be parsed"
      );
      assert.ok(el.classList.contains("notice-info"));
      assert.ok(el.querySelector(".notice-icon .codicon-info"));
    });

    test("maps warning and error severities to their own styles", () => {
      establishSession();
      controller.handleMessage(
        notice({ severity: "warning", title: "Careful" })
      );
      controller.handleMessage(notice({ severity: "error", title: "Failed" }));

      const blocks = noticeBlocks();
      assert.strictEqual(blocks.length, 2);
      assert.ok(blocks[0].classList.contains("notice-warning"));
      assert.ok(blocks[0].querySelector(".codicon-warning"));
      assert.ok(blocks[1].classList.contains("notice-error"));
      assert.ok(blocks[1].querySelector(".codicon-error"));
    });

    test("falls back to info styling for unknown severities", () => {
      establishSession();
      controller.handleMessage(
        notice({ severity: "_custom", title: "Custom" })
      );

      const el = noticeBlocks()[0];
      assert.ok(el.classList.contains("notice-info"));
      assert.ok(el.querySelector(".codicon-info"));
    });

    test("dismiss button removes the block", () => {
      establishSession();
      controller.handleMessage(notice({}));
      assert.strictEqual(noticeBlocks().length, 1);

      (
        noticeBlocks()[0].querySelector(".notice-dismiss") as HTMLElement
      ).click();

      assert.strictEqual(noticeBlocks().length, 0);
    });

    test("keeps at most five blocks per session and drops the oldest", () => {
      establishSession();
      for (let i = 1; i <= 6; i += 1) {
        controller.handleMessage(notice({ title: `notice-${i}` }));
      }

      const titles = Array.from(noticeBlocks()).map(
        (el) => el.querySelector(".notice-title")?.textContent
      );
      assert.deepStrictEqual(titles, [
        "notice-2",
        "notice-3",
        "notice-4",
        "notice-5",
        "notice-6",
      ]);
    });

    test("fork (sessionCopy) does not clone notices into the new session", () => {
      establishSession();
      controller.handleMessage(notice({}));

      controller.handleMessage({
        type: "sessionCopy",
        sourceSessionId: "session-1",
        targetSessionId: "session-2",
        agentId: "test-agent",
        agentName: "Test Agent",
      });

      assert.strictEqual(
        noticeBlocks().length,
        1,
        "the forked session must not inherit live notices"
      );
    });

    test("routes a notice to its owning session, not the active tab", () => {
      establishSession();
      controller.handleMessage({
        type: "sessionCreated",
        session: {
          sessionId: "session-2",
          agentId: "test-agent",
          agentName: "Test Agent",
          title: "Background Session",
        },
      });

      // `sessionCreated` auto-selects the new tab; switch back so session-2 is
      // genuinely a background session when the notice arrives.
      controller.handleMessage({
        type: "activeSessionChanged",
        sessionId: "session-1",
      });

      const backgroundContainer = document.querySelector<HTMLElement>(
        '.session-messages-content[data-session-id="session-2"]'
      );
      const activeContainer = document.querySelector<HTMLElement>(
        '.session-messages-content[data-session-id="session-1"]'
      );
      assert.strictEqual(
        activeContainer?.style.display,
        "flex",
        "session-1 should be the active tab"
      );
      assert.strictEqual(
        backgroundContainer?.style.display,
        "none",
        "session-2 should be backgrounded"
      );

      controller.handleMessage(
        notice({ sessionId: "session-2", title: "background only" })
      );

      assert.ok(
        backgroundContainer?.querySelector(".block-notice"),
        "the owning session should receive the notice"
      );
      assert.strictEqual(
        activeContainer?.querySelector(".block-notice"),
        null,
        "the active tab must not receive another session's notice"
      );
    });

    test("sessionClear removes notices", () => {
      establishSession();
      controller.handleMessage(notice({}));
      assert.strictEqual(noticeBlocks().length, 1);

      controller.handleMessage({
        type: "sessionClear",
        sessionId: "session-1",
      });

      assert.strictEqual(noticeBlocks().length, 0);
    });

    test("a first notice reveals the transcript; dismissing it restores welcome", () => {
      establishSession();
      const messagesContainer = document.getElementById("messages-container")!;
      assert.strictEqual(
        messagesContainer.style.display,
        "none",
        "an empty session starts on the welcome view"
      );

      controller.handleMessage(notice({}));
      assert.strictEqual(
        messagesContainer.style.display,
        "flex",
        "the first notice must be visible"
      );

      (
        noticeBlocks()[0].querySelector(".notice-dismiss") as HTMLElement
      ).click();
      assert.strictEqual(
        messagesContainer.style.display,
        "none",
        "dismissing the last content returns to the welcome view"
      );
    });

    test("keeps the live region off the dismiss button", () => {
      establishSession();
      controller.handleMessage(notice({}));

      const el = noticeBlocks()[0];
      const body = el.querySelector(".notice-body");
      assert.strictEqual(body?.getAttribute("role"), "status");
      assert.strictEqual(el.getAttribute("role"), null);
      assert.strictEqual(
        body?.querySelector(".notice-dismiss"),
        null,
        "interactive controls must stay outside the live region"
      );
    });
  });

  suite("Context Menu Restrictions", () => {
    test("isEditableElement correctly identifies editable elements", () => {
      const dom = new JSDOM(
        `<!DOCTYPE html><body>
          <input type="text" id="text-input" />
          <textarea id="textarea-input"></textarea>
          <select id="select-input"><option>1</option></select>
          <div id="contenteditable-div" contenteditable="true">
            <span id="child-span">text</span>
          </div>
          <button id="normal-button">Click</button>
          <div id="normal-div">Normal div</div>
        </body>`,
        { url: "https://localhost" }
      );
      const doc = dom.window.document;

      assert.strictEqual(
        isEditableElement(doc.getElementById("text-input")),
        true
      );
      assert.strictEqual(
        isEditableElement(doc.getElementById("textarea-input")),
        true
      );
      assert.strictEqual(
        isEditableElement(doc.getElementById("select-input")),
        true
      );
      assert.strictEqual(
        isEditableElement(doc.getElementById("contenteditable-div")),
        true
      );
      assert.strictEqual(
        isEditableElement(doc.getElementById("child-span")),
        true
      );
      assert.strictEqual(
        isEditableElement(doc.getElementById("normal-button")),
        false
      );
      assert.strictEqual(
        isEditableElement(doc.getElementById("normal-div")),
        false
      );
      assert.strictEqual(isEditableElement(null), false);
    });

    test("isClickOnSelection detects selection and coordinate bounds", () => {
      const dom = new JSDOM(
        `<!DOCTYPE html><body>
          <p id="para">Sample selectable text</p>
        </body>`,
        { url: "https://localhost" }
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window;
      const para = doc.getElementById("para")!;

      // No selection
      const event1 = new dom.window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 50,
        clientY: 50,
      });
      assert.strictEqual(isClickOnSelection(event1, win), false);

      // Create selection on para
      const range = doc.createRange();
      range.selectNodeContents(para);
      const sel = win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      // Mock getClientRects on range for coordinate testing
      range.getClientRects = () =>
        [
          {
            left: 20,
            right: 100,
            top: 10,
            bottom: 30,
            width: 80,
            height: 20,
          },
        ] as unknown as DOMRectList;

      // Click inside rect bounds
      const insideEvent = new dom.window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 50,
        clientY: 20,
      });
      assert.strictEqual(isClickOnSelection(insideEvent, win), true);

      // Click outside rect bounds
      const outsideEvent = new dom.window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 150,
        clientY: 200,
      });
      assert.strictEqual(isClickOnSelection(outsideEvent, win), false);
    });

    test("webview prevents contextmenu on normal elements without selection", () => {
      const { doc, elements } = setupController();
      const event = new doc.defaultView!.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
      });
      elements.welcomeView.dispatchEvent(event);
      assert.strictEqual(event.defaultPrevented, true);
    });

    test("webview allows contextmenu on editable chat input element", () => {
      const { doc, elements } = setupController();
      const event = new doc.defaultView!.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
      });
      elements.inputEl.dispatchEvent(event);
      assert.strictEqual(event.defaultPrevented, false);
    });

    test("webview allows contextmenu on native input elements", () => {
      const { doc } = setupController();
      const input = doc.createElement("input");
      input.type = "text";
      doc.body.appendChild(input);

      const event = new doc.defaultView!.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
      assert.strictEqual(event.defaultPrevented, false);
    });

    test("webview allows contextmenu on selected text", () => {
      const { doc, window } = setupController();
      const messageDiv = doc.createElement("div");
      messageDiv.textContent = "Selected message text";
      doc.body.appendChild(messageDiv);

      const range = doc.createRange();
      range.selectNodeContents(messageDiv);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      range.getClientRects = () =>
        [
          {
            left: 10,
            right: 100,
            top: 10,
            bottom: 30,
            width: 90,
            height: 20,
          },
        ] as unknown as DOMRectList;

      const event = new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 50,
        clientY: 20,
      });
      messageDiv.dispatchEvent(event);
      assert.strictEqual(event.defaultPrevented, false);
    });

    test("webview prevents contextmenu when clicking outside active selection", () => {
      const { doc, window, elements } = setupController();
      const messageDiv = doc.createElement("div");
      messageDiv.textContent = "Selected message text";
      doc.body.appendChild(messageDiv);

      const range = doc.createRange();
      range.selectNodeContents(messageDiv);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      range.getClientRects = () =>
        [
          {
            left: 10,
            right: 100,
            top: 10,
            bottom: 30,
            width: 90,
            height: 20,
          },
        ] as unknown as DOMRectList;

      const event = new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 300,
        clientY: 400,
      });
      elements.welcomeView.dispatchEvent(event);
      assert.strictEqual(event.defaultPrevented, true);
    });

    test("welcome view renders Install / Manage Agents and Select Agent buttons when 0 agents are available", () => {
      const { controller, doc, elements, mockVsCode } = setupController();
      elements.welcomeView.style.display = "none";

      controller.handleMessage({
        type: "allSessions",
        sessions: [],
        activeSessionId: null,
        hasAvailableAgents: false,
      });

      const welcomeActions = doc.querySelector(
        ".welcome-actions"
      ) as HTMLElement | null;
      assert.ok(welcomeActions);
      assert.notStrictEqual(welcomeActions.style.display, "none");

      const installBtn = doc.querySelector(
        '[data-welcome-action="installAgents"]'
      ) as HTMLElement | null;
      const selectBtn = doc.querySelector(
        '[data-welcome-action="selectAgent"]'
      ) as HTMLElement | null;
      assert.ok(installBtn);
      assert.ok(selectBtn);

      installBtn.click();
      selectBtn.click();

      const posted = mockVsCode._getMessages() as Array<{ type: string }>;
      assert.ok(posted.some((m) => m.type === "installAgents"));
      assert.ok(posted.some((m) => m.type === "selectAgent"));
    });

    test("welcome action buttons are hidden when an agent is available and a session is open", () => {
      const { controller, doc } = setupController();
      const welcomeActions = doc.querySelector(
        ".welcome-actions"
      ) as HTMLElement | null;
      assert.ok(welcomeActions);

      controller.handleMessage({
        type: "allSessions",
        sessions: [
          {
            sessionId: "ses_1",
            agentId: "opencode",
            agentName: "OpenCode",
            title: "New session",
            isGenerating: false,
          },
        ],
        activeSessionId: "ses_1",
        hasAvailableAgents: true,
      });

      assert.strictEqual(welcomeActions.style.display, "none");

      // If all agents later become unavailable, action buttons appear again
      controller.handleMessage({
        type: "agentAvailabilityChanged",
        hasAvailableAgents: false,
      });
      assert.notStrictEqual(welcomeActions.style.display, "none");

      // Re-enabling an available agent hides them again while session is open
      controller.handleMessage({
        type: "agentAvailabilityChanged",
        hasAvailableAgents: true,
      });
      assert.strictEqual(welcomeActions.style.display, "none");

      // Closing the only session shows the action buttons again
      controller.handleMessage({
        type: "sessionClosed",
        sessionId: "ses_1",
        agentId: "opencode",
      });
      assert.notStrictEqual(welcomeActions.style.display, "none");
    });
  });
});
