import * as assert from "assert";
import { createHash } from "crypto";
import { promises as mutableFs } from "fs";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { PromptHistoryStore } from "../views/prompt-history-store";
import {
  MAX_PROMPT_HISTORY,
  type PromptHistoryEntry,
} from "../views/webview/types";

const LEGACY_KEY = "vscode-acp-chat.promptHistory.v1.codex";

class TestMemento {
  private state = new Map<string, unknown>();
  readonly updates: Array<{ key: string; value: unknown }> = [];

  get<T>(key: string): T | undefined {
    return this.state.get(key) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.updates.push({ key, value });
    if (value === undefined) this.state.delete(key);
    else this.state.set(key, value);
  }

  keys(): readonly string[] {
    return Array.from(this.state.keys());
  }
}

function textEntry(ts: number, text?: string): PromptHistoryEntry {
  return {
    ts,
    segments: [{ kind: "text", text: text ?? `msg ${ts}` }],
  };
}

function richEntry(): PromptHistoryEntry {
  return {
    ts: 42,
    segments: [
      { kind: "command", command: "/review", description: "Review changes" },
      {
        kind: "mention",
        mention: { name: "a.ts", path: "/w/a.ts", type: "file" },
      },
      { kind: "text", text: "fix the bug " },
      {
        kind: "mention",
        mention: {
          name: "selection",
          type: "selection",
          content: "const answer = 42;",
          range: { startLine: 3, endLine: 5 },
        },
      },
      {
        kind: "mention",
        mention: {
          name: "screenshot.png",
          type: "image",
          dataUrl: `data:image/png;base64,${Buffer.alloc(256 * 1024).toString("base64")}`,
        },
      },
    ],
  };
}

suite("PromptHistoryStore", () => {
  let memento: TestMemento;
  let tempDir: string;
  let storageUri: vscode.Uri;

  setup(async () => {
    memento = new TestMemento();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-prompt-history-"));
    storageUri = vscode.Uri.file(path.join(tempDir, "storage"));
  });

  teardown(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function createStore(uri = storageUri): Promise<PromptHistoryStore> {
    const store = new PromptHistoryStore(
      memento as unknown as vscode.Memento,
      uri
    );
    await store.initialize();
    return store;
  }

  async function storedFiles(directory = storageUri.fsPath): Promise<string[]> {
    const files = await fs.readdir(directory, { withFileTypes: true });
    const nested = await Promise.all(
      files.map((file) => {
        const filePath = path.join(directory, file.name);
        return file.isDirectory() ? storedFiles(filePath) : [filePath];
      })
    );
    return nested.flat();
  }

  test("should return recorded entries oldest first", async () => {
    const store = await createStore();
    await store.add("claude-code", textEntry(1));
    await store.add("claude-code", textEntry(2));

    const entries = await store.get("claude-code");
    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0]!.ts, 1);
    assert.strictEqual(entries[1]!.ts, 2);
  });

  test("should isolate history per agent", async () => {
    const store = await createStore();
    await store.add("claude-code", textEntry(1, "/compact"));
    await store.add("codex", textEntry(2, "/review"));

    const claudeEntries = await store.get("claude-code");
    assert.strictEqual(claudeEntries.length, 1);
    assert.deepStrictEqual(claudeEntries[0]!.segments[0], {
      kind: "text",
      text: "/compact",
    });
    assert.strictEqual((await store.get("codex")).length, 1);
    assert.strictEqual((await store.get("gemini")).length, 0);

    const restarted = await createStore();
    assert.deepStrictEqual(await restarted.get("claude-code"), claudeEntries);
    assert.deepStrictEqual(await restarted.get("codex"), [
      textEntry(2, "/review"),
    ]);
  });

  test("should keep at most MAX_PROMPT_HISTORY entries, dropping the oldest", async () => {
    const store = await createStore();
    for (let i = 1; i <= MAX_PROMPT_HISTORY + 5; i++) {
      await store.add("claude-code", textEntry(i));
    }

    const entries = await store.get("claude-code");
    assert.strictEqual(entries.length, MAX_PROMPT_HISTORY);
    assert.strictEqual(entries[0]!.ts, 6);
    assert.strictEqual(entries[entries.length - 1]!.ts, MAX_PROMPT_HISTORY + 5);
    assert.deepStrictEqual(
      await (await createStore()).get("claude-code"),
      entries
    );
  });

  test("should persist rich entries across store instances sharing a storage directory", async () => {
    const entry = richEntry();
    await (await createStore()).add("codex", entry);

    const restarted = await createStore();
    assert.deepStrictEqual(await restarted.get("codex"), [entry]);
  });

  test("should migrate legacy rich history before removing its memento key", async () => {
    const entries = [textEntry(1), richEntry()];
    await memento.update(LEGACY_KEY, entries);
    memento.updates.length = 0;

    const migrated = await createStore();
    assert.deepStrictEqual(await migrated.get("codex"), entries);
    assert.strictEqual(memento.get(LEGACY_KEY), undefined);
    assert.ok(!memento.keys().includes(LEGACY_KEY));
    assert.ok(
      memento.updates.every(({ value }) => value === undefined),
      "migration may remove legacy values but must not rewrite history into memento"
    );

    const restarted = await createStore();
    assert.deepStrictEqual(await restarted.get("codex"), entries);
  });

  test("should not write prompt payloads into memento when adding entries", async () => {
    const store = await createStore();
    memento.updates.length = 0;
    const entry = richEntry();

    await store.add("codex", entry);
    await store.add("claude-code", textEntry(43));

    assert.deepStrictEqual(
      memento.updates,
      [],
      "new prompts must never make unrelated preference writes serialize history"
    );
    const restarted = await createStore();
    assert.deepStrictEqual(await restarted.get("codex"), [entry]);
    assert.deepStrictEqual(await restarted.get("claude-code"), [textEntry(43)]);
  });

  test("should retain legacy history on migration failure and retry after storage recovers", async () => {
    const entries = [richEntry()];
    await memento.update(LEGACY_KEY, entries);
    memento.updates.length = 0;
    const blockedPath = path.join(tempDir, "blocked-storage");
    await fs.writeFile(blockedPath, "This is a file, not a storage directory.");

    // A regular file blocks directory creation on every supported platform.
    const blockedUri = vscode.Uri.file(blockedPath);
    const store = new PromptHistoryStore(
      memento as unknown as vscode.Memento,
      blockedUri
    );
    await assert.rejects(store.initialize());

    assert.deepStrictEqual(memento.get(LEGACY_KEY), entries);
    assert.deepStrictEqual(
      memento.updates,
      [],
      "failed migration must not remove or overwrite the only durable copy"
    );
    await fs.unlink(blockedPath);
    await store.initialize();
    assert.deepStrictEqual(await store.get("codex"), entries);
    assert.strictEqual(memento.get(LEGACY_KEY), undefined);
    assert.deepStrictEqual(
      await (await createStore(blockedUri)).get("codex"),
      entries
    );
  });

  test("should preserve corrupt history for recovery and continue recording inputs", async () => {
    const entry = textEntry(1);
    await (await createStore()).add("codex", entry);
    const historyFiles = (await storedFiles()).filter((file) =>
      file.endsWith(".json")
    );
    assert.strictEqual(historyFiles.length, 1);
    const damagedContent = "invalid JSON";
    await fs.writeFile(historyFiles[0]!, damagedContent);
    const store = await createStore();

    assert.deepStrictEqual(await store.get("codex"), []);
    const backups = (await storedFiles()).filter((file) =>
      path.basename(file).includes(".corrupt")
    );
    assert.strictEqual(backups.length, 1);
    assert.strictEqual(await fs.readFile(backups[0]!, "utf8"), damagedContent);

    await store.add("codex", textEntry(2));
    assert.deepStrictEqual(await (await createStore()).get("codex"), [
      textEntry(2),
    ]);
    assert.strictEqual(await fs.readFile(backups[0]!, "utf8"), damagedContent);
  });

  test("should preserve newer file history when another window migrates stale legacy data", async () => {
    const entry = textEntry(1);
    await memento.update(LEGACY_KEY, [entry]);
    // Each window can observe the old globalState before either migration
    // clears it. The second window initializes later with that old snapshot.
    const secondWindowMemento = new TestMemento();
    await secondWindowMemento.update(LEGACY_KEY, [entry]);
    const firstWindow = await createStore();
    await firstWindow.add("codex", textEntry(2));

    const secondWindow = new PromptHistoryStore(
      secondWindowMemento as unknown as vscode.Memento,
      storageUri
    );
    await secondWindow.initialize();

    const expected = [entry, textEntry(2)];
    assert.deepStrictEqual(await secondWindow.get("codex"), expected);
    assert.strictEqual(secondWindowMemento.get(LEGACY_KEY), undefined);
    assert.deepStrictEqual(await (await createStore()).get("codex"), expected);
  });

  test("should merge distinct legacy and file inputs without duplicating shared entries", async () => {
    const firstEntry = textEntry(1);
    await memento.update(LEGACY_KEY, [firstEntry]);
    const firstWindow = await createStore();
    await firstWindow.add("codex", textEntry(2));

    const secondWindowMemento = new TestMemento();
    await secondWindowMemento.update(LEGACY_KEY, [firstEntry, textEntry(3)]);
    const secondWindow = new PromptHistoryStore(
      secondWindowMemento as unknown as vscode.Memento,
      storageUri
    );
    await secondWindow.initialize();

    const expected = [firstEntry, textEntry(2), textEntry(3)];
    assert.deepStrictEqual(await secondWindow.get("codex"), expected);
    assert.strictEqual(secondWindowMemento.get(LEGACY_KEY), undefined);
    assert.deepStrictEqual(await (await createStore()).get("codex"), expected);
  });

  test("should merge v1 file snapshots with legacy inputs and preserve the snapshot bytes", async () => {
    const agentHash = createHash("sha256").update("codex").digest("hex");
    const snapshotPath = path.join(storageUri.fsPath, `${agentHash}.json`);
    const snapshot = JSON.stringify([textEntry(1), textEntry(2)], null, 2);
    await fs.mkdir(storageUri.fsPath, { recursive: true });
    await fs.writeFile(snapshotPath, snapshot);
    await memento.update(LEGACY_KEY, [textEntry(1), textEntry(3)]);

    const store = await createStore();

    const expected = [textEntry(1), textEntry(2), textEntry(3)];
    assert.deepStrictEqual(await store.get("codex"), expected);
    assert.strictEqual(memento.get(LEGACY_KEY), undefined);
    assert.strictEqual(await fs.readFile(snapshotPath, "utf8"), snapshot);
    assert.deepStrictEqual(await (await createStore()).get("codex"), expected);
    assert.strictEqual(await fs.readFile(snapshotPath, "utf8"), snapshot);
  });

  test("should preserve legacy values changed while migration is writing files", async () => {
    const initialEntries = [textEntry(1)];
    const updatedEntries = [textEntry(1), textEntry(3)];
    await memento.update(LEGACY_KEY, initialEntries);
    const store = new PromptHistoryStore(
      memento as unknown as vscode.Memento,
      storageUri
    );
    let releaseWrite!: () => void;
    let startedWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      startedWrite = resolve;
    });
    const writeReleased = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const originalWriteFile = mutableFs.writeFile;
    let intercepted = false;
    mutableFs.writeFile = async (
      ...args: Parameters<typeof mutableFs.writeFile>
    ) => {
      if (!intercepted) {
        intercepted = true;
        startedWrite();
        await writeReleased;
      }
      return originalWriteFile(...args);
    };
    const initialization = store.initialize();

    try {
      await writeStarted;
      await memento.update(LEGACY_KEY, updatedEntries);
      releaseWrite();
      await initialization;

      assert.deepStrictEqual(memento.get(LEGACY_KEY), updatedEntries);
      assert.deepStrictEqual(
        await (await createStore()).get("codex"),
        updatedEntries
      );
    } finally {
      releaseWrite();
      await initialization.catch(() => undefined);
      mutableFs.writeFile = originalWriteFile;
    }
  });

  test("should recreate storage removed after initialization", async () => {
    const store = await createStore();
    await fs.rm(storageUri.fsPath, { recursive: true, force: true });

    await store.add("codex", textEntry(1));

    assert.deepStrictEqual(await (await createStore()).get("codex"), [
      textEntry(1),
    ]);
  });

  test("should migrate and persist history without hard-link support", async () => {
    await memento.update(LEGACY_KEY, [textEntry(1)]);
    let linkCalls = 0;
    const originalLink = mutableFs.link;
    mutableFs.link = async () => {
      linkCalls++;
      const error: NodeJS.ErrnoException = new Error("Hard links unsupported");
      error.code = "ENOTSUP";
      throw error;
    };

    try {
      const store = await createStore();
      await store.add("codex", textEntry(2));
      assert.strictEqual(linkCalls, 0, "fs.link should not be called");
      assert.strictEqual(memento.get(LEGACY_KEY), undefined);
      assert.deepStrictEqual(await (await createStore()).get("codex"), [
        textEntry(1),
        textEntry(2),
      ]);
    } finally {
      mutableFs.link = originalLink;
    }
  });

  test("should flush unawaited adds registered before initialization completes", async () => {
    const store = new PromptHistoryStore(
      memento as unknown as vscode.Memento,
      storageUri
    );
    const pendingAdds = [
      store.add("codex", textEntry(1)),
      store.add("claude-code", textEntry(2)),
    ];

    try {
      await store.flush();
      const restarted = await createStore();
      assert.deepStrictEqual(await restarted.get("codex"), [textEntry(1)]);
      assert.deepStrictEqual(await restarted.get("claude-code"), [
        textEntry(2),
      ]);
    } finally {
      await Promise.allSettled(pendingAdds);
    }
  });

  test("should propagate pending write failures through flush", async () => {
    const store = await createStore();
    await fs.rm(storageUri.fsPath, { recursive: true, force: true });
    await fs.writeFile(storageUri.fsPath, "Blocked storage directory");
    const addResult = store.add("codex", textEntry(1)).then(
      () => undefined,
      (error: unknown) => error
    );

    try {
      await assert.rejects(store.flush());
      assert.ok((await addResult) instanceof Error);
    } finally {
      await addResult;
    }
  });

  test("should not rewrite a previously stored image when adding a text input", async () => {
    const store = await createStore();
    await store.add("codex", richEntry());
    const largeFiles = [];
    for (const file of await storedFiles()) {
      if ((await fs.stat(file)).size > 128 * 1024) {
        largeFiles.push({
          file,
          content: await fs.readFile(file, "utf8"),
          stat: await fs.stat(file, { bigint: true }),
        });
      }
    }
    assert.ok(
      largeFiles.length > 0,
      "the image payload must be stored on disk"
    );

    await store.add("codex", textEntry(43));

    for (const { file, content, stat } of largeFiles) {
      const after = await fs.stat(file, { bigint: true });
      assert.ok(
        (await fs.readFile(file, "utf8")) === content,
        "adding text must preserve the existing image file contents"
      );
      assert.strictEqual(
        after.ino,
        stat.ino,
        "existing payload must stay intact"
      );
      assert.strictEqual(
        after.mtimeNs,
        stat.mtimeNs,
        "existing payload must not be rewritten"
      );
    }
    assert.deepStrictEqual(await (await createStore()).get("codex"), [
      richEntry(),
      textEntry(43),
    ]);
  });

  test("should persist every concurrent add before resolving", async () => {
    const store = await createStore();
    const expected = Array.from({ length: 20 }, (_, index) =>
      textEntry(index + 1)
    );

    await Promise.all(expected.map((entry) => store.add("codex", entry)));

    const restarted = await createStore();
    assert.deepStrictEqual(await restarted.get("codex"), expected);
  });

  test("should merge concurrent writes from separate store instances", async () => {
    const firstWindow = await createStore();
    const secondWindow = await createStore();

    await Promise.all([
      firstWindow.add("codex", textEntry(1)),
      secondWindow.add("codex", textEntry(2)),
    ]);

    const expected = [textEntry(1), textEntry(2)];
    assert.deepStrictEqual(await firstWindow.get("codex"), expected);
    assert.deepStrictEqual(await secondWindow.get("codex"), expected);
    assert.deepStrictEqual(await (await createStore()).get("codex"), expected);
  });

  test("should drop invalid entries", async () => {
    const store = await createStore();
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
      await store.add("claude-code", entry as unknown as PromptHistoryEntry);
    }

    assert.strictEqual((await store.get("claude-code")).length, 0);
  });

  test("should keep valid segments and drop invalid ones within an entry", async () => {
    const store = await createStore();
    await store.add("claude-code", {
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

    const entries = await store.get("claude-code");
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

  test("should default ts to now when missing", async () => {
    const store = await createStore();
    const before = Date.now();
    await store.add("codex", {
      segments: [{ kind: "text", text: "hi" }],
    } as PromptHistoryEntry);

    const entry = (await store.get("codex"))[0]!;
    assert.ok(entry.ts >= before);
  });

  test("should preserve newly added entries when clock jumps backward", async () => {
    const store = await createStore();
    // Fill history up to MAX_PROMPT_HISTORY with high timestamps (e.g. 1000..1049)
    for (let i = 0; i < MAX_PROMPT_HISTORY; i++) {
      await store.add("codex", textEntry(1000 + i));
    }
    // Now simulate clock jumping back to 500
    await store.add("codex", textEntry(500, "clock skew msg"));

    const entries = await store.get("codex");
    assert.strictEqual(entries.length, MAX_PROMPT_HISTORY);
    // The new entry must be retained as the newest entry, not pruned
    const lastEntry = entries[entries.length - 1]!;
    assert.deepStrictEqual(lastEntry.segments[0], {
      kind: "text",
      text: "clock skew msg",
    });
    assert.strictEqual(lastEntry.ts, 1000 + MAX_PROMPT_HISTORY);
  });

  test("should cap unsaved entries to MAX_PROMPT_HISTORY during persistent write failures", async () => {
    const store = await createStore();
    await fs.rm(storageUri.fsPath, { recursive: true, force: true });
    await fs.writeFile(storageUri.fsPath, "Blocked storage directory");

    for (let i = 1; i <= MAX_PROMPT_HISTORY + 15; i++) {
      await store.add("codex", textEntry(i)).catch(() => undefined);
    }

    const unsavedEntries = await store.get("codex");
    assert.ok(
      unsavedEntries.length <= MAX_PROMPT_HISTORY,
      `unsaved entries should not exceed MAX_PROMPT_HISTORY (${MAX_PROMPT_HISTORY}), got ${unsavedEntries.length}`
    );
  });

  test("should clear writeErrors after flush reports them", async () => {
    const store = await createStore();
    await fs.rm(storageUri.fsPath, { recursive: true, force: true });
    await fs.writeFile(storageUri.fsPath, "Blocked storage directory");

    await store.add("codex", textEntry(1)).catch(() => undefined);

    await assert.rejects(store.flush());
    // Subsequent flush when no new pending writes exist should succeed because writeErrors was cleared
    await store.flush();
  });

  test("should drain adds registered while flush is in progress", async () => {
    const store = await createStore();
    let releaseFirstWrite!: () => void;
    let firstWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      firstWriteStarted = resolve;
    });
    const writeReleased = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const originalWriteFile = mutableFs.writeFile;
    let intercepted = false;
    mutableFs.writeFile = async (
      ...args: Parameters<typeof mutableFs.writeFile>
    ) => {
      if (!intercepted) {
        intercepted = true;
        firstWriteStarted();
        await writeReleased;
      }
      return originalWriteFile(...args);
    };

    try {
      const firstAdd = store.add("codex", textEntry(1));
      await writeStarted;
      const flushPromise = store.flush();
      // Add second item while flush is running
      const secondAdd = store.add("codex", textEntry(2));
      releaseFirstWrite();
      await flushPromise;
      await firstAdd;
      await secondAdd;

      const restarted = await createStore();
      assert.deepStrictEqual(await restarted.get("codex"), [
        textEntry(1),
        textEntry(2),
      ]);
    } finally {
      releaseFirstWrite();
      mutableFs.writeFile = originalWriteFile;
    }
  });

  test("should drop entry and warn after repeated write failures", async () => {
    const dropped: Array<{ entry: PromptHistoryEntry; attempts: number }> = [];
    const store = new PromptHistoryStore(
      memento as unknown as vscode.Memento,
      storageUri,
      undefined,
      (entry, attempts) => {
        dropped.push({ entry, attempts });
      }
    );
    await store.initialize();
    await fs.rm(storageUri.fsPath, { recursive: true, force: true });
    await fs.writeFile(storageUri.fsPath, "Blocked storage directory");

    // Attempt 1: entry 1 attempts becomes 1
    await store.add("codex", textEntry(1)).catch(() => undefined);
    // Attempt 2: entry 1 attempts becomes 2
    await store.add("codex", textEntry(2)).catch(() => undefined);
    // Attempt 3: entry 1 attempts becomes 3
    await store.add("codex", textEntry(3)).catch(() => undefined);
    // Attempt 4: entry 1 has attempts >= 3, dropped with onDrop & warning
    await store.add("codex", textEntry(4)).catch(() => undefined);

    assert.strictEqual(dropped.length, 1);
    assert.strictEqual(dropped[0].attempts, 3);
    assert.strictEqual(dropped[0].entry.ts, 1);
  });
});
