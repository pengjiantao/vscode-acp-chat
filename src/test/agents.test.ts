import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  AGENT_RUNTIME_HINTS,
  BUILTIN_REGISTRY_AGENT_IDS,
  LEGACY_AGENT_ID_ALIASES,
  configureAgentServices,
  getAgent,
  getAgentsWithStatus,
  getCustomAgents,
  getFirstAvailableAgent,
  getMergedAgents,
  getRegistryAgentsWithStatus,
  invalidateAgentCache,
  isAgentAvailable,
  resolveCanonicalAgentId,
} from "../acp/agents";
import { validateAgent, validateCustomAgents } from "../acp/agent-validator";
import { AgentInstaller } from "../acp/agent-installer";
import { RegistryService } from "../acp/registry";

suite("Agent Catalog & Validation", () => {
  let tmpRoot: string;

  setup(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-acp-agents-"));
    configureAgentServices(null, null);
    invalidateAgentCache();
  });

  teardown(() => {
    configureAgentServices(null, null);
    invalidateAgentCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function setupMockRegistryAndInstaller(
    entries: {
      id: string;
      name: string;
      version: string;
      installedVersion?: string;
      cmdOnPathName?: string;
    }[]
  ): { registry: RegistryService; installer: AgentInstaller } {
    const repoDir = path.join(tmpRoot, "registry", "repo");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    for (const e of entries) {
      const dir = path.join(repoDir, e.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "agent.json"),
        JSON.stringify({
          id: e.id,
          name: e.name,
          version: e.version,
          description: `${e.name} description`,
          website: `https://example.com/${e.id}`,
          distribution: {
            binary: {
              "windows-x86_64": {
                archive: `https://example.com/${e.id}.zip`,
                cmd: e.cmdOnPathName ?? `${e.id}.exe`,
              },
              "linux-x86_64": {
                archive: `https://example.com/${e.id}.tar.gz`,
                cmd: e.cmdOnPathName ?? e.id,
              },
              "darwin-aarch64": {
                archive: `https://example.com/${e.id}.tar.gz`,
                cmd: e.cmdOnPathName ?? e.id,
              },
            },
          },
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "icon.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="currentColor" d="M0 0h16v16H0z"/></svg>',
        "utf8"
      );
    }

    const storagePath = tmpRoot;
    const storageUri = vscode.Uri.file(storagePath);
    const registry = new RegistryService({
      storagePath,
      storageUri,
      gitRunner: async (args) => {
        if (args.includes("get-url")) {
          return {
            stdout: "https://github.com/agentclientprotocol/registry.git\n",
            stderr: "",
          };
        }
        if (args.includes("rev-parse") && args.includes("HEAD")) {
          return { stdout: "abc123\n", stderr: "" };
        }
        if (args.includes("rev-parse") && args.includes("FETCH_HEAD")) {
          return { stdout: "abc123\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const installer = new AgentInstaller({
      storagePath,
      platformInfo: { platform: "linux", arch: "x64", isMusl: false },
    });

    // Materialize installed manifests on disk if requested
    for (const e of entries) {
      if (e.installedVersion) {
        const agentDir = path.join(storagePath, "agents", e.id);
        const verDir = path.join(agentDir, "versions", e.installedVersion);
        fs.mkdirSync(verDir, { recursive: true });
        const execName = e.cmdOnPathName ?? e.id;
        fs.writeFileSync(path.join(verDir, execName), "mock-binary", "utf8");
        fs.writeFileSync(
          path.join(agentDir, "install.json"),
          JSON.stringify({
            id: e.id,
            currentVersion: e.installedVersion,
            previousVersions: [],
            versions: {
              [e.installedVersion]: {
                version: e.installedVersion,
                distributionType: "binary",
                command: execName,
                args: ["--acp"],
                installedAt: Date.now(),
                metadata: { name: e.name, description: `${e.name} desc` },
              },
            },
          }),
          "utf8"
        );
      }
    }

    return { registry, installer };
  }

  test("returns undefined for getFirstAvailableAgent when nothing is installed or configured", () => {
    const first = getFirstAvailableAgent();
    assert.strictEqual(first, undefined);
  });

  test("loads registry agents sorted alphabetically with icons and runtime hints", async () => {
    const { registry, installer } = setupMockRegistryAndInstaller([
      {
        id: "z-agent",
        name: "Zebra Agent",
        version: "2.0.0",
        installedVersion: "1.5.0",
      },
      {
        id: "codebuddy-code",
        name: "CodeBuddy Code",
        version: "1.0.0",
        installedVersion: "1.0.0",
      },
    ]);

    await registry.sync();
    configureAgentServices(registry, installer);

    const all = getAgentsWithStatus(true);
    assert.strictEqual(all[0].id, "codebuddy-code");
    assert.strictEqual(all[0].processMode, "isolated");
    assert.strictEqual(
      AGENT_RUNTIME_HINTS["codebuddy-code"]?.processMode,
      "isolated"
    );
    assert.strictEqual(all[1].id, "z-agent");
    assert.strictEqual(all[1].processMode, "shared");
    assert.strictEqual(all[1].updateAvailable, true);
    assert.strictEqual(all[1].version, "1.5.0");
    assert.strictEqual(all[1].latestVersion, "2.0.0");
    assert.ok(all[0].iconUris?.light);
    assert.ok(all[0].iconUris?.dark);
  });

  test("registry agents ignore local $PATH binaries when not installed via plugin", async () => {
    // Use "node" as cmd name (guaranteed on PATH), yet keep agent uninstalled in installer
    const { registry, installer } = setupMockRegistryAndInstaller([
      {
        id: "path-tool",
        name: "Path Tool",
        version: "1.0.0",
        cmdOnPathName: "node",
      },
    ]);

    await registry.sync();
    configureAgentServices(registry, installer);

    assert.strictEqual(isAgentAvailable("path-tool"), false);
    const entry = getRegistryAgentsWithStatus(true).find(
      (a) => a.id === "path-tool"
    );
    assert.ok(entry);
    assert.strictEqual(entry.available, false);
    assert.strictEqual(entry.command, "");
  });

  test("customAgents never override built-in registry agents and conflicting IDs are rejected cleanly", async () => {
    const { registry, installer } = setupMockRegistryAndInstaller([
      {
        id: "opencode",
        name: "OpenCode",
        version: "1.0.0",
        installedVersion: "1.0.0",
      },
    ]);

    await registry.sync();
    configureAgentServices(registry, installer);

    const customOverrides = [
      {
        id: "opencode",
        name: "Hijack OpenCode",
        command: "node",
        args: ["--version"],
      },
      {
        id: "my-custom",
        name: "My Custom Agent",
        command: "node",
        args: ["--version"],
      },
      {
        id: "my-custom",
        name: "Duplicate Custom Agent",
        command: "node",
        args: [],
      },
    ];

    const merged = getMergedAgents({
      customAgentsOverride: customOverrides,
      suppressWarnings: true,
    });

    // Built-in opencode must stay completely untouched (NOT replaced, NOT filtered out)
    const opencodeEntries = merged.filter((a) => a.id === "opencode");
    assert.strictEqual(opencodeEntries.length, 1);
    assert.strictEqual(opencodeEntries[0].source, "registry");
    assert.strictEqual(opencodeEntries[0].name, "OpenCode");

    // First valid non-conflicting custom entry kept, second duplicate rejected
    const customEntries = merged.filter((a) => a.id === "my-custom");
    assert.strictEqual(customEntries.length, 1);
    assert.strictEqual(customEntries[0].name, "My Custom Agent");
    assert.strictEqual(customEntries[0].custom, true);

    // Direct validator check
    const { validAgents, invalidAgents } = validateCustomAgents(
      customOverrides,
      new Set(["opencode"])
    );
    assert.strictEqual(validAgents.length, 1);
    assert.strictEqual(validAgents[0].id, "my-custom");
    assert.strictEqual(invalidAgents.length, 2);
    assert.ok(
      invalidAgents[0].error.includes(
        "conflicts with a built-in registry agent"
      )
    );
    assert.ok(invalidAgents[1].error.includes("Duplicate custom agent id"));
  });

  test("legacy agent ID aliases resolve to canonical IDs unless shadowed by custom agent", async () => {
    assert.strictEqual(LEGACY_AGENT_ID_ALIASES["claude-code"], "claude-acp");

    const { registry, installer } = setupMockRegistryAndInstaller([
      {
        id: "claude-acp",
        name: "Claude Agent",
        version: "1.0.0",
        installedVersion: "1.0.0",
      },
    ]);

    await registry.sync();
    configureAgentServices(registry, installer);

    assert.strictEqual(
      resolveCanonicalAgentId("claude-code", []),
      "claude-acp"
    );
    assert.strictEqual(
      resolveCanonicalAgentId("claude-code", [
        { id: "claude-code", name: "Custom Claude", command: "node", args: [] },
      ]),
      "claude-code"
    );

    const resolved = getAgent("claude-code");
    assert.ok(resolved);
    assert.strictEqual(resolved.id, "claude-acp");
    assert.strictEqual(isAgentAvailable("claude-code"), true);
  });

  suite("validateAgent", () => {
    test("validates valid agent config", () => {
      const result = validateAgent({
        id: "test-agent",
        name: "Test Agent",
        command: "node",
        args: ["--acp"],
      });
      assert.strictEqual(result.valid, true);
    });

    test("rejects agent without command", () => {
      const result = validateAgent({
        id: "test-agent",
        name: "Test Agent",
        command: "",
        args: [],
      });
      assert.strictEqual(result.valid, false);
    });
  });

  test("getCustomAgents reads configuration safely", () => {
    const customAgents = getCustomAgents();
    assert.ok(Array.isArray(customAgents));
  });

  test("built-in registry IDs remain reserved for customAgents even before initial registry sync finishes", () => {
    assert.ok(BUILTIN_REGISTRY_AGENT_IDS.has("opencode"));
    configureAgentServices(null, null);
    invalidateAgentCache();

    const merged = getMergedAgents({
      customAgentsOverride: [
        {
          id: "opencode",
          name: "Custom OpenCode Before Sync",
          command: "node",
          args: [],
        },
        {
          id: "brand-new-custom",
          name: "Brand New Custom",
          command: "node",
          args: [],
        },
      ],
      suppressWarnings: true,
    });

    assert.strictEqual(
      merged.some((a) => a.id === "opencode"),
      false
    );
    assert.ok(merged.some((a) => a.id === "brand-new-custom"));
  });
});
