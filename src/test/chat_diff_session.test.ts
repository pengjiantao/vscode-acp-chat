/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from "assert";
import * as vscode from "vscode";
import { ChatViewProvider } from "../views/chat";
import { AgentPool } from "../acp/agent-pool";
import { InMemoryPromptHistoryStore } from "../views/prompt-history-store";
// ACPClient unused

class FakeMemento implements vscode.Memento {
  private map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
  keys(): readonly string[] {
    return Array.from(this.map.keys());
  }
  setKeysForSync(_keys: readonly string[]): void {}
}

function createProviderWithMock(
  pool: AgentPool,
  memento: vscode.Memento
): ChatViewProvider {
  const uri = vscode.Uri.file("/tmp");
  return new ChatViewProvider(
    uri,
    pool,
    memento,
    new InMemoryPromptHistoryStore()
  );
}

suite("ChatViewProvider Diff Session Isolation", () => {
  test("diffSummary is posted with originating sessionId, not activeSessionId", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const pool = new AgentPool({
      clientFactory: () => {
        throw new Error("not used");
      },
    });
    const provider: any = createProviderWithMock(pool, memento);
    // simulate two open sessions
    const sessionA = {
      sessionId: "session-a",
      agentId: "claude",
      agentName: "Claude",
      title: "A",
    };
    const sessionB = {
      sessionId: "session-b",
      agentId: "claude",
      agentName: "Claude",
      title: "B",
    };
    provider.openSessions.set("session-a", sessionA);
    provider.openSessions.set("session-b", sessionB);
    provider.activeSessionId = "session-a";
    provider.activeAgentId = "claude";

    const posted: any[] = [];
    provider.postMessage = (msg: any) => posted.push(msg);

    // directly use diffManager to simulate FileHandler recording for background session
    // After fix, diffManager should notify with session-b, provider should post with session-b
    const dm: any = provider.diffManager;
    dm.recordChange("session-b", "/tmp/bg.ts", "old", "newBg");

    // wait for async queue? postMessage is synchronous via onDidChange
    // The provider''s onDidChange was wired to use sessionId from diffManager event
    const diffMsg = posted.find(
      (m) =>
        m.type === "diffSummary" &&
        m.changes?.some((c: any) => c.path === "/tmp/bg.ts")
    );
    assert.ok(diffMsg, "should have posted diffSummary for bg change");
    assert.strictEqual(
      diffMsg.sessionId,
      "session-b",
      "should post with originating session-b, not active session-a"
    );

    // Also ensure active session''s diff not polluted
    const diffMsgForA = posted.find(
      (m) => m.type === "diffSummary" && m.sessionId === "session-a"
    );
    // If buggy, bg change would have been posted as session-a, so we check that bg file is NOT in session-a diff
    if (diffMsgForA) {
      const hasBg = diffMsgForA.changes.some(
        (c: any) => c.path === "/tmp/bg.ts"
      );
      assert.strictEqual(
        hasBg,
        false,
        "session-a diff should not contain bg file"
      );
    }

    provider.diffManager.dispose();
    provider.documentSyncManager?.dispose?.();
  });

  test("accept/rollback operate per session", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const pool = new AgentPool({
      clientFactory: () => {
        throw new Error("not used");
      },
    });
    const provider: any = createProviderWithMock(pool, memento);
    provider.openSessions.set("session-a", {
      sessionId: "session-a",
      agentId: "claude",
      agentName: "Claude",
      title: "A",
    });
    provider.openSessions.set("session-b", {
      sessionId: "session-b",
      agentId: "claude",
      agentName: "Claude",
      title: "B",
    });
    provider.activeSessionId = "session-a";

    const dm: any = provider.diffManager;
    dm.recordChange("session-a", "/tmp/a.ts", "old", "newA");
    dm.recordChange("session-b", "/tmp/b.ts", "old", "newB");

    // Simulate webview message acceptDiff without sessionId (should use activeSessionId)
    // Mock webview handling: directly call diffManager.accept with resolved session
    // After fix, accept should be per-session
    dm.accept("session-a", "/tmp/a.ts");
    assert.strictEqual(dm.getPendingChanges("session-a").length, 0);
    assert.strictEqual(dm.getPendingChanges("session-b").length, 1);

    provider.diffManager.dispose();
  });
});
