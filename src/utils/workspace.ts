import * as vscode from "vscode";

/**
 * Returns the absolute path of the first workspace folder,
 * falling back to the current process working directory.
 */
export function getWorkspaceRoot(): string {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  return workspaceFolder?.uri.fsPath || process.cwd();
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
  return folders.slice(1).map((folder) => folder.uri.fsPath);
}
