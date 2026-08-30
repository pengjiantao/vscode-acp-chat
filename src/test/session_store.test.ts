import * as assert from "assert";
import { SessionStore } from "../views/webview/session-store";
import type { SessionTab } from "../views/webview/types";

function tab(
  overrides: Partial<SessionTab> & { sessionId: string }
): SessionTab {
  return {
    agentId: "test-agent",
    agentName: "Test Agent",
    title: "Test Session",
    ...overrides,
  };
}

suite("SessionStore Test Suite", () => {
  test("watch fires only when a committed change assigns a new value", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "s1" }));

    const seen: string[] = [];
    store.watch("title", (_sessionId, title) => seen.push(title));

    // Same value — no notification.
    store.update("s1", { title: "Test Session" });
    assert.deepStrictEqual(seen, []);

    store.update("s1", { title: "Renamed" });
    assert.deepStrictEqual(seen, ["Renamed"]);

    // Unknown sessions are ignored.
    store.update("missing", { title: "Ghost" });
    assert.deepStrictEqual(seen, ["Renamed"]);
  });

  test("watchSession fires on creation and on updates; removal fires watchSessionRemoved", () => {
    const store = new SessionStore();

    const changed: string[] = [];
    const removed: string[] = [];
    store.watchSession((sessionId) => changed.push(sessionId));
    store.watchSessionRemoved((sessionId) => removed.push(sessionId));

    store.getOrCreate(tab({ sessionId: "s1" }));
    assert.deepStrictEqual(changed, ["s1"]);

    store.update("s1", { title: "Renamed" });
    assert.deepStrictEqual(changed, ["s1", "s1"]);

    store.remove("s1");
    assert.deepStrictEqual(removed, ["s1"]);

    // Removing again is a no-op.
    store.remove("s1");
    assert.deepStrictEqual(removed, ["s1"]);
  });

  test("watchActive fires on switches only", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "s1" }));
    store.getOrCreate(tab({ sessionId: "s2" }));

    const seen: Array<string | null> = [];
    store.watchActive((activeId) => seen.push(activeId));

    store.setActiveSessionId("s1");
    store.setActiveSessionId("s1"); // same value — no fire
    store.setActiveSessionId("s2");
    store.setActiveSessionId(null);

    assert.deepStrictEqual(seen, ["s1", "s2", null]);
  });

  test("sessionCreated ingests a record keyed by the payload session id", () => {
    const store = new SessionStore();
    store.handleMessage({
      type: "sessionCreated",
      session: tab({ sessionId: "created-1", title: "Created" }),
    });

    const session = store.get("created-1");
    assert.ok(session, "record must exist under the payload id");
    assert.strictEqual(session.title, "Created");
  });

  test("allSessions ingests every tab", () => {
    const store = new SessionStore();
    store.handleMessage({
      type: "allSessions",
      sessions: [tab({ sessionId: "a" }), tab({ sessionId: "b" })],
      activeSessionId: "b",
    });

    assert.ok(store.get("a"));
    assert.ok(store.get("b"));
    assert.strictEqual(store.getAll().length, 2);
  });

  test("streamStart/streamEnd toggle isGenerating and clear isLoading", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "s1", isLoading: true }));

    const generating: boolean[] = [];
    store.watch("isGenerating", (_sessionId, value) => generating.push(value));

    store.handleMessage({
      type: "streamStart",
      agentId: "test-agent",
      sessionId: "s1",
    });
    assert.strictEqual(store.get("s1")?.isGenerating, true);
    assert.strictEqual(store.get("s1")?.isLoading, false);
    assert.deepStrictEqual(generating, [true]);

    store.handleMessage({
      type: "streamEnd",
      stopReason: "end_turn",
      agentId: "test-agent",
      sessionId: "s1",
    });
    assert.strictEqual(store.get("s1")?.isGenerating, false);
    assert.deepStrictEqual(generating, [true, false]);
  });

  test("availableCommands and modeUpdate are recorded on the session", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "s1" }));
    store.handleMessage({
      type: "sessionMetadata",
      agentId: "test-agent",
      sessionId: "s1",
      modes: {
        availableModes: [{ id: "m1", name: "Mode 1" }],
        currentModeId: "m1",
      },
      models: null,
      commands: [{ name: "help", description: "Help" }],
    });

    assert.strictEqual(store.get("s1")?.commands.length, 1);

    store.handleMessage({
      type: "availableCommands",
      agentId: "test-agent",
      sessionId: "s1",
      commands: [{ name: "plan" }],
    });
    assert.strictEqual(store.get("s1")?.commands.length, 1);
    assert.strictEqual(store.get("s1")?.commands[0].name, "plan");

    store.handleMessage({
      type: "modeUpdate",
      agentId: "test-agent",
      sessionId: "s1",
      modeId: "m2",
    });
    assert.strictEqual(store.get("s1")?.modes?.currentModeId, "m2");
  });

  test("sessionMetadata without commands (null) preserves the previously received list", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "s1" }));

    // Live broadcast from the agent during a history load.
    store.handleMessage({
      type: "availableCommands",
      agentId: "test-agent",
      sessionId: "s1",
      commands: [{ name: "plan", description: "Plan" }],
    });

    // Host metadata arrives after the load completes with no cached commands
    // for the session — it must not wipe what the live broadcast delivered.
    store.handleMessage({
      type: "sessionMetadata",
      agentId: "test-agent",
      sessionId: "s1",
      modes: null,
      models: null,
      commands: null,
    });
    assert.strictEqual(store.get("s1")?.commands.length, 1);
    assert.strictEqual(store.get("s1")?.commands[0].name, "plan");

    // An explicit empty list (the agent advertised no commands) still clears.
    store.handleMessage({
      type: "sessionMetadata",
      agentId: "test-agent",
      sessionId: "s1",
      modes: null,
      models: null,
      commands: [],
    });
    assert.deepStrictEqual(store.get("s1")?.commands, []);
  });

  test("sessionCopy deep-copies metadata into a fork record without flags", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "src", title: "Source" }));
    store.update("src", {
      modes: {
        availableModes: [{ id: "m1", name: "M" }],
        currentModeId: "m1",
      },
      plan: {
        entries: [{ content: "step", priority: "high", status: "pending" }],
      },
      isGenerating: true,
      isLoading: true,
      inputState: { html: "<b>draft</b>" },
    });

    store.handleMessage({
      type: "sessionCopy",
      sourceSessionId: "src",
      targetSessionId: "fork",
      agentId: "test-agent",
      agentName: "Test Agent",
    });

    const fork = store.get("fork");
    assert.ok(fork);
    assert.strictEqual(fork.title, "Source (fork)");
    assert.deepStrictEqual(fork.modes, store.get("src")?.modes);
    assert.deepStrictEqual(fork.plan?.entries, [
      { content: "step", priority: "high", status: "pending" },
    ]);
    // Deliberately not copied.
    assert.strictEqual(fork.isGenerating, false);
    assert.strictEqual(fork.isLoading, false);
    assert.strictEqual(fork.inputState, undefined);

    // The copy is deep: mutating the fork must not touch the source.
    fork.modes!.currentModeId = "m2";
    assert.strictEqual(store.get("src")?.modes?.currentModeId, "m1");
  });

  test("sessionIdChanged migrates the record and notifies removal + active switch", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "old", title: "Old" }));
    store.setActiveSessionId("old");

    const removed: string[] = [];
    store.watchSessionRemoved((id) => removed.push(id));

    store.handleMessage({
      type: "sessionIdChanged",
      oldSessionId: "old",
      newSessionId: "new",
      session: tab({ sessionId: "new", title: "New", isLoading: true }),
    });

    assert.strictEqual(store.get("old"), undefined);
    assert.strictEqual(store.get("new")?.title, "New");
    assert.strictEqual(store.get("new")?.isLoading, true);
    assert.strictEqual(store.getActiveSessionId(), "new");
    assert.deepStrictEqual(removed, ["old"]);
  });

  test("sessionClear wipes auxiliary state and restores the loading flag", () => {
    const store = new SessionStore();
    store.getOrCreate(tab({ sessionId: "s1" }));
    store.update("s1", {
      isGenerating: true,
      plan: {
        entries: [{ content: "step", priority: "high", status: "pending" }],
      },
      diffChanges: [
        {
          path: "/a",
          relativePath: "a",
          oldText: null,
          newText: "b",
          status: "modified",
        },
      ],
      contextUsage: {
        used: 10,
        size: 100,
        cost: { amount: 0.1, currency: "USD" },
      },
    });

    store.handleMessage({
      type: "sessionClear",
      sessionId: "s1",
      isLoading: true,
      loadingTitle: "Forking session...",
    });

    const session = store.get("s1");
    assert.strictEqual(session?.isGenerating, false);
    assert.strictEqual(session?.plan, null);
    assert.deepStrictEqual(session?.diffChanges, []);
    assert.strictEqual(session?.contextUsage, null);
    assert.strictEqual(session?.isLoading, true);
    assert.strictEqual(session?.loadingTitle, "Forking session...");
  });
});
