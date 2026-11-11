import * as assert from "assert";
import {
  AGENTS,
  getAgent,
  getFirstAvailableAgent,
  getAgentsWithStatus,
  getMissingBuiltinAgents,
  getNpmInstallCommand,
  normalizeProcessMode,
} from "../acp/agents";
import { validateAgent } from "../acp/agent-validator";

suite("agents", () => {
  suite("AGENTS", () => {
    test("should have at least one agent defined", () => {
      assert.ok(AGENTS.length > 0);
    });

    test("should have unique ids for all agents", () => {
      const ids = AGENTS.map((a) => a.id);
      const uniqueIds = new Set(ids);
      assert.strictEqual(uniqueIds.size, ids.length);
    });

    test("should have required properties for each agent", () => {
      for (const agent of AGENTS) {
        assert.ok(agent.id, "agent.id should be defined");
        assert.ok(agent.name, "agent.name should be defined");
        assert.ok(agent.command, "agent.command should be defined");
        assert.ok(Array.isArray(agent.args), "agent.args should be an array");
      }
    });

    test("should include opencode agent", () => {
      const opencode = AGENTS.find((a) => a.id === "opencode");
      assert.ok(opencode, "opencode agent should exist");
      assert.strictEqual(opencode?.command, "opencode");
    });

    test("should include claude-code agent", () => {
      const claude = AGENTS.find((a) => a.id === "claude-code");
      assert.ok(claude, "claude-code agent should exist");
      assert.strictEqual(claude?.command, "npx");
    });

    test("should include qoder and qoder-cn agents", () => {
      const qoder = AGENTS.find((a) => a.id === "qoder");
      assert.ok(qoder, "qoder agent should exist");
      assert.strictEqual(qoder?.command, "qoder");
      assert.deepStrictEqual(qoder?.args, ["--acp"]);

      const qoderCn = AGENTS.find((a) => a.id === "qoder-cn");
      assert.ok(qoderCn, "qoder-cn agent should exist");
      assert.strictEqual(qoderCn?.command, "qodercn");
      assert.deepStrictEqual(qoderCn?.args, ["--acp"]);
    });

    test("should configure codebuddy with processMode isolated by default", () => {
      const codebuddy = AGENTS.find((a) => a.id === "codebuddy");
      assert.ok(codebuddy, "codebuddy agent should exist");
      assert.strictEqual(codebuddy?.processMode, "isolated");
    });
  });

  suite("getAgent", () => {
    test("should return agent by id", () => {
      const agent = getAgent("opencode");
      assert.ok(agent, "agent should be defined");
      assert.strictEqual(agent?.id, "opencode");
      assert.strictEqual(agent?.name, "OpenCode");
    });

    test("should return undefined for unknown id", () => {
      const agent = getAgent("nonexistent-agent");
      assert.strictEqual(agent, undefined);
    });
  });

  suite("getFirstAvailableAgent", () => {
    test("should return an agent with required properties", () => {
      const agent = getFirstAvailableAgent();
      assert.ok(agent, "agent should be defined");
      assert.ok(agent.id, "agent.id should be defined");
      assert.ok(agent.name, "agent.name should be defined");
      assert.ok(agent.command, "agent.command should be defined");
      assert.ok(Array.isArray(agent.args), "agent.args should be an array");
    });

    test("should return an agent from AGENTS", () => {
      const agent = getFirstAvailableAgent();
      const agentIds = AGENTS.map((a) => a.id);
      assert.ok(
        agentIds.includes(agent.id),
        `agent.id ${agent.id} should be in AGENTS`
      );
    });
  });

  suite("getAgentsWithStatus", () => {
    test("should return agents sorted alphabetically by name", () => {
      const agents = getAgentsWithStatus();
      for (let i = 0; i < agents.length - 1; i++) {
        const cmp = agents[i].name.localeCompare(
          agents[i + 1].name,
          undefined,
          { sensitivity: "base" }
        );
        assert.ok(
          cmp <= 0,
          `Agent ${agents[i].name} should precede or equal ${agents[i + 1].name}`
        );
      }
    });
  });

  suite("getMissingBuiltinAgents", () => {
    test("should only return built-in agents", () => {
      const builtinIds = new Set(AGENTS.map((a) => a.id));
      for (const agent of getMissingBuiltinAgents()) {
        assert.ok(
          builtinIds.has(agent.id),
          `agent ${agent.id} should be a built-in agent`
        );
        assert.strictEqual(agent.custom, undefined);
      }
    });

    test("should not return duplicate ids", () => {
      const ids = getMissingBuiltinAgents().map((a) => a.id);
      assert.strictEqual(new Set(ids).size, ids.length);
    });
  });

  suite("getNpmInstallCommand", () => {
    test("should build global install command for agents with npmPackage", () => {
      const opencode = AGENTS.find((a) => a.id === "opencode");
      assert.ok(opencode?.npmPackage, "opencode should have an npm package");
      assert.strictEqual(
        getNpmInstallCommand(opencode),
        `npm install -g ${opencode.npmPackage}`
      );
    });

    test("should return undefined for agents without npmPackage", () => {
      const goose = AGENTS.find((a) => a.id === "goose");
      assert.ok(goose);
      assert.strictEqual(goose.npmPackage, undefined);
      assert.strictEqual(getNpmInstallCommand(goose), undefined);
    });

    test("every npm-installable agent should also expose a homepage", () => {
      for (const agent of AGENTS) {
        if (agent.npmPackage) {
          assert.ok(
            agent.homepage,
            `agent ${agent.id} has npmPackage but no homepage`
          );
        }
        if (agent.homepage) {
          assert.ok(
            agent.homepage.startsWith("https://"),
            `agent ${agent.id} homepage should be an https URL`
          );
        }
      }
    });
  });

  suite("validateAgent", () => {
    test("should allow valid agent config without args", () => {
      const result = validateAgent({
        id: "custom-agent",
        name: "Custom Agent",
        command: "node",
        args: [] as string[],
      });
      assert.strictEqual(result.valid, true);
    });

    test("should fail on invalid agent with empty command", () => {
      const result = validateAgent({
        id: "custom-agent",
        name: "Custom Agent",
        command: "",
        args: [],
      });
      assert.strictEqual(result.valid, false);
    });
  });

  suite("normalizeProcessMode", () => {
    test("should return isolated only when explicitly set to isolated", () => {
      assert.strictEqual(normalizeProcessMode("isolated"), "isolated");
      assert.strictEqual(normalizeProcessMode("shared"), "shared");
      assert.strictEqual(normalizeProcessMode(undefined), "shared");
      assert.strictEqual(normalizeProcessMode("unknown"), "shared");
      assert.strictEqual(normalizeProcessMode(null), "shared");
    });
  });
});
