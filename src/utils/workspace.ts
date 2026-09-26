import * as fs from "fs";
import * as vscode from "vscode";

/**
 * Normalizes a path to its on-disk casing (Windows only).
 *
 * `vscode.workspace.workspaceFolders[].uri.fsPath` reports the drive letter in
 * lowercase (e.g. `c:\repo`) even though the on-disk path is `C:\repo`.
 * OpenCode v2 dies during instruction-source activation when handed such a cwd
 * (`RangeError: Maximum call stack size exceeded`), which blocks every prompt
 * forever: the UI stays in the "responding" state with no output. Feed agents
 * the canonical casing instead. No-op on other platforms so symlink resolution
 * behavior (e.g. /tmp vs /private/tmp on macOS) is never changed.
 */
export function normalizePathCasing(p: string): string {
  if (process.platform !== "win32" || !p) {
    return p;
  }
  try {
    return fs.realpathSync.native(p);
  } catch {
    // Path may not exist yet (e.g. a fresh profile dir); fall back to a
    // cheap uppercase drive-letter fix, which is the actual observed issue.
    return p.replace(
      /^([a-z]):/,
      (_m, drive: string) => `${drive.toUpperCase()}:`
    );
  }
}

/**
 * Returns the absolute path of the first workspace folder,
 * falling back to the current process working directory.
 */
export function getWorkspaceRoot(): string {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  return normalizePathCasing(workspaceFolder?.uri.fsPath || process.cwd());
}

/**
 * Returns additional workspace roots beyond the first folder
 * (in a multi-root workspace), as absolute paths.
 *
 * In a single-folder workspace this is an empty array, keeping
 * behavior identical to a plain `cwd`-only session.
 */
export function getAdditionalDirectories(): string[] {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length < 2) {
    return [];
  }
  return folders
    .slice(1)
    .map((folder) => normalizePathCasing(folder.uri.fsPath));
}
