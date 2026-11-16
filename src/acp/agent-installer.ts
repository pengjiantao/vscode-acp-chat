import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import spawn from "cross-spawn";
import * as vscode from "vscode";
import {
  detectArchiveFormat,
  downloadToFile,
  extractArchive,
  readMagicBytes,
  safeResolveWithin,
} from "./archive-utils.js";
import type { ExtractLimits } from "./archive-utils.js";
import type {
  AgentDistribution,
  BinaryTarget,
  NpxDistribution,
  RegistryAgentEntry,
  UvxDistribution,
} from "./registry.js";
import { getGlobalBinPaths, getShellPath } from "../utils/bin-paths.js";

export interface InstalledAgentMetadata {
  name: string;
  description: string;
  homepage?: string;
  repository?: string;
}

export interface InstalledVersionRecord {
  version: string;
  distributionType: "binary" | "npx" | "uvx";
  platformTarget?: string;
  /** Relative path within versionDir (for binary/uvx) or fallback node executable path (for npx) */
  command: string;
  /** Relative path within versionDir to JS entry script for npx installs */
  entryScript?: string;
  args: string[];
  env?: Record<string, string>;
  installedAt: number;
  metadata?: InstalledAgentMetadata;
}

export interface AgentInstallManifest {
  id: string;
  currentVersion: string;
  /** Ordered most recent to oldest, capped at 1 entry */
  previousVersions: string[];
  versions: Record<string, InstalledVersionRecord>;
  /** Version directory names deferred due to EBUSY/EPERM lock (e.g. Windows running process) */
  pendingCleanup?: string[];
}

export interface HostPlatformInfo {
  platform: NodeJS.Platform;
  arch: string;
  isMusl: boolean;
}

export type SelectedDistribution =
  | { type: "binary"; targetKey: string; target: BinaryTarget }
  | { type: "npx"; npx: NpxDistribution }
  | { type: "uvx"; uvx: UvxDistribution };

export type CommandExecFn = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
  }
) => Promise<{ stdout: string; stderr: string }>;

export interface InstallProgressCallbacks {
  report?: (update: { message?: string; increment?: number }) => void;
  token?: vscode.CancellationToken;
}

export interface InstallExtractLimits {
  maxTotalBytes: number;
  maxFiles: number;
}

export interface AgentInstallerOptions {
  storagePath: string;
  platformInfo?: HostPlatformInfo;
  resolveCommand?: (cmd: string) => string | undefined;
  execCommand?: CommandExecFn;
  /** Override version directory removal for testing EBUSY/EPERM deferred cleanup */
  removeVersionDir?: (targetDir: string) => Promise<void>;
  onBeforeReplaceAgent?: (agentId: string) => Promise<void> | void;
  onAfterCleanupAgent?: (agentId: string) => void;
  /** Return version names currently used by live sessions/processes so they are deferred rather than deleted */
  getActiveVersions?: (agentId: string) => ReadonlySet<string> | string[];
  /** Resolve extraction caps for checksum-verified binary archives */
  getInstallExtractLimits?: () => InstallExtractLimits;
  lockTimeoutMs?: number;
  lockHeartbeatMs?: number;
  lockStaleMs?: number;
}

const LOCK_STALE_MS = 10 * 60 * 1000;
const LOCK_HEARTBEAT_MS = 10_000;
const LOCK_DEAD_PID_GRACE_MS = 2_000;
const LOCK_TIMEOUT_MS = 15_000;

/**
 * Raised extraction caps for SHA-256 verified registry binary archives. Agents
 * that bundle a full runtime easily exceed the generic 512 MB / 10k-file
 * defaults, but a checksum-verified archive is still capped as a
 * decompression-bomb guard. Unverified archives keep the generic defaults.
 */
export const DEFAULT_MAX_EXTRACT_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MAX_EXTRACT_FILES = 100_000;

/** Clamp a configured limit to a positive integer, falling back on bad input. */
export function resolvePositiveLimit(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/** Read managed-agent extraction caps from VS Code configuration. */
export function readInstallExtractLimits(): InstallExtractLimits {
  const config = vscode.workspace.getConfiguration("vscode-acp-chat");
  return {
    maxTotalBytes: config.get<number>(
      "maxExtractBytes",
      DEFAULT_MAX_EXTRACT_BYTES
    ),
    maxFiles: config.get<number>("maxExtractFiles", DEFAULT_MAX_EXTRACT_FILES),
  };
}

/**
 * Only checksum-verified archives get the raised, user-configurable caps. An
 * archive without sha256 is indistinguishable from an untrusted source, so it
 * falls back to the conservative generic extractArchive defaults.
 */
export function resolveInstallLimits(
  sha256: string | undefined,
  raw: InstallExtractLimits
): ExtractLimits | undefined {
  if (!sha256) {
    return undefined;
  }
  return {
    maxTotalBytes: resolvePositiveLimit(
      raw.maxTotalBytes,
      DEFAULT_MAX_EXTRACT_BYTES
    ),
    maxFiles: resolvePositiveLimit(raw.maxFiles, DEFAULT_MAX_EXTRACT_FILES),
  };
}

interface LockOwnerInfo {
  pid?: number;
  acquiredAt?: number;
  heartbeatAt?: number;
}

function isProcessAlive(pid: unknown): boolean | undefined {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: string }).code
        : undefined;
    if (code === "ESRCH") {
      return false;
    }
    if (code === "EPERM") {
      return true;
    }
    return undefined;
  }
}

/**
 * Compare two numeric dotted version strings (supports 3-part semver and calver e.g. 2026.11.11).
 * Returns > 0 if `a > b`, < 0 if `a < b`, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const partsA = a.split(".").map((n) => parseInt(n, 10) || 0);
  const partsB = b.split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va > vb) {
      return 1;
    }
    if (va < vb) {
      return -1;
    }
  }
  return 0;
}

/**
 * Detect whether the current Linux runtime uses musl libc (Alpine, etc.).
 */
export function detectIsMusl(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const report = process.report?.getReport?.() as
      { header?: { glibcVersionRuntime?: string } } | undefined;
    if (report?.header) {
      return !report.header.glibcVersionRuntime;
    }
  } catch {
    // ignore report lookup errors
  }
  try {
    const libEntries = fs.readdirSync("/lib");
    return libEntries.some((name) => name.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

export function getHostPlatformInfo(): HostPlatformInfo {
  return {
    platform: process.platform,
    arch: process.arch,
    isMusl: detectIsMusl(),
  };
}

/**
 * Return ordered binary platform target keys acceptable on the given host platform.
 * Strictly avoids falling back from musl to glibc on Linux.
 */
export function getCandidatePlatformKeys(info: HostPlatformInfo): string[] {
  const archMap: Record<string, string | undefined> = {
    x64: "x86_64",
    arm64: "aarch64",
  };
  const mappedArch = archMap[info.arch];
  if (!mappedArch) {
    return [];
  }

  if (info.platform === "darwin") {
    return mappedArch === "aarch64"
      ? ["darwin-aarch64", "darwin-x86_64"]
      : ["darwin-x86_64"];
  }

  if (info.platform === "win32") {
    return mappedArch === "aarch64"
      ? ["windows-aarch64", "windows-x86_64"]
      : ["windows-x86_64"];
  }

  if (info.platform === "linux") {
    return info.isMusl ? [`linux-${mappedArch}-musl`] : [`linux-${mappedArch}`];
  }

  return [];
}

/**
 * Select the best supported distribution strategy for an agent: `binary` > `npx` > `uvx`.
 */
export function selectDistribution(
  distribution: AgentDistribution,
  platformInfo: HostPlatformInfo = getHostPlatformInfo()
): SelectedDistribution | null {
  if (distribution.binary) {
    const candidates = getCandidatePlatformKeys(platformInfo);
    for (const key of candidates) {
      const target = distribution.binary[key];
      if (target) {
        return { type: "binary", targetKey: key, target };
      }
    }
  }

  if (distribution.npx) {
    return { type: "npx", npx: distribution.npx };
  }

  if (distribution.uvx) {
    return { type: "uvx", uvx: distribution.uvx };
  }

  return null;
}

/**
 * Parse a potentially scoped npm package spec (`@scope/pkg@1.2.3`, `@scope/pkg`, `pkg@1.2.3`, `pkg`).
 */
export function parseNpmPackageSpec(
  rawSpec: string,
  fallbackVersion: string
): { packageName: string; installSpec: string } {
  const trimmed = rawSpec.trim();
  if (trimmed.startsWith("@")) {
    const secondAt = trimmed.indexOf("@", 1);
    if (secondAt > 1) {
      return {
        packageName: trimmed.slice(0, secondAt),
        installSpec: trimmed,
      };
    }
    return {
      packageName: trimmed,
      installSpec: `${trimmed}@${fallbackVersion}`,
    };
  }

  const atIdx = trimmed.indexOf("@");
  if (atIdx > 0) {
    return {
      packageName: trimmed.slice(0, atIdx),
      installSpec: trimmed,
    };
  }
  return {
    packageName: trimmed,
    installSpec: `${trimmed}@${fallbackVersion}`,
  };
}

/**
 * Parse a uvx package spec (handles both `pkg==1.0.0` and registry `pkg@1.0.0` variants).
 */
export function parseUvxPackageSpec(
  rawSpec: string,
  fallbackVersion: string
): { packageBase: string; installSpec: string } {
  const trimmed = rawSpec.trim();
  // Registry sometimes uses npm-style `pkg@1.2.3` for uvx packages
  const atMatch = /^([A-Za-z0-9_.-]+)@([0-9][A-Za-z0-9_.-]*)$/.exec(trimmed);
  if (atMatch) {
    return {
      packageBase: atMatch[1],
      installSpec: `${atMatch[1]}==${atMatch[2]}`,
    };
  }

  const sepMatch = /^([A-Za-z0-9_.-]+)(==|>=|<=|~=|!=|===)/.exec(trimmed);
  if (sepMatch) {
    return {
      packageBase: sepMatch[1],
      installSpec: trimmed,
    };
  }

  return {
    packageBase: trimmed,
    installSpec: `${trimmed}==${fallbackVersion}`,
  };
}

/**
 * Resolve an executable path across shell PATH and common global tool locations.
 */
export function defaultResolveCommand(command: string): string | undefined {
  if (!command) {
    return undefined;
  }

  if (path.isAbsolute(command)) {
    return fs.existsSync(command) ? command : undefined;
  }

  const shellPath = getShellPath();
  const pathDirs = shellPath ? shellPath.split(path.delimiter) : [];
  const searchDirs = Array.from(new Set([...pathDirs, ...getGlobalBinPaths()]));

  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];

  for (const dir of searchDirs) {
    if (!dir) {
      continue;
    }
    const candidateBase = path.join(dir, command);
    if (process.platform === "win32") {
      if (fs.existsSync(candidateBase)) {
        try {
          if (fs.statSync(candidateBase).isFile()) {
            return candidateBase;
          }
        } catch {
          // continue
        }
      }
      for (const ext of extensions) {
        const full = candidateBase + ext.toLowerCase();
        const fullUpper = candidateBase + ext.toUpperCase();
        for (const p of [full, fullUpper]) {
          if (fs.existsSync(p)) {
            try {
              if (fs.statSync(p).isFile()) {
                return p;
              }
            } catch {
              // continue
            }
          }
        }
      }
    } else if (fs.existsSync(candidateBase)) {
      try {
        if (fs.statSync(candidateBase).isFile()) {
          return candidateBase;
        }
      } catch {
        // continue
      }
    }
  }

  return undefined;
}

async function defaultExecCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
  }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = (): void => {
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill();
      cleanup();
      reject(new Error("Installation cancelled"));
    };

    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new Error(
            `${path.basename(command)} exited with code ${code}${
              stderr.trim() ? `: ${stderr.trim()}` : ""
            }`
          )
        );
      }
    });
  });
}

function isBusyFsError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return false;
  }
  const code = (err as { code?: string }).code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${crypto.randomUUID()}`;
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fs.promises.rename(tmp, filePath);
}

/**
 * Manages isolated agent downloads, updates, uninstalls, launch path resolution,
 * and automatic retention of at most 1 recent previous version.
 */
export class AgentInstaller {
  private readonly storagePath: string;
  private readonly platformInfo: HostPlatformInfo;
  private readonly resolveCommand: (cmd: string) => string | undefined;
  private readonly execCommand: CommandExecFn;
  private readonly removeVersionDir: (targetDir: string) => Promise<void>;
  private readonly onBeforeReplaceAgent?: (
    agentId: string
  ) => Promise<void> | void;
  private readonly onAfterCleanupAgent?: (agentId: string) => void;
  private readonly getActiveVersions?: (
    agentId: string
  ) => ReadonlySet<string> | string[];
  private readonly getInstallExtractLimits: () => InstallExtractLimits;
  private readonly lockTimeoutMs: number;
  private readonly lockHeartbeatMs: number;
  private readonly lockStaleMs: number;

  private readonly inFlightInstalls = new Map<
    string,
    Promise<InstalledVersionRecord>
  >();

  constructor(options: AgentInstallerOptions) {
    this.storagePath = options.storagePath;
    this.platformInfo = options.platformInfo ?? getHostPlatformInfo();
    this.resolveCommand = options.resolveCommand ?? defaultResolveCommand;
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.removeVersionDir =
      options.removeVersionDir ??
      ((targetDir: string) =>
        fs.promises.rm(targetDir, { recursive: true, force: true }));
    this.onBeforeReplaceAgent = options.onBeforeReplaceAgent;
    this.onAfterCleanupAgent = options.onAfterCleanupAgent;
    this.getActiveVersions = options.getActiveVersions;
    this.getInstallExtractLimits =
      options.getInstallExtractLimits ??
      (() => ({
        maxTotalBytes: DEFAULT_MAX_EXTRACT_BYTES,
        maxFiles: DEFAULT_MAX_EXTRACT_FILES,
      }));
    this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.lockHeartbeatMs = options.lockHeartbeatMs ?? LOCK_HEARTBEAT_MS;
    this.lockStaleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  }

  get agentsRootDir(): string {
    return path.join(this.storagePath, "agents");
  }

  getAgentDir(agentId: string): string {
    return path.join(this.agentsRootDir, agentId);
  }

  getManifestPath(agentId: string): string {
    return path.join(this.getAgentDir(agentId), "install.json");
  }

  getVersionsDir(agentId: string): string {
    return path.join(this.getAgentDir(agentId), "versions");
  }

  getVersionDir(agentId: string, version: string): string {
    return path.join(this.getVersionsDir(agentId), version);
  }

  getHostPlatform(): HostPlatformInfo {
    return this.platformInfo;
  }

  isPlatformSupported(entry: RegistryAgentEntry): boolean {
    return selectDistribution(entry.distribution, this.platformInfo) !== null;
  }

  getSelectedDistribution(
    entry: RegistryAgentEntry
  ): SelectedDistribution | null {
    return selectDistribution(entry.distribution, this.platformInfo);
  }

  getManifest(agentId: string): AgentInstallManifest | null {
    const manifestPath = this.getManifestPath(agentId);
    try {
      if (!fs.existsSync(manifestPath)) {
        return null;
      }
      const raw = fs.readFileSync(manifestPath, "utf8");
      const parsed = JSON.parse(raw) as AgentInstallManifest;
      if (!parsed || typeof parsed !== "object" || !parsed.versions) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  listInstalledAgentIds(): string[] {
    try {
      if (!fs.existsSync(this.agentsRootDir)) {
        return [];
      }
      return fs
        .readdirSync(this.agentsRootDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .filter((id) => {
          const manifest = this.getManifest(id);
          return Boolean(manifest?.currentVersion);
        });
    } catch {
      return [];
    }
  }

  /**
   * Resolve runtime command/args/env for an installed registry agent.
   * Returns null if not installed or its entry binary/script is missing on disk.
   */
  resolveLaunchConfig(agentId: string): {
    version: string;
    distributionType: "binary" | "npx" | "uvx";
    command: string;
    args: string[];
    env?: Record<string, string>;
    metadata?: InstalledAgentMetadata;
  } | null {
    const manifest = this.getManifest(agentId);
    if (!manifest || !manifest.currentVersion) {
      return null;
    }
    const record = manifest.versions[manifest.currentVersion];
    if (!record) {
      return null;
    }

    const versionDir = this.getVersionDir(agentId, record.version);
    if (record.distributionType === "npx" && record.entryScript) {
      const entryAbs = path.resolve(versionDir, record.entryScript);
      if (!fs.existsSync(entryAbs)) {
        return null;
      }
      const liveNode =
        this.resolveCommand("node") ??
        (record.command && fs.existsSync(record.command)
          ? record.command
          : undefined);
      if (!liveNode) {
        return null;
      }
      return {
        version: record.version,
        distributionType: "npx",
        command: liveNode,
        args: [entryAbs, ...record.args],
        env: record.env,
        metadata: record.metadata,
      };
    }

    const execAbs = path.isAbsolute(record.command)
      ? record.command
      : path.resolve(versionDir, record.command);
    if (!fs.existsSync(execAbs)) {
      return null;
    }

    return {
      version: record.version,
      distributionType: record.distributionType,
      command: execAbs,
      args: [...record.args],
      env: record.env,
      metadata: record.metadata,
    };
  }

  /**
   * Download and install (or update / repair) a registry agent into isolated plugin storage.
   * Automatically keeps at most 1 recent previous version and cleans up older versions.
   */
  async installOrUpdate(
    entry: RegistryAgentEntry,
    progress?: InstallProgressCallbacks
  ): Promise<InstalledVersionRecord> {
    const existing = this.inFlightInstalls.get(entry.id);
    if (existing) {
      return existing;
    }

    const promise = this.runLockedInstall(entry, progress).finally(() => {
      this.inFlightInstalls.delete(entry.id);
    });
    this.inFlightInstalls.set(entry.id, promise);
    return promise;
  }

  /**
   * Uninstall a managed registry agent and remove all installed versions.
   */
  async uninstallAgent(agentId: string): Promise<void> {
    await this.onBeforeReplaceAgent?.(agentId);

    await this.withAgentLock(agentId, async () => {
      const manifest = this.getManifest(agentId);
      const versionsDir = this.getVersionsDir(agentId);
      const pending: string[] = [];

      if (fs.existsSync(versionsDir)) {
        const dirs = await fs.promises.readdir(versionsDir, {
          withFileTypes: true,
        });
        for (const d of dirs) {
          const target = path.join(versionsDir, d.name);
          try {
            await this.removeVersionDir(target);
          } catch (err) {
            if (isBusyFsError(err)) {
              pending.push(d.name);
            } else {
              throw err;
            }
          }
        }
      }

      if (pending.length === 0) {
        await fs.promises
          .rm(this.getAgentDir(agentId), { recursive: true, force: true })
          .catch(() => {});
      } else {
        const clearedManifest: AgentInstallManifest = {
          id: agentId,
          currentVersion: "",
          previousVersions: [],
          versions: manifest?.versions ?? {},
          pendingCleanup: pending,
        };
        await atomicWriteJson(this.getManifestPath(agentId), clearedManifest);
      }

      this.onAfterCleanupAgent?.(agentId);
    });
  }

  /**
   * Retry cleanup of any deferred `pendingCleanup` directories and stale staging directories.
   */
  async retryPendingCleanups(targetAgentId?: string): Promise<void> {
    try {
      if (!fs.existsSync(this.agentsRootDir)) {
        return;
      }
      const agentIds = targetAgentId
        ? [targetAgentId]
        : (
            await fs.promises.readdir(this.agentsRootDir, {
              withFileTypes: true,
            })
          )
            .filter((d) => d.isDirectory() && !d.name.startsWith("."))
            .map((d) => d.name);

      for (const agentId of agentIds) {
        await this.cleanupSingleAgentLeftovers(agentId);
      }
    } catch {
      // Best-effort background cleanup
    }
  }

  private async cleanupSingleAgentLeftovers(agentId: string): Promise<void> {
    const agentDir = this.getAgentDir(agentId);
    if (!fs.existsSync(agentDir)) {
      return;
    }

    // Never interfere while an install lock is actively held
    if (fs.existsSync(path.join(agentDir, ".install.lock"))) {
      return;
    }

    // Remove leftover .staging-* dirs
    try {
      const topEntries = await fs.promises.readdir(agentDir, {
        withFileTypes: true,
      });
      for (const e of topEntries) {
        if (e.name.startsWith(".staging-") || e.name.startsWith(".download-")) {
          await fs.promises
            .rm(path.join(agentDir, e.name), { recursive: true, force: true })
            .catch(() => {});
        }
      }
    } catch {
      // ignore
    }

    const manifest = this.getManifest(agentId);
    if (!manifest) {
      return;
    }

    const keepSet = new Set<string>(
      [manifest.currentVersion, ...(manifest.previousVersions ?? [])].filter(
        Boolean
      )
    );
    const activeSet = this.getActiveVersionSet(agentId);
    const pendingSet = new Set<string>(manifest.pendingCleanup ?? []);
    const versionsDir = this.getVersionsDir(agentId);
    const stillPending: string[] = [];

    if (fs.existsSync(versionsDir)) {
      const versionDirs = await fs.promises.readdir(versionsDir, {
        withFileTypes: true,
      });
      for (const d of versionDirs) {
        if (d.isDirectory() && !keepSet.has(d.name)) {
          pendingSet.add(d.name);
        }
      }
    }

    for (const ver of pendingSet) {
      if (keepSet.has(ver)) {
        continue;
      }
      if (activeSet.has(ver)) {
        stillPending.push(ver);
        continue;
      }
      const dirPath = this.getVersionDir(agentId, ver);
      if (!fs.existsSync(dirPath)) {
        continue;
      }
      try {
        await this.removeVersionDir(dirPath);
      } catch (err) {
        if (isBusyFsError(err)) {
          stillPending.push(ver);
        }
      }
    }

    if (!manifest.currentVersion && stillPending.length === 0) {
      await fs.promises
        .rm(agentDir, { recursive: true, force: true })
        .catch(() => {});
      return;
    }

    if (
      JSON.stringify(stillPending) !==
      JSON.stringify(manifest.pendingCleanup ?? [])
    ) {
      const prunedVersions: Record<string, InstalledVersionRecord> = {};
      for (const k of keepSet) {
        if (manifest.versions[k]) {
          prunedVersions[k] = manifest.versions[k];
        }
      }
      await atomicWriteJson(this.getManifestPath(agentId), {
        ...manifest,
        versions: prunedVersions,
        pendingCleanup: stillPending.length > 0 ? stillPending : undefined,
      } satisfies AgentInstallManifest);
    }
  }

  private async runLockedInstall(
    entry: RegistryAgentEntry,
    progress?: InstallProgressCallbacks
  ): Promise<InstalledVersionRecord> {
    const selected = selectDistribution(entry.distribution, this.platformInfo);
    if (!selected) {
      throw new Error(
        `Agent "${entry.name}" has no supported installation distribution for ${this.platformInfo.platform}/${this.platformInfo.arch}.`
      );
    }

    return this.withAgentLock(entry.id, async () => {
      const abortController = new AbortController();
      const cancelSub = progress?.token?.onCancellationRequested(() => {
        abortController.abort();
      });

      try {
        if (progress?.token?.isCancellationRequested) {
          throw new Error("Installation cancelled");
        }

        const priorManifest = this.getManifest(entry.id);
        const metadata: InstalledAgentMetadata = {
          name: entry.name,
          description: entry.description,
          homepage: entry.website || entry.repository,
          repository: entry.repository,
        };

        let record: InstalledVersionRecord;
        if (selected.type === "binary") {
          record = await this.installBinary(
            entry,
            selected.targetKey,
            selected.target,
            metadata,
            abortController.signal,
            progress
          );
        } else if (selected.type === "npx") {
          record = await this.installNpx(
            entry,
            selected.npx,
            metadata,
            abortController.signal,
            progress
          );
        } else {
          record = await this.installUvxInPlace(
            entry,
            selected.uvx,
            metadata,
            abortController.signal,
            progress
          );
        }

        await this.commitVersionAndCleanupOld(entry.id, record, priorManifest);
        await this.onBeforeReplaceAgent?.(entry.id);
        // After potentially terminating an idle old process, retry any deferred cleanup immediately.
        await this.cleanupUnlockedPendingInCurrentLock(entry.id);

        return record;
      } finally {
        cancelSub?.dispose();
      }
    });
  }

  private async installBinary(
    entry: RegistryAgentEntry,
    targetKey: string,
    target: BinaryTarget,
    metadata: InstalledAgentMetadata,
    signal: AbortSignal,
    progress?: InstallProgressCallbacks
  ): Promise<InstalledVersionRecord> {
    const agentDir = this.getAgentDir(entry.id);
    const stagingDir = path.join(agentDir, `.staging-${crypto.randomUUID()}`);
    const downloadPath = path.join(
      agentDir,
      `.download-${crypto.randomUUID()}`
    );

    await fs.promises.mkdir(stagingDir, { recursive: true });

    try {
      progress?.report?.({
        message: `Downloading ${entry.name} v${entry.version}...`,
      });

      let lastReportedPct = 0;
      const limits = resolveInstallLimits(
        target.sha256,
        this.getInstallExtractLimits()
      );
      const dl = await downloadToFile(target.archive, downloadPath, {
        expectedSha256: target.sha256,
        // Keep the compressed-download cap in step with the extraction cap so
        // a raised maxExtractBytes is not blocked by the generic 1 GiB default.
        maxBytes: limits?.maxTotalBytes,
        signal,
        onProgress: (downloaded, total) => {
          if (total && total > 0) {
            const pct = Math.min(80, Math.floor((downloaded / total) * 80));
            const delta = pct - lastReportedPct;
            if (delta >= 5) {
              lastReportedPct = pct;
              progress?.report?.({
                increment: delta,
                message: `Downloading ${entry.name} v${entry.version} (${Math.round((downloaded / 1024 / 1024) * 10) / 10} MB)...`,
              });
            }
          }
        },
      });

      progress?.report?.({
        message: `Extracting ${entry.name} v${entry.version}...`,
      });

      const magic = await readMagicBytes(downloadPath, 16);
      const format = detectArchiveFormat(dl.finalUrl, dl.contentType, magic);
      const cleanCmd = target.cmd.replace(/^\.\//, "");

      if (format === "raw") {
        const rawTargetName = path.basename(cleanCmd);
        const destExec = safeResolveWithin(stagingDir, rawTargetName);
        await fs.promises.mkdir(path.dirname(destExec), { recursive: true });
        await fs.promises.rename(downloadPath, destExec);
      } else {
        await extractArchive(downloadPath, stagingDir, format, limits);
        await fs.promises.rm(downloadPath, { force: true }).catch(() => {});
      }

      const resolvedRelativeCmd = await this.locateBinaryCommand(
        stagingDir,
        cleanCmd
      );
      const resolvedAbsExec = safeResolveWithin(
        stagingDir,
        resolvedRelativeCmd
      );
      if (process.platform !== "win32") {
        await fs.promises.chmod(resolvedAbsExec, 0o755);
      }

      await this.promoteStagingDir(entry.id, entry.version, stagingDir);

      return {
        version: entry.version,
        distributionType: "binary",
        platformTarget: targetKey,
        command: resolvedRelativeCmd,
        args: [...(target.args ?? [])],
        env: target.env,
        installedAt: Date.now(),
        metadata,
      };
    } catch (err) {
      await fs.promises.rm(downloadPath, { force: true }).catch(() => {});
      await fs.promises
        .rm(stagingDir, { recursive: true, force: true })
        .catch(() => {});
      throw err;
    }
  }

  private async locateBinaryCommand(
    stagingDir: string,
    cleanCmd: string
  ): Promise<string> {
    if (formatRelativeCmdCheck(stagingDir, cleanCmd)) {
      return cleanCmd;
    }

    const baseName = path.basename(cleanCmd);
    if (formatRelativeCmdCheck(stagingDir, baseName)) {
      return baseName;
    }

    // Check single top-level wrapper directory inside extracted archive
    const entries = await fs.promises.readdir(stagingDir, {
      withFileTypes: true,
    });
    const nonMetaDirs = entries.filter(
      (e) => e.isDirectory() && e.name !== "__MACOSX"
    );
    if (nonMetaDirs.length === 1) {
      const topDir = nonMetaDirs[0].name;
      const wrappedRel = path.posix.join(topDir, cleanCmd.replace(/\\/g, "/"));
      if (formatRelativeCmdCheck(stagingDir, wrappedRel)) {
        return wrappedRel;
      }
      const wrappedBase = path.posix.join(topDir, baseName);
      if (formatRelativeCmdCheck(stagingDir, wrappedBase)) {
        return wrappedBase;
      }
    }

    throw new Error(
      `Executable "${cleanCmd}" was not found in extracted archive`
    );
  }

  private async installNpx(
    entry: RegistryAgentEntry,
    npx: NpxDistribution,
    metadata: InstalledAgentMetadata,
    signal: AbortSignal,
    progress?: InstallProgressCallbacks
  ): Promise<InstalledVersionRecord> {
    const npmPath = this.resolveCommand("npm");
    const nodePath = this.resolveCommand("node");
    if (!npmPath || !nodePath) {
      throw new Error(
        `This agent requires Node.js / npm to install. Please install Node.js and ensure "node" and "npm" are available on your PATH.`
      );
    }

    const { packageName, installSpec } = parseNpmPackageSpec(
      npx.package,
      entry.version
    );
    const stagingDir = path.join(
      this.getAgentDir(entry.id),
      `.staging-${crypto.randomUUID()}`
    );

    await fs.promises.mkdir(stagingDir, { recursive: true });
    try {
      await fs.promises.writeFile(
        path.join(stagingDir, "package.json"),
        JSON.stringify({ name: "acp-agent-sandbox", private: true }, null, 2),
        "utf8"
      );

      progress?.report?.({
        message: `Installing ${entry.name} v${entry.version} via npm...`,
      });

      await this.execCommand(
        npmPath,
        [
          "install",
          "--prefix",
          stagingDir,
          "--no-save",
          "--no-audit",
          "--no-fund",
          installSpec,
        ],
        { cwd: stagingDir, signal }
      );

      const entryScript = await this.resolveNpmPackageEntryScript(
        stagingDir,
        packageName
      );

      await this.promoteStagingDir(entry.id, entry.version, stagingDir);

      return {
        version: entry.version,
        distributionType: "npx",
        command: nodePath,
        entryScript,
        args: [...(npx.args ?? [])],
        env: npx.env,
        installedAt: Date.now(),
        metadata,
      };
    } catch (err) {
      await fs.promises
        .rm(stagingDir, { recursive: true, force: true })
        .catch(() => {});
      throw err;
    }
  }

  private async resolveNpmPackageEntryScript(
    rootDir: string,
    packageName: string
  ): Promise<string> {
    const pkgDir = path.join(
      rootDir,
      "node_modules",
      ...packageName.split("/")
    );
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJsonPath)) {
      throw new Error(
        `Installed package "${packageName}" missing package.json at ${pkgJsonPath}`
      );
    }

    const pkgJson = JSON.parse(
      await fs.promises.readFile(pkgJsonPath, "utf8")
    ) as { bin?: string | Record<string, string> };

    let binRel: string | undefined;
    if (typeof pkgJson.bin === "string") {
      binRel = pkgJson.bin;
    } else if (pkgJson.bin && typeof pkgJson.bin === "object") {
      const unscoped = packageName.includes("/")
        ? packageName.split("/")[1]
        : packageName;
      const keys = Object.keys(pkgJson.bin);
      if (pkgJson.bin[packageName]) {
        binRel = pkgJson.bin[packageName];
      } else if (pkgJson.bin[unscoped]) {
        binRel = pkgJson.bin[unscoped];
      } else if (keys.length === 1) {
        binRel = pkgJson.bin[keys[0]];
      } else if (keys.length > 0) {
        binRel = pkgJson.bin[keys[0]];
      }
    }

    if (!binRel) {
      throw new Error(
        `Installed package "${packageName}" does not define a bin entry`
      );
    }

    const absEntry = path.resolve(pkgDir, binRel);
    const resolvedRoot = path.resolve(rootDir);
    const relToVersion = path.relative(resolvedRoot, absEntry);
    if (
      relToVersion.startsWith("..") ||
      path.isAbsolute(relToVersion) ||
      !fs.existsSync(absEntry)
    ) {
      throw new Error(
        `Resolved npm bin entry does not exist safely inside version dir: ${absEntry}`
      );
    }

    return relToVersion.replace(/\\/g, "/");
  }

  /**
   * Install a Python uvx package directly into the final version directory.
   * Staging-and-rename breaks Python venv shebangs and Windows .exe trampolines.
   */
  private async installUvxInPlace(
    entry: RegistryAgentEntry,
    uvx: UvxDistribution,
    metadata: InstalledAgentMetadata,
    signal: AbortSignal,
    progress?: InstallProgressCallbacks
  ): Promise<InstalledVersionRecord> {
    const uvPath = this.resolveCommand("uv");
    if (!uvPath) {
      throw new Error(
        `This agent requires "uv" to install. Please install uv and ensure it is available on your PATH.`
      );
    }

    const { packageBase, installSpec } = parseUvxPackageSpec(
      uvx.package,
      entry.version
    );
    const finalVersionDir = this.getVersionDir(entry.id, entry.version);
    const toolsDir = path.join(finalVersionDir, "tools");
    const binDir = path.join(finalVersionDir, "bin");

    // Clean any incomplete or broken target dir before in-place install
    if (fs.existsSync(finalVersionDir)) {
      await fs.promises.rm(finalVersionDir, { recursive: true, force: true });
    }
    await fs.promises.mkdir(toolsDir, { recursive: true });
    await fs.promises.mkdir(binDir, { recursive: true });

    try {
      progress?.report?.({
        message: `Installing ${entry.name} v${entry.version} via uv...`,
      });

      await this.execCommand(
        uvPath,
        ["tool", "install", "--force", installSpec],
        {
          cwd: finalVersionDir,
          env: {
            UV_TOOL_DIR: toolsDir,
            UV_TOOL_BIN_DIR: binDir,
          },
          signal,
        }
      );

      const binFile = await this.pickUvxExecutable(
        binDir,
        packageBase,
        entry.id
      );
      const relCommand = path.posix.join("bin", binFile);

      return {
        version: entry.version,
        distributionType: "uvx",
        command: relCommand,
        args: [...(uvx.args ?? [])],
        env: uvx.env,
        installedAt: Date.now(),
        metadata,
      };
    } catch (err) {
      await fs.promises
        .rm(finalVersionDir, { recursive: true, force: true })
        .catch(() => {});
      throw err;
    }
  }

  private async pickUvxExecutable(
    binDir: string,
    packageBase: string,
    agentId: string
  ): Promise<string> {
    if (!fs.existsSync(binDir)) {
      throw new Error(`uv tool install produced no bin directory at ${binDir}`);
    }
    const entries = await fs.promises.readdir(binDir, { withFileTypes: true });
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    if (files.length === 0) {
      throw new Error(`uv tool install produced no executable in ${binDir}`);
    }

    const normalize = (s: string): string =>
      s
        .toLowerCase()
        .replace(/\.(exe|cmd|bat)$/i, "")
        .replace(/_/g, "-");

    const preferredNames = [normalize(packageBase), normalize(agentId)];
    for (const target of preferredNames) {
      const exact = files.find((f) => normalize(f) === target);
      if (exact) {
        return exact;
      }
    }

    if (process.platform === "win32") {
      const exe = files.find((f) => f.toLowerCase().endsWith(".exe"));
      if (exe) {
        return exe;
      }
    }

    return files[0];
  }

  private async promoteStagingDir(
    agentId: string,
    version: string,
    stagingDir: string
  ): Promise<void> {
    const finalVersionDir = this.getVersionDir(agentId, version);
    await fs.promises.mkdir(this.getVersionsDir(agentId), { recursive: true });

    if (fs.existsSync(finalVersionDir)) {
      const staleDir = path.join(
        this.getAgentDir(agentId),
        `.staging-old-${crypto.randomUUID()}`
      );
      await fs.promises.rename(finalVersionDir, staleDir);
      try {
        await fs.promises.rename(stagingDir, finalVersionDir);
      } catch (err) {
        await fs.promises.rename(staleDir, finalVersionDir).catch(() => {});
        throw err;
      }
      void fs.promises
        .rm(staleDir, { recursive: true, force: true })
        .catch(() => {});
      return;
    }

    await fs.promises.rename(stagingDir, finalVersionDir);
  }

  /**
   * Update `install.json`, retain at most 1 most recent previous version,
   * and remove older version directories (deferring EBUSY/EPERM locks to `pendingCleanup`).
   */
  private async commitVersionAndCleanupOld(
    agentId: string,
    record: InstalledVersionRecord,
    priorManifest: AgentInstallManifest | null
  ): Promise<void> {
    const targetVersion = record.version;
    const priorQueue = [
      ...(priorManifest?.currentVersion &&
      priorManifest.currentVersion !== targetVersion
        ? [priorManifest.currentVersion]
        : []),
      ...(priorManifest?.previousVersions ?? []).filter(
        (v) => v !== targetVersion && v !== priorManifest?.currentVersion
      ),
    ];

    const keptPrevious = priorQueue.slice(0, 1);
    const keepSet = new Set([targetVersion, ...keptPrevious]);

    const versionsToRemove = new Set<string>(priorQueue.slice(1));
    for (const v of priorManifest?.pendingCleanup ?? []) {
      if (!keepSet.has(v)) {
        versionsToRemove.add(v);
      }
    }

    const versionsDir = this.getVersionsDir(agentId);
    if (fs.existsSync(versionsDir)) {
      const diskEntries = await fs.promises.readdir(versionsDir, {
        withFileTypes: true,
      });
      for (const entry of diskEntries) {
        if (entry.isDirectory() && !keepSet.has(entry.name)) {
          versionsToRemove.add(entry.name);
        }
      }
    }

    const nextVersions: Record<string, InstalledVersionRecord> = {};
    if (priorManifest?.versions) {
      for (const ver of keptPrevious) {
        if (priorManifest.versions[ver]) {
          nextVersions[ver] = priorManifest.versions[ver];
        }
      }
    }
    nextVersions[targetVersion] = record;

    const remainingPending: string[] = [];
    const manifestPath = this.getManifestPath(agentId);

    // Commit pointer first so new sessions use the new version immediately
    await atomicWriteJson(manifestPath, {
      id: agentId,
      currentVersion: targetVersion,
      previousVersions: keptPrevious,
      versions: nextVersions,
    } satisfies AgentInstallManifest);

    const activeVersions = this.getActiveVersionSet(agentId);

    for (const oldVer of versionsToRemove) {
      if (activeVersions.has(oldVer)) {
        remainingPending.push(oldVer);
        continue;
      }
      const oldDir = this.getVersionDir(agentId, oldVer);
      if (!fs.existsSync(oldDir)) {
        continue;
      }
      try {
        await this.removeVersionDir(oldDir);
      } catch (err) {
        if (isBusyFsError(err)) {
          remainingPending.push(oldVer);
        } else {
          console.warn(
            `[AgentInstaller] Failed to remove old version ${agentId}@${oldVer}:`,
            err
          );
        }
      }
    }

    if (remainingPending.length > 0) {
      await atomicWriteJson(manifestPath, {
        id: agentId,
        currentVersion: targetVersion,
        previousVersions: keptPrevious,
        versions: nextVersions,
        pendingCleanup: remainingPending,
      } satisfies AgentInstallManifest);
    }
  }

  private getActiveVersionSet(agentId: string): Set<string> {
    const raw = this.getActiveVersions?.(agentId);
    if (!raw) {
      return new Set();
    }
    return raw instanceof Set ? new Set(raw) : new Set(raw);
  }

  private async cleanupUnlockedPendingInCurrentLock(
    agentId: string
  ): Promise<void> {
    const manifest = this.getManifest(agentId);
    if (!manifest?.pendingCleanup?.length) {
      return;
    }
    const activeVersions = this.getActiveVersionSet(agentId);
    const stillPending: string[] = [];
    for (const ver of manifest.pendingCleanup) {
      if (
        ver === manifest.currentVersion ||
        manifest.previousVersions.includes(ver)
      ) {
        continue;
      }
      if (activeVersions.has(ver)) {
        stillPending.push(ver);
        continue;
      }
      const dir = this.getVersionDir(agentId, ver);
      if (!fs.existsSync(dir)) {
        continue;
      }
      try {
        await this.removeVersionDir(dir);
      } catch (err) {
        if (isBusyFsError(err)) {
          stillPending.push(ver);
        }
      }
    }

    if (stillPending.length !== manifest.pendingCleanup.length) {
      await atomicWriteJson(this.getManifestPath(agentId), {
        ...manifest,
        pendingCleanup: stillPending.length > 0 ? stillPending : undefined,
      } satisfies AgentInstallManifest);
    }
  }

  private async withAgentLock<T>(
    agentId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const agentDir = this.getAgentDir(agentId);
    const lockDir = path.join(agentDir, ".install.lock");
    const ownerFile = path.join(lockDir, "owner.json");
    const lockTimeoutMs = this.lockTimeoutMs;
    const lockHeartbeatMs = this.lockHeartbeatMs;
    const lockStaleMs = this.lockStaleMs;

    await fs.promises.mkdir(agentDir, { recursive: true });

    const writeHeartbeat = async (acquiredAt: number): Promise<void> => {
      const now = Date.now();
      await fs.promises
        .writeFile(
          ownerFile,
          JSON.stringify({
            pid: process.pid,
            acquiredAt,
            heartbeatAt: now,
          } satisfies LockOwnerInfo),
          "utf8"
        )
        .catch(() => {});
      const nowDate = new Date(now);
      await fs.promises.utimes(lockDir, nowDate, nowDate).catch(() => {});
    };

    const acquiredAt = Date.now();
    const deadline = acquiredAt + lockTimeoutMs;
    let acquired = false;
    while (!acquired) {
      try {
        await fs.promises.mkdir(lockDir);
        await writeHeartbeat(acquiredAt);
        acquired = true;
      } catch (err) {
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? (err as { code?: string }).code
            : undefined;
        if (code !== "EEXIST") {
          throw err;
        }
        // Reclaim stale lock if heartbeat expired or owning process is definitively dead
        try {
          const stat = await fs.promises.stat(lockDir);
          let owner: LockOwnerInfo | null = null;
          try {
            owner = JSON.parse(
              await fs.promises.readFile(ownerFile, "utf8")
            ) as LockOwnerInfo;
          } catch {
            owner = null;
          }
          const lastSeenAt =
            owner?.heartbeatAt ?? owner?.acquiredAt ?? stat.mtimeMs;
          const ageMs = Date.now() - lastSeenAt;
          const pidAlive = owner ? isProcessAlive(owner.pid) : undefined;
          const deadOwner =
            pidAlive === false && ageMs > LOCK_DEAD_PID_GRACE_MS;

          if (deadOwner || ageMs > lockStaleMs) {
            await fs.promises.rm(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }

        if (Date.now() > deadline) {
          throw new Error(
            `Another window is currently installing or updating agent "${agentId}". Please wait a moment and try again.`
          );
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    const heartbeatTimer = setInterval(() => {
      void writeHeartbeat(acquiredAt);
    }, lockHeartbeatMs);
    heartbeatTimer.unref?.();

    try {
      return await fn();
    } finally {
      clearInterval(heartbeatTimer);
      await fs.promises
        .rm(lockDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}

function formatRelativeCmdCheck(rootDir: string, relCmd: string): boolean {
  try {
    const candidate = safeResolveWithin(rootDir, relCmd);
    return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}
