import * as assert from "assert";
import { DiffManager, LEGACY_SESSION } from "../acp/diff-manager";

const TEST_SESSION = "test-session";

suite("DiffManager Test Suite", () => {
  let diffManager: DiffManager;

  setup(() => {
    diffManager = new DiffManager();
  });

  teardown(() => {
    diffManager.dispose();
  });

  test("Initial state is empty", () => {
    assert.strictEqual(diffManager.isEmpty(TEST_SESSION), true);
    assert.strictEqual(diffManager.isEmptyAll(), true);
    assert.strictEqual(diffManager.getPendingChanges(TEST_SESSION).length, 0);
    assert.strictEqual(diffManager.getAllPendingChanges().length, 0);
  });

  test("Recording a change", () => {
    diffManager.recordChange(
      TEST_SESSION,
      "/path/to/file.ts",
      "old content",
      "new content"
    );
    assert.strictEqual(diffManager.isEmpty(TEST_SESSION), false);
    const pending = diffManager.getPendingChanges(TEST_SESSION);
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].path, "/path/to/file.ts");
    assert.strictEqual(pending[0].oldText, "old content");
    assert.strictEqual(pending[0].newText, "new content");
    assert.strictEqual(pending[0].status, "pending");
  });

  test("Updating a pending change", () => {
    diffManager.recordChange(
      TEST_SESSION,
      "/path/to/file.ts",
      "old content",
      "new content"
    );
    diffManager.recordChange(
      TEST_SESSION,
      "/path/to/file.ts",
      "old content",
      "updated content"
    );
    const pending = diffManager.getPendingChanges(TEST_SESSION);
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].newText, "updated content");
  });

  test("Accepting a change", () => {
    diffManager.recordChange(
      TEST_SESSION,
      "/path/to/file.ts",
      "old content",
      "new content"
    );
    diffManager.accept(TEST_SESSION, "/path/to/file.ts");
    assert.strictEqual(diffManager.isEmpty(TEST_SESSION), true);
    assert.strictEqual(diffManager.getPendingChanges(TEST_SESSION).length, 0);
  });

  test("Clearing changes", () => {
    diffManager.recordChange(
      TEST_SESSION,
      "/path/to/file.ts",
      "old content",
      "new content"
    );
    diffManager.clear(TEST_SESSION);
    assert.strictEqual(diffManager.isEmpty(TEST_SESSION), true);
  });

  test("Accept all changes", () => {
    diffManager.recordChange(TEST_SESSION, "file1.ts", "old1", "new1");
    diffManager.recordChange(TEST_SESSION, "file2.ts", "old2", "new2");
    diffManager.acceptAll(TEST_SESSION);
    assert.strictEqual(diffManager.isEmpty(TEST_SESSION), true);
  });

  test("Clear all across sessions", () => {
    diffManager.recordChange("session-a", "file1.ts", "old1", "new1");
    diffManager.recordChange("session-b", "file2.ts", "old2", "new2");
    diffManager.clearAll();
    assert.strictEqual(diffManager.isEmptyAll(), true);
  });

  test("Legacy session explicit", () => {
    diffManager.recordChange(LEGACY_SESSION, "/tmp/legacy.ts", "old", "new");
    const all = diffManager.getAllPendingChanges();
    const found = all.find((c) => c.path === "/tmp/legacy.ts");
    assert.ok(found, "legacy record should be stored");
    assert.strictEqual(diffManager.getPendingChanges(LEGACY_SESSION).length, 1);
  });
});
