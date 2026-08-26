import * as assert from "assert";
import * as path from "path";
import * as os from "os";
import * as vscode from "vscode";
import { FileHandler } from "../acp/file-handler";
import { DiffManager } from "../acp/diff-manager";

function tmpDir(): string {
  return path.join(
    os.tmpdir(),
    "vscode-acp-fh-session-" +
      Date.now() +
      "-" +
      Math.floor(Math.random() * 1e9)
  );
}
async function rmrf(dir: string): Promise<void> {
  await vscode.workspace.fs.delete(vscode.Uri.file(dir), {
    recursive: true,
    useTrash: false,
  });
}

suite("FileHandler Session Isolation", () => {
  let diffManager: DiffManager;
  let handler: FileHandler;
  let root: string;
  setup(() => {
    diffManager = new DiffManager();
    handler = new FileHandler(diffManager);
    root = tmpDir();
  });
  teardown(async () => {
    handler.dispose();
    diffManager.dispose();
    try {
      await rmrf(root);
    } catch {}
  });
  test("writeTextFile with different sessionIds produce isolated diffs", async () => {
    const fileA = path.join(root, "a", "file.ts");
    const fileB = path.join(root, "b", "file.ts");
    await handler.handleWriteTextFile({
      path: fileA,
      content: "contentA",
      sessionId: "session-a",
    });
    await handler.handleWriteTextFile({
      path: fileB,
      content: "contentB",
      sessionId: "session-b",
    });
    const pendingA = diffManager.getPendingChanges("session-a");
    const pendingB = diffManager.getPendingChanges("session-b");
    assert.strictEqual(pendingA.length, 1);
    assert.strictEqual(pendingA[0].path, fileA);
    assert.strictEqual(pendingB.length, 1);
    assert.strictEqual(pendingB[0].path, fileB);
    // Global view should contain both but per-session isolated
    const all = diffManager.getAllPendingChanges();
    assert.strictEqual(all.length, 2);
  });
  test("same path in two sessions is isolated", async () => {
    const file = path.join(root, "shared.ts");
    await handler.handleWriteTextFile({
      path: file,
      content: "v1",
      sessionId: "session-a",
    });
    await handler.handleWriteTextFile({
      path: file,
      content: "v2",
      sessionId: "session-b",
    });
    const a = diffManager
      .getPendingChanges("session-a")
      .find((c) => c.path === file);
    const b = diffManager
      .getPendingChanges("session-b")
      .find((c) => c.path === file);
    assert.ok(a && b);
    assert.strictEqual(a.newText, "v1");
    assert.strictEqual(b.newText, "v2");
  });
});
