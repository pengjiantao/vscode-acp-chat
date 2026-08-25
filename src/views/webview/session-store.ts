import type {
  AvailableCommand,
  ContextUsageUpdate,
  ExtensionMessage,
  GenericConfigOption,
  PlanEntry,
  SessionModeState,
  SessionModelState,
  SessionTab,
} from "./types";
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
  contextUsage: ContextUsageUpdate | null;
  plan: { entries: PlanEntry[] } | null;
  diffChanges: Array<{
    path: string;
    relativePath: string;
    oldText: string | null;
    newText: string;
    status: string;
  }>;
  messageListState?: MessageListSessionState;
  inputState?: { html: string };
  metadataMsg?: ExtensionMessage;
  contextUsageMsg?: ExtensionMessage;
  planMsg?: ExtensionMessage;
}

export type SessionChangeCallback = (
  sessionId: string,
  session: SessionData,
  changedKeys: string[]
) => void;

/**
 * Central state store managing all active and background session records in the webview.
 * Unconditionally processes all incoming backend data messages and provides query and event hooks.
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionData>();
  private activeSessionId: string | null = null;
  private readonly listeners: Set<SessionChangeCallback> = new Set();

  constructor() {}

  public getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  public setActiveSessionId(sessionId: string | null): void {
    this.activeSessionId = sessionId;
  }

  public getActiveSession(): SessionData | undefined {
    return this.activeSessionId
      ? this.sessions.get(this.activeSessionId)
      : undefined;
  }

  public subscribe(callback: SessionChangeCallback): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  private notify(
    sessionId: string,
    session: SessionData,
    changedKeys: string[]
  ): void {
    for (const listener of this.listeners) {
      try {
        listener(sessionId, session, changedKeys);
      } catch (err) {
        console.error("[SessionStore] Error in change listener:", err);
      }
    }
  }

  public getOrCreate(session: SessionTab): SessionData {
    let data = this.sessions.get(session.sessionId);
    if (!data) {
      data = {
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
        contextUsage: null,
        plan: null,
        diffChanges: [],
      };
      this.sessions.set(session.sessionId, data);
    } else {
      data.agentId = session.agentId;
      data.agentName = session.agentName;
      if (session.title) data.title = session.title;
      if (session.isGenerating !== undefined)
        data.isGenerating = session.isGenerating;
      if (session.isLoading !== undefined) data.isLoading = session.isLoading;
      if (session.loadingTitle !== undefined)
        data.loadingTitle = session.loadingTitle;
      if (session.error !== undefined) data.error = session.error;
      if (session.newSession !== undefined)
        data.newSession = session.newSession;
    }
    return data;
  }

  public get(sessionId: string): SessionData | undefined {
    return this.sessions.get(sessionId);
  }

  public has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  public remove(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  public getAll(): SessionData[] {
    return Array.from(this.sessions.values());
  }

  public clear(): void {
    this.sessions.clear();
  }

  /**
   * Unconditionally processes an incoming extension message into the store.
   * Returns the target sessionId and the list of updated keys, or null if not applicable.
   */
  public processMessage(msg: ExtensionMessage): {
    targetSessionId: string | null;
    changedKeys: string[];
  } {
    // Handle session migration before resolving targetSessionId
    if (
      msg.type === "sessionIdChanged" &&
      msg.oldSessionId &&
      msg.newSessionId
    ) {
      const existing = this.sessions.get(msg.oldSessionId);
      if (existing) {
        this.sessions.delete(msg.oldSessionId);
        existing.sessionId = msg.newSessionId;
        if (msg.session) {
          if (msg.session.agentId) existing.agentId = msg.session.agentId;
          if (msg.session.agentName) existing.agentName = msg.session.agentName;
          if (msg.session.title) existing.title = msg.session.title;
          existing.isLoading = msg.session.isLoading ?? false;
          if (msg.session.newSession !== undefined)
            existing.newSession = msg.session.newSession;
        } else {
          existing.isLoading = false;
        }
        this.sessions.set(msg.newSessionId, existing);
      } else if (msg.session) {
        this.getOrCreate(msg.session);
      }
      if (this.activeSessionId === msg.oldSessionId) {
        this.activeSessionId = msg.newSessionId;
      }
      const data = this.sessions.get(msg.newSessionId);
      if (data) {
        this.notify(msg.newSessionId, data, ["sessionId", "isLoading"]);
      }
      return {
        targetSessionId: msg.newSessionId,
        changedKeys: ["sessionId", "isLoading"],
      };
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
        agentId: msg.agentId || src?.agentId || "unknown",
        agentName: msg.agentName || src?.agentName || "Agent",
        title: src ? `${src.title} (fork)` : "New Chat",
        isGenerating: false,
      };
      const target = this.getOrCreate(targetTab);
      if (src) {
        target.modes = src.modes ? structuredClone(src.modes) : null;
        target.models = src.models ? structuredClone(src.models) : null;
        target.genericConfigOptions = structuredClone(src.genericConfigOptions);
        target.commands = structuredClone(src.commands);
        target.contextUsage = src.contextUsage
          ? structuredClone(src.contextUsage)
          : null;
        target.plan = src.plan ? structuredClone(src.plan) : null;
        target.diffChanges = structuredClone(src.diffChanges);
        target.metadataMsg = src.metadataMsg
          ? { ...src.metadataMsg }
          : undefined;
        target.contextUsageMsg = src.contextUsageMsg
          ? { ...src.contextUsageMsg }
          : undefined;
        target.planMsg = src.planMsg ? { ...src.planMsg } : undefined;
      }
      // Deliberately NOT copied: inputState (per-session draft), isGenerating,
      // error, isLoading.
      this.notify(msg.targetSessionId, target, [
        "created",
        "metadata",
        "modes",
        "models",
        "genericConfigOptions",
        "commands",
        "contextUsage",
        "plan",
        "diffChanges",
      ]);
      return {
        targetSessionId: msg.targetSessionId,
        changedKeys: [
          "created",
          "metadata",
          "modes",
          "models",
          "genericConfigOptions",
          "commands",
          "contextUsage",
          "plan",
          "diffChanges",
        ],
      };
    }

    // Unified clear for fork: wipe transcript + auxiliary state.
    // The host sends `isLoading:true` / `loadingTitle:"Forking session..."`
    // when the fork tab must keep its placeholder until the optional
    // `loadSession` replay finishes. A partial fork replay may have already
    // cleared `isLoading` via an earlier chunk, so we restore it here.
    if (msg.type === "sessionClear" && msg.sessionId) {
      const target = msg.sessionId;
      const s = this.sessions.get(target);
      if (s) {
        s.isGenerating = false;
        s.plan = null;
        s.planMsg = undefined;
        s.diffChanges = [];
        s.contextUsage = null;
        s.contextUsageMsg = undefined;
        s.metadataMsg = undefined;
        const keys: string[] = [
          "isGenerating",
          "plan",
          "diffChanges",
          "contextUsage",
        ];
        if (msg.isLoading !== undefined) {
          s.isLoading = msg.isLoading;
          if (msg.loadingTitle !== undefined) s.loadingTitle = msg.loadingTitle;
          keys.push("isLoading");
        }
        this.notify(target, s, keys);
        return { targetSessionId: target, changedKeys: keys };
      }
      return { targetSessionId: target, changedKeys: [] };
    }

    const targetSessionId = msg.sessionId || this.activeSessionId || null;
    const changedKeys: string[] = [];

    if (!targetSessionId) {
      return { targetSessionId: null, changedKeys };
    }

    let session = this.sessions.get(targetSessionId);
    if (
      !session &&
      (msg.type === "sessionCreated" ||
        msg.type === "streamStart" ||
        msg.type === "sessionMetadata")
    ) {
      const defaultAgentId = this.activeSessionId
        ? this.sessions.get(this.activeSessionId)?.agentId || "unknown"
        : "unknown";
      session = this.getOrCreate({
        sessionId: targetSessionId,
        agentId: msg.agentId || defaultAgentId,
        agentName: msg.agentName || msg.agentId || "Agent",
        title: msg.title || "New Chat",
        isGenerating: msg.type === "streamStart",
        isLoading: msg.isLoading,
        loadingTitle: msg.loadingTitle,
      });
      changedKeys.push("created");
    }

    if (!session) {
      return { targetSessionId, changedKeys };
    }

    switch (msg.type) {
      case "sessionLoaded":
        session.isLoading = false;
        changedKeys.push("isLoading");
        break;

      case "sessionLoadFailed":
        session.isLoading = false;
        if (msg.error) session.error = msg.error;
        changedKeys.push("isLoading", "error");
        break;

      case "sessionMetadata":
        session.metadataMsg = msg;
        session.modes = msg.modes ?? null;
        session.models = msg.models ?? null;
        session.genericConfigOptions = msg.genericConfigOptions ?? [];
        session.commands = msg.commands ?? [];
        changedKeys.push(
          "metadata",
          "modes",
          "models",
          "genericConfigOptions",
          "commands"
        );
        break;

      case "contextUsage":
        session.contextUsageMsg = msg;
        session.contextUsage = {
          used: msg.used ?? 0,
          size: msg.size ?? 0,
          cost: msg.cost,
        };
        changedKeys.push("contextUsage");
        break;

      case "plan":
        if (msg.plan) {
          session.plan = msg.plan;
          session.planMsg = msg;
          changedKeys.push("plan");
        }
        break;

      case "planComplete":
        session.plan = null;
        session.planMsg = undefined;
        changedKeys.push("plan");
        break;

      case "diffSummary":
        if (msg.changes) {
          session.diffChanges = msg.changes;
          changedKeys.push("diffChanges");
        }
        break;

      case "userMessage":
      case "thoughtChunk":
      case "streamChunk":
      case "toolCallStart":
        if (session.isLoading) {
          session.isLoading = false;
          changedKeys.push("isLoading");
        }
        break;

      case "streamStart":
        session.isGenerating = true;
        if (session.isLoading) {
          session.isLoading = false;
          changedKeys.push("isLoading");
        }
        changedKeys.push("isGenerating");
        break;

      case "streamEnd":
        session.isGenerating = false;
        if (session.isLoading) {
          session.isLoading = false;
          changedKeys.push("isLoading");
        }
        changedKeys.push("isGenerating");
        break;

      case "sessionTitleChanged":
        if (msg.title) {
          session.title = msg.title;
          changedKeys.push("title");
        }
        break;

      case "sessionInfoUpdate":
        if (msg.title) {
          session.title = msg.title;
          changedKeys.push("title");
        }
        break;

      case "sessionUpdated":
        if (msg.title) {
          session.title = msg.title;
          changedKeys.push("title");
        }
        if (msg.agentName) {
          session.agentName = msg.agentName;
          changedKeys.push("agentName");
        }
        if (msg.newSession !== undefined) {
          session.newSession = msg.newSession;
          changedKeys.push("newSession");
        }
        if (msg.isLoading !== undefined) {
          session.isLoading = msg.isLoading;
          changedKeys.push("isLoading");
        }
        break;
    }

    if (changedKeys.length > 0) {
      this.notify(targetSessionId, session, changedKeys);
    }

    return { targetSessionId, changedKeys };
  }
}
