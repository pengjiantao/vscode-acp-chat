import * as assert from "assert";
import {
  RequestError,
  type AuthMethod,
} from "@agentclientprotocol/sdk/unstable";
import {
  ACPClient,
  AUTH_REQUIRED_CODE,
  isAuthRequiredError,
} from "../acp/client";
import { classifyAuthMethods } from "../acp/auth-manager";

suite("authenticate", () => {
  suite("isAuthRequiredError", () => {
    test("returns true for RequestError with the auth_required code", () => {
      assert.ok(isAuthRequiredError(RequestError.authRequired()));
    });

    test("returns false for other RequestError codes", () => {
      assert.strictEqual(
        isAuthRequiredError(RequestError.invalidParams()),
        false
      );
    });

    test("returns false for plain errors and non-errors", () => {
      assert.strictEqual(
        isAuthRequiredError(new Error("Authentication required")),
        false
      );
      assert.strictEqual(isAuthRequiredError(null), false);
      assert.strictEqual(isAuthRequiredError(undefined), false);
    });
  });

  suite("classifyAuthMethods", () => {
    const agentMethod: AuthMethod = { id: "api-key", name: "API key" };
    const terminalMethod: AuthMethod = {
      type: "terminal",
      id: "tui-login",
      name: "TUI login",
    };

    test("splits agent-type and terminal-type methods", () => {
      const { agentMethods, terminalMethods } = classifyAuthMethods([
        agentMethod,
        terminalMethod,
      ]);
      assert.deepStrictEqual(agentMethods, [agentMethod]);
      assert.deepStrictEqual(terminalMethods, [terminalMethod]);
    });

    test("treats methods without a type field as agent-type", () => {
      const { agentMethods, terminalMethods } = classifyAuthMethods([
        agentMethod,
      ]);
      assert.deepStrictEqual(agentMethods, [agentMethod]);
      assert.deepStrictEqual(terminalMethods, []);
    });

    test("returns empty buckets for empty input", () => {
      assert.deepStrictEqual(classifyAuthMethods([]), {
        agentMethods: [],
        terminalMethods: [],
      });
    });
  });

  suite("ACPClient auth API", () => {
    test("AUTH_REQUIRED_CODE matches the SDK authRequired error code", () => {
      assert.strictEqual(AUTH_REQUIRED_CODE, -32000);
      assert.strictEqual(RequestError.authRequired().code, AUTH_REQUIRED_CODE);
    });

    test("getAuthMethods starts empty before connecting", () => {
      const client = new ACPClient();
      try {
        assert.deepStrictEqual(client.getAuthMethods(), []);
      } finally {
        client.dispose();
      }
    });

    test("authenticate rejects when not connected", async () => {
      const client = new ACPClient();
      try {
        await assert.rejects(client.authenticate("api-key"), /Not connected/);
      } finally {
        client.dispose();
      }
    });
  });
});
