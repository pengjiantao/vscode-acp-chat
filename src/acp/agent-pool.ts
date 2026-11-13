import * as path from "path";
import { ACPClient } from "./client";
import {
  getAgent,
  getFirstAvailableAgent,
  normalizeProcessMode,
  type AgentConfig,
  type AgentProcessMode,
} from "./agents";

export interface AgentPoolOptions {
  /** Idle timeout in milliseconds before a shared agent with 0 active sessions is disposed. Defaults to 5 minutes. */
  idleTimeoutMs?: number;
  /** Factory to create ACPClient instances (useful for dependency injection in tests). */
  clientFactory?: (config: AgentConfig) => ACPClient;
  /** Debug logger */
  debugLogger?: (message: string) => void;
  /** Agent configuration resolver (useful for injecting agent configs in tests). Defaults to getAgent. */
  agentConfigResolver?: (agentId: string) => AgentConfig | undefined;
  /** Invoked after a managed process entry (shared or isolated) is disposed */
  onAgentProcessDisposed?: (agentId: string) => void;
}

interface AgentEntry {
  client: ACPClient;
  mode: AgentProcessMode;
  agentId: string;
  ownerKey: string;
  activeSessions: Set<string>;
  idleTimer: NodeJS.Timeout | null;
  drainingTimer: NodeJS.Immediate | null;
  isDisposed: boolean;
  isTombstoned?: boolean;
  config: AgentConfig;
}

export interface AgentSummary {
  id: string;
  name: string;
  connected: boolean;
  activeSessions: number;
}

export interface ClientConnectResult {
  client: ACPClient;
  /** Whether this is a freshly spawned/rebuilt process. */
  isFreshProcess: boolean;
}

export class AgentPool {
  // 1-n: agentId -> AgentEntry
  private readonly sharedEntries = new Map<string, AgentEntry>();

  // 1-1 (Tree): agentId -> Map<ownerSessionId, AgentEntry>
  private readonly isolatedEntries = new Map<string, Map<string, AgentEntry>>();

  // Reverse index: agentId -> Map<sessionId, ownerSessionId>
  // Note: shared mode does NOT write to sessionToOwner
  private readonly sessionToOwner = new Map<string, Map<string, string>>();

  // Pending connection deduplication:
  // Shared mode: agentId -> Promise<ACPClient>
  private readonly sharedPendingConnects = new Map<
    string,
    Promise<ACPClient>
  >();

  // Isolated mode: agentId -> Map<sessionId, Promise<ACPClient>>
  private readonly isolatedPendingConnects = new Map<
    string,
    Map<string, Promise<ACPClient>>
  >();

  // Tombstones: agentId -> Set<sessionId> for timed-out connections to dispose on settle
  private readonly tombstoneConnects = new Map<string, Set<string>>();

  // Set of session IDs that have been loaded/restored on specific client instances
  private readonly clientLoadedSessions = new WeakMap<ACPClient, Set<string>>();

  private readonly idleTimeoutMs: number;
  private readonly clientFactory: (config: AgentConfig) => ACPClient;
  private readonly debugLogger: (message: string) => void;
  private readonly agentConfigResolver: (
    agentId: string
  ) => AgentConfig | undefined;
  private readonly onAgentProcessDisposed?: (agentId: string) => void;
  private isDisposed = false;

  /** Callbacks registered by the chat provider to wire onto newly created clients */
  private clientInitCallbacks: Array<
    (client: ACPClient, agentId: string) => void
  > = [];

  /** Callbacks fired whenever the pool composition or session counts change */
  private changeCallbacks: Array<() => void> = [];

  constructor(options?: AgentPoolOptions) {
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 5 * 60 * 1000;
    this.clientFactory =
      options?.clientFactory ??
      ((config) => new ACPClient({ agentConfig: config }));
    this.debugLogger = options?.debugLogger ?? (() => {});
    this.agentConfigResolver = options?.agentConfigResolver ?? getAgent;
    this.onAgentProcessDisposed = options?.onAgentProcessDisposed;
  }

  private resolveConfig(agentId: string): AgentConfig {
    return (
      this.agentConfigResolver(agentId) ?? {
        id: agentId,
        name: agentId,
        command: "",
        args: [],
        processMode: "shared",
      }
    );
  }

  /**
   * Register a callback to initialize/wire event handlers onto every new ACPClient created.
   */
  onClientCreated(
    callback: (client: ACPClient, agentId: string) => void
  ): () => void {
    this.clientInitCallbacks.push(callback);
    return () => {
      this.clientInitCallbacks = this.clientInitCallbacks.filter(
        (cb) => cb !== callback
      );
    };
  }

  /**
   * Register a callback fired whenever an agent is added/removed or session counts change.
   * Returns an unsubscribe function.
   */
  onDidChange(callback: () => void): () => void {
    this.changeCallbacks.push(callback);
    return () => {
      this.changeCallbacks = this.changeCallbacks.filter(
        (cb) => cb !== callback
      );
    };
  }

  private notifyChange(): void {
    for (const callback of this.changeCallbacks) {
      try {
        callback();
      } catch (error) {
        console.error("[AgentPool] Error in change callback:", error);
      }
    }
  }

  private getIsolatedMap(agentId: string): Map<string, AgentEntry> {
    let map = this.isolatedEntries.get(agentId);
    if (!map) {
      map = new Map();
      this.isolatedEntries.set(agentId, map);
    }
    return map;
  }

  private getSessionOwnerMap(agentId: string): Map<string, string> {
    let map = this.sessionToOwner.get(agentId);
    if (!map) {
      map = new Map();
      this.sessionToOwner.set(agentId, map);
    }
    return map;
  }

  private getIsolatedPendingMap(
    agentId: string
  ): Map<string, Promise<ACPClient>> {
    let map = this.isolatedPendingConnects.get(agentId);
    if (!map) {
      map = new Map();
      this.isolatedPendingConnects.set(agentId, map);
    }
    return map;
  }

  private getTombstoneSet(agentId: string): Set<string> {
    let set = this.tombstoneConnects.get(agentId);
    if (!set) {
      set = new Set();
      this.tombstoneConnects.set(agentId, set);
    }
    return set;
  }

  /**
   * Checks whether a session has been marked as loaded on this client instance.
   */
  isSessionLoadedOnClient(client: ACPClient, sessionId: string): boolean {
    return this.clientLoadedSessions.get(client)?.has(sessionId) ?? false;
  }

  /**
   * Marks a session as loaded on this client instance.
   */
  markSessionLoadedOnClient(client: ACPClient, sessionId: string): void {
    let set = this.clientLoadedSessions.get(client);
    if (!set) {
      set = new Set<string>();
      this.clientLoadedSessions.set(client, set);
    }
    set.add(sessionId);
  }

  /**
   * Snapshot of all agents in the pool aggregated by agentId.
   */
  getAgentSummaries(): AgentSummary[] {
    const byAgent = new Map<
      string,
      { name: string; connected: boolean; activeSessions: number }
    >();

    // Shared entries
    for (const [agentId, entry] of this.sharedEntries) {
      byAgent.set(agentId, {
        name: entry.config.name,
        connected: entry.client.isConnected(),
        activeSessions: entry.activeSessions.size,
      });
    }

    // Isolated entries (only if the isolated map has actual active entries)
    for (const [agentId, isolatedMap] of this.isolatedEntries) {
      if (isolatedMap.size === 0) continue;
      const existing = byAgent.get(agentId) ?? {
        name: agentId,
        connected: false,
        activeSessions: 0,
      };

      for (const entry of isolatedMap.values()) {
        existing.name = entry.config.name;
        if (entry.client.isConnected()) {
          existing.connected = true;
        }
        existing.activeSessions += entry.activeSessions.size;
      }

      byAgent.set(agentId, existing);
    }

    const summaries: AgentSummary[] = [];
    for (const [id, data] of byAgent) {
      summaries.push({
        id,
        name: data.name,
        connected: data.connected,
        activeSessions: data.activeSessions,
      });
    }
    return summaries;
  }

  /**
   * Retrieve or create and connect an ACPClient for the specified agent and session.
   *
   * Routing rules:
   * 1. sessionToOwner[agentId].get(sessionId) hit and entry not disposed -> return client (isFreshProcess: false)
   * 2. Miss and agent has existing sharedEntry containing sessionId -> return sharedEntry
   * 3. Miss and agent is isolated -> spawn new isolated entry with ownerKey = sessionId (isFreshProcess: true)
   * 4. Miss and agent is shared -> route to sharedEntries (isFreshProcess true if newly connected or reconnected, false if reused)
   */
  async getSessionClient(
    agentId: string,
    cwd: string,
    sessionId: string
  ): Promise<ClientConnectResult> {
    if (this.isDisposed) {
      throw new Error("AgentPool is disposed");
    }

    // Priority 1: Check existing isolated session entry (immutable mode per entry)
    const ownerMap = this.sessionToOwner.get(agentId);
    const ownerKey = ownerMap?.get(sessionId);
    if (ownerKey) {
      const entry = this.isolatedEntries.get(agentId)?.get(ownerKey);
      if (entry && !entry.isDisposed) {
        return this.getIsolatedSessionClient(
          agentId,
          cwd,
          sessionId,
          entry.config,
          entry
        );
      }
    }

    // Priority 2: Check existing shared entry
    const existingShared = this.sharedEntries.get(agentId);
    if (
      existingShared &&
      !existingShared.isDisposed &&
      existingShared.activeSessions.has(sessionId)
    ) {
      return this.getSharedSessionClient(
        agentId,
        cwd,
        sessionId,
        existingShared.config
      );
    }

    // Priority 3: No existing entry for this session -> read config for new session
    const config = this.resolveConfig(agentId);
    const mode = normalizeProcessMode(config.processMode);

    if (mode === "isolated") {
      return this.getIsolatedSessionClient(agentId, cwd, sessionId, config);
    }

    return this.getSharedSessionClient(agentId, cwd, sessionId, config);
  }

  private async getIsolatedSessionClient(
    agentId: string,
    cwd: string,
    sessionId: string,
    config: AgentConfig,
    existingEntry?: AgentEntry
  ): Promise<ClientConnectResult> {
    const sessionOwnerMap = this.getSessionOwnerMap(agentId);
    const isolatedMap = this.getIsolatedMap(agentId);
    const ownerKey = existingEntry?.ownerKey ?? sessionOwnerMap.get(sessionId);

    if (ownerKey) {
      const entry = existingEntry ?? isolatedMap.get(ownerKey);
      if (entry && !entry.isDisposed) {
        if (entry.drainingTimer) {
          clearImmediate(entry.drainingTimer);
          entry.drainingTimer = null;
        }
        if (entry.client.isConnected()) {
          return { client: entry.client, isFreshProcess: false };
        }
        // Client exists but disconnected -> try reconnect
        const reconnected = await this.tryReconnect(entry, cwd);
        if (reconnected) {
          return { client: reconnected, isFreshProcess: true };
        }
      } else if (entry?.isDisposed) {
        sessionOwnerMap.delete(sessionId);
        isolatedMap.delete(ownerKey);
      }
    }

    // If currently tombstoned, wait for prior promise to settle before starting clean
    const tombstones = this.getTombstoneSet(agentId);
    if (tombstones.has(sessionId)) {
      const pendingMap = this.getIsolatedPendingMap(agentId);
      const priorPromise = pendingMap.get(sessionId);
      if (priorPromise) {
        try {
          await priorPromise;
        } catch {}
      }
      tombstones.delete(sessionId);
    }

    const pendingMap = this.getIsolatedPendingMap(agentId);
    let connectPromise = pendingMap.get(sessionId);

    if (!connectPromise) {
      connectPromise = this.executeGetIsolatedClient(
        agentId,
        cwd,
        sessionId,
        config
      );
      pendingMap.set(sessionId, connectPromise);
    }

    try {
      const client = await connectPromise;
      return { client, isFreshProcess: true };
    } finally {
      pendingMap.delete(sessionId);
      tombstones.delete(sessionId);
    }
  }

  private async executeGetIsolatedClient(
    agentId: string,
    cwd: string,
    sessionId: string,
    config: AgentConfig
  ): Promise<ACPClient> {
    const client = this.clientFactory(config);
    const isolatedMap = this.getIsolatedMap(agentId);
    const sessionOwnerMap = this.getSessionOwnerMap(agentId);

    const newEntry: AgentEntry = {
      client,
      mode: "isolated",
      agentId,
      ownerKey: sessionId,
      activeSessions: new Set<string>([sessionId]),
      idleTimer: null,
      drainingTimer: null,
      isDisposed: false,
      config,
    };

    isolatedMap.set(sessionId, newEntry);
    sessionOwnerMap.set(sessionId, sessionId);

    for (const callback of this.clientInitCallbacks) {
      try {
        callback(client, agentId);
      } catch (error) {
        console.error(
          `[AgentPool] Error in client creation callback for "${agentId}" (isolated):`,
          error
        );
      }
    }

    try {
      await client.connect(cwd);
      if (
        newEntry.isTombstoned ||
        this.getTombstoneSet(agentId).has(sessionId)
      ) {
        this.debugLogger(
          `[AgentPool] Isolated client for session "${sessionId}" completed connect after being tombstoned; disposing immediately.`
        );
        client.dispose();
        newEntry.isDisposed = true;
        isolatedMap.delete(sessionId);
        sessionOwnerMap.delete(sessionId);
        throw new Error(
          `Session "${sessionId}" was released before connect completed`
        );
      }
      return client;
    } catch (err) {
      try {
        client.dispose();
      } catch {}
      newEntry.isDisposed = true;
      isolatedMap.delete(sessionId);
      sessionOwnerMap.delete(sessionId);
      throw err;
    } finally {
      this.notifyChange();
    }
  }

  private async getSharedSessionClient(
    agentId: string,
    cwd: string,
    _sessionId: string,
    config: AgentConfig
  ): Promise<ClientConnectResult> {
    const pending = this.sharedPendingConnects.get(agentId);
    if (pending) {
      const pendingEntry = this.sharedEntries.get(agentId);
      if (pendingEntry?.idleTimer) {
        clearTimeout(pendingEntry.idleTimer);
        pendingEntry.idleTimer = null;
      }
      const client = await pending;
      // Newly connected shared process is fresh for this caller
      return { client, isFreshProcess: true };
    }

    const entry = this.sharedEntries.get(agentId);
    if (entry && !entry.isDisposed) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (entry.client.isConnected()) {
        return { client: entry.client, isFreshProcess: false };
      }
      // Attempt reconnect
      const reconnected = await this.tryReconnect(entry, cwd);
      if (reconnected) {
        return { client: reconnected, isFreshProcess: true };
      }
    }

    const connectPromise = this.executeGetSharedClient(agentId, cwd, config);
    this.sharedPendingConnects.set(agentId, connectPromise);
    try {
      const client = await connectPromise;
      return { client, isFreshProcess: true };
    } finally {
      this.sharedPendingConnects.delete(agentId);
    }
  }

  private async executeGetSharedClient(
    agentId: string,
    cwd: string,
    config: AgentConfig
  ): Promise<ACPClient> {
    const client = this.clientFactory(config);
    const newEntry: AgentEntry = {
      client,
      mode: "shared",
      agentId,
      ownerKey: agentId,
      activeSessions: new Set<string>(),
      idleTimer: null,
      drainingTimer: null,
      isDisposed: false,
      config,
    };
    this.sharedEntries.set(agentId, newEntry);

    for (const callback of this.clientInitCallbacks) {
      try {
        callback(client, agentId);
      } catch (error) {
        console.error(
          `[AgentPool] Error in client creation callback for "${agentId}":`,
          error
        );
      }
    }

    try {
      await client.connect(cwd);
      return client;
    } catch (err) {
      try {
        client.dispose();
      } catch {}
      newEntry.isDisposed = true;
      this.sharedEntries.delete(agentId);
      throw err;
    } finally {
      this.notifyChange();
    }
  }

  private async tryReconnect(
    entry: AgentEntry,
    cwd: string
  ): Promise<ACPClient | null> {
    try {
      const latestConfig = this.resolveConfig(entry.agentId);
      if (latestConfig.command) {
        entry.config = latestConfig;
        entry.client.setAgent(latestConfig);
      }
      await entry.client.connect(cwd);
      this.notifyChange();
      return entry.client;
    } catch (err) {
      this.debugLogger(
        `[AgentPool] Reconnect failed for agent "${entry.agentId}": ${err}`
      );
      try {
        entry.client.dispose();
      } catch {}
      entry.isDisposed = true;
      if (entry.mode === "shared") {
        this.sharedEntries.delete(entry.agentId);
      } else {
        const isolatedMap = this.isolatedEntries.get(entry.agentId);
        isolatedMap?.delete(entry.ownerKey);
        if (isolatedMap && isolatedMap.size === 0) {
          this.isolatedEntries.delete(entry.agentId);
        }
        const ownerMap = this.sessionToOwner.get(entry.agentId);
        if (ownerMap) {
          for (const sid of entry.activeSessions) {
            ownerMap.delete(sid);
          }
          if (ownerMap.size === 0) {
            this.sessionToOwner.delete(entry.agentId);
          }
        }
      }
      this.notifyChange();
      return null;
    }
  }

  /**
   * Synchronous lookup for an existing client associated with a session.
   * Routing rules:
   * 1. sessionToOwner[agentId].get(sessionId) hit and entry not disposed -> return client
   * 2. Miss and agent has existing shared entry -> return shared client
   * 3. Miss and agent is isolated -> return undefined and log debug warning
   */
  getSessionClientSync(
    agentId: string,
    sessionId: string
  ): ACPClient | undefined {
    const ownerMap = this.sessionToOwner.get(agentId);
    const ownerKey = ownerMap?.get(sessionId);

    if (ownerKey) {
      const entry = this.isolatedEntries.get(agentId)?.get(ownerKey);
      if (entry) {
        if (!entry.isDisposed) {
          return entry.client;
        }
        // Stale entry defense
        ownerMap?.delete(sessionId);
        this.isolatedEntries.get(agentId)?.delete(ownerKey);
      }
    }

    // Check shared entry first (guarantees entry-based mode preservation)
    const sharedEntry = this.sharedEntries.get(agentId);
    if (sharedEntry && !sharedEntry.isDisposed) {
      return sharedEntry.client;
    }

    const config = this.resolveConfig(agentId);
    const mode = normalizeProcessMode(config?.processMode);

    if (mode === "shared") {
      return undefined;
    }

    this.debugLogger(
      `[AgentPool] getSessionClientSync: no active isolated client for agent "${agentId}", session "${sessionId}"`
    );
    return undefined;
  }

  /**
   * Synchronous creation or retrieval of a shared client (unconnected).
   * For tests and seed initializations (e.g. ChatViewProvider.createForTest).
   * Throws if the agent is configured as isolated.
   */
  getOrCreateSharedClient(agentId: string): ACPClient {
    const config = this.resolveConfig(agentId);
    if (normalizeProcessMode(config.processMode) === "isolated") {
      throw new Error(
        `Agent "${agentId}" is configured with processMode: "isolated"; getOrCreateSharedClient is unsupported`
      );
    }

    let entry = this.sharedEntries.get(agentId);
    if (!entry || entry.isDisposed) {
      const client = this.clientFactory(config);
      entry = {
        client,
        mode: "shared",
        agentId,
        ownerKey: agentId,
        activeSessions: new Set<string>(),
        idleTimer: null,
        drainingTimer: null,
        isDisposed: false,
        config,
      };
      this.sharedEntries.set(agentId, entry);
      for (const callback of this.clientInitCallbacks) {
        try {
          callback(client, agentId);
        } catch (err) {
          this.debugLogger(`[AgentPool] Error initializing client: ${err}`);
        }
      }
      this.notifyChange();
    }
    return entry.client;
  }

  /**
   * Alias for getOrCreateSharedClient to preserve backward compatibility for existing callers.
   * @deprecated Use getOrCreateSharedClient instead.
   */
  getDefaultClient(agentId?: string): ACPClient {
    const id = agentId || getFirstAvailableAgent()?.id;
    if (!id) {
      throw new Error(
        "No available ACP agent. Please install an agent or configure a custom agent."
      );
    }
    return this.getOrCreateSharedClient(id);
  }

  /**
   * Return the total physical agent process count currently managed by the pool.
   */
  getActiveAgentCount(): number {
    let count = this.sharedEntries.size;
    for (const isolatedMap of this.isolatedEntries.values()) {
      count += isolatedMap.size;
    }
    return count;
  }

  /**
   * Atomically rebind a session mapping from tempSessionId to realSessionId.
   */
  rebindSession(
    agentId: string,
    fromSessionId: string,
    toSessionId: string
  ): void {
    const ownerMap = this.sessionToOwner.get(agentId);
    const ownerKey = ownerMap?.get(fromSessionId);

    if (ownerKey && ownerMap) {
      const isolatedMap = this.isolatedEntries.get(agentId);
      const entry = isolatedMap?.get(ownerKey);
      if (entry) {
        entry.activeSessions.delete(fromSessionId);
        entry.activeSessions.add(toSessionId);

        if (entry.ownerKey === fromSessionId) {
          entry.ownerKey = toSessionId;
          isolatedMap?.delete(fromSessionId);
          isolatedMap?.set(toSessionId, entry);
          ownerMap.delete(fromSessionId);
          ownerMap.set(toSessionId, toSessionId);
        } else {
          ownerMap.delete(fromSessionId);
          ownerMap.set(toSessionId, ownerKey);
        }
      } else {
        ownerMap.delete(fromSessionId);
      }
    }
  }

  /**
   * Register an active session for an agent.
   * If parentSessionId is provided and corresponds to an isolated session tree,
   * attach this session to the same isolated instance.
   */
  registerSession(
    agentId: string,
    sessionId: string,
    parentSessionId?: string
  ): void {
    const ownerMap = this.getSessionOwnerMap(agentId);
    const isolatedMap = this.getIsolatedMap(agentId);

    const targetOwnerKey =
      ownerMap.get(parentSessionId ?? sessionId) ?? sessionId;

    const entry = isolatedMap.get(targetOwnerKey);
    if (entry) {
      entry.activeSessions.add(sessionId);
      ownerMap.set(sessionId, entry.ownerKey);

      if (entry.drainingTimer) {
        clearImmediate(entry.drainingTimer);
        entry.drainingTimer = null;
        this.debugLogger(
          `[AgentPool] Cancelled draining for agent "${agentId}" entry "${entry.ownerKey}" on registerSession`
        );
      }
      this.notifyChange();
      return;
    }

    // Shared registration
    const sharedEntry = this.sharedEntries.get(agentId);
    if (sharedEntry) {
      sharedEntry.activeSessions.add(sessionId);
      if (sharedEntry.idleTimer) {
        clearTimeout(sharedEntry.idleTimer);
        sharedEntry.idleTimer = null;
        this.debugLogger(
          `[AgentPool] Active session added to shared "${agentId}", cancelled idle timer`
        );
      }
      this.notifyChange();
    }
  }

  /**
   * Unregister a session for an agent.
   * Immediately removes session from reverse index.
   * For isolated mode, schedules delayed disposal via setImmediate when active sessions reach 0.
   * For shared mode, sets idleTimer when active sessions reach 0.
   */
  unregisterSession(agentId: string, sessionId: string): void {
    const ownerMap = this.sessionToOwner.get(agentId);
    const ownerKey = ownerMap?.get(sessionId);

    if (ownerKey) {
      ownerMap?.delete(sessionId);
      const isolatedMap = this.isolatedEntries.get(agentId);
      const entry = isolatedMap?.get(ownerKey);

      if (entry) {
        entry.activeSessions.delete(sessionId);
        this.debugLogger(
          `[AgentPool] Session "${sessionId}" unregistered from isolated agent "${agentId}". Remaining sessions: ${entry.activeSessions.size}`
        );
        this.notifyChange();

        if (entry.activeSessions.size === 0) {
          if (entry.drainingTimer) {
            clearImmediate(entry.drainingTimer);
          }
          entry.drainingTimer = setImmediate(() => {
            this.finalizeDisposal(entry);
          });
        }
      }
      return;
    }

    // Shared mode
    const sharedEntry = this.sharedEntries.get(agentId);
    if (sharedEntry) {
      sharedEntry.activeSessions.delete(sessionId);
      this.debugLogger(
        `[AgentPool] Session "${sessionId}" unregistered from shared agent "${agentId}". Remaining sessions: ${sharedEntry.activeSessions.size}`
      );
      this.notifyChange();

      if (sharedEntry.activeSessions.size === 0) {
        if (sharedEntry.idleTimer) {
          clearTimeout(sharedEntry.idleTimer);
        }
        this.debugLogger(
          `[AgentPool] Shared agent "${agentId}" has 0 active sessions. Scheduling idle teardown in ${this.idleTimeoutMs}ms`
        );
        const timer = setTimeout(() => {
          if (sharedEntry.idleTimer !== timer) return;
          sharedEntry.idleTimer = null;
          if (sharedEntry.activeSessions.size > 0) return;
          if (this.sharedEntries.get(agentId) !== sharedEntry) return;
          this.disposeSharedEntry(agentId, sharedEntry);
        }, this.idleTimeoutMs);
        sharedEntry.idleTimer = timer;
      }
    }
  }

  private disposeSharedEntry(agentId: string, sharedEntry: AgentEntry): void {
    if (sharedEntry.idleTimer) {
      clearTimeout(sharedEntry.idleTimer);
      sharedEntry.idleTimer = null;
    }
    sharedEntry.isDisposed = true;
    sharedEntry.client.dispose();
    if (this.sharedEntries.get(agentId) === sharedEntry) {
      this.sharedEntries.delete(agentId);
    }
    this.debugLogger(
      `[AgentPool] Disposed idle shared agent "${agentId}" entry to reclaim memory.`
    );
    this.notifyChange();
    this.onAgentProcessDisposed?.(agentId);
  }

  /**
   * Releases a session early (e.g. initialization error or early tab close).
   * In isolated mode, immediately disposes if active sessions are zero.
   * In shared mode, unregisters and schedules idle timeout if active sessions are zero.
   */
  releaseSession(agentId: string, sessionId: string): void {
    const ownerMap = this.sessionToOwner.get(agentId);
    const ownerKey = ownerMap?.get(sessionId);

    // Check if there is an in-flight isolated connection for this session
    const isolatedMap = this.isolatedEntries.get(agentId);
    const pendingIsolated = this.isolatedPendingConnects
      .get(agentId)
      ?.has(sessionId);
    if (pendingIsolated) {
      this.getTombstoneSet(agentId).add(sessionId);
      const pendingEntry = isolatedMap?.get(sessionId);
      if (pendingEntry) {
        pendingEntry.isTombstoned = true;
      }
      this.debugLogger(
        `[AgentPool] Marked in-flight isolated connect as tombstone for "${agentId}": "${sessionId}"`
      );
    }

    if (ownerKey) {
      ownerMap?.delete(sessionId);
      const entry = isolatedMap?.get(ownerKey);
      if (entry) {
        entry.activeSessions.delete(sessionId);
        // If not pending in-flight, finalize immediately when empty
        if (entry.activeSessions.size === 0 && !pendingIsolated) {
          this.finalizeDisposal(entry);
        }
      }
      return;
    }

    const sharedEntry = this.sharedEntries.get(agentId);
    if (sharedEntry) {
      sharedEntry.activeSessions.delete(sessionId);
      if (sharedEntry.activeSessions.size === 0) {
        if (sharedEntry.idleTimer) {
          clearTimeout(sharedEntry.idleTimer);
        }
        this.debugLogger(
          `[AgentPool] Shared agent "${agentId}" session released, 0 active sessions remaining. Scheduling idle teardown in ${this.idleTimeoutMs}ms`
        );
        const timer = setTimeout(() => {
          if (sharedEntry.idleTimer !== timer) return;
          sharedEntry.idleTimer = null;
          if (sharedEntry.activeSessions.size > 0) return;
          if (this.sharedEntries.get(agentId) !== sharedEntry) return;
          this.disposeSharedEntry(agentId, sharedEntry);
        }, this.idleTimeoutMs);
        sharedEntry.idleTimer = timer;
      }
    }
  }

  private finalizeDisposal(entry: AgentEntry): void {
    if (entry.isDisposed) return;
    entry.isDisposed = true;

    if (entry.drainingTimer) {
      clearImmediate(entry.drainingTimer);
      entry.drainingTimer = null;
    }

    const agentOwners = this.sessionToOwner.get(entry.agentId);
    if (agentOwners) {
      for (const sid of entry.activeSessions) {
        agentOwners.delete(sid);
      }
      agentOwners.delete(entry.ownerKey);
      if (agentOwners.size === 0) {
        this.sessionToOwner.delete(entry.agentId);
      }
    }
    entry.activeSessions.clear();

    const isolatedMap = this.isolatedEntries.get(entry.agentId);
    isolatedMap?.delete(entry.ownerKey);
    if (isolatedMap && isolatedMap.size === 0) {
      this.isolatedEntries.delete(entry.agentId);
    }

    entry.client.dispose();
    this.notifyChange();
    this.onAgentProcessDisposed?.(entry.agentId);
  }

  /**
   * Flushes all pending release/draining timers synchronously (for testing).
   */
  flushPendingReleases(): void {
    for (const isolatedMap of this.isolatedEntries.values()) {
      for (const entry of Array.from(isolatedMap.values())) {
        if (entry.drainingTimer) {
          clearImmediate(entry.drainingTimer);
          entry.drainingTimer = null;
          this.finalizeDisposal(entry);
        }
      }
    }
  }

  /**
   * Find all active sessions currently hosted on the given ACPClient instance.
   */
  getSessionsForClient(client: ACPClient): string[] {
    for (const entry of this.sharedEntries.values()) {
      if (entry.client === client) {
        return Array.from(entry.activeSessions);
      }
    }
    for (const isolatedMap of this.isolatedEntries.values()) {
      for (const entry of isolatedMap.values()) {
        if (entry.client === client) {
          return Array.from(entry.activeSessions);
        }
      }
    }
    return [];
  }

  /**
   * Cancel in-progress generation for a session.
   * Routes via sessionToOwner to exact client; falls back to shared entry.
   */
  async cancelSession(agentId: string, sessionId: string): Promise<void> {
    const client = this.getSessionClientSync(agentId, sessionId);
    if (client && client.isConnected()) {
      try {
        await client.cancel(sessionId);
      } catch (err) {
        console.warn(
          `[AgentPool] Failed to cancel session "${sessionId}" on agent "${agentId}":`,
          err
        );
      }
    }
  }

  /**
   * Close a session on the agent if supported.
   * Routes via sessionToOwner to exact client; falls back to shared entry.
   */
  async closeSession(agentId: string, sessionId: string): Promise<void> {
    const client = this.getSessionClientSync(agentId, sessionId);
    if (client && client.isConnected()) {
      const caps = client.getAgentCapabilities();
      if (caps?.sessionCapabilities?.close) {
        try {
          await client.closeSession({ sessionId });
        } catch (err) {
          console.warn(
            `[AgentPool] Failed to close session "${sessionId}" on agent "${agentId}":`,
            err
          );
        }
      }
    }
  }

  /**
   * Return all currently connected ACPClient instances (e.g. for DocumentSync and MCP broadcasting).
   */
  getActiveClients(): ACPClient[] {
    const result: ACPClient[] = [];
    for (const entry of this.sharedEntries.values()) {
      if (entry.client.isConnected()) {
        result.push(entry.client);
      }
    }
    for (const isolatedMap of this.isolatedEntries.values()) {
      for (const entry of isolatedMap.values()) {
        if (entry.client.isConnected()) {
          result.push(entry.client);
        }
      }
    }
    return result;
  }

  /**
   * Get the list of all unique connected agent IDs.
   */
  getConnectedAgentIds(): string[] {
    const ids = new Set<string>();
    for (const [id, entry] of this.sharedEntries) {
      if (entry.client.isConnected()) {
        ids.add(id);
      }
    }
    for (const [id, isolatedMap] of this.isolatedEntries) {
      for (const entry of isolatedMap.values()) {
        if (entry.client.isConnected()) {
          ids.add(id);
          break;
        }
      }
    }
    return Array.from(ids);
  }

  /**
   * Return installed version strings currently in use by any active (non-disposed)
   * shared or isolated process entry for `agentId`.
   */
  getActiveVersions(agentId: string, versionsDir?: string): Set<string> {
    const versions = new Set<string>();
    const resolvedRoot = versionsDir ? path.resolve(versionsDir) : undefined;
    const collect = (entry: AgentEntry | undefined): void => {
      if (!entry || entry.isDisposed) {
        return;
      }
      if (entry.config.source === "registry" && entry.config.version) {
        versions.add(entry.config.version);
        return;
      }
      if (resolvedRoot) {
        const candidates = [entry.config.command, entry.config.args?.[0]];
        for (const candidate of candidates) {
          if (!candidate) {
            continue;
          }
          const rel = path.relative(resolvedRoot, path.resolve(candidate));
          if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
            const firstSeg = rel.split(/[\\/]/)[0];
            if (firstSeg) {
              versions.add(firstSeg);
              return;
            }
          }
        }
      }
    };

    collect(this.sharedEntries.get(agentId));
    const isolatedMap = this.isolatedEntries.get(agentId);
    if (isolatedMap) {
      for (const entry of isolatedMap.values()) {
        collect(entry);
      }
    }
    return versions;
  }

  /**
   * Dispose a shared agent process only if it currently has no active sessions
   * and no pending initial connection (so updates apply on next launch without
   * interrupting active sessions). Does not disturb active isolated sessions.
   */
  disposeIdleAgent(agentId: string): boolean {
    const sharedEntry = this.sharedEntries.get(agentId);
    if (
      !sharedEntry ||
      sharedEntry.activeSessions.size > 0 ||
      this.sharedPendingConnects.has(agentId)
    ) {
      return false;
    }
    this.disposeSharedEntry(agentId, sharedEntry);
    return true;
  }

  /**
   * Explicitly disposes all instances (both shared and isolated) for a single agentId.
   * Exposed as a public management method for callers needing to force teardown of an agent.
   */
  disposeAgent(agentId: string): void {
    const sharedEntry = this.sharedEntries.get(agentId);
    if (sharedEntry) {
      if (sharedEntry.idleTimer) {
        clearTimeout(sharedEntry.idleTimer);
        sharedEntry.idleTimer = null;
      }
      sharedEntry.isDisposed = true;
      sharedEntry.client.dispose();
      this.sharedEntries.delete(agentId);
    }

    const isolatedMap = this.isolatedEntries.get(agentId);
    if (isolatedMap) {
      for (const entry of Array.from(isolatedMap.values())) {
        this.finalizeDisposal(entry);
      }
      this.isolatedEntries.delete(agentId);
    }

    this.sessionToOwner.delete(agentId);
    this.isolatedPendingConnects.delete(agentId);
    this.tombstoneConnects.delete(agentId);
    this.notifyChange();
  }

  /**
   * Dispose all agents, clear all timers and maps.
   */
  dispose(): void {
    this.isDisposed = true;

    for (const entry of this.sharedEntries.values()) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
      }
      entry.isDisposed = true;
      entry.client.dispose();
    }
    this.sharedEntries.clear();

    for (const isolatedMap of this.isolatedEntries.values()) {
      for (const entry of isolatedMap.values()) {
        this.finalizeDisposal(entry);
      }
    }
    this.isolatedEntries.clear();

    this.sessionToOwner.clear();
    this.sharedPendingConnects.clear();
    this.isolatedPendingConnects.clear();
    this.tombstoneConnects.clear();
    this.clientInitCallbacks = [];
    this.changeCallbacks = [];
  }
}
