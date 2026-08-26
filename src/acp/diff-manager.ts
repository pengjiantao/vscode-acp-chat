import * as vscode from "vscode";

export interface FileChange {
  path: string;
  oldText: string | null;
  newText: string;
  status: "pending" | "accepted" | "rolledback";
}

export const LEGACY_SESSION = "__legacy__";

export class DiffManager {
  // TODO: Diff state is not restored after webview reload.
  //
  // Chain of events:
  // 1. Webview reload -> DiffSummary constructor restores diffChanges from vscode.getState() [OK]
  // 2. Webview sends "ready" -> Extension replies with "agentChanged"
  // 3. Webview handles "agentChanged" -> resetChatState() -> clearDiff() -> wipes restored diff [FAIL]
  //
  // Root cause: "agentChanged" is sent on every webview ready (in ChatView.onDidReceiveMessage),
  // but the webview treats it as an "agent switch", triggering a full chat state reset.
  // Need to distinguish "initial sync" from "real agent switch", or rethink the
  // agentChanged semantics. To be addressed in a future architecture refactor.
  // NOTE: Per-session isolation does not yet address this TODO; it only prevents cross-session bleed.
  // Per-session isolation: outer key is sessionId, inner key is file path
  private sessionChanges: Map<string, Map<string, FileChange>> = new Map();
  private onDidChangeCallbacks: Array<
    (sessionId: string, changes: FileChange[]) => void
  > = [];
  private fileWatcher: vscode.FileSystemWatcher;

  /** Create the file-system watcher used to auto-remove pending new-file changes when deleted externally. */
  constructor() {
    this.fileWatcher = vscode.workspace.createFileSystemWatcher("**/*");
    this.fileWatcher.onDidDelete((uri) => {
      const fsPath = uri.fsPath;
      for (const [sessionId, changes] of this.sessionChanges.entries()) {
        const change = changes.get(fsPath);
        if (change && change.status === "pending" && change.oldText === null) {
          this.removeChange(sessionId, fsPath);
        }
      }
    });
  }

  /**
   * Register a listener invoked whenever pending changes for a session change.
   * Returns a disposable that removes the listener on dispose.
   */
  public onDidChange(
    callback: (sessionId: string, changes: FileChange[]) => void
  ): vscode.Disposable {
    this.onDidChangeCallbacks.push(callback);
    return {
      dispose: () => {
        this.onDidChangeCallbacks = this.onDidChangeCallbacks.filter(
          (cb) => cb !== callback
        );
      },
    };
  }

  /** Lazily create and return the per-session change map. */
  private getSessionMap(sessionId: string): Map<string, FileChange> {
    let map = this.sessionChanges.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessionChanges.set(sessionId, map);
    }
    return map;
  }

  /** Fan out the pending changes for a session to all listeners, swallowing per-listener errors. */
  private notify(sessionId: string): void {
    const pending = this.getPendingChanges(sessionId);
    this.onDidChangeCallbacks.forEach((cb) => {
      try {
        cb(sessionId, pending);
      } catch (e) {
        console.error("[DiffManager] onDidChange callback error:", e);
      }
    });
  }

  /**
   * Record or update a pending file change for a session. If a pending change
   * already exists for the path, only newText is overwritten to preserve the
   * original oldText used for rollback.
   */
  public recordChange(
    sessionId: string,
    path: string,
    oldText: string | null,
    newText: string
  ): void {
    if (!sessionId) {
      throw new Error("DiffManager.recordChange: sessionId is required");
    }
    const map = this.getSessionMap(sessionId);
    const existing = map.get(path);
    if (existing && existing.status === "pending") {
      map.set(path, { ...existing, newText });
    } else {
      map.set(path, { path, oldText, newText, status: "pending" });
    }
    this.notify(sessionId);
  }

  /** Return all pending (not yet accepted/rolled back) changes for a session. */
  public getPendingChanges(sessionId: string): FileChange[] {
    const map = this.sessionChanges.get(sessionId);
    if (!map) return [];
    return Array.from(map.values()).filter((c) => c.status === "pending");
  }

  /** Return every pending change across all sessions, sorted by file path. */
  public getAllPendingChanges(): FileChange[] {
    const all: FileChange[] = [];
    for (const map of this.sessionChanges.values()) {
      for (const c of map.values()) if (c.status === "pending") all.push(c);
    }
    all.sort((a, b) => a.path.localeCompare(b.path));
    return all;
  }

  /** Look up a single change by session id and path. */
  public getChange(sessionId: string, path: string): FileChange | undefined {
    return this.sessionChanges.get(sessionId)?.get(path);
  }

  /** Look up a change for a path across all sessions (first match wins). */
  public getChangeForAny(path: string): FileChange | undefined {
    for (const map of this.sessionChanges.values()) {
      const c = map.get(path);
      if (c) return c;
    }
    return undefined;
  }

  /** Mark a pending change as accepted (kept on disk). Throws if sessionId or path is missing. */
  public accept(sessionId: string, path: string): void {
    if (!sessionId || !path)
      throw new Error("DiffManager.accept: sessionId and path are required");
    const map = this.sessionChanges.get(sessionId);
    const change = map?.get(path);
    if (change) {
      change.status = "accepted";
      this.notify(sessionId);
    }
  }

  /** Revert a pending change on disk and mark it rolled back. Throws if sessionId or path is missing. */
  public async rollback(sessionId: string, path: string): Promise<void> {
    if (!sessionId || !path)
      throw new Error("DiffManager.rollback: sessionId and path are required");
    await this.rollbackForSession(sessionId, path);
  }

  /** Internal rollback: delete newly-created files or restore oldText for edited files, then mark rolled back. */
  private async rollbackForSession(
    sessionId: string,
    path: string
  ): Promise<void> {
    const map = this.sessionChanges.get(sessionId);
    const change = map?.get(path);
    if (change && change.status === "pending") {
      try {
        const uri = vscode.Uri.file(path);
        if (change.oldText === null) {
          try {
            await vscode.workspace.fs.delete(uri, {
              recursive: true,
              useTrash: true,
            });
          } catch (e) {
            if (!(
              e instanceof vscode.FileSystemError && e.code === "FileNotFound"
            ))
              throw e;
          }
        } else {
          const content = new TextEncoder().encode(change.oldText);
          await vscode.workspace.fs.writeFile(uri, content);
        }
        change.status = "rolledback";
        this.notify(sessionId);
      } catch (e) {
        console.error(`[DiffManager] Failed to rollback ${path}:`, e);
        vscode.window.showErrorMessage(`Failed to rollback ${path}`);
      }
    }
  }

  /** Drop a change from tracking. Does not modify the file on disk. */
  public removeChange(sessionId: string, path: string): void {
    if (!sessionId || !path)
      throw new Error(
        "DiffManager.removeChange: sessionId and path are required"
      );
    const map = this.sessionChanges.get(sessionId);
    if (map?.delete(path)) this.notify(sessionId);
  }

  /** Accept every pending change in a session. Throws if sessionId is missing. */
  public acceptAll(sessionId: string): void {
    if (!sessionId)
      throw new Error("DiffManager.acceptAll: sessionId is required");
    const map = this.sessionChanges.get(sessionId);
    if (map) {
      for (const c of map.values())
        if (c.status === "pending") c.status = "accepted";
      this.notify(sessionId);
    }
  }

  /** Accept every pending change across all sessions. */
  public acceptAllAcrossSessions(): void {
    for (const [sid, map] of this.sessionChanges.entries()) {
      let changed = false;
      for (const c of map.values())
        if (c.status === "pending") {
          c.status = "accepted";
          changed = true;
        }
      if (changed) this.notify(sid);
    }
  }

  /** Roll back every pending change in a session. Throws if sessionId is missing. */
  public async rollbackAll(sessionId: string): Promise<void> {
    if (!sessionId)
      throw new Error("DiffManager.rollbackAll: sessionId is required");
    const pending = this.getPendingChanges(sessionId);
    for (const ch of pending) await this.rollbackForSession(sessionId, ch.path);
  }

  /** Roll back every pending change across all sessions. */
  public async rollbackAllAcrossSessions(): Promise<void> {
    for (const sid of Array.from(this.sessionChanges.keys())) {
      const pending = this.getPendingChanges(sid);
      for (const ch of pending) await this.rollbackForSession(sid, ch.path);
    }
  }

  /** Remove all tracked changes for a session. Throws if sessionId is missing. */
  public clear(sessionId: string): void {
    if (!sessionId) throw new Error("DiffManager.clear: sessionId is required");
    const map = this.sessionChanges.get(sessionId);
    if (map) {
      map.clear();
      this.notify(sessionId);
    }
  }

  /** Remove all tracked changes across all sessions and notify each session. */
  public clearAll(): void {
    const sids = Array.from(this.sessionChanges.keys());
    this.sessionChanges.clear();
    for (const sid of sids) {
      this.onDidChangeCallbacks.forEach((cb) => {
        try {
          cb(sid, []);
        } catch {}
      });
    }
  }

  /** Clear and fully remove a session's change tracking. */
  public deleteSession(sessionId: string): void {
    this.clear(sessionId);
    this.sessionChanges.delete(sessionId);
  }

  /** Whether a session has no pending changes. */
  public isEmpty(sessionId: string): boolean {
    return this.getPendingChanges(sessionId).length === 0;
  }

  /** Whether any session has pending changes. */
  public isEmptyAll(): boolean {
    return this.getAllPendingChanges().length === 0;
  }

  /** Stop watching the filesystem and dispose the watcher. */
  public dispose(): void {
    if (this.fileWatcher) this.fileWatcher.dispose();
  }
}
