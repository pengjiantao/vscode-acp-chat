import * as assert from "assert";
import { AgentPool } from "../acp/agent-pool";
import { ACPClient } from "../acp/client";
import { AgentConfig } from "../acp/agents";

// Minimal mock ACPClient for testing pool lifecycle without spawning real processes
class MockTestClient {
  public connected = false;
  public disposed = false;
  public cancelCalls: string[] = [];
  public closeSessionCalls: string[] = [];
  public options: Record<string, string> = {};

  isConnected(): boolean {
    return this.connected;
  }

  async connect(_cwd: string): Promise<void> {
    this.connected = true;
  }

  getState(): string {
    return this.connected ? "connected" : "disconnected";
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
  }

  getAgentCapabilities() {
    return {
      sessionCapabilities: {
        close: true,
      },
    };
  }

  async closeSession(params: { sessionId: string }): Promise<void> {
    this.closeSessionCalls.push(params.sessionId);
  }

  dispose(): void {
    this.disposed = true;
    this.connected = false;
  }
}

suite("AgentPool Test Suite", () => {
  let pool: AgentPool;
  let createdClients: MockTestClient[];

  setup(() => {
    createdClients = [];
    pool = new AgentPool({
      idleTimeoutMs: 50, // Short timeout for testing
      clientFactory: (_config) => {
        const client = new MockTestClient();
        createdClients.push(client);
        return client as unknown as ACPClient;
      },
    });
  });

  teardown(() => {
    pool.dispose();
  });

  test("creates and reuses client for the same agentId in shared mode", async () => {
    const res1 = await pool.getSessionClient("agent-1", "/cwd", "s1");
    const res2 = await pool.getSessionClient("agent-1", "/cwd", "s2");
    assert.strictEqual(res1.client, res2.client);
    assert.strictEqual(res1.isFreshProcess, true);
    assert.strictEqual(res2.isFreshProcess, false);
    assert.strictEqual(createdClients.length, 1);
  });

  test("creates separate clients for different agentIds", async () => {
    const res1 = await pool.getSessionClient("agent-1", "/cwd", "s1");
    const res2 = await pool.getSessionClient("agent-2", "/cwd", "s2");
    assert.notStrictEqual(res1.client, res2.client);
    assert.strictEqual(createdClients.length, 2);
    assert.strictEqual(pool.getActiveAgentCount(), 2);
  });

  test("onClientCreated fires for newly created clients", async () => {
    const initializedAgents: string[] = [];
    pool.onClientCreated((client, agentId) => {
      initializedAgents.push(agentId);
    });

    await pool.getSessionClient("agent-a", "/cwd", "s1");
    await pool.getSessionClient("agent-b", "/cwd", "s2");
    await pool.getSessionClient("agent-a", "/cwd", "s3"); // Already created, should not re-trigger

    assert.deepStrictEqual(initializedAgents, ["agent-a", "agent-b"]);
  });

  test("onDidChange fires on additions, removals and session count changes", async () => {
    let changeCount = 0;
    const unsub = pool.onDidChange(() => {
      changeCount++;
    });

    await pool.getSessionClient("agent-1", "/cwd", "s1");
    assert.ok(changeCount > 0, "should fire on client creation");

    const previousCount = changeCount;
    pool.registerSession("agent-1", "s1");
    assert.strictEqual(
      changeCount,
      previousCount + 1,
      "should fire on registerSession"
    );

    pool.unregisterSession("agent-1", "s1");
    assert.strictEqual(
      changeCount,
      previousCount + 2,
      "should fire on unregisterSession"
    );

    unsub();
    pool.registerSession("agent-1", "s2");
    assert.strictEqual(
      changeCount,
      previousCount + 2,
      "should not fire after unsubscribe"
    );
  });

  test("idle teardown disposes shared client when 0 sessions remain after timeout", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    pool.registerSession("agent-1", "s1");

    assert.strictEqual(pool.getActiveAgentCount(), 1);

    pool.unregisterSession("agent-1", "s1");

    // Client should still be active immediately after unregister (before timeout)
    assert.strictEqual(pool.getActiveAgentCount(), 1);
    assert.strictEqual(createdClients[0].disposed, false);

    // Wait for idle timeout (50ms) + margin
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.strictEqual(pool.getActiveAgentCount(), 0);
    assert.strictEqual(createdClients[0].disposed, true);
  });

  test("adding a session cancels pending idle teardown", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    pool.registerSession("agent-1", "s1");
    pool.unregisterSession("agent-1", "s1");

    // Re-register before timeout fires
    await new Promise((resolve) => setTimeout(resolve, 20));
    pool.registerSession("agent-1", "s2");

    // Wait past the original 50ms timeout
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Agent should NOT be disposed
    assert.strictEqual(pool.getActiveAgentCount(), 1);
    assert.strictEqual(createdClients[0].disposed, false);
  });

  test("cancelSession forwards cancel to connected client", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    await pool.cancelSession("agent-1", "s1");
    assert.deepStrictEqual(createdClients[0].cancelCalls, ["s1"]);
  });

  test("closeSession forwards close to connected client", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    await pool.closeSession("agent-1", "s1");
    assert.deepStrictEqual(createdClients[0].closeSessionCalls, ["s1"]);
  });

  test("dispose cleans up all clients and timers", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    await pool.getSessionClient("agent-2", "/cwd", "s2");
    assert.strictEqual(pool.getActiveAgentCount(), 2);

    pool.dispose();

    assert.strictEqual(pool.getActiveAgentCount(), 0);
    assert.strictEqual(createdClients[0].disposed, true);
    assert.strictEqual(createdClients[1].disposed, true);
  });

  test("throws when getSessionClient called on disposed pool", async () => {
    pool.dispose();
    await assert.rejects(
      () => pool.getSessionClient("agent-1", "/cwd", "s1"),
      /AgentPool is disposed/
    );
  });

  test("getActiveClients only returns connected clients", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    const res2 = await pool.getSessionClient("agent-2", "/cwd", "s2");

    assert.strictEqual(pool.getActiveClients().length, 2);

    // Disconnect one
    (res2.client as unknown as MockTestClient).connected = false;

    assert.strictEqual(pool.getActiveClients().length, 1);
  });

  test("getConnectedAgentIds returns all agent ids", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    await pool.getSessionClient("agent-2", "/cwd", "s2");
    const ids = pool.getConnectedAgentIds();
    assert.ok(ids.includes("agent-1"));
    assert.ok(ids.includes("agent-2"));
  });

  test("reconnects a client that was disconnected", async () => {
    const res = await pool.getSessionClient("agent-1", "/cwd", "s1");
    const client = res.client as unknown as MockTestClient;
    assert.strictEqual(client.connected, true);

    client.connected = false; // simulate disconnect

    let changes = 0;
    pool.onDidChange(() => changes++);

    const resReconnect = await pool.getSessionClient("agent-1", "/cwd", "s1");
    assert.strictEqual(changes, 1);
    assert.strictEqual(client.connected, true);
    assert.strictEqual(resReconnect.client, client);
    assert.strictEqual(createdClients.length, 1); // same client reused
  });

  test("getAgentSummaries returns connection state and session counts", async () => {
    await pool.getSessionClient("agent-1", "/cwd", "s1");
    pool.getOrCreateSharedClient("agent-2"); // created but never connected

    const summaries = pool.getAgentSummaries();
    assert.strictEqual(summaries.length, 2);

    const connectedEntry = summaries.find((s) => s.id === "agent-1");
    assert.ok(connectedEntry);
    assert.strictEqual(connectedEntry.connected, true);
    assert.strictEqual(connectedEntry.activeSessions, 0);

    const disconnectedEntry = summaries.find((s) => s.id === "agent-2");
    assert.ok(disconnectedEntry);
    assert.strictEqual(disconnectedEntry.connected, false);
    assert.strictEqual(disconnectedEntry.activeSessions, 0);

    pool.registerSession("agent-1", "s1");
    pool.registerSession("agent-1", "s2");
    const updated = pool.getAgentSummaries().find((s) => s.id === "agent-1");
    assert.strictEqual(updated?.activeSessions, 2);
  });

  test("deduplicates concurrent getSessionClient calls for same agentId in shared mode", async () => {
    let factoryCalls = 0;
    const connectCalls: string[] = [];
    class DelayedClient extends MockTestClient {
      override async connect(_cwd: string) {
        connectCalls.push("connect");
        await new Promise((r) => setTimeout(r, 50));
        if (this.disposed) {
          throw new Error("ACP connection closed");
        }
        this.connected = true;
      }
      override dispose() {
        super.dispose();
        connectCalls.push("dispose");
      }
    }
    const delayedPool = new AgentPool({
      idleTimeoutMs: 50,
      clientFactory: () => {
        factoryCalls++;
        const client = new DelayedClient();
        return client as unknown as ACPClient;
      },
    });

    const p1 = delayedPool.getSessionClient("codex", "/cwd", "s1");
    await new Promise((r) => setTimeout(r, 5));
    const p2 = delayedPool.getSessionClient("codex", "/cwd", "s2");

    const [c1, c2] = await Promise.all([p1, p2]);

    assert.strictEqual(
      c1.client,
      c2.client,
      "concurrent getSessionClient should return same instance"
    );
    assert.strictEqual((c1.client as unknown as DelayedClient).disposed, false);
    assert.strictEqual(
      (c1.client as unknown as MockTestClient).connected,
      true
    );
    assert.strictEqual(factoryCalls, 1, "factory should be called once");
    assert.ok(
      connectCalls.filter((x) => x === "connect").length === 1,
      "should deduplicate connect"
    );
    assert.ok(
      !connectCalls.includes("dispose"),
      "should not dispose during concurrent connect"
    );

    delayedPool.dispose();
  });

  test("failed connect does not leave disposed client in pool and retries correctly", async () => {
    let attempt = 0;
    class FailingClient extends MockTestClient {
      override async connect(_cwd: string) {
        attempt++;
        if (attempt === 1) {
          this.connected = false;
          throw new Error("Simulated connect failure");
        }
        this.connected = true;
      }
    }
    const failingPool = new AgentPool({
      idleTimeoutMs: 50,
      clientFactory: () => new FailingClient() as unknown as ACPClient,
    });

    await assert.rejects(
      () => failingPool.getSessionClient("agent-1", "/cwd", "s1"),
      /Simulated connect failure/
    );
    assert.strictEqual(
      failingPool.getActiveAgentCount(),
      0,
      "failed client should be removed from pool"
    );

    const res = await failingPool.getSessionClient("agent-1", "/cwd", "s1");
    assert.ok(res.client.isConnected());
    assert.strictEqual(attempt, 2);

    failingPool.dispose();
  });

  test("concurrent getSessionClient after a failed connect retries with new client", async () => {
    let factoryCalls = 0;
    let shouldFail = true;
    class FlakyClient extends MockTestClient {
      override async connect(_cwd: string) {
        await new Promise((r) => setTimeout(r, 20));
        if (shouldFail) {
          shouldFail = false;
          throw new Error("Flaky failure");
        }
        this.connected = true;
      }
    }
    const flakyPool = new AgentPool({
      idleTimeoutMs: 50,
      clientFactory: () => {
        factoryCalls++;
        return new FlakyClient() as unknown as ACPClient;
      },
    });

    const p1 = flakyPool.getSessionClient("agent-1", "/cwd", "s1");
    await new Promise((r) => setTimeout(r, 5));
    const p2 = flakyPool.getSessionClient("agent-1", "/cwd", "s1");
    await assert.rejects(() => Promise.all([p1, p2]), /Flaky failure/);
    assert.strictEqual(flakyPool.getActiveAgentCount(), 0);

    const c3 = await flakyPool.getSessionClient("agent-1", "/cwd", "s1");
    assert.ok(c3.client.isConnected());
    assert.strictEqual(
      factoryCalls,
      2,
      "should create new client after failure"
    );

    flakyPool.dispose();
  });

  suite("Isolated Process Mode Tests", () => {
    let isolatedPool: AgentPool;
    let isolatedClients: MockTestClient[];
    const mockConfigs = new Map<string, AgentConfig>([
      [
        "isolated-1",
        {
          id: "isolated-1",
          name: "Isolated Agent 1",
          command: "test",
          args: [],
          processMode: "isolated",
        },
      ],
      [
        "isolated-2",
        {
          id: "isolated-2",
          name: "Isolated Agent 2",
          command: "test",
          args: [],
          processMode: "isolated",
        },
      ],
    ]);

    setup(() => {
      isolatedClients = [];
      isolatedPool = new AgentPool({
        idleTimeoutMs: 50,
        agentConfigResolver: (id) => mockConfigs.get(id),
        clientFactory: (_config) => {
          const client = new MockTestClient();
          isolatedClients.push(client);
          return client as unknown as ACPClient;
        },
      });
    });

    teardown(() => {
      isolatedPool.dispose();
    });

    test("spawns independent clients for different sessions of isolated agent", async () => {
      const res1 = await isolatedPool.getSessionClient(
        "isolated-1",
        "/cwd",
        "session-1"
      );
      const res2 = await isolatedPool.getSessionClient(
        "isolated-1",
        "/cwd",
        "session-2"
      );

      assert.notStrictEqual(
        res1.client,
        res2.client,
        "Isolated agent should spawn separate clients for different sessions"
      );
      assert.strictEqual(isolatedClients.length, 2);
      assert.strictEqual(isolatedPool.getActiveAgentCount(), 2);
    });

    test("same sessionId across two different agents does not collide", async () => {
      const resA = await isolatedPool.getSessionClient(
        "isolated-1",
        "/cwd",
        "shared-id"
      );
      const resB = await isolatedPool.getSessionClient(
        "isolated-2",
        "/cwd",
        "shared-id"
      );

      assert.notStrictEqual(resA.client, resB.client);
      assert.strictEqual(
        isolatedPool.getSessionClientSync("isolated-1", "shared-id"),
        resA.client
      );
      assert.strictEqual(
        isolatedPool.getSessionClientSync("isolated-2", "shared-id"),
        resB.client
      );
    });

    test("fork session attaches to parent isolated process and delays disposal until all tree sessions close", async () => {
      const parent = await isolatedPool.getSessionClient(
        "isolated-1",
        "/cwd",
        "root-session"
      );
      isolatedPool.registerSession("isolated-1", "root-session");

      // Fork session attached to parent
      isolatedPool.registerSession(
        "isolated-1",
        "fork-session",
        "root-session"
      );

      // Verify both sessions route to same client
      assert.strictEqual(
        isolatedPool.getSessionClientSync("isolated-1", "root-session"),
        parent.client
      );
      assert.strictEqual(
        isolatedPool.getSessionClientSync("isolated-1", "fork-session"),
        parent.client
      );

      const sessions = isolatedPool.getSessionsForClient(parent.client);
      assert.ok(sessions.includes("root-session"));
      assert.ok(sessions.includes("fork-session"));

      // Unregister root session: process must NOT be disposed yet because fork-session is still active
      isolatedPool.unregisterSession("isolated-1", "root-session");
      isolatedPool.flushPendingReleases();
      assert.strictEqual(
        (parent.client as unknown as MockTestClient).disposed,
        false
      );
      assert.strictEqual(isolatedPool.getActiveAgentCount(), 1);

      // Unregister fork session: count reaches 0, flush will dispose process
      isolatedPool.unregisterSession("isolated-1", "fork-session");
      isolatedPool.flushPendingReleases();
      assert.strictEqual(
        (parent.client as unknown as MockTestClient).disposed,
        true
      );
      assert.strictEqual(isolatedPool.getActiveAgentCount(), 0);
    });

    test("rebindSession atomically migrates session from temp to real id", async () => {
      const res = await isolatedPool.getSessionClient(
        "isolated-1",
        "/cwd",
        "temp-session"
      );
      isolatedPool.registerSession("isolated-1", "temp-session");

      assert.strictEqual(
        isolatedPool.getSessionClientSync("isolated-1", "temp-session"),
        res.client
      );

      isolatedPool.rebindSession("isolated-1", "temp-session", "real-session");

      // Old key is gone
      assert.strictEqual(
        isolatedPool.getSessionClientSync("isolated-1", "temp-session"),
        undefined
      );
      // New key points to same client
      assert.strictEqual(
        isolatedPool.getSessionClientSync("isolated-1", "real-session"),
        res.client
      );

      isolatedPool.unregisterSession("isolated-1", "real-session");
      isolatedPool.flushPendingReleases();
      assert.strictEqual(isolatedPool.getActiveAgentCount(), 0);
    });

    test("tombstone prevents leaked orphan processes on timeout release", async () => {
      let clientDisposed = false;
      class SlowClient extends MockTestClient {
        override async connect(_cwd: string) {
          await new Promise((r) => setTimeout(r, 40));
          this.connected = true;
        }
        override dispose() {
          super.dispose();
          clientDisposed = true;
        }
      }

      const slowPool = new AgentPool({
        agentConfigResolver: (id) => mockConfigs.get(id),
        clientFactory: () => new SlowClient() as unknown as ACPClient,
      });

      const connectP = slowPool.getSessionClient(
        "isolated-1",
        "/cwd",
        "timeout-session"
      );
      // Release while connect is still in-flight
      slowPool.releaseSession("isolated-1", "timeout-session");

      await assert.rejects(
        () => connectP,
        /was released before connect completed/
      );
      assert.strictEqual(
        clientDisposed,
        true,
        "Tombstoned client should be disposed on settle"
      );

      slowPool.dispose();
    });

    test("mode is immutable per entry even if config changes from isolated to shared", async () => {
      let currentMode: "isolated" | "shared" = "isolated";
      const dynamicPool = new AgentPool({
        agentConfigResolver: () => ({
          id: "dyn-agent",
          name: "Dynamic Agent",
          command: "test",
          args: [],
          processMode: currentMode,
        }),
        clientFactory: () => new MockTestClient() as unknown as ACPClient,
      });

      const res1 = await dynamicPool.getSessionClient(
        "dyn-agent",
        "/cwd",
        "s1"
      );
      dynamicPool.registerSession("dyn-agent", "s1");

      // Switch config to shared
      currentMode = "shared";

      // s1 should still resolve to isolated entry client, preserving entry mode
      assert.strictEqual(
        dynamicPool.getSessionClientSync("dyn-agent", "s1"),
        res1.client
      );

      dynamicPool.unregisterSession("dyn-agent", "s1");
      dynamicPool.flushPendingReleases();
      assert.strictEqual(dynamicPool.getActiveAgentCount(), 0);
      dynamicPool.dispose();
    });

    test("mode hot-switch from shared to isolated immediately affects newly created sessions", async () => {
      let currentMode: "isolated" | "shared" = "shared";
      const dynamicPool = new AgentPool({
        agentConfigResolver: () => ({
          id: "dyn-agent",
          name: "Dynamic Agent",
          command: "test",
          args: [],
          processMode: currentMode,
        }),
        clientFactory: () => new MockTestClient() as unknown as ACPClient,
      });

      // s1 created under shared mode
      const res1 = await dynamicPool.getSessionClient(
        "dyn-agent",
        "/cwd",
        "s1"
      );
      dynamicPool.registerSession("dyn-agent", "s1");
      assert.strictEqual(dynamicPool.getActiveAgentCount(), 1);

      // Hot switch setting to isolated
      currentMode = "isolated";

      // s2 created under isolated mode should spawn a new dedicated process
      const res2 = await dynamicPool.getSessionClient(
        "dyn-agent",
        "/cwd",
        "s2"
      );
      dynamicPool.registerSession("dyn-agent", "s2");

      assert.notStrictEqual(
        res1.client,
        res2.client,
        "New session after hot-switch to isolated should use a dedicated client"
      );
      assert.strictEqual(dynamicPool.getActiveAgentCount(), 2);

      // s1 still resolves to shared client
      assert.strictEqual(
        dynamicPool.getSessionClientSync("dyn-agent", "s1"),
        res1.client
      );
      // s2 resolves to isolated client
      assert.strictEqual(
        dynamicPool.getSessionClientSync("dyn-agent", "s2"),
        res2.client
      );

      dynamicPool.dispose();
    });

    test("hot-switch from shared to isolated: old shared idle timer does not dispose active isolated session", async () => {
      let currentMode: "isolated" | "shared" = "shared";
      const dynamicPool = new AgentPool({
        idleTimeoutMs: 30, // Short timeout for testing
        agentConfigResolver: () => ({
          id: "dyn-agent",
          name: "Dynamic Agent",
          command: "test",
          args: [],
          processMode: currentMode,
        }),
        clientFactory: () => new MockTestClient() as unknown as ACPClient,
      });

      // s1 in shared mode
      const res1 = await dynamicPool.getSessionClient(
        "dyn-agent",
        "/cwd",
        "s1"
      );
      dynamicPool.registerSession("dyn-agent", "s1");

      // Switch to isolated mode
      currentMode = "isolated";

      // s2 in isolated mode
      const res2 = await dynamicPool.getSessionClient(
        "dyn-agent",
        "/cwd",
        "s2"
      );
      dynamicPool.registerSession("dyn-agent", "s2");

      assert.strictEqual(dynamicPool.getActiveAgentCount(), 2);

      // Unregister old shared session s1, triggering its idle timeout
      dynamicPool.unregisterSession("dyn-agent", "s1");

      // Wait past idle timeout (30ms + margin)
      await new Promise((r) => setTimeout(r, 60));

      // Shared client s1 should be disposed
      assert.strictEqual(
        (res1.client as unknown as MockTestClient).disposed,
        true,
        "Old shared client should be disposed after idle timeout"
      );

      // Active isolated client s2 must NOT be disposed
      assert.strictEqual(
        (res2.client as unknown as MockTestClient).disposed,
        false,
        "Active isolated client must NOT be killed by shared idle timer"
      );
      assert.strictEqual(
        dynamicPool.getSessionClientSync("dyn-agent", "s2"),
        res2.client
      );
      assert.strictEqual(dynamicPool.getActiveAgentCount(), 1);

      dynamicPool.dispose();
    });
  });
});
