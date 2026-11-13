import * as vscode from "vscode";
import { isCommandAvailable } from "../utils/bin-paths.js";
import {
  AgentInstaller,
  compareSemver,
  selectDistribution,
} from "./agent-installer.js";
import {
  showValidationWarnings,
  validateCustomAgents,
} from "./agent-validator.js";
import type { RegistryAgentEntry, RegistryService } from "./registry.js";

/**
 * Process isolation strategy for an agent:
 * - `"shared"` (default): multiple root sessions share one long-lived process.
 * - `"isolated"`: each root session tree spawns a dedicated process.
 */
export type AgentProcessMode = "shared" | "isolated";

export type AgentSource = "registry" | "custom";

/**
 * Normalize an untrusted or omitted `processMode` value to a valid `AgentProcessMode`.
 */
export function normalizeProcessMode(value?: unknown): AgentProcessMode {
  return value === "isolated" ? "isolated" : "shared";
}

export interface AgentConfig {
  id: string;
  name: string;
  source?: AgentSource;
  /** Custom: configured command; Registry: resolved executable path when installed, or "" when not installed */
  command: string;
  args: string[];
  env?: Record<string, string>;
  custom?: boolean;
  description?: string;
  homepage?: string;
  repository?: string;
  /** Registry: currently installed version */
  version?: string;
  /** Registry: latest stable version known from registry */
  latestVersion?: string;
  /** Registry: true when installed and a newer compatible version is available */
  updateAvailable?: boolean;
  /** Registry: true when current OS/arch/libc has a supported distribution */
  supportedOnPlatform?: boolean;
  distributionType?: "binary" | "npx" | "uvx";
  /** Registry: theme-aware QuickPick icon URIs */
  iconUris?: { light: vscode.Uri; dark: vscode.Uri };
  processMode?: AgentProcessMode;
}

export interface AgentWithStatus extends AgentConfig {
  available: boolean;
}

/**
 * Maps legacy hardcoded built-in agent IDs (pre-registry) to their canonical
 * upstream ACP Registry IDs so stored history, selected agent, and preferences
 * continue working after upgrading.
 */
export const LEGACY_AGENT_ID_ALIASES: Record<string, string> = {
  "claude-code": "claude-acp",
  codex: "codex-acp",
  amp: "amp-acp",
  augment: "auggie",
  codebuddy: "codebuddy-code",
};

/**
 * Known built-in ACP Registry agent IDs reserved regardless of whether the
 * remote registry cache has finished syncing on first startup, preventing
 * custom agents from shadowing built-in IDs while the cache is empty.
 */
export const BUILTIN_REGISTRY_AGENT_IDS: ReadonlySet<string> = new Set([
  ...Object.values(LEGACY_AGENT_ID_ALIASES),
  "amp-acp",
  "auggie",
  "claude-acp",
  "cline",
  "codebuddy-code",
  "codex-acp",
  "copilot",
  "cursor",
  "droid",
  "gemini",
  "goose",
  "kilo",
  "kiro",
  "minion",
  "mistral-vibe",
  "opencode",
  "pi-acp",
  "qwen-code",
]);

/**
 * Runtime behavior hints for registry agents (upstream agent.json does not encode
 * VS Code extension process-pool isolation preferences).
 */
export const AGENT_RUNTIME_HINTS: Record<
  string,
  { processMode?: AgentProcessMode }
> = {
  "codebuddy-code": { processMode: "isolated" },
};

let activeRegistryService: RegistryService | null = null;
let activeInstaller: AgentInstaller | null = null;
let cachedAgentsWithStatus: AgentWithStatus[] | null = null;
let lastValidationWarningSignature = "";

/**
 * Wire the active RegistryService and AgentInstaller singletons.
 * Clears any cached agent catalog status.
 */
export function configureAgentServices(
  registryService: RegistryService | null,
  installer: AgentInstaller | null
): void {
  activeRegistryService = registryService;
  activeInstaller = installer;
  invalidateAgentCache();
}

export function getRegistryService(): RegistryService | null {
  return activeRegistryService;
}

export function getAgentInstaller(): AgentInstaller | null {
  return activeInstaller;
}

export function invalidateAgentCache(): void {
  cachedAgentsWithStatus = null;
  lastValidationWarningSignature = "";
}

/**
 * Retrieve custom agents configured in VS Code settings (`vscode-acp-chat.customAgents`).
 */
export function getCustomAgents(): AgentConfig[] {
  const config = vscode.workspace.getConfiguration("vscode-acp-chat");
  const customAgents = config.get<AgentConfig[]>("customAgents", []);
  return customAgents.map((agent) => ({
    ...agent,
    source: "custom",
    custom: true,
    processMode: normalizeProcessMode(agent.processMode),
  }));
}

/**
 * Resolve a potentially legacy agent ID to its canonical ID.
 * If the user explicitly defined a custom agent with that exact ID, keep it untouched.
 */
export function resolveCanonicalAgentId(
  agentId: string,
  customAgents: AgentConfig[] = getCustomAgents()
): string {
  if (!agentId) {
    return agentId;
  }
  if (customAgents.some((a) => a.id === agentId)) {
    return agentId;
  }
  return LEGACY_AGENT_ID_ALIASES[agentId] ?? agentId;
}

function buildRegistryAgentConfig(entry: RegistryAgentEntry): AgentConfig {
  const manifest = activeInstaller?.getManifest(entry.id) ?? null;
  const launch = activeInstaller?.resolveLaunchConfig(entry.id) ?? null;
  const selectedDist = activeInstaller
    ? activeInstaller.getSelectedDistribution(entry)
    : selectDistribution(entry.distribution);
  const supportedOnPlatform = selectedDist !== null;
  const installedVersion = manifest?.currentVersion || undefined;
  const updateAvailable = Boolean(
    installedVersion &&
    supportedOnPlatform &&
    compareSemver(entry.version, installedVersion) > 0
  );

  const hint = AGENT_RUNTIME_HINTS[entry.id];

  return {
    id: entry.id,
    name: entry.name,
    source: "registry",
    custom: false,
    command: launch ? launch.command : "",
    args: launch ? launch.args : [],
    env: launch?.env,
    description: entry.description,
    homepage: entry.website || entry.repository,
    repository: entry.repository,
    version: installedVersion,
    latestVersion: entry.version,
    updateAvailable,
    supportedOnPlatform,
    distributionType: launch?.distributionType ?? selectedDist?.type,
    iconUris: activeRegistryService?.getIconUris(entry.id),
    processMode: normalizeProcessMode(hint?.processMode),
  };
}

function buildInstalledOrphanConfig(agentId: string): AgentConfig | null {
  if (!activeInstaller) {
    return null;
  }
  const launch = activeInstaller.resolveLaunchConfig(agentId);
  if (!launch) {
    return null;
  }
  const hint = AGENT_RUNTIME_HINTS[agentId];
  return {
    id: agentId,
    name: launch.metadata?.name ?? agentId,
    source: "registry",
    custom: false,
    command: launch.command,
    args: launch.args,
    env: launch.env,
    description:
      launch.metadata?.description ?? "Installed locally (unlisted upstream)",
    homepage: launch.metadata?.homepage,
    repository: launch.metadata?.repository,
    version: launch.version,
    latestVersion: launch.version,
    updateAvailable: false,
    supportedOnPlatform: true,
    distributionType: launch.distributionType,
    iconUris: activeRegistryService?.getIconUris(agentId),
    processMode: normalizeProcessMode(hint?.processMode),
  };
}

function buildAllRegistryAgentConfigs(): AgentConfig[] {
  const registryEntries = activeRegistryService?.getAgents() ?? [];
  const seenIds = new Set<string>();
  const configs: AgentConfig[] = [];

  for (const entry of registryEntries) {
    seenIds.add(entry.id);
    configs.push(buildRegistryAgentConfig(entry));
  }

  // Keep locally installed agents even if temporarily absent from upstream registry
  if (activeInstaller) {
    for (const installedId of activeInstaller.listInstalledAgentIds()) {
      if (seenIds.has(installedId)) {
        continue;
      }
      const orphan = buildInstalledOrphanConfig(installedId);
      if (orphan) {
        seenIds.add(installedId);
        configs.push(orphan);
      }
    }
  }

  return configs;
}

/**
 * Returns registry agents alongside valid, non-conflicting custom agents.
 * Built-in registry agents and custom agents never override each other;
 * custom entries colliding with a registry ID are rejected with a warning.
 */
export function getMergedAgents(options?: {
  customAgentsOverride?: AgentConfig[];
  suppressWarnings?: boolean;
}): AgentConfig[] {
  const registryAgents = buildAllRegistryAgentConfigs();
  const registryIds = new Set<string>([
    ...BUILTIN_REGISTRY_AGENT_IDS,
    ...registryAgents.map((a) => a.id),
  ]);

  const customAgents = (options?.customAgentsOverride ?? getCustomAgents()).map(
    (agent) => ({
      ...agent,
      source: "custom" as const,
      custom: true,
      processMode: normalizeProcessMode(agent.processMode),
    })
  );

  const { validAgents, invalidAgents } = validateCustomAgents(
    customAgents,
    registryIds
  );

  if (!options?.suppressWarnings && invalidAgents.length > 0) {
    const sig = invalidAgents.map((i) => `${i.agent.id}:${i.error}`).join("|");
    if (sig !== lastValidationWarningSignature) {
      lastValidationWarningSignature = sig;
      showValidationWarnings(invalidAgents).catch((err) => {
        console.error("[Agents] Failed to show validation warnings:", err);
      });
    }
  } else if (invalidAgents.length === 0) {
    lastValidationWarningSignature = "";
  }

  return [...registryAgents, ...validAgents].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  );
}

/**
 * Gets all registry + valid custom agents with their availability status.
 * For registry agents, `available` requires a valid plugin-managed installation
 * (local $PATH executables are ignored). For custom agents, `isCommandAvailable` checks $PATH.
 */
export function getAgentsWithStatus(forceRefresh = false): AgentWithStatus[] {
  if (!forceRefresh && cachedAgentsWithStatus !== null) {
    return cachedAgentsWithStatus;
  }

  const agents = getMergedAgents();
  cachedAgentsWithStatus = agents.map((agent) => ({
    ...agent,
    available:
      agent.source === "registry"
        ? Boolean(agent.command)
        : isCommandAvailable(agent.command),
  }));

  return cachedAgentsWithStatus;
}

/**
 * Returns only registry-sourced agents with their installation/update status.
 */
export function getRegistryAgentsWithStatus(
  forceRefresh = false
): AgentWithStatus[] {
  return getAgentsWithStatus(forceRefresh).filter(
    (a) => a.source === "registry"
  );
}

/**
 * Returns the first available agent, or `undefined` if none are currently installed/available.
 */
export function getFirstAvailableAgent(): AgentConfig | undefined {
  const agents = getAgentsWithStatus();
  return agents.find((a) => a.available);
}

/**
 * Look up an agent configuration by ID (resolving legacy built-in ID aliases when not shadowed by custom).
 */
export function getAgent(id: string): AgentConfig | undefined {
  const agents = getAgentsWithStatus();
  const direct = agents.find((a) => a.id === id);
  if (direct) {
    return direct;
  }
  const canonical = LEGACY_AGENT_ID_ALIASES[id];
  if (canonical) {
    return agents.find((a) => a.id === canonical);
  }
  return undefined;
}

/**
 * Check whether an agent is currently available to launch.
 */
export function isAgentAvailable(agentId: string): boolean {
  const agents = getAgentsWithStatus();
  const resolvedId = resolveCanonicalAgentId(agentId);
  const agent =
    agents.find((a) => a.id === resolvedId) ??
    agents.find((a) => a.id === agentId);
  return agent ? agent.available : false;
}
