import * as assert from "assert";
import {
  AGENTS,
  getAgent,
  getFirstAvailableAgent,
  getAgentsWithStatus,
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
});
