import { execSync, spawnSync } from "child_process";
import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";

/**
 * Checks if a path exists and is an executable file.
 * On POSIX, verifies executable bits; on Windows, any file counts
 * (PATHEXT resolution is handled by the caller).
 */
function isExecutableFile(p: string): boolean {
  try {
    const stat = fs.statSync(p);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Merges a shell-provided PATH with the process PATH.
 *
 * Shell entries take precedence and are deduplicated. Only shell entries that
 * resolve to an existing directory are kept — interactive startup files may
 * print arbitrary text to stdout (banners, debug echoes), which would otherwise
 * be parsed as bogus PATH entries.
 */
export function mergePathEntries(
  shellPath: string,
  processPath: string,
  pathSep: string
): string {
  const merged: string[] = [];
  for (const dir of shellPath.split(pathSep)) {
    if (dir && fs.existsSync(dir) && !merged.includes(dir)) {
      merged.push(dir);
    }
  }
  for (const dir of processPath.split(pathSep)) {
    if (dir && !merged.includes(dir)) {
      merged.push(dir);
    }
  }
  return merged.join(pathSep);
}

/**
 * Returns the PATH as seen by the user's interactive terminal shell.
 *
 * The extension host inherits the environment of the process that launched
 * VS Code (e.g. a GUI launcher), which often lacks PATH entries that are only
 * added by shell startup files (.bashrc/.zshrc/...). This spawns the user's
 * configured shell once (cached) in interactive mode to capture those entries,
 * then merges them with the process PATH (shell entries take precedence).
 * Falls back to the process PATH if the shell cannot be spawned.
 */
let cachedShellPath: string | null = null;

export function getShellPath(): string {
  if (cachedShellPath !== null) {
    return cachedShellPath;
  }

  cachedShellPath = process.env.PATH || "";
  const pathSep = process.platform === "win32" ? ";" : ":";

  try {
    const shell = vscode.env.shell || process.env.SHELL || "";
    const base = path.basename(shell).toLowerCase();

    // On Windows the terminal inherits the process environment, so there is
    // nothing extra to capture; spawning cmd.exe is also very slow.
    if (!shell || process.platform === "win32") {
      return cachedShellPath;
    }

    const args = base.includes("fish")
      ? ["-ic", 'string join ":" $PATH']
      : ["-ic", 'echo "$PATH"'];

    const result = spawnSync(shell, args, {
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });

    const shellPath = result.stdout?.trim();
    if (result.status === 0 && shellPath) {
      cachedShellPath = mergePathEntries(
        shellPath,
        process.env.PATH || "",
        pathSep
      );
    } else {
      console.debug(
        `[bin-paths] Shell PATH capture failed (status=${result.status}, error=${result.error})`
      );
    }
  } catch (err) {
    console.debug("[bin-paths] Shell PATH capture threw:", err);
  }

  return cachedShellPath;
}

/**
 * Pure filesystem lookup of a command name across PATH directories,
 * equivalent to `which`/`where` but without spawning a subprocess
 * (subprocess spawn via cmd.exe is extremely slow on Windows).
 */
function findOnPath(command: string): boolean {
  const pathSep = process.platform === "win32" ? ";" : ":";
  const dirs = getShellPath().split(pathSep);
  for (const dir of dirs) {
    if (!dir) continue;
    const base = path.join(dir, command);
    if (isExecutableFile(base)) return true;
    if (process.platform === "win32") {
      const pathext = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
        .toLowerCase()
        .split(";");
      for (const ext of pathext) {
        if (ext && isExecutableFile(base + ext)) return true;
      }
    }
  }
  return false;
}

/**
 * Returns an array of global bin directory paths where CLI tools may be installed.
 * Results are cached after first calculation.
 *
 * Scans for bin paths in the following order:
 * 1. pnpm global bin directories (via `pnpm config get global-bin-dir` or `pnpm bin -g`)
 * 2. npm global bin directory (via `npm config get prefix`)
 * 3. Common fallback paths based on OS (pnpm, npm-global, ~/.local/bin, /usr/local/bin)
 */
let cachedGlobalBinPaths: string[] | null = null;

/**
 * Computes and caches global bin directory paths by querying pnpm/npm configs
 * and adding OS-specific fallback directories.
 */
export function getGlobalBinPaths(): string[] {
  // Return cached result if already computed
  if (cachedGlobalBinPaths !== null) {
    return cachedGlobalBinPaths;
  }

  cachedGlobalBinPaths = [];

  // Step 1: Query pnpm global bin directory
  const pnpmCommands = ["pnpm config get global-bin-dir", "pnpm bin -g"];
  for (const cmd of pnpmCommands) {
    try {
      const pnpmBin = execSync(cmd, {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
      if (pnpmBin && pnpmBin !== "undefined" && fs.existsSync(pnpmBin)) {
        if (!cachedGlobalBinPaths.includes(pnpmBin)) {
          cachedGlobalBinPaths.push(pnpmBin);
        }
      }
    } catch {}
  }

  // Step 2: Query npm global bin directory
  try {
    const npmPrefix = execSync("npm config get prefix", {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (npmPrefix && npmPrefix !== "undefined") {
      const npmBin =
        process.platform === "win32" ? npmPrefix : path.join(npmPrefix, "bin");
      if (fs.existsSync(npmBin) && !cachedGlobalBinPaths.includes(npmBin)) {
        cachedGlobalBinPaths.push(npmBin);
      }
    }
  } catch {}

  // Step 3: Add OS-specific fallback paths
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) {
    const fallbacks =
      process.platform === "win32"
        ? [path.join(process.env.LOCALAPPDATA || "", "pnpm")]
        : [
            path.join(home, ".local/share/pnpm"),
            path.join(home, ".local/share/pnpm/bin"),
            path.join(home, ".pnpm-global/bin"),
            path.join(home, ".npm-global/bin"),
            path.join(home, ".local/bin"),
            "/usr/local/bin",
          ];

    for (const p of fallbacks) {
      if (fs.existsSync(p) && !cachedGlobalBinPaths.includes(p)) {
        cachedGlobalBinPaths.push(p);
      }
    }
  }

  return cachedGlobalBinPaths;
}

/**
 * Checks if a command is available on the system.
 * First checks PATH via a filesystem scan, then falls back to global bin directories.
 * Special handling for npx (can install on demand) and absolute paths.
 * @param command - The command name or absolute path to check.
 */
export function isCommandAvailable(command: string): boolean {
  // npx can install packages on demand, assume available if node/npm is installed
  if (command === "npx") {
    return findOnPath("npx") || findOnPath("npm");
  }

  // Absolute paths - just check if file exists
  if (path.isAbsolute(command)) {
    return fs.existsSync(command);
  }

  // Check workspace-relative path if workspace is open
  try {
    const folders = vscode.workspace.workspaceFolders;
    const hasPathSep = command.includes("/") || command.includes("\\");
    if (folders && hasPathSep) {
      for (const folder of folders) {
        const localPath = path.resolve(folder.uri.fsPath, command);
        if (fs.existsSync(localPath)) {
          const stat = fs.statSync(localPath);
          if (stat.isFile()) {
            if (process.platform === "win32") {
              const pathext = (
                process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD;.JS;.TS;.MJS"
              )
                .toLowerCase()
                .split(";");
              const ext = path.extname(localPath).toLowerCase();
              if (pathext.includes(ext) || ext === "") {
                return true;
              }
              for (const pe of pathext) {
                if (pe && fs.existsSync(localPath + pe)) {
                  return true;
                }
              }
            } else {
              // POSIX: check executable bits (user, group, or others)
              if ((stat.mode & 0o111) !== 0) {
                return true;
              }
            }
          }
        }
      }
    }
  } catch {}

  // Check standard PATH using a filesystem scan (no subprocess)
  if (findOnPath(command)) {
    return true;
  }

  // Check in known global bin directories
  const binPaths = getGlobalBinPaths();
  for (const binPath of binPaths) {
    try {
      const isWindows = process.platform === "win32";
      // Try with .cmd extension on Windows (npm/npx wrapper scripts)
      const fullPath = path.join(
        binPath,
        isWindows ? `${command}.cmd` : command
      );
      if (fs.existsSync(fullPath)) return true;

      // On Windows, also check .exe and .bat extensions
      if (isWindows) {
        if (
          fs.existsSync(path.join(binPath, `${command}.exe`)) ||
          fs.existsSync(path.join(binPath, `${command}.bat`))
        ) {
          return true;
        }
      }
    } catch {}
  }

  return false;
}
