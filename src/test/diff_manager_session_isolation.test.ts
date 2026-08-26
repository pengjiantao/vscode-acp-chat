import * as assert from "assert";
import { DiffManager, LEGACY_SESSION } from "../acp/diff-manager";

suite("DiffManager Session Isolation Regression", () => {
  let diffManager: DiffManager;
  setup(() => {
    diffManager = new DiffManager();
  });
  teardown(() => {
    diffManager.dispose();
  });
  test("BUG REPRO: background session diff should not appear in active session", () => {
    diffManager.recordChange("session-a", "/tmp/a.ts", "oldA", "newA");
    diffManager.recordChange("session-b", "/tmp/b.ts", "oldB", "newB");
    const pendingA = diffManager.getPendingChanges("session-a");
    const pendingB = diffManager.getPendingChanges("session-b");
    assert.strictEqual(
      pendingA.length,
      1,
      "session-a should see only 1 change"
    );
    assert.strictEqual(pendingA[0].path, "/tmp/a.ts");
    assert.strictEqual(
      pendingB.length,
      1,
      "session-b should see only 1 change"
    );
    assert.strictEqual(pendingB[0].path, "/tmp/b.ts");
    const pendingAll = diffManager.getPendingChanges("session-c");
    assert.strictEqual(pendingAll.length, 0);
  });
  test("onDidChange should broadcast with originating sessionId, not active", () => {
    const received: Array<{ sessionId: string; paths: string[] }> = [];
    const disp = diffManager.onDidChange((sessionId, changes) => {
      received.push({ sessionId, paths: changes.map((c) => c.path) });
    });
    diffManager.recordChange("session-a", "/tmp/a.ts", "old", "newA");
    diffManager.recordChange("session-b", "/tmp/b.ts", "old", "newB");
    assert.strictEqual(received.length, 2);
    assert.strictEqual(received[0].sessionId, "session-a");
    assert.deepStrictEqual(received[0].paths, ["/tmp/a.ts"]);
    assert.strictEqual(received[1].sessionId, "session-b");
    assert.deepStrictEqual(received[1].paths, ["/tmp/b.ts"]);
    disp.dispose();
  });
  test("accept per session does not affect other session", () => {
    diffManager.recordChange("session-a", "/tmp/shared.ts", "old", "newA");
    diffManager.recordChange("session-b", "/tmp/shared.ts", "old", "newB");
    diffManager.accept("session-a", "/tmp/shared.ts");
    assert.strictEqual(diffManager.getPendingChanges("session-a").length, 0);
    assert.strictEqual(diffManager.getPendingChanges("session-b").length, 1);
    assert.strictEqual(
      diffManager.getPendingChanges("session-b")[0].newText,
      "newB"
    );
  });
  test("rollback per session restores and isolates", async () => {
    diffManager.recordChange("session-a", "/tmp/a.ts", "oldA", "newA");
    diffManager.recordChange("session-b", "/tmp/b.ts", "oldB", "newB");
    await diffManager.rollback("session-a", "/tmp/a.ts");
    assert.strictEqual(diffManager.getPendingChanges("session-a").length, 0);
    assert.strictEqual(diffManager.getPendingChanges("session-b").length, 1);
  });
  test("clear per session and clear all", () => {
    diffManager.recordChange("session-a", "/tmp/a.ts", "old", "new");
    diffManager.recordChange("session-b", "/tmp/b.ts", "old", "new");
    diffManager.clear("session-a");
    assert.strictEqual(diffManager.getPendingChanges("session-a").length, 0);
    assert.strictEqual(diffManager.getPendingChanges("session-b").length, 1);
    diffManager.clearAll();
    assert.strictEqual(diffManager.getPendingChanges("session-b").length, 0);
  });
  test("same file modified in two sessions is isolated", () => {
    diffManager.recordChange("session-a", "/tmp/same.ts", "base", "fromA");
    diffManager.recordChange("session-b", "/tmp/same.ts", "base", "fromB");
    const a = diffManager.getPendingChanges("session-a")[0];
    const b = diffManager.getPendingChanges("session-b")[0];
    assert.strictEqual(a.newText, "fromA");
    assert.strictEqual(b.newText, "fromB");
    diffManager.recordChange("session-a", "/tmp/same.ts", "base", "fromA2");
    assert.strictEqual(
      diffManager.getPendingChanges("session-a")[0].newText,
      "fromA2"
    );
    assert.strictEqual(
      diffManager.getPendingChanges("session-b")[0].newText,
      "fromB"
    );
  });
  test("isEmpty per session", () => {
    assert.strictEqual(diffManager.isEmpty("session-a"), true);
    diffManager.recordChange("session-a", "/tmp/a.ts", "old", "new");
    assert.strictEqual(diffManager.isEmpty("session-a"), false);
    assert.strictEqual(diffManager.isEmpty("session-b"), true);
  });
  test("legacy session explicit", () => {
    diffManager.recordChange(LEGACY_SESSION, "/tmp/legacy.ts", "old", "new");
    const all = diffManager.getAllPendingChanges();
    const found = all.find((c) => c.path === "/tmp/legacy.ts");
    assert.ok(found, "legacy record should be stored");
    assert.strictEqual(diffManager.getPendingChanges(LEGACY_SESSION).length, 1);
  });
});
