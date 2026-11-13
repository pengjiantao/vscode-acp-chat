import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { z } from "zod";
import { downloadToFile, extractArchive } from "./archive-utils.js";

export const DEFAULT_REGISTRY_URL =
  "https://github.com/agentclientprotocol/registry.git";

const GIT_TIMEOUT_MS = 20_000;
const MAX_SVG_BYTES = 256 * 1024;
const LIGHT_ICON_COLOR = "#424242";
const DARK_ICON_COLOR = "#C5C5C5";

export const BinaryTargetSchema = z.object({
  archive: z.string().min(1),
  cmd: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  sha256: z.string().optional(),
});

export const NpxDistributionSchema = z.object({
  package: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export const UvxDistributionSchema = z.object({
  package: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export const DistributionSchema = z
  .object({
    binary: z.record(z.string(), BinaryTargetSchema).optional(),
    npx: NpxDistributionSchema.optional(),
    uvx: UvxDistributionSchema.optional(),
  })
  .refine(
    (d) =>
      (d.binary && Object.keys(d.binary).length > 0) ||
      Boolean(d.npx) ||
      Boolean(d.uvx),
    { message: "At least one distribution method is required" }
  );

export const RegistryAgentManifestSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  name: z.string().min(1),
  version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
  description: z.string(),
  repository: z.string().optional(),
  website: z.string().optional(),
  authors: z.array(z.string()).optional(),
  license: z.string().optional(),
  license_url: z.string().optional(),
  icon: z.string().optional(),
  distribution: DistributionSchema,
});

export type BinaryTarget = z.infer<typeof BinaryTargetSchema>;
export type NpxDistribution = z.infer<typeof NpxDistributionSchema>;
export type UvxDistribution = z.infer<typeof UvxDistributionSchema>;
export type AgentDistribution = z.infer<typeof DistributionSchema>;

export interface RegistryAgentEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  repository?: string;
  website?: string;
  authors?: string[];
  license?: string;
  distribution: AgentDistribution;
  /** File names relative to <storagePath>/registry/cache/icons/ */
  iconFiles?: {
    light: string;
    dark: string;
  };
}

export interface RegistrySnapshot {
  schemaVersion: number;
  registryUrl: string;
  commitSha?: string;
  fetchedAt: number;
  agents: RegistryAgentEntry[];
}

export interface SyncResult {
  updated: boolean;
  ok: boolean;
  agentCount: number;
  error?: string;
}

export type GitRunner = (
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number
) => Promise<{ stdout: string; stderr: string }>;

export interface RegistryServiceOptions {
  storagePath: string;
  storageUri?: vscode.Uri;
  getRegistryUrl?: () => string;
  /** For tests using local file:// git repositories */
  allowFileProtocol?: boolean;
  /** Override git execution for unit tests */
  gitRunner?: GitRunner;
  /** Override HTTP download URL derivation for unit tests */
  tarballUrlOverride?: string;
  /** Override warn logging for unit tests */
  warnLogger?: (message: string, ...args: unknown[]) => void;
  /** Called whenever cached registry agents change after sync */
  onDidChange?: () => void;
}

const SNAPSHOT_SCHEMA_VERSION = 1;

/**
 * Validate and sanitize an SVG icon string.
 * Rejects dangerous elements, inline event handlers, and external/script URIs.
 */
export function sanitizeSvg(rawSvg: string): string | null {
  if (!rawSvg || Buffer.byteLength(rawSvg, "utf8") > MAX_SVG_BYTES) {
    return null;
  }

  const trimmed = rawSvg.replace(/^\uFEFF/, "").trim();
  if (!/<svg[\s>]/i.test(trimmed) || !/<\/svg>\s*$/i.test(trimmed)) {
    return null;
  }

  const dangerousPatterns: RegExp[] = [
    /<!doctype\b/i,
    /<!entity\b/i,
    /<script\b/i,
    /<\/script>/i,
    /<foreignobject\b/i,
    /\bon[a-z]+\s*=/i,
    /\b(?:href|xlink:href|src)\s*=\s*["']\s*(?!#)[^"']*["']/i,
    /\burl\s*\(\s*["']?\s*(?!#)[^)]*\)/i,
    /javascript\s*:/i,
    /vbscript\s*:/i,
    /\bdata\s*:/i,
  ];

  for (const pattern of dangerousPatterns) {
    if (pattern.test(trimmed)) {
      return null;
    }
  }

  return trimmed;
}

function hasNonEmptyPaint(svg: string): boolean {
  const paintPattern =
    /\b(?:fill|stroke)\s*(?:=\s*["']([^"']*)["']|:\s*([^;"'\s}]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = paintPattern.exec(svg)) !== null) {
    const rawVal = (match[1] ?? match[2] ?? "").trim().toLowerCase();
    if (rawVal && rawVal !== "none" && rawVal !== "transparent") {
      return true;
    }
  }
  return false;
}

function injectRootFill(svg: string, color: string): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    const cleaned = attrs.replace(/\bfill\s*=\s*["'][^"']*["']/gi, "").trim();
    return cleaned
      ? `<svg ${cleaned} fill="${color}">`
      : `<svg fill="${color}">`;
  });
}

/**
 * Produce theme-adapted SVG variants from a sanitized SVG source.
 */
export function themeSvgContent(sanitizedSvg: string): {
  lightSvg: string;
  darkSvg: string;
  separateVariants: boolean;
} {
  if (/currentColor/i.test(sanitizedSvg)) {
    return {
      lightSvg: sanitizedSvg.replace(/currentColor/gi, LIGHT_ICON_COLOR),
      darkSvg: sanitizedSvg.replace(/currentColor/gi, DARK_ICON_COLOR),
      separateVariants: true,
    };
  }

  if (!hasNonEmptyPaint(sanitizedSvg)) {
    return {
      lightSvg: injectRootFill(sanitizedSvg, LIGHT_ICON_COLOR),
      darkSvg: injectRootFill(sanitizedSvg, DARK_ICON_COLOR),
      separateVariants: true,
    };
  }

  return {
    lightSvg: sanitizedSvg,
    darkSvg: sanitizedSvg,
    separateVariants: false,
  };
}

/**
 * Validate a configured registry repository URL before passing it to `git` or `fetch`.
 * Prevents option-injection via leading `-` and restricts URL protocols.
 */
export function validateRegistryUrl(
  rawUrl: string,
  allowFileProtocol = false
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`Invalid registry URL: "${rawUrl}"`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid registry URL: "${rawUrl}"`);
  }

  const allowedProtocols = allowFileProtocol
    ? new Set(["https:", "http:", "file:"])
    : new Set(["https:", "http:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(
      `Unsupported registry URL protocol "${parsed.protocol}" in "${rawUrl}"`
    );
  }

  return trimmed;
}

/**
 * Derive a GitHub codeload tarball URL (`HEAD`) for a GitHub repository URL.
 * Returns null if URL is not a recognized GitHub HTTP(S) repo URL.
 */
export function deriveGitHubTarballUrl(registryUrl: string): string | null {
  try {
    const parsed = new URL(registryUrl.trim());
    if (parsed.hostname.toLowerCase() !== "github.com") {
      return null;
    }
    const cleanPath = parsed.pathname
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    const parts = cleanPath.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return null;
    }
    return `https://codeload.github.com/${parts[0]}/${parts[1]}/tar.gz/HEAD`;
  } catch {
    return null;
  }
}

async function defaultGitRunner(
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        env: { ...process.env, ...env },
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = err as Error & { code?: string; stderr?: string };
          wrapped.stderr = stderr;
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

async function atomicWriteFile(filePath: string, data: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${crypto.randomUUID()}`;
  await fs.promises.writeFile(tmpPath, data, "utf8");
  await fs.promises.rename(tmpPath, filePath);
}

/**
 * Manages synchronization, validation, caching, and themed icon materialization
 * for the ACP Agent Registry.
 */
export class RegistryService {
  private readonly storagePath: string;
  private readonly storageUri?: vscode.Uri;
  private readonly getRegistryUrlFn: () => string;
  private readonly allowFileProtocol: boolean;
  private readonly gitRunner: GitRunner;
  private readonly tarballUrlOverride?: string;
  private readonly warnLogger: (message: string, ...args: unknown[]) => void;
  private readonly onDidChange?: () => void;

  private snapshot: RegistrySnapshot | null = null;
  private agentMap = new Map<string, RegistryAgentEntry>();
  private iconUriCache = new Map<
    string,
    { light: vscode.Uri; dark: vscode.Uri }
  >();
  private pendingSyncPromise: Promise<SyncResult> | null = null;

  constructor(options: RegistryServiceOptions) {
    this.storagePath = options.storagePath;
    this.storageUri = options.storageUri;
    this.getRegistryUrlFn =
      options.getRegistryUrl ??
      (() =>
        vscode.workspace
          .getConfiguration("vscode-acp-chat")
          .get<string>("registryUrl", DEFAULT_REGISTRY_URL)
          .trim() || DEFAULT_REGISTRY_URL);
    this.allowFileProtocol = options.allowFileProtocol ?? false;
    this.gitRunner = options.gitRunner ?? defaultGitRunner;
    this.tarballUrlOverride = options.tarballUrlOverride;
    this.warnLogger = options.warnLogger ?? console.warn.bind(console);
    this.onDidChange = options.onDidChange;
  }

  private get registryRootDir(): string {
    return path.join(this.storagePath, "registry");
  }

  private get repoDir(): string {
    return path.join(this.registryRootDir, "repo");
  }

  private get cacheDir(): string {
    return path.join(this.registryRootDir, "cache");
  }

  private get cacheIndexPath(): string {
    return path.join(this.cacheDir, "index.json");
  }

  private get iconsDir(): string {
    return path.join(this.cacheDir, "icons");
  }

  /**
   * Load any existing cached snapshot from disk without blocking on network I/O.
   */
  initialize(): void {
    this.loadCacheFromDiskSync();
    void this.cleanupStaleTempDirs();
  }

  private loadCacheFromDiskSync(): void {
    try {
      if (!fs.existsSync(this.cacheIndexPath)) {
        this.snapshot = null;
        this.agentMap.clear();
        return;
      }
      const raw = fs.readFileSync(this.cacheIndexPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<RegistrySnapshot>;
      if (
        !parsed ||
        parsed.schemaVersion !== SNAPSHOT_SCHEMA_VERSION ||
        !Array.isArray(parsed.agents)
      ) {
        console.warn(
          "[Registry] Cached index.json has invalid shape; ignoring."
        );
        this.snapshot = null;
        this.agentMap.clear();
        return;
      }

      const validAgents: RegistryAgentEntry[] = [];
      for (const entry of parsed.agents) {
        const res = RegistryAgentManifestSchema.safeParse(entry);
        if (res.success) {
          validAgents.push({
            ...res.data,
            iconFiles: entry.iconFiles,
          });
        }
      }

      this.snapshot = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        registryUrl: parsed.registryUrl ?? DEFAULT_REGISTRY_URL,
        commitSha: parsed.commitSha,
        fetchedAt: parsed.fetchedAt ?? 0,
        agents: validAgents,
      };
      this.rebuildAgentMap();
    } catch (err) {
      console.warn("[Registry] Failed to read cached registry index:", err);
      this.snapshot = null;
      this.agentMap.clear();
    }
  }

  private rebuildAgentMap(): void {
    this.agentMap.clear();
    this.iconUriCache.clear();
    for (const agent of this.snapshot?.agents ?? []) {
      this.agentMap.set(agent.id, agent);
    }
  }

  getAgents(): RegistryAgentEntry[] {
    return this.snapshot?.agents ?? [];
  }

  getAgent(id: string): RegistryAgentEntry | undefined {
    return this.agentMap.get(id);
  }

  hasAgentId(id: string): boolean {
    return this.agentMap.has(id);
  }

  getLastSyncedAt(): number | undefined {
    return this.snapshot?.fetchedAt;
  }

  /**
   * Resolve cached SVG file paths on disk for an agent, if materialized.
   */
  getIconFilePaths(
    agentId: string
  ): { light: string; dark: string } | undefined {
    const entry = this.agentMap.get(agentId);
    if (!entry?.iconFiles) {
      return undefined;
    }

    const lightAbs = path.join(this.iconsDir, entry.iconFiles.light);
    const darkAbs = path.join(this.iconsDir, entry.iconFiles.dark);
    if (!fs.existsSync(lightAbs) || !fs.existsSync(darkAbs)) {
      return undefined;
    }

    return { light: lightAbs, dark: darkAbs };
  }

  /**
   * Resolve theme-aware QuickPick icon data URIs (`data:image/svg+xml;base64,...`)
   * so icons render reliably across VS Code desktop profiles, Remote-SSH, and WSL.
   */
  getIconUris(
    agentId: string
  ): { light: vscode.Uri; dark: vscode.Uri } | undefined {
    const cached = this.iconUriCache.get(agentId);
    if (cached) {
      return cached;
    }

    const filePaths = this.getIconFilePaths(agentId);
    if (!filePaths) {
      return undefined;
    }

    try {
      const toDataUri = (filePath: string): vscode.Uri => {
        const svgBytes = fs.readFileSync(filePath);
        return vscode.Uri.parse(
          `data:image/svg+xml;base64,${svgBytes.toString("base64")}`
        );
      };
      const uris = {
        light: toDataUri(filePaths.light),
        dark: toDataUri(filePaths.dark),
      };
      this.iconUriCache.set(agentId, uris);
      return uris;
    } catch (err) {
      this.warnLogger(`[Registry] Failed to read icon for "${agentId}":`, err);
      return undefined;
    }
  }

  /**
   * Fire-and-forget background sync; never shows UI errors.
   */
  syncInBackground(): Promise<SyncResult> {
    return this.sync();
  }

  /**
   * Synchronize registry metadata from the configured Git repository (or GitHub tarball fallback).
   * Deduplicates concurrent calls and preserves existing cache on failure.
   */
  async sync(): Promise<SyncResult> {
    if (this.pendingSyncPromise) {
      return this.pendingSyncPromise;
    }

    this.pendingSyncPromise = this.performSync().finally(() => {
      this.pendingSyncPromise = null;
    });
    return this.pendingSyncPromise;
  }

  private buildGitEnv(): Record<string, string | undefined> {
    return {
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: this.allowFileProtocol
        ? "https:http:file"
        : "https:http",
    };
  }

  private async cleanupStaleTempDirs(): Promise<void> {
    try {
      if (!fs.existsSync(this.registryRootDir)) {
        return;
      }
      const entries = await fs.promises.readdir(this.registryRootDir, {
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (
          entry.isDirectory() &&
          (entry.name.startsWith("repo.old-") ||
            entry.name.startsWith("repo.staging-") ||
            entry.name.startsWith("tarball-staging-"))
        ) {
          await fs.promises
            .rm(path.join(this.registryRootDir, entry.name), {
              recursive: true,
              force: true,
            })
            .catch(() => {});
        }
      }
    } catch {
      // ignore cleanup failures
    }
  }

  private async performSync(): Promise<SyncResult> {
    const rawRegistryUrl = this.getRegistryUrlFn();
    await this.cleanupStaleTempDirs();

    try {
      const registryUrl = validateRegistryUrl(
        rawRegistryUrl,
        this.allowFileProtocol
      );
      const { sourceDir, commitSha, changed } =
        await this.fetchRepositorySource(registryUrl);

      // Even if commit SHA didn't change, rebuild cache if index.json doesn't exist yet.
      if (!changed && this.snapshot && fs.existsSync(this.cacheIndexPath)) {
        return {
          updated: false,
          ok: true,
          agentCount: this.snapshot.agents.length,
        };
      }

      const agents = await this.parseAndMaterializeRepo(sourceDir);
      const nextSnapshot: RegistrySnapshot = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        registryUrl,
        commitSha,
        fetchedAt: Date.now(),
        agents,
      };

      await atomicWriteFile(
        this.cacheIndexPath,
        JSON.stringify(nextSnapshot, null, 2)
      );

      this.snapshot = nextSnapshot;
      this.rebuildAgentMap();
      this.onDidChange?.();

      return {
        updated: true,
        ok: true,
        agentCount: agents.length,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.warnLogger(
        `[Registry] Failed to sync remote registry (${rawRegistryUrl}); keeping existing cache:`,
        message
      );
      return {
        updated: false,
        ok: false,
        agentCount: this.snapshot?.agents.length ?? 0,
        error: message,
      };
    }
  }

  private async fetchRepositorySource(registryUrl: string): Promise<{
    sourceDir: string;
    commitSha?: string;
    changed: boolean;
  }> {
    const gitEnv = this.buildGitEnv();
    const repoGitDir = path.join(this.repoDir, ".git");
    const hasExistingRepo = fs.existsSync(repoGitDir);

    let needsFreshClone = !hasExistingRepo;
    if (hasExistingRepo) {
      try {
        const { stdout } = await this.gitRunner(
          ["-C", this.repoDir, "remote", "get-url", "origin"],
          gitEnv,
          GIT_TIMEOUT_MS
        );
        if (stdout.trim() !== registryUrl) {
          needsFreshClone = true;
        }
      } catch (err) {
        if (this.isGitNotFoundError(err)) {
          return this.fetchViaTarballFallback(registryUrl);
        }
        needsFreshClone = true;
      }
    }

    if (needsFreshClone) {
      const stagingDir = path.join(
        this.registryRootDir,
        `repo.staging-${crypto.randomUUID()}`
      );
      await fs.promises.mkdir(this.registryRootDir, { recursive: true });
      try {
        await this.gitRunner(
          [
            "clone",
            "--depth",
            "1",
            "--single-branch",
            "--",
            registryUrl,
            stagingDir,
          ],
          gitEnv,
          GIT_TIMEOUT_MS
        );
        const { stdout: shaOut } = await this.gitRunner(
          ["-C", stagingDir, "rev-parse", "HEAD"],
          gitEnv,
          GIT_TIMEOUT_MS
        );
        await this.swapRepoDirectory(stagingDir);
        return {
          sourceDir: this.repoDir,
          commitSha: shaOut.trim(),
          changed: true,
        };
      } catch (err) {
        await fs.promises
          .rm(stagingDir, { recursive: true, force: true })
          .catch(() => {});
        if (this.isGitNotFoundError(err)) {
          return this.fetchViaTarballFallback(registryUrl);
        }
        throw err;
      }
    }

    // Incremental fetch on existing shallow clone
    try {
      const { stdout: oldHead } = await this.gitRunner(
        ["-C", this.repoDir, "rev-parse", "HEAD"],
        gitEnv,
        GIT_TIMEOUT_MS
      );
      await this.gitRunner(
        ["-C", this.repoDir, "fetch", "--depth", "1", "origin"],
        gitEnv,
        GIT_TIMEOUT_MS
      );
      const { stdout: newHead } = await this.gitRunner(
        ["-C", this.repoDir, "rev-parse", "FETCH_HEAD"],
        gitEnv,
        GIT_TIMEOUT_MS
      );
      const oldSha = oldHead.trim();
      const newSha = newHead.trim();
      if (oldSha !== newSha) {
        await this.gitRunner(
          ["-C", this.repoDir, "reset", "--hard", "FETCH_HEAD"],
          gitEnv,
          GIT_TIMEOUT_MS
        );
        return { sourceDir: this.repoDir, commitSha: newSha, changed: true };
      }
      return { sourceDir: this.repoDir, commitSha: newSha, changed: false };
    } catch (err) {
      if (this.isGitNotFoundError(err)) {
        return this.fetchViaTarballFallback(registryUrl);
      }
      throw err;
    }
  }

  private isGitNotFoundError(err: unknown): boolean {
    return (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    );
  }

  /**
   * Swap `stagingDir` into `this.repoDir` safely on Windows/POSIX even when
   * `this.repoDir` is non-empty or temporarily locked.
   */
  private async swapRepoDirectory(stagingDir: string): Promise<void> {
    const oldDir = path.join(
      this.registryRootDir,
      `repo.old-${crypto.randomUUID()}`
    );
    const hadRepo = fs.existsSync(this.repoDir);

    if (hadRepo) {
      await fs.promises.rename(this.repoDir, oldDir);
    }

    try {
      await fs.promises.rename(stagingDir, this.repoDir);
    } catch (err) {
      if (hadRepo && fs.existsSync(oldDir) && !fs.existsSync(this.repoDir)) {
        await fs.promises.rename(oldDir, this.repoDir).catch(() => {});
      }
      throw err;
    }

    if (hadRepo) {
      void fs.promises
        .rm(oldDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }

  private async fetchViaTarballFallback(registryUrl: string): Promise<{
    sourceDir: string;
    commitSha?: string;
    changed: boolean;
  }> {
    const tarballUrl =
      this.tarballUrlOverride ?? deriveGitHubTarballUrl(registryUrl);
    if (!tarballUrl) {
      throw new Error(
        `Git executable not found and no tarball fallback available for URL "${registryUrl}"`
      );
    }

    const stagingDir = path.join(
      this.registryRootDir,
      `tarball-staging-${crypto.randomUUID()}`
    );
    const archivePath = path.join(stagingDir, "registry.tar.gz");
    const extractDir = path.join(stagingDir, "extracted");

    try {
      await fs.promises.mkdir(stagingDir, { recursive: true });
      await downloadToFile(tarballUrl, archivePath, {
        timeoutMs: GIT_TIMEOUT_MS,
      });
      await extractArchive(archivePath, extractDir, "tar.gz", {
        stripComponents: 1,
        filter: (relPath) => /^[^/]+\/(agent\.json|icon\.svg)$/i.test(relPath),
      });

      // Replace repoDir contents with extracted metadata directory so later
      // runs can inspect or replace it cleanly.
      await this.swapRepoDirectory(extractDir);
      await fs.promises
        .rm(stagingDir, { recursive: true, force: true })
        .catch(() => {});

      return { sourceDir: this.repoDir, changed: true };
    } catch (err) {
      await fs.promises
        .rm(stagingDir, { recursive: true, force: true })
        .catch(() => {});
      throw err;
    }
  }

  /**
   * Parse `<sourceDir>/<agentId>/agent.json` entries and materialize themed icons.
   */
  private async parseAndMaterializeRepo(
    sourceDir: string
  ): Promise<RegistryAgentEntry[]> {
    await fs.promises.mkdir(this.iconsDir, { recursive: true });

    const dirEntries = await fs.promises.readdir(sourceDir, {
      withFileTypes: true,
    });
    const parsedEntries: RegistryAgentEntry[] = [];
    const expectedIconFiles = new Set<string>();

    for (const dirEntry of dirEntries) {
      if (!dirEntry.isDirectory() || dirEntry.name.startsWith(".")) {
        continue;
      }

      const agentDir = path.join(sourceDir, dirEntry.name);
      const manifestPath = path.join(agentDir, "agent.json");
      if (!fs.existsSync(manifestPath)) {
        continue;
      }

      try {
        const rawManifest = await fs.promises.readFile(manifestPath, "utf8");
        const json = JSON.parse(rawManifest) as unknown;
        const result = RegistryAgentManifestSchema.safeParse(json);
        if (!result.success) {
          console.warn(
            `[Registry] Skipping invalid agent manifest in "${dirEntry.name}":`,
            result.error.message
          );
          continue;
        }

        const data = result.data;
        if (data.id !== dirEntry.name) {
          console.warn(
            `[Registry] Skipping manifest in "${dirEntry.name}": id "${data.id}" does not match directory name.`
          );
          continue;
        }

        const iconFiles = await this.materializeAgentIcon(agentDir, data.id);
        if (iconFiles) {
          expectedIconFiles.add(iconFiles.light);
          expectedIconFiles.add(iconFiles.dark);
        }
        parsedEntries.push({
          id: data.id,
          name: data.name,
          version: data.version,
          description: data.description,
          repository: data.repository,
          website: data.website,
          authors: data.authors,
          license: data.license,
          distribution: data.distribution,
          iconFiles,
        });
      } catch (err) {
        console.warn(
          `[Registry] Failed to parse manifest in "${dirEntry.name}":`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    await this.pruneUnusedIcons(expectedIconFiles);

    parsedEntries.sort((a, b) => a.name.localeCompare(b.name));
    return parsedEntries;
  }

  private async pruneUnusedIcons(
    expectedIconFiles: ReadonlySet<string>
  ): Promise<void> {
    try {
      const existing = await fs.promises.readdir(this.iconsDir, {
        withFileTypes: true,
      });
      for (const entry of existing) {
        if (entry.isFile() && !expectedIconFiles.has(entry.name)) {
          await fs.promises
            .rm(path.join(this.iconsDir, entry.name), { force: true })
            .catch(() => {});
        }
      }
    } catch {
      // ignore icon cache cleanup failures
    }
  }

  private async materializeAgentIcon(
    agentDir: string,
    agentId: string
  ): Promise<{ light: string; dark: string } | undefined> {
    const iconPath = path.join(agentDir, "icon.svg");
    if (!fs.existsSync(iconPath)) {
      return undefined;
    }

    try {
      const rawSvg = await fs.promises.readFile(iconPath, "utf8");
      const sanitized = sanitizeSvg(rawSvg);
      if (!sanitized) {
        console.warn(
          `[Registry] Unsafe or invalid icon.svg for "${agentId}"; falling back to default icon.`
        );
        return undefined;
      }

      const { lightSvg, darkSvg, separateVariants } =
        themeSvgContent(sanitized);

      if (separateVariants) {
        const lightName = `${agentId}.light.svg`;
        const darkName = `${agentId}.dark.svg`;
        await atomicWriteFile(path.join(this.iconsDir, lightName), lightSvg);
        await atomicWriteFile(path.join(this.iconsDir, darkName), darkSvg);
        return { light: lightName, dark: darkName };
      }

      const singleName = `${agentId}.svg`;
      await atomicWriteFile(path.join(this.iconsDir, singleName), lightSvg);
      return { light: singleName, dark: singleName };
    } catch (err) {
      console.warn(
        `[Registry] Failed to process icon.svg for "${agentId}":`,
        err instanceof Error ? err.message : String(err)
      );
      return undefined;
    }
  }
}
