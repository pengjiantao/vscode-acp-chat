import * as vscode from "vscode";
import { validateAgents, showValidationWarnings } from "./agent-validator";
import { isCommandAvailable } from "../utils/bin-paths";

export type AgentProcessMode = "shared" | "isolated";

/**
 * Normalizes process mode to either "shared" or "isolated".
 * Defaults to "shared" if undefined or unrecognized.
 */
export function normalizeProcessMode(mode?: unknown): AgentProcessMode {
  return mode === "isolated" ? "isolated" : "shared";
}

/**
 * Configuration for an agent executable.
 * Represents the structure needed to launch an AI agent via CLI.
 */
export interface AgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  description?: string;
  env?: Record<string, string>;
  custom?: boolean;
  /** Official website / documentation URL, shown as a link in the install picker. */
  homepage?: string;
  /** npm package name when the CLI can be installed globally via npm. */
  npmPackage?: string;
  /**
   * Process lifecycle mode:
   * - "shared" (default): 1 agent process instance is shared across all sessions (1-n).
   * - "isolated": each session tree runs in its own dedicated agent process instance (1-1).
   */
  processMode?: AgentProcessMode;
}

/**
 * Agent configuration with an additional availability status.
 */
export interface AgentWithStatus extends AgentConfig {
  available: boolean;
}

export const AGENTS: AgentConfig[] = [
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    args: ["acp"],
    description: "Open-source AI coding agent",
    homepage: "https://opencode.ai",
    npmPackage: "opencode-ai",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp@latest"],
    description: "Anthropic Claude Code CLI agent",
    homepage: "https://claude.ai/code",
    npmPackage: "@anthropic-ai/claude-code",
  },
  {
    id: "codex",
    name: "Codex CLI",
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp@latest"],
    description: "OpenAI Codex CLI agent",
    homepage: "https://github.com/openai/codex",
    npmPackage: "@openai/codex",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    command: "gemini",
    args: ["--acp"],
    description: "Google Gemini CLI agent",
    homepage: "https://github.com/google/gemini-cli",
    npmPackage: "@google/gemini-cli",
  },
  {
    id: "goose",
    name: "Goose",
    command: "goose",
    args: ["acp"],
    description: "Block Goose extensible AI agent",
    homepage: "https://block.github.io/goose/",
  },
  {
    id: "amp",
    name: "Amp",
    command: "amp",
    args: ["acp"],
    description: "Amp AI agent",
    homepage: "https://ampcode.com",
    npmPackage: "@ampcode/cli",
  },
  {
    id: "aider",
    name: "Aider",
    command: "aider",
    args: ["--acp"],
    description: "Aider AI pair programmer",
    homepage: "https://aider.chat",
  },
  {
    id: "augment",
    name: "Augment Code",
    command: "augment",
    args: ["acp"],
    description: "Augment Code AI agent",
    homepage: "https://www.augmentcode.com",
    npmPackage: "@augmentcode/auggie",
  },
  {
    id: "kimi",
    name: "Kimi CLI",
    command: "kimi",
    args: ["--acp"],
    description: "Moonshot Kimi CLI agent",
    homepage: "https://github.com/MoonshotAI/kimi-cli",
  },
  {
    id: "mistral-vibe",
    name: "Mistral Vibe",
    command: "vibe",
    args: ["acp"],
    description: "Mistral Vibe CLI agent",
    homepage: "https://github.com/mistralai/vibe",
  },
  {
    id: "openhands",
    name: "OpenHands",
    command: "openhands",
    args: ["acp"],
    description: "OpenHands autonomous software development agent",
    homepage: "https://github.com/All-Hands-AI/OpenHands",
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    command: "qwen",
    args: ["--acp"],
    description: "Alibaba Qwen Code CLI agent",
    homepage: "https://github.com/QwenLM/qwen-code",
    npmPackage: "@qwen-code/qwen-code",
  },
  {
    id: "kiro",
    name: "Kiro CLI",
    command: "kiro-cli",
    args: ["acp"],
    description: "Kiro AI agent",
    homepage: "https://kiro.dev",
  },
  {
    id: "cursor",
    name: "Cursor",
    command: "cursor-agent",
    args: ["acp"],
    description: "Cursor CLI agent",
    homepage: "https://cursor.com/cli",
  },
  {
    id: "codebuddy",
    name: "CodeBuddy Code",
    command: "codebuddy",
    args: ["--acp"],
    description: "CodeBuddy AI pair programmer",
    homepage: "https://www.codebuddy.ai",
    npmPackage: "@tencent-ai/codebuddy-code",
    processMode: "isolated",
  },
  {
    id: "qoder",
    name: "Qoder",
    command: "qoder",
    args: ["--acp"],
    description: "Qoder CLI agent (international)",
    homepage: "https://qoder.com/cli",
    npmPackage: "@qoder-ai/qodercli",
  },
  {
    id: "qoder-cn",
    name: "Qoder CN",
    command: "qodercn",
    args: ["--acp"],
    description: "Qoder CLI CN agent (China)",
    homepage: "https://qoder.com",
  },
];

/**
 * Retrieves custom agents from VS Code workspace configuration.
 */
function getCustomAgents(): AgentConfig[] {
  const config = vscode.workspace.getConfiguration("vscode-acp-chat");
  return config.get<AgentConfig[]>("customAgents", []);
}

/**
 * Merges built-in agents with custom agents from configuration.
 * Custom agents override built-in ones with the same id.
 */
function getMergedAgents(): AgentConfig[] {
  const customAgents = getCustomAgents().map((c) => ({
    ...c,
    args: Array.isArray(c.args) ? c.args : [],
    custom: true,
  }));
  const builtinIds = new Set(AGENTS.map((a) => a.id));

  const merged: AgentConfig[] = AGENTS.map((builtin) => {
    const custom = customAgents.find((c) => c.id === builtin.id);
    if (!custom) return builtin;
    return {
      ...builtin,
      ...custom,
      processMode: normalizeProcessMode(
        custom.processMode ?? builtin.processMode
      ),
    };
  });

  for (const custom of customAgents) {
    if (!builtinIds.has(custom.id)) {
      merged.push({
        ...custom,
        processMode: normalizeProcessMode(custom.processMode),
      });
    }
  }

  return merged;
}

/**
 * Gets all agents with their availability status.
 * Caches the result for performance. Filters out invalid agents and shows warnings.
 * @param forceRefresh - If true, bypasses the cache and revalidates all agents.
 */
let cachedAgentsWithStatus: AgentWithStatus[] | null = null;

/**
 * Gets all agents merged from built-in and custom configurations with availability status.
 * Results are cached. Invalid agents are filtered out and warnings are shown.
 * Results are sorted alphabetically by agent name (case-insensitive).
 * @param forceRefresh - If true, bypasses cache and revalidates all agents.
 */
export function getAgentsWithStatus(forceRefresh = false): AgentWithStatus[] {
  if (cachedAgentsWithStatus && !forceRefresh) {
    return cachedAgentsWithStatus;
  }

  const mergedAgents = getMergedAgents();
  const invalidAgents = validateAgents(mergedAgents);

  if (invalidAgents.length > 0) {
    showValidationWarnings(invalidAgents).catch((err) => {
      console.error("[Agents] Failed to show validation warnings:", err);
    });
  }

  const invalidAgentIds = new Set(invalidAgents.map((a) => a.agent.id));
  cachedAgentsWithStatus = mergedAgents
    .filter((agent) => !invalidAgentIds.has(agent.id))
    .map((agent) => ({
      ...agent,
      available: isCommandAvailable(agent.command),
    }))
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    );

  return cachedAgentsWithStatus;
}

/**
 * Gets the first available agent, or falls back to the default (first merged agent).
 */
export function getFirstAvailableAgent(): AgentConfig {
  const agents = getAgentsWithStatus();
  const available = agents.find((a) => a.available);
  return available ?? getMergedAgents()[0];
}

/**
 * Retrieves an agent by its id from the merged agent list.
 */
export function getAgent(id: string): AgentConfig | undefined {
  const agents = getAgentsWithStatus();
  return agents.find((a) => a.id === id);
}

/**
 * Checks if an agent is available by verifying its command exists.
 */
export function isAgentAvailable(agentId: string): boolean {
  const agents = getAgentsWithStatus();
  const agent = agents.find((a) => a.id === agentId);
  return agent?.available ?? false;
}

/**
 * Returns the global npm install command for an agent, or undefined when the
 * agent cannot be installed via npm.
 */
export function getNpmInstallCommand(agent: AgentConfig): string | undefined {
  return agent.npmPackage ? `npm install -g ${agent.npmPackage}` : undefined;
}

/**
 * Returns built-in agents whose CLI is not installed on this machine.
 * Built-in agents replaced by a custom-agent configuration with the same id
 * are excluded, since the user already provides their own command for them.
 */
export function getMissingBuiltinAgents(): AgentConfig[] {
  const customIds = new Set(getCustomAgents().map((c) => c.id));
  return AGENTS.filter(
    (agent) => !customIds.has(agent.id) && !isCommandAvailable(agent.command)
  );
}
