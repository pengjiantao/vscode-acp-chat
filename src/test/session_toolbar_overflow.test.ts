import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { JSDOM, DOMWindow } from "jsdom";
import {
  SessionToolbarComponent,
  fitAttributePrefix,
  getConfigOptionIconClass,
  isThoughtLevelOption,
  MIN_READABLE_PILL_PX,
  PILL_FIT_CAP_PX,
} from "../views/webview/component/session-toolbar";
import type { WebviewContext } from "../views/webview/context";
import { EventBus } from "../views/webview/event-bus";
import { MessageRouter } from "../views/webview/message-router";
import { SessionStore } from "../views/webview/session-store";
import { StatePersistenceService } from "../views/webview/state-persistence";
import type {
  GenericConfigOption,
  SessionMetadataState,
  VsCodeApi,
  WebviewEventMap,
} from "../views/webview/types";

function createFixture(): string {
  return `<!DOCTYPE html><html><body>
    <div id="options-bar" role="toolbar">
      <div id="left-options">
        <button id="attach-image" class="icon-button"></button>
        <div class="custom-dropdown" id="mode-dropdown" style="display: none;">
          <div class="dropdown-trigger">
            <span class="dropdown-icon codicon codicon-sparkle"></span>
            <span class="selected-label">Mode</span>
            <span class="dropdown-chevron"><span class="codicon codicon-chevron-down"></span></span>
          </div>
          <div class="dropdown-popover"></div>
        </div>
        <div class="custom-dropdown" id="model-dropdown" style="display: none;">
          <div class="dropdown-trigger">
            <span class="dropdown-icon codicon codicon-robot"></span>
            <span class="selected-label">Model</span>
            <span class="dropdown-chevron"><span class="codicon codicon-chevron-down"></span></span>
          </div>
          <div class="dropdown-popover"></div>
        </div>
        <div id="config-options-container" class="config-options-container"></div>
        <div id="session-settings-dropdown" class="session-settings-dropdown" style="display: none;">
          <button
            id="session-settings-btn"
            type="button"
            class="icon-button session-settings-trigger"
            aria-label="Session settings"
            acp-title="Session settings"
            aria-haspopup="menu"
            aria-expanded="false"
          >
            <span class="dropdown-icon codicon codicon-settings"></span>
          </button>
        </div>
      </div>
      <div id="right-options">
        <div id="context-usage-ring" class="context-usage" hidden>
          <svg viewBox="0 0 18 18" width="18" height="18" role="img">
            <circle class="context-usage__bg" cx="9" cy="9" r="7"></circle>
            <circle class="context-usage__fg" cx="9" cy="9" r="7"></circle>
          </svg>
        </div>
        <button id="send" class="icon-button"></button>
        <button id="stop" class="icon-button" style="display: none;"></button>
      </div>
    </div>
  </body></html>`;
}

/** Stub offset/client widths and the bounding rect of one element. */
function setBox(
  element: Element,
  width: number,
  height = 24,
  left = 0,
  top = 0
): void {
  Object.defineProperty(element, "offsetWidth", {
    configurable: true,
    get: () => width,
  });
  Object.defineProperty(element, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  element.getBoundingClientRect = () =>
    ({
      width,
      height,
      left,
      top,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
}

interface Harness {
  dom: JSDOM;
  jsdom: DOMWindow;
  doc: Document;
  win: Window;
  store: SessionStore;
  toolbar: SessionToolbarComponent;
  messages: Array<Record<string, unknown>>;
  ctx: WebviewContext;
}

function mountToolbar(html = createFixture()): Harness {
  const dom = new JSDOM(html, { url: "https://localhost" });
  const doc = dom.window.document;
  const win = dom.window as unknown as Window;
  const messages: Array<Record<string, unknown>> = [];
  const vscode: VsCodeApi = {
    postMessage: (message) => messages.push(message as never),
    getState: () => undefined,
    setState: (state) => state,
  };
  const store = new SessionStore();
  store.getOrCreate({
    sessionId: "session-1",
    agentId: "agent-1",
    agentName: "Agent",
    title: "Session",
  });
  store.setActiveSessionId("session-1");

  const ctx: WebviewContext = {
    doc,
    win,
    vscode,
    sessionStore: store,
    stateService: new StatePersistenceService(vscode),
    messageRouter: new MessageRouter(),
    eventBus: new EventBus<WebviewEventMap>(),
    getSessionContext: () => ({ sessionId: "session-1", agentId: "agent-1" }),
  };

  const toolbar = new SessionToolbarComponent(ctx);
  return {
    dom,
    jsdom: dom.window,
    doc,
    win,
    store,
    toolbar,
    messages,
    ctx,
  };
}

function configOption(
  id: string,
  name: string,
  category: string | null = null,
  currentValue = "on"
): GenericConfigOption {
  return {
    id,
    name,
    category,
    options: [
      { value: "on", name: "On" },
      { value: "off", name: "Off" },
    ],
    currentValue,
  };
}

function metadata(
  overrides: Partial<SessionMetadataState> = {}
): SessionMetadataState {
  return {
    modes: {
      availableModes: [
        { id: "ask", name: "Ask" },
        { id: "edit", name: "Edit" },
      ],
      currentModeId: "ask",
    },
    models: {
      availableModels: [
        { modelId: "model-1", name: "Model One" },
        { modelId: "model-2", name: "Model Two" },
      ],
      currentModelId: "model-1",
    },
    genericConfigOptions: [
      configOption("custom_env", "Environment"),
      configOption("thought_level", "Thought Level", "thought_level"),
      configOption("flag", "Flag"),
    ],
    starredModels: [],
    ...overrides,
  };
}

/**
 * Stub the strip geometry after the pills exist, then relayout. Widths are
 * applied in display order: mode, model, thought level, then agent options.
 */
function applyLayout(
  harness: Harness,
  barWidth: number,
  widths: number[],
  rightWidth = 56
): void {
  const { doc } = harness;
  setBox(doc.getElementById("attach-image")!, 24);
  setBox(doc.getElementById("right-options")!, rightWidth);
  setBox(doc.getElementById("options-bar")!, barWidth);
  const pills = [
    doc.getElementById("mode-dropdown")!,
    doc.getElementById("model-dropdown")!,
    ...Array.from(doc.querySelectorAll<HTMLElement>("[data-config-id]")),
  ];
  pills.forEach((pill, index) => setBox(pill, widths[index] ?? 100));
  harness.toolbar.relayout();
}

suite("session toolbar overflow layout", () => {
  test("orders attributes mode → model → thought level → others", () => {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(metadata());

    const container = harness.doc.getElementById("config-options-container")!;
    const configIds = Array.from(
      container.querySelectorAll<HTMLElement>("[data-config-id]")
    ).map((element) => element.getAttribute("data-config-id"));

    assert.deepStrictEqual(configIds, ["thought_level", "custom_env", "flag"]);

    const thought = container.querySelector<HTMLElement>(
      '[data-config-id="thought_level"]'
    )!;
    assert.ok(thought.querySelector(".codicon-lightbulb"));
    assert.strictEqual(
      container
        .querySelector<HTMLElement>('[data-config-id="custom_env"]')!
        .querySelector(".dropdown-icon"),
      null
    );
  });

  test("shared icon helper matches the toolbar pills", () => {
    assert.strictEqual(
      getConfigOptionIconClass(configOption("x", "X", "thought_level")),
      "codicon-lightbulb"
    );
    assert.strictEqual(
      getConfigOptionIconClass(configOption("y", "Y", null)),
      undefined
    );
    assert.strictEqual(
      isThoughtLevelOption(configOption("thought_level", "T", null)),
      true
    );
  });

  test("keeps reorganised generic config nodes instead of rebuilding them", () => {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(
      metadata({
        genericConfigOptions: [
          configOption("custom_env", "Environment"),
          configOption("thought_level", "Thought Level", "thought_level"),
        ],
      })
    );
    const container = harness.doc.getElementById("config-options-container")!;
    const thought = container.querySelector(
      '[data-config-id="thought_level"]'
    )!;
    const env = container.querySelector('[data-config-id="custom_env"]')!;

    harness.toolbar.updateMetadata(
      metadata({
        genericConfigOptions: [
          configOption("custom_env", "Environment", null, "off"),
          configOption("thought_level", "Thought Level", "thought_level"),
        ],
      })
    );

    assert.strictEqual(
      container.querySelector('[data-config-id="thought_level"]'),
      thought
    );
    assert.strictEqual(
      container.querySelector('[data-config-id="custom_env"]'),
      env
    );
    assert.strictEqual(container.children[0], thought);
    assert.strictEqual(container.children[1], env);
  });

  test("fitAttributePrefix elastic last pill avoids large blank gaps", () => {
    const alloc = fitAttributePrefix([110, 220], 260, 4);
    assert.ok(alloc);
    assert.strictEqual(alloc![0], 110);
    assert.ok(alloc![1] >= MIN_READABLE_PILL_PX);
    assert.strictEqual(alloc![0] + alloc![1] + 4, 260);
  });

  test("fitAttributePrefix caps ideal widths and backfills surplus", () => {
    // Two very wide labels: both start at the fit cap, then the surplus is
    // handed to the highest-priority pill first.
    const alloc = fitAttributePrefix([400, 400], 500, 4);
    assert.ok(alloc);
    assert.strictEqual(alloc![1], PILL_FIT_CAP_PX);
    assert.strictEqual(alloc![0], 500 - 4 - PILL_FIT_CAP_PX);
    assert.strictEqual(alloc![0] + alloc![1] + 4, 500);

    // Returns null when even the first pill cannot reach its readable floor.
    assert.strictEqual(
      fitAttributePrefix([200, 200], MIN_READABLE_PILL_PX - 1, 4),
      null
    );
  });

  test("wide panel shows every attribute and hides the settings entry", () => {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(metadata());
    applyLayout(harness, 1200, [110, 220, 100, 90, 80]);

    const settings = harness.doc.getElementById("session-settings-dropdown")!;
    assert.strictEqual(settings.style.display, "none");
    harness.doc
      .querySelectorAll("#left-options .custom-dropdown")
      .forEach((pill) => {
        assert.strictEqual(
          pill.classList.contains("is-overflow-hidden"),
          false
        );
      });
  });

  test("medium panel keeps a prefix and shows the settings entry", () => {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(metadata());
    applyLayout(harness, 520, [200, 240, 180, 170, 160]);

    const settings = harness.doc.getElementById("session-settings-dropdown")!;
    assert.strictEqual(settings.style.display, "flex");
    const mode = harness.doc.getElementById("mode-dropdown")!;
    const model = harness.doc.getElementById("model-dropdown")!;
    assert.strictEqual(mode.classList.contains("is-overflow-hidden"), false);
    assert.strictEqual(model.classList.contains("is-overflow-hidden"), false);
    harness.doc
      .querySelectorAll<HTMLElement>("[data-config-id]")
      .forEach((element) => {
        assert.strictEqual(
          element.classList.contains("is-overflow-hidden"),
          true
        );
      });
  });

  test("narrow panel hides every pill and keeps only the settings entry", () => {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(metadata());
    applyLayout(harness, 200, [200, 240, 180, 170, 160]);

    const settings = harness.doc.getElementById("session-settings-dropdown")!;
    assert.strictEqual(settings.style.display, "flex");
    harness.doc
      .querySelectorAll("#left-options .custom-dropdown")
      .forEach((pill) => {
        assert.strictEqual(pill.classList.contains("is-overflow-hidden"), true);
      });
  });

  test("deactivating a previously folded mode clears its overflow state", () => {
    const harness = mountToolbar();
    const initial = metadata();
    harness.toolbar.updateMetadata(initial);
    applyLayout(harness, 200, [200, 240, 180, 170, 160]);

    const mode = harness.doc.getElementById("mode-dropdown")!;
    assert.strictEqual(mode.classList.contains("is-overflow-hidden"), true);

    harness.toolbar.updateMetadata({
      ...initial,
      modes: null,
      models: null,
      genericConfigOptions: initial.genericConfigOptions,
    });

    assert.strictEqual(mode.classList.contains("is-overflow-hidden"), false);
    assert.strictEqual(mode.style.maxWidth, "");
    assert.strictEqual(mode.style.display, "none");
  });

  test("showing the context ring recomputes folding synchronously", () => {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(
      metadata({
        genericConfigOptions: [
          configOption("thought_level", "Thought", "thought_level"),
        ],
      })
    );
    applyLayout(harness, 600, [200, 240, 180], 56);
    assert.strictEqual(
      harness.doc.getElementById("session-settings-dropdown")!.style.display,
      "none"
    );

    // The ring becomes visible and enlarges the fixed right-hand area.
    applyLayout(harness, 600, [200, 240, 180], 156);
    harness.toolbar.updateContextUsage({ used: 10, size: 100, cost: null });

    assert.strictEqual(
      harness.doc.getElementById("session-settings-dropdown")!.style.display,
      "flex"
    );
    assert.strictEqual(
      harness.doc
        .querySelector('[data-config-id="thought_level"]')!
        .classList.contains("is-overflow-hidden"),
      true
    );
  });

  test("no layout metrics leaves every pill visible", () => {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(metadata());
    harness.doc
      .querySelectorAll("#left-options .custom-dropdown")
      .forEach((pill) => {
        assert.strictEqual(
          pill.classList.contains("is-overflow-hidden"),
          false
        );
      });
    assert.strictEqual(
      harness.doc.getElementById("session-settings-dropdown")!.style.display,
      "none"
    );
  });
});

suite("session settings cascading menu", () => {
  function mountWithOverflow(): Harness {
    const harness = mountToolbar();
    harness.toolbar.updateMetadata(metadata());
    applyLayout(harness, 200, [200, 240, 180, 170, 160]);
    assert.strictEqual(
      harness.doc.getElementById("session-settings-dropdown")!.style.display,
      "flex"
    );
    return harness;
  }

  function click(harness: Harness, element: Element): void {
    element.dispatchEvent(
      new harness.jsdom.MouseEvent("click", { bubbles: true })
    );
  }

  test("opening shows only the level-1 list", () => {
    const harness = mountWithOverflow();
    const trigger = harness.doc.getElementById("session-settings-btn")!;
    click(harness, trigger);

    const menu1 = harness.doc.querySelector<HTMLElement>(
      ".session-settings-menu"
    )!;
    assert.ok(menu1.classList.contains("visible"));
    assert.strictEqual(
      menu1.querySelectorAll(".session-settings-item").length,
      5
    );

    const menu2 = harness.doc.querySelector<HTMLElement>(
      ".session-settings-submenu"
    )!;
    assert.strictEqual(menu2.classList.contains("visible"), false);
    assert.strictEqual(trigger.getAttribute("aria-expanded"), "true");
    assert.strictEqual(trigger.hasAttribute("acp-title"), false);

    const rows = menu1.querySelectorAll(".session-settings-item");
    assert.strictEqual(rows[0].getAttribute("data-attr-key"), "mode");
    assert.strictEqual(rows[1].getAttribute("data-attr-key"), "model");
    assert.strictEqual(
      rows[2].getAttribute("data-attr-key"),
      "config:thought_level"
    );
    rows.forEach((row) => {
      assert.strictEqual(row.getAttribute("aria-expanded"), "false");
    });
    assert.strictEqual(
      harness.doc.activeElement,
      rows[0],
      "opening must focus the first row so the keyboard path works"
    );
  });

  test("relayout while open keeps menu nodes and focus", () => {
    const harness = mountWithOverflow();
    const doc = harness.doc;
    click(harness, doc.getElementById("session-settings-btn")!);
    const row = doc.querySelector<HTMLElement>('[data-attr-key="model"]')!;
    click(harness, row);
    const option = doc.querySelector<HTMLElement>(
      ".session-settings-submenu .dropdown-item"
    )!;
    option.focus();

    // Context usage updates run relayout on every agent usage_update.
    harness.toolbar.updateContextUsage({ used: 42, size: 100, cost: null });

    assert.strictEqual(
      doc.querySelector('[data-attr-key="model"]'),
      row,
      "an unchanged attribute model must not rebuild level 1"
    );
    assert.strictEqual(
      doc.querySelector(".session-settings-submenu .dropdown-item"),
      option,
      "an unchanged attribute model must not rebuild level 2"
    );
    assert.strictEqual(doc.activeElement, option);
    assert.strictEqual(
      doc
        .querySelector(".session-settings-submenu")!
        .classList.contains("visible"),
      true
    );
  });

  test("changing an attribute value still refreshes the open menu", () => {
    const harness = mountWithOverflow();
    const doc = harness.doc;
    click(harness, doc.getElementById("session-settings-btn")!);
    const original = doc.querySelector('[data-attr-key="model"]');

    // The host confirms a new model, so the cached value line must refresh.
    harness.toolbar.updateMetadata(
      metadata({
        models: {
          availableModels: [
            { modelId: "model-1", name: "Model One" },
            { modelId: "model-2", name: "Model Two" },
          ],
          currentModelId: "model-2",
        },
      })
    );

    const updated = doc.querySelector('[data-attr-key="model"]')!;
    assert.notStrictEqual(updated, original, "changed content must re-render");
    assert.strictEqual(
      updated.querySelector(".session-settings-item-value")?.textContent,
      "Model Two"
    );
  });

  test("clicking a row opens level 2 with the current option checked", () => {
    const harness = mountWithOverflow();
    click(harness, harness.doc.getElementById("session-settings-btn")!);
    click(
      harness,
      harness.doc.querySelector('[data-attr-key="mode"]') as Element
    );

    const menu2 = harness.doc.querySelector<HTMLElement>(
      ".session-settings-submenu"
    )!;
    assert.ok(menu2.classList.contains("visible"));
    const selected = menu2.querySelector(".dropdown-item.selected");
    assert.strictEqual(selected?.getAttribute("data-id"), "ask");
    assert.strictEqual(
      harness.doc
        .querySelector('[data-attr-key="mode"]')!
        .getAttribute("aria-expanded"),
      "true"
    );
  });

  test("choosing an option posts the message, updates the pill and closes", () => {
    const harness = mountWithOverflow();
    click(harness, harness.doc.getElementById("session-settings-btn")!);
    click(
      harness,
      harness.doc.querySelector('[data-attr-key="mode"]') as Element
    );
    const option = harness.doc.querySelector(
      '.session-settings-submenu .dropdown-item[data-id="edit"]'
    )!;
    click(harness, option);

    const posted = harness.messages.find(
      (message) => message.type === "selectMode"
    );
    assert.ok(posted);
    assert.strictEqual(posted!.modeId, "edit");
    assert.strictEqual(posted!.sessionId, "session-1");
    assert.strictEqual(
      harness.doc.querySelector("#mode-dropdown .selected-label")?.textContent,
      "Edit"
    );
    assert.strictEqual(
      harness.doc
        .querySelector(".session-settings-menu")!
        .classList.contains("visible"),
      false
    );
    assert.strictEqual(
      harness.doc
        .getElementById("session-settings-btn")!
        .getAttribute("aria-expanded"),
      "false"
    );
  });

  test("star toggle posts toggleModelStar and keeps the menu open", () => {
    const harness = mountWithOverflow();
    click(harness, harness.doc.getElementById("session-settings-btn")!);
    click(
      harness,
      harness.doc.querySelector('[data-attr-key="model"]') as Element
    );

    const star = harness.doc.querySelector<HTMLElement>(
      ".session-settings-submenu .dropdown-item-star"
    );
    assert.ok(star, "model options must expose the star toggle");
    click(harness, star!);

    const posted = harness.messages.find(
      (message) => message.type === "toggleModelStar"
    );
    assert.ok(posted);
    assert.strictEqual(posted!.modelId, "model-1");
    assert.strictEqual(posted!.isStarred, true);
    assert.strictEqual(
      harness.doc
        .querySelector(".session-settings-submenu")!
        .classList.contains("visible"),
      true
    );

    // The star is the trailing child, so a long label ellipsizes instead of
    // pushing it out of the panel.
    const row = star!.closest(".dropdown-item")!;
    assert.strictEqual(row.lastElementChild, star);
    assert.ok(row.querySelector(".dropdown-item-label"));
  });

  test("escape collapses level 2 before closing the menu", () => {
    const harness = mountWithOverflow();
    const doc = harness.doc;
    const trigger = doc.getElementById("session-settings-btn")!;
    click(harness, trigger);
    click(harness, doc.querySelector('[data-attr-key="mode"]') as Element);

    doc.dispatchEvent(
      new harness.jsdom.KeyboardEvent("keydown", { key: "Escape" })
    );
    assert.strictEqual(
      doc
        .querySelector(".session-settings-submenu")!
        .classList.contains("visible"),
      false
    );
    assert.strictEqual(
      doc
        .querySelector(".session-settings-menu")!
        .classList.contains("visible"),
      true
    );
    assert.strictEqual(
      doc.activeElement?.getAttribute("data-attr-key"),
      "mode",
      "collapsing level 2 returns focus to its level-1 row"
    );

    doc.dispatchEvent(
      new harness.jsdom.KeyboardEvent("keydown", { key: "Escape" })
    );
    assert.strictEqual(
      doc
        .querySelector(".session-settings-menu")!
        .classList.contains("visible"),
      false
    );
    assert.strictEqual(
      doc.activeElement,
      trigger,
      "fully closing restores focus to the entry button"
    );
  });

  test("level-1 scrolling does not force drill-down", () => {
    // Menu 1 content (600px) exceeds MENU1_MAX_HEIGHT_PX, so the panel scrolls
    // and its cached box must be clamped to the visible height. Otherwise the
    // phantom 600px makes level 2 believe there is no room at all.
    const harness = mountWithOverflow();
    const doc = harness.doc;
    click(harness, doc.getElementById("session-settings-btn")!);

    const menu1 = doc.querySelector<HTMLElement>(".session-settings-menu")!;
    Object.defineProperty(harness.dom.window, "innerWidth", {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(harness.dom.window, "innerHeight", {
      configurable: true,
      value: 500,
    });
    setBox(doc.getElementById("session-settings-btn")!, 24, 24, 10, 300);
    setBox(menu1, 280, 600, 10, 8);
    harness.toolbar.relayout();

    click(harness, doc.querySelector('[data-attr-key="mode"]') as Element);

    const menu2 = doc.querySelector<HTMLElement>(".session-settings-submenu")!;
    assert.ok(menu2.classList.contains("visible"));
    assert.strictEqual(
      menu1.style.display,
      "",
      "a scrollable level 1 must stay visible"
    );
    assert.strictEqual(
      menu2.querySelector(".session-settings-back"),
      null,
      "the submenu belongs below the panel, not in drill-down mode"
    );
  });

  test("drill-down hides level 1 and restores it on back", () => {
    const harness = mountWithOverflow();
    const doc = harness.doc;
    click(harness, doc.getElementById("session-settings-btn")!);

    const menu1 = doc.querySelector<HTMLElement>(".session-settings-menu")!;
    const originalWidth = harness.dom.window.innerWidth;
    const originalHeight = harness.dom.window.innerHeight;
    Object.defineProperty(harness.dom.window, "innerWidth", {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(harness.dom.window, "innerHeight", {
      configurable: true,
      value: 200,
    });
    setBox(menu1, 300, 200, 0, 0);
    // Re-anchor so the cached level-1 bounds reflect the squeezed viewport.
    harness.toolbar.relayout();

    click(harness, doc.querySelector('[data-attr-key="mode"]') as Element);

    assert.strictEqual(menu1.style.display, "none");
    const menu2 = doc.querySelector<HTMLElement>(".session-settings-submenu")!;
    assert.ok(menu2.classList.contains("visible"));
    const back = menu2.querySelector<HTMLElement>(".session-settings-back");
    assert.ok(back, "drill-down must render the back button");

    click(harness, back!);
    assert.strictEqual(menu1.style.display, "");
    assert.strictEqual(menu2.classList.contains("visible"), false);

    Object.defineProperty(harness.dom.window, "innerWidth", {
      configurable: true,
      value: originalWidth,
    });
    Object.defineProperty(harness.dom.window, "innerHeight", {
      configurable: true,
      value: originalHeight,
    });
  });

  test("background session clear keeps the menu, active clear closes it", () => {
    const harness = mountWithOverflow();
    click(harness, harness.doc.getElementById("session-settings-btn")!);
    const menu1 = harness.doc.querySelector(".session-settings-menu")!;

    harness.toolbar.handleMessage({
      type: "sessionClear",
      sessionId: "session-2",
    });
    assert.strictEqual(menu1.classList.contains("visible"), true);

    harness.toolbar.handleMessage({
      type: "sessionClear",
      sessionId: "session-1",
    });
    assert.strictEqual(menu1.classList.contains("visible"), false);
  });

  test("opening a toolbar dropdown closes the menu", () => {
    const harness = mountWithOverflow();
    click(harness, harness.doc.getElementById("session-settings-btn")!);
    const menu1 = harness.doc.querySelector(".session-settings-menu")!;
    assert.strictEqual(menu1.classList.contains("visible"), true);

    click(
      harness,
      harness.doc.querySelector("#mode-dropdown .dropdown-trigger")!
    );
    assert.strictEqual(menu1.classList.contains("visible"), false);
  });

  test("dispose removes panels and document listeners", () => {
    const harness = mountWithOverflow();
    const clickListeners = new Set<EventListenerOrEventListenerObject>();
    const addEventListener = harness.doc.addEventListener.bind(harness.doc);
    const removeEventListener = harness.doc.removeEventListener.bind(
      harness.doc
    );
    harness.doc.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type === "click" && listener) clickListeners.add(listener);
      addEventListener(type, listener, options);
    }) as Document["addEventListener"];
    harness.doc.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions
    ) => {
      if (type === "click" && listener) clickListeners.delete(listener);
      removeEventListener(type, listener, options);
    }) as Document["removeEventListener"];

    click(harness, harness.doc.getElementById("session-settings-btn")!);
    const before = clickListeners.size;

    harness.toolbar.dispose();

    assert.strictEqual(clickListeners.size < before, true);
    assert.strictEqual(
      harness.doc.querySelector(".session-settings-menu"),
      null
    );
    assert.strictEqual(
      harness.doc.querySelector(".session-settings-submenu"),
      null
    );
  });
});

suite("session toolbar backwards compatibility", () => {
  test("creates the settings entry after the config container when absent", () => {
    const html = `<!DOCTYPE html><html><body>
      <div id="options-bar">
        <div id="left-options">
          <button id="attach-image"></button>
          <div class="custom-dropdown" id="mode-dropdown" style="display: none;">
            <div class="dropdown-trigger"><span class="selected-label"></span></div>
            <div class="dropdown-popover"></div>
          </div>
          <div class="custom-dropdown" id="model-dropdown" style="display: none;">
            <div class="dropdown-trigger"><span class="selected-label"></span></div>
            <div class="dropdown-popover"></div>
          </div>
          <div id="config-options-container"></div>
          <div id="context-usage-ring" hidden></div>
        </div>
        <div id="right-options"><button id="send"></button><button id="stop"></button></div>
      </div>
    </body></html>`;
    const harness = mountToolbar(html);
    const left = harness.doc.getElementById("left-options")!;
    const container = harness.doc.getElementById("config-options-container")!;
    const settings = harness.doc.getElementById("session-settings-dropdown")!;

    assert.ok(settings, "the entry must be created for legacy fixtures");
    assert.strictEqual(container.nextElementSibling, settings);
    assert.ok(left.contains(settings));
    assert.ok(harness.doc.getElementById("session-settings-btn"));
    // No layout engine: the entry stays hidden and nothing is folded.
    assert.strictEqual(settings.style.display, "none");
  });

  test("skips the overflow layout when the bar markup is absent", () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="custom-dropdown" id="mode-dropdown">
        <div class="dropdown-trigger"><span class="selected-label"></span></div>
        <div class="dropdown-popover"></div>
      </div>
      <div class="custom-dropdown" id="model-dropdown">
        <div class="dropdown-trigger"><span class="selected-label"></span></div>
        <div class="dropdown-popover"></div>
      </div>
      <div id="config-options-container"></div>
      <div id="context-usage-ring" hidden></div>
    </body></html>`;
    const harness = mountToolbar(html);
    harness.toolbar.updateMetadata(metadata());

    assert.strictEqual(
      harness.doc.querySelectorAll(".is-overflow-hidden").length,
      0
    );
    assert.strictEqual(
      harness.doc.querySelector("#mode-dropdown .selected-label")?.textContent,
      "Ask"
    );
  });
});

suite("session toolbar stylesheet contract", () => {
  test("keeps the option bar on one line with border-box pills", () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "media", "main.css"),
      "utf8"
    );
    const dom = new JSDOM(`<!DOCTYPE html><style>${css}</style>
      <div id="options-bar">
        <div id="left-options"><div class="custom-dropdown">x</div></div>
      </div>
      <button class="icon-button"></button>
      <div class="session-settings-popover"></div>`);
    const doc = dom.window.document;

    assert.strictEqual(
      dom.window.getComputedStyle(doc.getElementById("left-options")!).flexWrap,
      "nowrap"
    );
    assert.strictEqual(
      dom.window.getComputedStyle(doc.querySelector(".custom-dropdown")!)
        .boxSizing,
      "border-box"
    );
    const popover = dom.window.getComputedStyle(
      doc.querySelector(".session-settings-popover")!
    );
    assert.strictEqual(popover.position, "fixed");
    assert.strictEqual(popover.boxSizing, "border-box");

    // The toolbar reserves this width while the entry is hidden
    // (SETTINGS_BTN_FALLBACK_WIDTH_PX), so both must stay in sync.
    assert.strictEqual(
      dom.window.getComputedStyle(doc.querySelector(".icon-button")!).width,
      "24px"
    );
  });

  test("collapses hidden pills with an important display override", () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "media", "main.css"),
      "utf8"
    );
    assert.ok(css.includes(".is-overflow-hidden"));
    assert.ok(css.includes("display: none !important"));
    assert.ok(css.includes("#left-options.toolbar-measuring"));
  });
});
