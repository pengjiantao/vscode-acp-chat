import * as assert from "assert";
import { JSDOM } from "jsdom";
import { SessionToolbarComponent } from "../views/webview/component/session-toolbar";
import type { WebviewContext } from "../views/webview/context";
import { EventBus } from "../views/webview/event-bus";
import { MessageRouter } from "../views/webview/message-router";
import { SessionStore } from "../views/webview/session-store";
import { StatePersistenceService } from "../views/webview/state-persistence";
import type {
  GenericConfigOption,
  SessionMetadataMessage,
  VsCodeApi,
  WebviewEventMap,
} from "../views/webview/types";

suite("Webview toolbar performance regressions", () => {
  let dom: JSDOM;
  let doc: Document;
  let store: SessionStore;

  setup(() => {
    dom = new JSDOM(`<!DOCTYPE html><html><body>
      <div id="mode-dropdown" class="custom-dropdown">
        <div class="dropdown-trigger"><span class="selected-label"></span></div>
        <div class="dropdown-popover"></div>
      </div>
      <div id="model-dropdown" class="custom-dropdown">
        <div class="dropdown-trigger"><span class="selected-label"></span></div>
        <div class="dropdown-popover"></div>
      </div>
      <div id="config-options-container"></div>
      <div id="context-usage-ring" hidden></div>
    </body></html>`);
    doc = dom.window.document;
    store = new SessionStore();
  });

  teardown(() => {
    dom.window.close();
  });

  function createToolbar(): void {
    const vscode: VsCodeApi = {
      postMessage: () => undefined,
      getState: () => undefined,
      setState: (state) => state,
    };
    const ctx: WebviewContext = {
      doc,
      win: dom.window as unknown as Window,
      vscode,
      sessionStore: store,
      stateService: new StatePersistenceService(vscode),
      messageRouter: new MessageRouter(),
      eventBus: new EventBus<WebviewEventMap>(),
    };
    new SessionToolbarComponent(ctx);
  }

  function createSession(sessionId: string): void {
    store.getOrCreate({
      sessionId,
      agentId: "test-agent",
      agentName: "Test Agent",
      title: sessionId,
    });
  }

  function configOption(id = "thought_level"): GenericConfigOption {
    return {
      id,
      name: "Thought Level",
      category: "thought_level",
      options: [
        { value: "high", name: "High" },
        { value: "low", name: "Low" },
      ],
      currentValue: "high",
    };
  }

  function metadata(): SessionMetadataMessage {
    return {
      type: "sessionMetadata",
      agentId: "test-agent",
      sessionId: "session-1",
      modes: {
        availableModes: [
          { id: "ask", name: "Ask" },
          { id: "edit", name: "Edit" },
        ],
        currentModeId: "ask",
      },
      models: {
        availableModels: Array.from({ length: 64 }, (_, index) => ({
          modelId: `model-${index}`,
          name: `Model ${index}`,
        })),
        currentModelId: "model-0",
      },
      genericConfigOptions: [configOption()],
      starredModels: [],
    };
  }

  for (const change of [
    "config value",
    "current mode",
    "current model",
  ] as const) {
    test(`changing ${change} preserves existing model menu nodes`, () => {
      createToolbar();
      createSession("session-1");
      store.setActiveSessionId("session-1");
      store.handleMessage(metadata());
      const modelItems = Array.from(
        doc.querySelectorAll("#model-dropdown .dropdown-item")
      );
      assert.strictEqual(modelItems.length, 64);

      const session = store.getActiveSession()!;
      if (change === "config value") {
        store.update("session-1", {
          genericConfigOptions: [
            { ...session.genericConfigOptions[0], currentValue: "low" },
          ],
        });
      } else if (change === "current mode") {
        store.handleMessage({
          type: "modeUpdate",
          agentId: "test-agent",
          sessionId: "session-1",
          modeId: "edit",
        });
      } else {
        store.update("session-1", {
          models: { ...session.models!, currentModelId: "model-1" },
        });
      }

      const updatedItems = Array.from(
        doc.querySelectorAll("#model-dropdown .dropdown-item")
      );
      assert.strictEqual(updatedItems.length, modelItems.length);
      updatedItems.forEach((item, index) => {
        assert.strictEqual(
          item,
          modelItems[index],
          `${change} must not rebuild the model menu`
        );
      });
      const selectedLabel =
        change === "config value"
          ? '#config-options-container [data-config-id="thought_level"] .selected-label'
          : change === "current mode"
            ? "#mode-dropdown .selected-label"
            : "#model-dropdown .selected-label";
      assert.strictEqual(
        doc.querySelector(selectedLabel)?.textContent,
        change === "config value"
          ? "Low"
          : change === "current mode"
            ? "Edit"
            : "Model 1"
      );
    });
  }

  test("cloned metadata with updated selections preserves model menu nodes", () => {
    createToolbar();
    createSession("session-1");
    store.setActiveSessionId("session-1");
    store.handleMessage(metadata());
    const modelItems = Array.from(
      doc.querySelectorAll("#model-dropdown .dropdown-item")
    );

    // Messages crossing the webview boundary recreate all object references,
    // including the unchanged mode/model option lists.
    const updatedMetadata = structuredClone(metadata());
    updatedMetadata.models!.currentModelId = "model-1";
    updatedMetadata.genericConfigOptions![0].currentValue = "low";
    store.handleMessage(updatedMetadata);

    const updatedItems = Array.from(
      doc.querySelectorAll("#model-dropdown .dropdown-item")
    );
    assert.strictEqual(updatedItems.length, 64);
    updatedItems.forEach((item, index) => {
      assert.strictEqual(item, modelItems[index]);
    });
    assert.strictEqual(
      doc.querySelector("#model-dropdown .selected-label")?.textContent,
      "Model 1"
    );
    assert.strictEqual(
      doc.querySelector(
        '#config-options-container [data-config-id="thought_level"] .selected-label'
      )?.textContent,
      "Low"
    );
  });

  test("one metadata message builds each model menu item only once", () => {
    createToolbar();
    createSession("session-1");
    store.setActiveSessionId("session-1");
    const popover = doc.querySelector("#model-dropdown .dropdown-popover")!;
    const observer = new dom.window.MutationObserver(() => undefined);
    observer.observe(popover, { childList: true });

    store.handleMessage({ ...metadata(), starredModels: ["model-0"] });

    const insertedItems = observer
      .takeRecords()
      .flatMap((record) =>
        Array.from(record.addedNodes).filter(
          (node) =>
            node instanceof dom.window.Element &&
            node.classList.contains("dropdown-item")
        )
      );
    observer.disconnect();
    assert.strictEqual(popover.querySelectorAll(".dropdown-item").length, 65);
    assert.strictEqual(
      insertedItems.length,
      65,
      "a committed metadata message must not recreate the full model menu for each changed field"
    );
  });

  test("switching sessions removes document listeners owned by discarded config dropdowns", () => {
    const clickListeners = new Set<EventListenerOrEventListenerObject>();
    const addEventListener = doc.addEventListener.bind(doc);
    const removeEventListener = doc.removeEventListener.bind(doc);
    doc.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type === "click" && listener) clickListeners.add(listener);
      addEventListener(type, listener, options);
    }) as Document["addEventListener"];
    doc.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions
    ) => {
      if (type === "click" && listener) clickListeners.delete(listener);
      removeEventListener(type, listener, options);
    }) as Document["removeEventListener"];

    createToolbar();
    const permanentListenerCount = clickListeners.size;
    for (const sessionId of ["session-1", "session-2"]) {
      createSession(sessionId);
      store.update(sessionId, {
        genericConfigOptions: [configOption(`config-${sessionId}`)],
      });
    }

    for (let index = 0; index < 12; index++) {
      store.setActiveSessionId(index % 2 === 0 ? "session-1" : "session-2");
    }
    store.setActiveSessionId(null);

    assert.strictEqual(doc.querySelectorAll("[data-config-id]").length, 0);
    assert.strictEqual(
      clickListeners.size,
      permanentListenerCount,
      "removed config dropdowns must release their document click listeners"
    );
  });
});
