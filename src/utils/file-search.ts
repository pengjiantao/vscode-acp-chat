import * as vscode from "vscode";
import ignore, { type Ignore } from "ignore";

export interface SearchResult {
  name: string;
  path: string;
  dir: string;
  type: "file" | "folder";
  fsPath: string;
}

export interface SearchOptions {
  maxResults?: number;
  /** Replaces the built-in directory exclusions and skips .gitignore rules. */
  excludeFolders?: string[];
  includeHidden?: boolean;
}

interface DirectorySearchOptions extends Required<SearchOptions> {
  gitignore?: Ignore;
}

const COMMON_EXCLUDE_FOLDERS = [
  "node_modules",
  "dist",
  "out",
  "build",
  ".cache",
];

async function readWorkspaceGitignore(
  rootUri: vscode.Uri
): Promise<Ignore | undefined> {
  try {
    const uri = vscode.Uri.joinPath(rootUri, ".gitignore");
    const content = await vscode.workspace.fs.readFile(uri);
    const ignoreCase =
      process.platform === "win32" || process.platform === "darwin";
    return ignore({ ignoreCase }).add(new TextDecoder().decode(content));
  } catch {
    return undefined;
  }
}

const DEFAULT_OPTIONS: Required<SearchOptions> = {
  maxResults: 20,
  excludeFolders: COMMON_EXCLUDE_FOLDERS,
  includeHidden: false,
};

/**
 * Recursively search files and folders in the workspace.
 * Uses the vscode.workspace.fs API for good cross-platform compatibility.
 *
 * Git ignore patterns come only from the .gitignore directly in each workspace
 * root. Built-in directory exclusions take precedence over negation rules.
 */
export async function searchWorkspaceFiles(
  query: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const excludeFolders =
    options.excludeFolders ?? DEFAULT_OPTIONS.excludeFolders;
  const maxResults = options.maxResults ?? DEFAULT_OPTIONS.maxResults;
  const includeHidden = options.includeHidden ?? DEFAULT_OPTIONS.includeHidden;

  const results: SearchResult[] = [];
  const workspaceFolders = vscode.workspace.workspaceFolders;

  if (!workspaceFolders || workspaceFolders.length === 0) {
    return [];
  }

  // iterate over all workspace folders
  for (const workspaceFolder of workspaceFolders) {
    if (results.length >= maxResults * 2) {
      // fetch a few extra results to improve sorting quality
      break;
    }

    const gitignore =
      options.excludeFolders === undefined
        ? await readWorkspaceGitignore(workspaceFolder.uri)
        : undefined;
    await searchDirectory(workspaceFolder.uri, "", query, results, {
      maxResults: maxResults * 2, // search more results to ensure sort quality
      excludeFolders,
      includeHidden,
      gitignore,
    });
  }

  // Keep distinct files with the same relative path in different roots.
  const uniqueResults = results.filter(
    (result, index, self) =>
      index ===
      self.findIndex(
        (r) => r.path === result.path && r.fsPath === result.fsPath
      )
  );

  // sorting logic
  const normalizedQuery = query.replace(/\\/g, "/").toLowerCase();
  uniqueResults.sort((a, b) => {
    const aLowerName = a.name.toLowerCase();
    const bLowerName = b.name.toLowerCase();
    const aLowerPath = a.path.toLowerCase();
    const bLowerPath = b.path.toLowerCase();

    // 1. exact file/folder name match
    if (aLowerName === normalizedQuery && bLowerName !== normalizedQuery)
      return -1;
    if (bLowerName === normalizedQuery && aLowerName !== normalizedQuery)
      return 1;

    // 2. file name prefix match
    if (
      aLowerName.startsWith(normalizedQuery) &&
      !bLowerName.startsWith(normalizedQuery)
    )
      return -1;
    if (
      bLowerName.startsWith(normalizedQuery) &&
      !aLowerName.startsWith(normalizedQuery)
    )
      return 1;

    // 3. path substring match
    const aPathScore = aLowerPath.includes(normalizedQuery) ? 1 : 0;
    const bPathScore = bLowerPath.includes(normalizedQuery) ? 1 : 0;
    if (aPathScore !== bPathScore) return bPathScore - aPathScore;

    // 4. depth sort (shorter paths first)
    const aDepth = a.path.split("/").length;
    const bDepth = b.path.split("/").length;
    if (aDepth !== bDepth) return aDepth - bDepth;

    // 5. alphabetical order
    return a.path.localeCompare(b.path);
  });

  return uniqueResults.slice(0, maxResults);
}

/**
 * Recursively search a directory.
 */
async function searchDirectory(
  dirUri: vscode.Uri,
  relativeDir: string,
  query: string,
  results: SearchResult[],
  options: DirectorySearchOptions
): Promise<void> {
  if (results.length >= options.maxResults) {
    return;
  }

  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(dirUri);
  } catch {
    return;
  }

  for (const [name, type] of entries) {
    if (results.length >= options.maxResults) {
      return;
    }

    // .git is always hidden; other hidden files/folders are skipped
    // only when includeHidden is disabled
    if (name === ".git" || (!options.includeHidden && name.startsWith("."))) {
      continue;
    }

    const isDirectory = type === vscode.FileType.Directory;
    if (isDirectory && options.excludeFolders.includes(name)) {
      continue;
    }

    const relativePath = relativeDir ? `${relativeDir}/${name}` : name;
    // A trailing slash lets directory-only rules match before traversal.
    const ignorePath = isDirectory ? `${relativePath}/` : relativePath;
    if (options.gitignore?.ignores(ignorePath)) {
      continue;
    }
    const uri = vscode.Uri.joinPath(dirUri, name);

    // check whether the entry matches the query (empty query matches all)
    let isMatch = false;
    if (!query) {
      isMatch = true;
    } else {
      const normalizedQuery = query.replace(/\\/g, "/").toLowerCase();
      const lowerName = name.toLowerCase();
      const lowerRelativePath = relativePath.toLowerCase();

      if (normalizedQuery.includes("/")) {
        // if the query contains a path separator, match against the relative path
        isMatch = lowerRelativePath.includes(normalizedQuery);
      } else {
        // otherwise match only the file/folder name
        isMatch = lowerName.includes(normalizedQuery);
      }
    }

    if (isMatch) {
      if (isDirectory) {
        results.push({
          name,
          path: relativePath,
          dir: relativeDir,
          type: "folder",
          fsPath: uri.fsPath,
        });
      } else if (type === vscode.FileType.File) {
        results.push({
          name,
          path: relativePath,
          dir: relativeDir,
          type: "file",
          fsPath: uri.fsPath,
        });
      }
    }

    // recurse into subdirectories (excluded dirs already skipped above)
    if (isDirectory) {
      await searchDirectory(uri, relativePath, query, results, options);
    }
  }
}
