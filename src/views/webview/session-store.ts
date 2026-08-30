import {
  type AvailableCommand,
  type ContextUsageUpdate,
  type DiffChange,
  type ExtensionMessage,
  type GenericConfigOption,
  type PlanEntry,
  type SessionModeState,
  type SessionModelState,
  type SessionTab,
} from "./types";
import { sessionIdOf, sessionTabFieldsOf } from "./message-utils";
import type { MessageHandler, MessageRouter } from "./message-router";
import type { MessageListSessionState } from "./component/message-list";

export interface SessionData {
  sessionId: string;
  agentId: string;
  agentName: string;
  title: string;
  isGenerating: boolean;
  isLoading?: boolean;
  loadingTitle?: string;
  error?: string;
  hasUnread: boolean;
  newSession?: boolean;
  modes: SessionModeState | null;
  models: SessionModelState | null;
  genericConfigOptions: GenericConfigOption[];
  commands: AvailableCommand[];
  starredModels: string[];
  contextUsage: ContextUsageUpdate | null;
  plan: { entries: PlanEntry[]; planId?: string | null } | null;
  diffChanges: DiffChange[];
  messageListState?: MessageListSessionState;
  inputState?: { html: string };
}

export type SessionField = keyof SessionData;

/**
 * Strictly-internal watcher storage shape. `(value: never) => void` is a
 * supertype of every single-argument callback (never is assignable to
 * anything), so field-typed callbacks can be stored without casts and cast
 * back at fire time.
 */
type FieldWatcherSink = (sessionId: string, value: never) => void;

export type SessionWatcher = (
  sessionId: string,
  session: Readonly<SessionData>
) => void;

export type SessionRemovalWatcher = (sessionId: string) => void;

export type ActiveSessionWatcher = (
  activeSessionId: string | null,
  prevSessionId: string | null
) => void;

/**
 * Message types this store ingests. These are registered on the router in
 * the constructor; the controller must construct the store before any
 * component so that, for every shared type, the store handler runs first and
 * commits state before components render.
 */
const INGESTED_MESSAGE_TYPES = [
  "allSessions",
  "sessionCreated",
  "sessionUpdated",
  "sessionIdChanged",
  "sessionLoaded",
  "sessionLoadFailed",
  "sessionMetadata",
  "availableCommands",
  "modeUpdate",
  "contextUsage",
  "plan",
  "planComplete",
  "diffSummary",
  "streamStart",
  "streamEnd",
  "userMessage",
  "thoughtChunk",
  "streamChunk",
  "toolCallStart",
  "sessionCopy",
  "sessionClear",
] as const;

/**
 * Central state store managing all active and background session records in
 * the webview. It is the single source of truth for session-level data: it
 * ingests the host's data messages itself (via the MessageRouter) and
 * notifies subscribed components after each committed change.
 */
export class SessionStore implements MessageHandler {
  private readonly sessions = new Map<string, SessionData>();
  private activeSessionId: string | null = null;
  private readonly fieldWatchers = new Map<
    SessionField,
    Set<FieldWatcherSink>
  >();
  private readonly sessionWatchers = new Set<SessionWatcher>();
  private readonly removalWatchers = new Set<SessionRemovalWatcher>();
  private readonly activeWatchers = new Set<ActiveSessionWatcher>();

  /**
   * @param messageRouter when provided, the store self-registers for every
   * per-session data message it ingests. Pass `undefined` only in tests that
   * drive the store directly.
   */
  constructor(messageRouter?: MessageRouter) {
    messageRouter?.registerMany([...INGESTED_MESSAGE_TYPES], this);
  }

  // -------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------

  /**
   * Watch one {@link SessionData} field across all sessions. The callback
   * fires only when a committed change gives the field a new value.
   */
  public watch<K extends SessionField>(
    field: K,
    cb: (sessionId: string, value: SessionData[K]) => void
  ): () => void {
    let watchers = this.fieldWatchers.get(field);
    if (!watchers) {
      watchers = new Set();
      this.fieldWatchers.set(field, watchers);
    }
    watchers.add(cb);
    return () => {
      const set = this.fieldWatchers.get(field);
      if (!set) return;
      set.delete(cb as FieldWatcherSink);
      if (set.size === 0) this.fieldWatchers.delete(field);
    };
  }

  /** Watch any committed change to any session record (including creation). */
  public watchSession(cb: SessionWatcher): () => void {
    this.sessionWatchers.add(cb);
    return () => {
      this.sessionWatchers.delete(cb);
    };
  }

  /** Watch session record removal (tab closed, or id migrated away). */
  public watchSessionRemoved(cb: SessionRemovalWatcher): () => void {
    this.removalWatchers.add(cb);
    return () => {
      this.removalWatchers.delete(cb);
    };
  }

  /** Watch active-session switches. Fires with the new and previous ids. */
  public watchActive(cb: ActiveSessionWatcher): () => void {
    this.activeWatchers.add(cb);
    return () => {
      this.activeWatchers.delete(cb);
    };
  }

  private fireField(
    sessionId: string,
    field: SessionField,
    value: SessionData[SessionField]
  ): void {
    const watchers = this.fieldWatchers.get(field);
    if (!watchers) return;
    for (const watcher of watchers) {
      try {
        (
          watcher as (
            sessionId: string,
            value: SessionData[SessionField]
          ) => void
        )(sessionId, value);
      } catch (err) {
        console.error("[SessionStore] Error in field watcher:", err);
      }
    }
  }

  private fireSession(sessionId: string, session: SessionData): void {
    for (const watcher of this.sessionWatchers) {
      try {
        watcher(sessionId, session);
      } catch (err) {
        console.error("[SessionStore] Error in session watcher:", err);
      }
    }
  }

  private fireRemoved(sessionId: string): void {
    for (const watcher of this.removalWatchers) {
      try {
        watcher(sessionId);
      } catch (err) {
        console.error("[SessionStore] Error in removal watcher:", err);
      }
    }
  }

  private fireActive(
    activeSessionId: string | null,
    prevSessionId: string | null
  ): void {
    for (const watcher of this.activeWatchers) {
      try {
        watcher(activeSessionId, prevSessionId);
      } catch (err) {
        console.error("[SessionStore] Error in active-session watcher:", err);
      }
    }
  }

  // -------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------

  public getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  public getActiveSession(): SessionData | undefined {
    return this.activeSessionId
      ? this.sessions.get(this.activeSessionId)
      : undefined;
  }

  public get(sessionId: string): SessionData | undefined {
    return this.sessions.get(sessionId);
  }

  public has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  public getAll(): SessionData[] {
    return Array.from(this.sessions.values());
  }

  // -------------------------------------------------------------------
  // Mutations — every write goes through update() so watchers stay in sync
  // -------------------------------------------------------------------

  public setActiveSessionId(sessionId: string | null): void {
    if (this.activeSessionId === sessionId) return;
    const prev = this.activeSessionId;
    this.activeSessionId = sessionId;
    this.fireActive(sessionId, prev);
  }

  /**
   * Commit a partial change to one session. Fields whose value is identical
   * (or `undefined`) are skipped and produce no notifications, so callers can
   * pass generous partials without spurious renders.
   */
  public update(sessionId: string, changes: Partial<SessionData>): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    let changed = false;
    for (const key of Object.keys(changes) as SessionField[]) {
      const value = changes[key];
      if (value === undefined || session[key] === value) continue;
      // Union-keyed writes type-check against the intersection of all field
      // types, so go through an erased record view.
      (session as unknown as Record<string, unknown>)[key] = value;
      this.fireField(sessionId, key, value);
      changed = true;
    }
    if (changed) this.fireSession(sessionId, session);
  }

  /**
   * Persist the outgoing tab's input draft. Not broadcast: nothing renders
   * from `inputState`, it is read back on session switch.
   */
  public saveInputState(sessionId: string, inputState: { html: string }): void {
    const session = this.sessions.get(sessionId);
    if (session) session.inputState = inputState;
  }

  public getOrCreate(session: SessionTab): SessionData {
    const existing = this.sessions.get(session.sessionId);
    if (!existing) {
      const data: SessionData = {
        sessionId: session.sessionId,
        agentId: session.agentId,
        agentName: session.agentName,
        title: session.title,
        isGenerating: session.isGenerating ?? false,
        isLoading: session.isLoading ?? false,
        loadingTitle: session.loadingTitle,
        error: session.error,
        hasUnread: false,
        newSession: session.newSession,
        modes: null,
        models: null,
        genericConfigOptions: [],
        commands: [],
        starredModels: [],
        contextUsage: null,
        plan: null,
        diffChanges: [],
      };
      this.sessions.set(session.sessionId, data);
      this.fireSession(session.sessionId, data);
      return data;
    }

    // update() skips undefined and unchanged values, so a generous partial
    // is enough; only the truthy guard on `title` carries semantics.
    this.update(session.sessionId, {
      agentId: session.agentId,
      agentName: session.agentName,
      ...(session.title ? { title: session.title } : {}),
      isGenerating: session.isGenerating,
      isLoading: session.isLoading,
      loadingTitle: session.loadingTitle,
      error: session.error,
      newSession: session.newSession,
    });
    return existing;
  }

  public remove(sessionId: string): boolean {
    const deleted = this.sessions.delete(sessionId);
    if (deleted) this.fireRemoved(sessionId);
    return deleted;
  }

  public clear(): void {
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.sessions.delete(sessionId);
      this.fireRemoved(sessionId);
    }
  }

  // -------------------------------------------------------------------
  // MessageHandler — ingest host data messages and notify watchers
  // -------------------------------------------------------------------

  /**
   * Ingests one extension message into the store. Registered on the
   * MessageRouter ahead of all component handlers, so components always read
   * committed state. All notifications are synchronous.
   */
  public handleMessage(msg: ExtensionMessage): void {
    // Session migration: re-key the record, patch its tab fields, announce
    // the old id as removed and (when it was active) the switch itself.
    if (
      msg.type === "sessionIdChanged" &&
      msg.oldSessionId &&
      msg.newSessionId
    ) {
      const existing = this.sessions.get(msg.oldSessionId);
      if (existing) {
        this.sessions.delete(msg.oldSessionId);
        existing.sessionId = msg.newSessionId;
        this.sessions.set(msg.newSessionId, existing);
        this.update(msg.newSessionId, {
          ...(msg.session?.agentId ? { agentId: msg.session.agentId } : {}),
          ...(msg.session?.agentName
            ? { agentName: msg.session.agentName }
            : {}),
          ...(msg.session?.title ? { title: msg.session.title } : {}),
          isLoading: msg.session ? (msg.session.isLoading ?? false) : false,
          newSession: msg.session?.newSession,
        });
      } else if (msg.session) {
        this.getOrCreate(msg.session);
      }
      const prev = this.activeSessionId;
      if (prev === msg.oldSessionId) {
        this.activeSessionId = msg.newSessionId;
        this.fireActive(msg.newSessionId, prev);
      }
      this.fireRemoved(msg.oldSessionId);
      return;
    }

    // Frontend copy for fork: deep-copy the source session's metadata into
    // the target instead of replaying history via session/load. The host
    // follows up with fresh sessionMetadata/contextUsage messages that
    // override modes/models/contextUsage with backend truth.
    if (
      msg.type === "sessionCopy" &&
      msg.sourceSessionId &&
      msg.targetSessionId
    ) {
      const src = this.sessions.get(msg.sourceSessionId);
      const targetTab: SessionTab = {
        sessionId: msg.targetSessionId,
        agentId: msg.agentId,
        agentName: msg.agentName,
        title: src ? `${src.title} (fork)` : "New Chat",
        isGenerating: false,
      };
      this.getOrCreate(targetTab);
      if (src) {
        // Deliberately NOT copied: inputState (per-session draft),
        // isGenerating, error, isLoading.
        this.update(msg.targetSessionId, {
          modes: src.modes ? structuredClone(src.modes) : null,
          models: src.models ? structuredClone(src.models) : null,
          genericConfigOptions: structuredClone(src.genericConfigOptions),
          commands: structuredClone(src.commands),
          starredModels: structuredClone(src.starredModels),
          contextUsage: src.contextUsage
            ? structuredClone(src.contextUsage)
            : null,
          plan: src.plan ? structuredClone(src.plan) : null,
          diffChanges: structuredClone(src.diffChanges),
        });
      }
      return;
    }

    // Unified clear for fork: wipe transcript + auxiliary state.
    // The host sends `isLoading:true` / `loadingTitle:"Forking session..."`
    // when the fork tab must keep its placeholder until the optional
    // `loadSession` replay finishes. A partial fork replay may have already
    // cleared `isLoading` via an earlier chunk, so we restore it here.
    if (msg.type === "sessionClear" && msg.sessionId) {
      const changes: Partial<SessionData> = {
        isGenerating: false,
        plan: null,
        diffChanges: [],
        contextUsage: null,
        starredModels: [],
      };
      if (msg.isLoading !== undefined) {
        changes.isLoading = msg.isLoading;
        if (msg.loadingTitle !== undefined) {
          changes.loadingTitle = msg.loadingTitle;
        }
      }
      this.update(msg.sessionId, changes);
      return;
    }

    // List and creation messages carry their ids inside a payload object.
    if (msg.type === "allSessions") {
      for (const tab of msg.sessions || []) {
        this.getOrCreate(tab);
      }
      return;
    }
    if (msg.type === "sessionCreated") {
      if (msg.session) this.getOrCreate(msg.session);
      return;
    }

    const targetSessionId = sessionIdOf(msg) || this.activeSessionId || null;
    if (!targetSessionId) return;

    let session = this.sessions.get(targetSessionId);
    if (
      !session &&
      (msg.type === "streamStart" || msg.type === "sessionMetadata")
    ) {
      const defaultAgentId = this.activeSessionId
        ? this.sessions.get(this.activeSessionId)?.agentId || "unknown"
        : "unknown";
      const tab = sessionTabFieldsOf(msg);
      session = this.getOrCreate({
        sessionId: targetSessionId,
        agentId: tab.agentId || defaultAgentId,
        agentName: tab.agentName || tab.agentId || "Agent",
        title: tab.title || "New Chat",
        isGenerating: msg.type === "streamStart",
        isLoading: tab.isLoading,
        loadingTitle: tab.loadingTitle,
      });
    }
    if (!session) return;

    switch (msg.type) {
      case "sessionLoaded":
        this.update(targetSessionId, { isLoading: false });
        break;

      case "sessionLoadFailed":
        this.update(targetSessionId, {
          isLoading: false,
          ...(msg.error ? { error: msg.error } : {}),
        });
        break;

      case "sessionMetadata": {
        // `commands: null` means "unknown to the host" (no cached metadata),
        // not "empty" — the live `availableCommands` messages own clearing, so
        // don't clobber a command list the host never supplied.
        this.update(targetSessionId, {
          modes: msg.modes ?? null,
          models: msg.models ?? null,
          genericConfigOptions: msg.genericConfigOptions ?? [],
          ...(msg.commands ? { commands: msg.commands } : {}),
          ...(msg.starredModels ? { starredModels: msg.starredModels } : {}),
        });
        break;
      }

      case "availableCommands":
        this.update(targetSessionId, { commands: msg.commands ?? [] });
        break;

      case "modeUpdate": {
        if (
          msg.modeId &&
          session.modes &&
          session.modes.currentModeId !== msg.modeId
        ) {
          this.update(targetSessionId, {
            modes: { ...session.modes, currentModeId: msg.modeId },
          });
        }
        break;
      }

      case "contextUsage":
        this.update(targetSessionId, {
          contextUsage: { used: msg.used, size: msg.size, cost: msg.cost },
        });
        break;

      case "plan":
        if (msg.plan) this.update(targetSessionId, { plan: msg.plan });
        break;

      case "planComplete":
        this.update(targetSessionId, { plan: null });
        break;

      case "diffSummary":
        if (msg.changes) {
          this.update(targetSessionId, { diffChanges: msg.changes });
        }
        break;

      case "userMessage":
      case "thoughtChunk":
      case "streamChunk":
      case "toolCallStart":
        if (session.isLoading) {
          this.update(targetSessionId, { isLoading: false });
        }
        break;

      case "streamStart":
        this.update(targetSessionId, { isGenerating: true, isLoading: false });
        break;

      case "streamEnd":
        this.update(targetSessionId, { isGenerating: false, isLoading: false });
        break;

      case "sessionUpdated": {
        this.update(targetSessionId, {
          ...(msg.title ? { title: msg.title } : {}),
          ...(msg.agentName ? { agentName: msg.agentName } : {}),
          ...(msg.newSession !== undefined
            ? { newSession: msg.newSession }
            : {}),
          ...(msg.isLoading !== undefined ? { isLoading: msg.isLoading } : {}),
        });
        break;
      }
    }
  }
}
