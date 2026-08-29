import * as vscode from "vscode";
import {
  MAX_PROMPT_HISTORY,
  type Mention,
  type PromptHistoryEntry,
  type PromptHistorySegment,
} from "./webview/types";

const KEY_PREFIX = "vscode-acp-chat.promptHistory.v1.";

const MENTION_TYPES = new Set([
  "file",
  "folder",
  "selection",
  "terminal",
  "image",
]);

/**
 * Persistent store of recently sent inputs (prompt history), isolated per
 * agent so that recalled entries only ever reference commands and mention
 * kinds the sending agent actually supports.
 *
 * Entries arrive from the webview as ordered {@link PromptHistorySegment}
 * sequences — rich enough to rebuild mention/command chips exactly. They are
 * stored one memento key per agent (oldest→newest) in `context.globalState`,
 * mirroring the `localSessions.v1.<agentId>` layout.
 */
export class PromptHistoryStore {
  private cache = new Map<string, PromptHistoryEntry[]>();
  private loaded = false;

  constructor(private readonly globalState: vscode.Memento) {}

  /** Recorded entries for an agent, oldest first. Returns a fresh array. */
  get(agentId: string): PromptHistoryEntry[] {
    this.ensureLoaded();
    return [...(this.cache.get(agentId) ?? [])];
  }

  /**
   * Record one sent input for an agent, trimming to
   * {@link MAX_PROMPT_HISTORY}. Invalid entries are dropped instead of being
   * persisted.
   */
  add(agentId: string, entry: PromptHistoryEntry): void {
    this.ensureLoaded();
    const sanitized = sanitizeEntry(entry);
    if (!sanitized) return;

    const list = [...(this.cache.get(agentId) ?? []), sanitized].slice(
      -MAX_PROMPT_HISTORY
    );
    this.cache.set(agentId, list);
    this.persist(agentId);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const key of this.globalState.keys()) {
      if (!key.startsWith(KEY_PREFIX)) continue;
      const agentId = key.slice(KEY_PREFIX.length);
      const stored = this.globalState.get<unknown>(key);
      const entries = Array.isArray(stored)
        ? stored
            .map((entry) => sanitizeEntry(entry))
            .filter((entry): entry is PromptHistoryEntry => entry !== null)
            .slice(-MAX_PROMPT_HISTORY)
        : [];
      if (entries.length > 0) {
        this.cache.set(agentId, entries);
      }
    }
  }

  private persist(agentId: string): void {
    const entries = this.cache.get(agentId) ?? [];
    // One write per user send is low-frequency; write through immediately so
    // a prompt survives even if the host shuts down right after.
    this.globalState
      .update(`${KEY_PREFIX}${agentId}`, entries)
      .then(undefined, (err: unknown) =>
        console.warn("[PromptHistoryStore] Persist failed:", err)
      );
  }
}

function sanitizeEntry(value: unknown): PromptHistoryEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Partial<PromptHistoryEntry>;
  if (!Array.isArray(raw.segments)) return null;

  const segments = raw.segments
    .map((segment) => sanitizeSegment(segment))
    .filter((segment): segment is PromptHistorySegment => segment !== null);
  if (segments.length === 0) return null;

  return { ts: typeof raw.ts === "number" ? raw.ts : Date.now(), segments };
}

function sanitizeSegment(value: unknown): PromptHistorySegment | null {
  if (typeof value !== "object" || value === null) return null;
  const seg = value as Partial<PromptHistorySegment> & { kind?: unknown };

  if (seg.kind === "text") {
    return typeof seg.text === "string"
      ? { kind: "text", text: seg.text }
      : null;
  }

  if (seg.kind === "command") {
    if (typeof seg.command !== "string" || seg.command.length === 0) {
      return null;
    }
    const command: PromptHistorySegment = {
      kind: "command",
      command: seg.command,
    };
    if (typeof seg.description === "string") {
      command.description = seg.description;
    }
    return command;
  }

  if (seg.kind === "mention") {
    const mention = seg.mention;
    if (typeof mention !== "object" || mention === null) return null;
    if (typeof mention.name !== "string" || mention.name.length === 0) {
      return null;
    }
    const type = mention.type;
    const sanitizedMention: Mention = { name: mention.name };
    if (typeof mention.path === "string") sanitizedMention.path = mention.path;
    if (typeof type === "string" && MENTION_TYPES.has(type)) {
      sanitizedMention.type = type;
    }
    if (typeof mention.content === "string") {
      sanitizedMention.content = mention.content;
    }
    if (
      typeof mention.range?.startLine === "number" &&
      typeof mention.range?.endLine === "number"
    ) {
      sanitizedMention.range = {
        startLine: mention.range.startLine,
        endLine: mention.range.endLine,
      };
    }
    if (typeof mention.dataUrl === "string") {
      sanitizedMention.dataUrl = mention.dataUrl;
    }
    return { kind: "mention", mention: sanitizedMention };
  }

  return null;
}
