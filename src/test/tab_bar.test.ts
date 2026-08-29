import * as assert from "assert";
import { JSDOM } from "jsdom";
import { TabBarComponent } from "../views/webview/component/tab-bar";
import { EventBus } from "../views/webview/event-bus";
import { MessageRouter } from "../views/webview/message-router";
import { StatePersistenceService } from "../views/webview/state-persistence";
import { SessionStore } from "../views/webview/session-store";
import type { WebviewContext } from "../views/webview/context";
import type {
  WebviewEventMap,
  SessionTab,
  VsCodeApi,
  ExtensionMessage,
  CloseSessionMessage,
} from "../views/webview/types";

suite("TabBarComponent Test Suite", () => {
  let dom: JSDOM;
  let doc: Document;
  let win: Window;
  let ctx: WebviewContext;

  setup(() => {
    dom = new JSDOM("<!DOCTYPE html><html><body></body></html>");
    doc = dom.window.document;
    win = dom.window as unknown as Window;

    const vscode: VsCodeApi = {
      postMessage: () => {},
      getState: () => undefined,
      setState: (s) => s,
    };

    // Production wiring: the store self-registers on the router so data
    // messages commit before component handlers run.
    const messageRouter = new MessageRouter();
    ctx = {
      vscode,
      doc,
      win,
      stateService: new StatePersistenceService(vscode),
      messageRouter,
      eventBus: new EventBus<WebviewEventMap>(),
      sessionStore: new SessionStore(messageRouter),
    };
  });

  test("renders tabs and marks active tab without agent badge in title", () => {
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
      {
        sessionId: "s2",
        agentId: "claude",
        agentName: "Claude",
        title: "Tab 2",
      },
    ];

    const tabBar = new TabBarComponent(ctx, {});
    tabBar.setSessions(tabs, "s1");

    const tabElements = tabBar.containerEl.querySelectorAll(".tab-item");
    assert.strictEqual(tabElements.length, 2);
    assert.ok(tabElements[0].classList.contains("active"));
    assert.ok(!tabElements[1].classList.contains("active"));
    assert.ok(tabElements[0].textContent?.includes("Tab 1"));
    assert.strictEqual(tabElements[0].querySelector(".tab-agent-badge"), null);
    assert.strictEqual(
      tabElements[0].getAttribute("acp-title"),
      "Gemini: Tab 1"
    );
    assert.strictEqual(
      tabElements[1].getAttribute("acp-title"),
      "Claude: Tab 2"
    );
  });

  test("places generating indicator before title as first child of tab-item", () => {
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
        isGenerating: true,
      },
    ];

    const tabBar = new TabBarComponent(ctx, {});
    tabBar.setSessions(tabs, "s1");

    const tabEl = tabBar.containerEl.querySelector<HTMLElement>(".tab-item");
    assert.ok(tabEl);

    const children = Array.from(tabEl.children);
    assert.strictEqual(children.length, 3);
    assert.ok(children[0].classList.contains("tab-generating-indicator"));
    assert.ok(children[1].classList.contains("tab-title"));
    assert.ok(children[2].classList.contains("tab-close"));

    assert.strictEqual(
      tabEl.firstElementChild?.classList.contains("tab-generating-indicator"),
      true
    );
  });

  test("clicking tab calls onTabSelect", () => {
    let selected = "";
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
      {
        sessionId: "s2",
        agentId: "claude",
        agentName: "Claude",
        title: "Tab 2",
      },
    ];

    const tabBar = new TabBarComponent(ctx, {
      onTabSelect: (sessionId) => {
        selected = sessionId;
      },
    });
    tabBar.setSessions(tabs, "s1");

    const tabElements =
      tabBar.containerEl.querySelectorAll<HTMLElement>(".tab-item");
    tabElements[1].click();

    assert.strictEqual(selected, "s2");
  });

  test("clicking close button sends closeSession message", () => {
    const sentMessages: ExtensionMessage[] = [];
    const vscode: VsCodeApi = {
      postMessage: (msg: unknown) => sentMessages.push(msg as ExtensionMessage),
      getState: () => undefined,
      setState: (s) => s,
    };
    const ctxWithSpy: WebviewContext = {
      ...ctx,
      vscode,
    };

    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
    ];

    const tabBar = new TabBarComponent(ctxWithSpy, {});
    tabBar.setSessions(tabs, "s1");

    const closeBtn =
      tabBar.containerEl.querySelector<HTMLElement>(".tab-close");
    assert.ok(closeBtn);
    closeBtn.click();

    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0].type, "closeSession");
    assert.strictEqual(
      (sentMessages[0] as CloseSessionMessage).sessionId,
      "s1"
    );
    assert.strictEqual(
      (sentMessages[0] as CloseSessionMessage).agentId,
      "gemini"
    );
  });

  test("hides more button by default when not overflowing", () => {
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
    ];

    const tabBar = new TabBarComponent(ctx, {});
    tabBar.setSessions(tabs, "s1");

    assert.strictEqual(tabBar.actionsContainer.style.display, "none");
    assert.strictEqual(tabBar.moreContainer.style.display, "none");
  });

  test("mouse wheel converts vertical scroll to horizontal", () => {
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
    ];

    const tabBar = new TabBarComponent(ctx, {});
    tabBar.setSessions(tabs, "s1");

    const scrollArea =
      tabBar.containerEl.querySelector<HTMLElement>(".tabs-scroll-area");
    assert.ok(scrollArea);

    let scrollLeft = 0;
    Object.defineProperty(scrollArea, "scrollLeft", {
      get: () => scrollLeft,
      set: (v) => {
        scrollLeft = v;
      },
    });

    const wheelEvent = new dom.window.WheelEvent("wheel", { deltaY: 50 });
    scrollArea.dispatchEvent(wheelEvent);
    assert.strictEqual(scrollLeft, 50);
  });

  test("more button click sends showOpenSessions message", () => {
    const sentMessages: ExtensionMessage[] = [];
    const vscode: VsCodeApi = {
      postMessage: (msg: unknown) => sentMessages.push(msg as ExtensionMessage),
      getState: () => undefined,
      setState: (s) => s,
    };
    const ctxWithSpy: WebviewContext = {
      ...ctx,
      vscode,
    };

    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
      {
        sessionId: "s2",
        agentId: "claude",
        agentName: "Claude",
        title: "Tab 2",
      },
    ];

    const tabBar = new TabBarComponent(ctxWithSpy, {});
    tabBar.setSessions(tabs, "s1");

    const moreBtn =
      tabBar.containerEl.querySelector<HTMLElement>(".tab-more-btn");
    assert.ok(moreBtn);
    assert.ok(moreBtn.innerHTML.includes("codicon-ellipsis"));
    moreBtn.click();

    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0].type, "showOpenSessions");
  });

  test("updates generating indicator on updateSession", () => {
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
        isGenerating: false,
      },
      {
        sessionId: "s2",
        agentId: "claude",
        agentName: "Claude",
        title: "Tab 2",
        isGenerating: false,
      },
    ];

    const tabBar = new TabBarComponent(ctx, {});
    tabBar.setSessions(tabs, "s1");

    tabBar.updateSession("s1", { isGenerating: true });
    const tabElements =
      tabBar.containerEl.querySelectorAll<HTMLElement>(".tab-item");
    const s1Gen = tabElements[0].querySelector<HTMLElement>(
      ".tab-generating-indicator"
    );
    const s2Gen = tabElements[1].querySelector<HTMLElement>(
      ".tab-generating-indicator"
    );

    assert.ok(s1Gen);
    assert.strictEqual(s1Gen.style.display, "inline-block");
    assert.ok(s2Gen);
    assert.strictEqual(s2Gen.style.display, "none");

    tabBar.updateSession("s1", { isGenerating: false });
    assert.strictEqual(s1Gen.style.display, "none");
  });

  test("handles allSessions message from messageRouter", () => {
    let selectedSession = "";
    const tabBar = new TabBarComponent(ctx, {
      onTabSelect: (sessionId) => {
        selectedSession = sessionId;
      },
    });

    const msg: ExtensionMessage = {
      type: "allSessions",
      sessions: [
        {
          sessionId: "s1",
          agentId: "gemini",
          agentName: "Gemini",
          title: "Session 1",
        },
        {
          sessionId: "s2",
          agentId: "claude",
          agentName: "Claude",
          title: "Session 2",
        },
      ],
      activeSessionId: "s2",
    };
    ctx.messageRouter
      .getHandlers("allSessions")
      .forEach((h) => h.handleMessage(msg));

    const tabElements =
      tabBar.containerEl.querySelectorAll<HTMLElement>(".tab-item");
    assert.strictEqual(tabElements.length, 2);
    assert.strictEqual(selectedSession, "s2");
    assert.ok(tabElements[1].classList.contains("active"));
  });

  test("handles sessionCreated and sessionClosed messages", () => {
    let selectedSession = "";
    const tabBar = new TabBarComponent(ctx, {
      onTabSelect: (sessionId) => {
        selectedSession = sessionId;
      },
    });

    const createdMsg: ExtensionMessage = {
      type: "sessionCreated",
      session: {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Session 1",
      },
    };
    ctx.messageRouter
      .getHandlers("sessionCreated")
      .forEach((h) => h.handleMessage(createdMsg));

    assert.strictEqual(selectedSession, "s1");
    assert.strictEqual(
      tabBar.containerEl.querySelectorAll(".tab-item").length,
      1
    );

    // Closing is orchestrated by the controller via the store; the tab bar
    // reacts through its watchSessionRemoved subscription.
    ctx.sessionStore.remove("s1");

    assert.strictEqual(
      tabBar.containerEl.querySelectorAll(".tab-item").length,
      0
    );
  });

  test("setActiveSession scrolls the scrollArea to reveal an overflowing tab to the right", () => {
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
      {
        sessionId: "s2",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 2",
      },
    ];
    const tabBar = new TabBarComponent(ctx, {});
    tabBar.setSessions(tabs, "s1");

    const scrollArea =
      tabBar.containerEl.querySelector<HTMLElement>(".tabs-scroll-area")!;
    const tabEls =
      tabBar.containerEl.querySelectorAll<HTMLElement>(".tab-item");

    scrollArea.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 200,
        top: 0,
        bottom: 32,
        width: 200,
        height: 32,
      }) as DOMRect;
    tabEls[1].getBoundingClientRect = () =>
      ({
        left: 220,
        right: 300,
        top: 0,
        bottom: 32,
        width: 80,
        height: 32,
      }) as DOMRect;

    let scrolledTo: ScrollToOptions | null = null;
    scrollArea.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options === "object") {
        scrolledTo = options;
      }
    };

    tabBar.setActiveSession("s2");

    assert.deepStrictEqual(scrolledTo, { left: 100, behavior: "smooth" });
  });

  test("setActiveSession scrolls the scrollArea to reveal an overflowing tab to the left", () => {
    const tabs: SessionTab[] = [
      {
        sessionId: "s1",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 1",
      },
      {
        sessionId: "s2",
        agentId: "gemini",
        agentName: "Gemini",
        title: "Tab 2",
      },
    ];
    const tabBar = new TabBarComponent(ctx, {});
    tabBar.setSessions(tabs, "s2");

    const scrollArea =
      tabBar.containerEl.querySelector<HTMLElement>(".tabs-scroll-area")!;
    const tabEls =
      tabBar.containerEl.querySelectorAll<HTMLElement>(".tab-item");

    scrollArea.scrollLeft = 150;
    scrollArea.getBoundingClientRect = () =>
      ({
        left: 50,
        right: 250,
        top: 0,
        bottom: 32,
        width: 200,
        height: 32,
      }) as DOMRect;
    tabEls[0].getBoundingClientRect = () =>
      ({
        left: 10,
        right: 90,
        top: 0,
        bottom: 32,
        width: 80,
        height: 32,
      }) as DOMRect;

    let scrolledTo: ScrollToOptions | null = null;
    scrollArea.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options === "object") {
        scrolledTo = options;
      }
    };

    tabBar.setActiveSession("s1");

    assert.deepStrictEqual(scrolledTo, { left: 110, behavior: "smooth" });
  });
});
