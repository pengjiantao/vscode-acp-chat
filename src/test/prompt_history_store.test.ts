import * as assert from "assert";
import * as vscode from "vscode";
import { PromptHistoryStore } from "../views/prompt-history-store";
import {
  MAX_PROMPT_HISTORY,
  type PromptHistoryEntry,
} from "../views/webview/types";

class TestMemento {
  private state = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.state.get(key) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.state.set(key, value);
  }

  keys(): readonly string[] {
    return Array.from(this.state.keys());
  }

  clear(): void {
    this.state.clear();
  }
}

function textEntry(ts: number, text?: string): PromptHistoryEntry {
  return {
    ts,
    segments: [{ kind: "text", text: text ?? `msg ${ts}` }],
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

suite("PromptHistoryStore", () => {
  let memento: TestMemento;

  setup(() => {
    memento = new TestMemento();
  });

  function createStore(): PromptHistoryStore {
    return new PromptHistoryStore(memento as unknown as vscode.Memento);
  }

  test("should return recorded entries oldest first", () => {
    const store = createStore();
    store.add("claude-code", textEntry(1));
    store.add("claude-code", textEntry(2));

    const entries = store.get("claude-code");
    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0]!.ts, 1);
    assert.strictEqual(entries[1]!.ts, 2);
  });

  test("should isolate history per agent", () => {
    const store = createStore();
    store.add("claude-code", textEntry(1, "/compact"));
    store.add("codex", textEntry(2, "/review"));

    assert.strictEqual(store.get("claude-code").length, 1);
    assert.strictEqual(store.get("claude-code")[0]!.segments[0]!.kind, "text");
    const claudeEntry = store.get("claude-code")[0]!;
    assert.strictEqual(
      (claudeEntry.segments[0] as { text: string }).text,
      "/compact"
    );
    assert.strictEqual(store.get("codex").length, 1);
    assert.strictEqual(store.get("gemini").length, 0);
  });

  test("should keep at most MAX_PROMPT_HISTORY entries, dropping the oldest", () => {
    const store = createStore();
    for (let i = 1; i <= MAX_PROMPT_HISTORY + 5; i++) {
      store.add("claude-code", textEntry(i));
    }

    const entries = store.get("claude-code");
    assert.strictEqual(entries.length, MAX_PROMPT_HISTORY);
    assert.strictEqual(entries[0]!.ts, 6);
    assert.strictEqual(entries[entries.length - 1]!.ts, MAX_PROMPT_HISTORY + 5);
  });

  test("should persist across store instances on the same memento", async () => {
    createStore().add("codex", {
      ts: 42,
      segments: [
        { kind: "command", command: "/review", description: "Review changes" },
        {
          kind: "mention",
          mention: { name: "a.ts", path: "/w/a.ts", type: "file" },
        },
        { kind: "text", text: "fix the bug" },
      ],
    });
    await flushMicrotasks();

    const entries = createStore().get("codex");
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0]!.ts, 42);
    assert.strictEqual(entries[0]!.segments.length, 3);
    assert.deepStrictEqual(entries[0]!.segments[0], {
      kind: "command",
      command: "/review",
      description: "Review changes",
    });
  });

  test("should drop invalid entries", () => {
    const store = createStore();
    const invalid = [
      null,
      undefined,
      "not an entry",
      {},
      { ts: 1, segments: [] },
      { ts: 1, segments: [{ kind: "bogus" }] },
      { ts: 1, segments: [{ kind: "mention", mention: {} }] },
      { ts: 1, segments: [{ kind: "mention", mention: { name: "" } }] },
      { ts: 1, segments: [{ kind: "command", command: "" }] },
    ];
    for (const entry of invalid) {
      store.add("claude-code", entry as unknown as PromptHistoryEntry);
    }

    assert.strictEqual(store.get("claude-code").length, 0);
  });

  test("should keep valid segments and drop invalid ones within an entry", () => {
    const store = createStore();
    store.add("claude-code", {
      ts: 7,
      segments: [
        { kind: "text", text: "hello " },
        { kind: "bogus" } as unknown as PromptHistoryEntry["segments"][number],
        { kind: "mention", mention: { name: "" } },
        {
          kind: "mention",
          mention: { name: "sel", type: "selection", content: "x = 1" },
        },
      ],
    });

    const entries = store.get("claude-code");
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0]!.segments.length, 2);
    assert.deepStrictEqual(entries[0]!.segments[0], {
      kind: "text",
      text: "hello ",
    });
    assert.deepStrictEqual(entries[0]!.segments[1], {
      kind: "mention",
      mention: { name: "sel", type: "selection", content: "x = 1" },
    });
  });

  test("should default ts to now when missing", () => {
    const store = createStore();
    const before = Date.now();
    store.add("codex", {
      segments: [{ kind: "text", text: "hi" }],
    } as PromptHistoryEntry);

    const entry = store.get("codex")[0]!;
    assert.ok(entry.ts >= before);
  });
});
