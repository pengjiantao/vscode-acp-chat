import * as vscode from "vscode";
import { createHash, randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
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

export interface PromptHistory {
  initialize(): Promise<void>;
  get(agentId: string): Promise<PromptHistoryEntry[]>;
  add(agentId: string, entry: PromptHistoryEntry): Promise<void>;
  flush(): Promise<void>;
}

type EntryFile = { name: string; ts: number; digest: string };
const ENTRY_FILE = /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)-([a-f0-9]{64})\.json$/;
const LEGACY_FILE = /^([a-f0-9]{64})\.json$/;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type UnsavedEntry = {
  entry: PromptHistoryEntry;
  contents: string;
  digest: string;
  attempts: number;
};

/**
 * Immutable files store one prompt each. Adding text never reserializes older
 * images, and concurrent windows merge by publishing distinct content ids.
 */
export class PromptHistoryStore implements PromptHistory {
  private cache = new Map<string, Promise<PromptHistoryEntry | null>>();
  private queues = new Map<string, Promise<void>>();
  private pending = new Set<Promise<void>>();
  private unsaved = new Map<string, Map<string, UnsavedEntry>>();
  private writeErrors = new Map<string, unknown>();
  private initialization?: Promise<void>;
  private corruptionReported = false;

  constructor(
    private readonly globalState: vscode.Memento,
    private readonly storageUri: vscode.Uri,
    private readonly onCorruption?: () => void,
    private readonly onDrop?: (
      entry: PromptHistoryEntry,
      attempts: number
    ) => void
  ) {}

  initialize(): Promise<void> {
    this.initialization ??= this.migrateLegacyHistory().catch((error) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  async get(agentId: string): Promise<PromptHistoryEntry[]> {
    await this.initialize();
    await this.queues.get(agentId)?.catch(() => undefined);
    const agentHash = digest(agentId);
    const entries = new Map<string, PromptHistoryEntry>();
    const files = (await this.listFiles(agentHash)).slice(-MAX_PROMPT_HISTORY);
    this.trimCache(agentHash, files);
    const queue = [...files];
    const results: Array<{ digest: string; value: PromptHistoryEntry | null }> =
      [];
    const workers = Array.from(
      { length: Math.min(8, files.length) },
      async () => {
        while (queue.length > 0) {
          const file = queue.shift()!;
          const target = path.join(this.agentDirectory(agentHash), file.name);
          let entry = this.cache.get(target);
          if (!entry) {
            entry = this.readEntry(target, file).catch((error) => {
              this.cache.delete(target);
              throw error;
            });
            this.cache.set(target, entry);
          }
          const value = await entry;
          if (!value) {
            this.cache.delete(target);
          }
          results.push({ digest: file.digest, value });
        }
      }
    );
    await Promise.all(workers);
    for (const { digest: fileDigest, value } of results) {
      if (value) entries.set(fileDigest, value);
    }
    for (const [id, item] of this.unsaved.get(agentId) ?? []) {
      entries.set(id, item.entry);
    }
    return [...entries.values()]
      .sort((a, b) => a.ts - b.ts)
      .slice(-MAX_PROMPT_HISTORY);
  }

  // Register the operation before the first await so an immediate flush sees it.
  add(agentId: string, value: PromptHistoryEntry): Promise<void> {
    const entry = sanitizeEntry(value);
    if (!entry) return Promise.resolve();
    const previous = this.queues.get(agentId) ?? Promise.resolve();
    const operation = previous
      .catch(() => undefined)
      .then(async () => {
        await this.initialize();
        const agentHash = digest(agentId);
        const unsaved =
          this.unsaved.get(agentId) ?? new Map<string, UnsavedEntry>();
        this.unsaved.set(agentId, unsaved);
        const existingFiles = await this.listFiles(agentHash);
        let maxTs =
          existingFiles.length > 0
            ? existingFiles[existingFiles.length - 1].ts
            : 0;
        for (const item of unsaved.values()) {
          if (item.entry.ts > maxTs) {
            maxTs = item.entry.ts;
          }
        }
        if (entry.ts <= maxTs) {
          entry.ts = maxTs + 1;
        }
        const contents = JSON.stringify(entry);
        const itemDigest = digest(contents);
        unsaved.set(itemDigest, {
          entry,
          contents,
          digest: itemDigest,
          attempts: 0,
        });
        while (unsaved.size > MAX_PROMPT_HISTORY) {
          const oldestKey = unsaved.keys().next().value;
          if (oldestKey !== undefined) unsaved.delete(oldestKey);
        }
        for (const [id, item] of unsaved) {
          if (item.attempts >= 3) {
            console.warn(
              `[PromptHistoryStore] Dropping prompt history entry after ${item.attempts} failed write attempts (ts: ${item.entry.ts}, segments: ${item.entry.segments.length})`
            );
            this.onDrop?.(item.entry, item.attempts);
            unsaved.delete(id);
            continue;
          }
          item.attempts++;
          await this.publish(agentHash, item.entry, item.contents, item.digest);
          unsaved.delete(id);
        }
        if (unsaved.size === 0) {
          this.unsaved.delete(agentId);
        }
        await this.prune(agentHash);
      });
    this.queues.set(agentId, operation);
    this.pending.add(operation);
    const finish = () => {
      this.pending.delete(operation);
      if (this.queues.get(agentId) === operation) this.queues.delete(agentId);
    };
    void operation.then(
      () => {
        this.writeErrors.delete(agentId);
        finish();
      },
      (error: unknown) => {
        this.writeErrors.set(agentId, error);
        finish();
      }
    );
    return operation;
  }

  async flush(): Promise<void> {
    if (this.initialization) {
      await this.initialization;
    }
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
    if (this.writeErrors.size > 0) {
      const error = this.writeErrors.values().next().value;
      this.writeErrors.clear();
      throw error;
    }
  }

  private async migrateLegacyHistory(): Promise<void> {
    await fs.mkdir(this.storageUri.fsPath, { recursive: true, mode: 0o700 });
    const legacy = this.globalState
      .keys()
      .filter((key) => key.startsWith(KEY_PREFIX))
      .map((key) => ({ key, value: this.globalState.get<unknown>(key) }));
    const agents = new Set<string>();
    // The previous file format contains arrays named by the agent hash. Keep
    // those snapshots as backups: an older window may still update them.
    for (const name of await fs.readdir(this.storageUri.fsPath)) {
      const match = LEGACY_FILE.exec(name);
      if (!match) continue;
      const agentHash = match[1];
      const target = path.join(this.storageUri.fsPath, name);
      const source = await this.readLegacyFile(target, agentHash);
      if (!source) continue;
      for (const entry of source.entries) {
        const contents = JSON.stringify(entry);
        await this.publish(agentHash, entry, contents, digest(contents));
      }
      // A content fingerprint avoids rewriting entries that retention has
      // since pruned. Changed snapshots from older windows are merged again.
      await fs.writeFile(`${target}.migrated`, source.fingerprint, {
        mode: 0o600,
      });
      agents.add(agentHash);
    }
    for (const { key, value } of legacy) {
      const agentHash = digest(key.slice(KEY_PREFIX.length));
      for (const entry of sanitizeEntries(value)) {
        const contents = JSON.stringify(entry);
        await this.publish(agentHash, entry, contents, digest(contents));
      }
      agents.add(agentHash);
    }
    for (const agentHash of agents) await this.prune(agentHash);
    // Merge both sources before removing legacy state. If an in-process update
    // changed a value during migration, leave that newer value for a retry.
    // Note: Cross-window writes from older extension instances remain subject
    // to VS Code's asynchronous global-state sync latency.
    const migrated = legacy.filter(
      ({ key, value }) =>
        JSON.stringify(this.globalState.get(key)) === JSON.stringify(value)
    );
    await Promise.all(
      migrated.map(({ key }) => this.globalState.update(key, undefined))
    );
  }

  private agentDirectory(agentHash: string): string {
    return path.join(this.storageUri.fsPath, "entries", agentHash);
  }

  private async listFiles(agentHash: string): Promise<EntryFile[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.agentDirectory(agentHash));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw error;
    }
    return names
      .flatMap((name) => {
        const match = ENTRY_FILE.exec(name);
        return match && Number.isFinite(Number(match[1]))
          ? [{ name, ts: Number(match[1]), digest: match[2] }]
          : [];
      })
      .sort((a, b) => a.ts - b.ts || a.name.localeCompare(b.name));
  }

  private async prune(agentHash: string): Promise<void> {
    const files = await this.listFiles(agentHash);
    this.trimCache(agentHash, files.slice(-MAX_PROMPT_HISTORY));
    for (const file of files.slice(
      0,
      Math.max(0, files.length - MAX_PROMPT_HISTORY)
    )) {
      const target = path.join(this.agentDirectory(agentHash), file.name);
      await fs.rm(target, { force: true });
      this.cache.delete(target);
    }
  }

  private trimCache(agentHash: string, files: EntryFile[]): void {
    const directory = this.agentDirectory(agentHash);
    const retained = new Set(
      files.map((file) => path.join(directory, file.name))
    );
    for (const target of this.cache.keys()) {
      if (
        target.startsWith(`${directory}${path.sep}`) &&
        !retained.has(target)
      ) {
        this.cache.delete(target);
      }
    }
  }

  private async readLegacyFile(
    target: string,
    agentHash: string
  ): Promise<{ entries: PromptHistoryEntry[]; fingerprint: string } | null> {
    let contents: string;
    try {
      contents = await fs.readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const fingerprint = digest(contents);
    const migrated = await fs
      .readFile(`${target}.migrated`, "utf8")
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
    if (
      migrated === fingerprint &&
      (await this.listFiles(agentHash)).length > 0
    ) {
      return null;
    }
    try {
      const stored: unknown = JSON.parse(contents);
      if (!Array.isArray(stored)) throw new Error("Expected history array");
      return { entries: sanitizeEntries(stored), fingerprint };
    } catch {
      await this.quarantine(target);
      return null;
    }
  }

  private async readEntry(
    target: string,
    file: EntryFile
  ): Promise<PromptHistoryEntry | null> {
    let contents: string;
    try {
      contents = await fs.readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const entry = sanitizeEntry(JSON.parse(contents));
      if (!entry || digest(contents) !== file.digest || entry.ts !== file.ts) {
        throw new Error("Invalid prompt history entry");
      }
      return entry;
    } catch {
      await this.quarantine(target);
      return null;
    }
  }

  private async quarantine(target: string): Promise<void> {
    try {
      await fs.rename(
        target,
        `${target}.corrupt-${Date.now()}-${randomUUID()}`
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.cache.delete(target);
    if (!this.corruptionReported) {
      this.corruptionReported = true;
      console.warn(
        "[PromptHistoryStore] Unreadable history preserved in a .corrupt backup"
      );
      this.onCorruption?.();
    }
  }

  private async publish(
    agentHash: string,
    entry: PromptHistoryEntry,
    precomputedContents?: string,
    precomputedDigest?: string
  ): Promise<void> {
    const contents = precomputedContents ?? JSON.stringify(entry);
    const itemDigest = precomputedDigest ?? digest(contents);
    const name = `${entry.ts}-${itemDigest}.json`;
    const directory = this.agentDirectory(agentHash);
    const target = path.join(directory, name);
    for (let attempt = 0; attempt < 2; attempt++) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        const existing = await fs
          .readFile(target, "utf8")
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
        if (existing !== contents) {
          if (existing !== undefined) await this.quarantine(target);
          await fs.writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
          // Content ids are immutable: concurrent publishers of this path
          // have identical bytes, so replacing an identical file is safe.
          await fs.rename(temporary, target);
        }
        this.cache.set(target, Promise.resolve(entry));
        return;
      } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt > 0)
          throw error;
      }
    }
  }
}

/** Explicit memory-only implementation for test providers. */
export class InMemoryPromptHistoryStore implements PromptHistory {
  private entries = new Map<string, PromptHistoryEntry[]>();
  async initialize(): Promise<void> {}
  async flush(): Promise<void> {}
  async get(agentId: string): Promise<PromptHistoryEntry[]> {
    return [...(this.entries.get(agentId) ?? [])];
  }
  async add(agentId: string, value: PromptHistoryEntry): Promise<void> {
    const entry = sanitizeEntry(value);
    if (!entry) return;
    const entries = [...(this.entries.get(agentId) ?? []), entry];
    this.entries.set(agentId, entries.slice(-MAX_PROMPT_HISTORY));
  }
}

function sanitizeEntries(value: unknown): PromptHistoryEntry[] {
  return Array.isArray(value)
    ? value
        .map(sanitizeEntry)
        .filter((entry): entry is PromptHistoryEntry => entry !== null)
        .slice(-MAX_PROMPT_HISTORY)
    : [];
}

function sanitizeEntry(value: unknown): PromptHistoryEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Partial<PromptHistoryEntry>;
  if (!Array.isArray(raw.segments)) return null;

  const segments = raw.segments
    .map((segment) => sanitizeSegment(segment))
    .filter((segment): segment is PromptHistorySegment => segment !== null);
  if (segments.length === 0) return null;

  return {
    ts:
      typeof raw.ts === "number" && Number.isFinite(raw.ts)
        ? raw.ts
        : Date.now(),
    segments,
  };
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
