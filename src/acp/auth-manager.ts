import * as vscode from "vscode";
import type { AuthMethod } from "@agentclientprotocol/sdk/unstable";
import type { ACPClient } from "./client";

/** Auth methods the agent handles itself via the ACP `authenticate` RPC. */
export type AgentAuthMethod = Exclude<AuthMethod, { type: "terminal" }>;

/**
 * Auth methods where the client launches the agent's own TUI in a terminal
 * for the user to log in; MUST NOT be passed to `authenticate`.
 */
export type TerminalAuthMethod = Extract<AuthMethod, { type: "terminal" }>;

export interface ClassifiedAuthMethods {
  agentMethods: AgentAuthMethod[];
  terminalMethods: TerminalAuthMethod[];
}

/**
 * Split advertised auth methods into agent-type (RPC) and terminal-type
 * (interactive TUI) buckets. Methods without a `type` field are agent-type.
 */
export function classifyAuthMethods(
  methods: AuthMethod[]
): ClassifiedAuthMethods {
  const agentMethods: AgentAuthMethod[] = [];
  const terminalMethods: TerminalAuthMethod[] = [];
  for (const method of methods) {
    if ("type" in method && method.type === "terminal") {
      terminalMethods.push(method);
    } else {
      agentMethods.push(method);
    }
  }
  return { agentMethods, terminalMethods };
}

/**
 * Interactive authentication flows for ACP agents, triggered when an agent
 * returns `auth_required` for a session request.
 *
 * Auth state lives inside the agent process (agents persist their own
 * credentials), so nothing is stored client-side here.
 */
export class AuthManager {
  /** In-flight auth flows keyed by agentId so concurrent sessions share one. */
  private pendingAuth = new Map<string, Promise<boolean>>();

  /**
   * Run the auth flow for an agent, or join the flow already running for
   * the same agent. Resolves `true` when authentication succeeded and the
   * caller may retry its session request.
   */
  ensureAuthenticated(agentId: string, client: ACPClient): Promise<boolean> {
    const existing = this.pendingAuth.get(agentId);
    if (existing) return existing;
    const flow = this.runAuthFlow(agentId, client).finally(() => {
      this.pendingAuth.delete(agentId);
    });
    this.pendingAuth.set(agentId, flow);
    return flow;
  }

  private async runAuthFlow(
    _agentId: string,
    client: ACPClient
  ): Promise<boolean> {
    const methods = client.getAuthMethods();
    if (methods.length === 0) {
      vscode.window.showErrorMessage(
        `Agent "${client.getAgentName()}" requires authentication but did not advertise any auth methods.`
      );
      return false;
    }

    const { agentMethods, terminalMethods } = classifyAuthMethods(methods);
    if (agentMethods.length > 0) {
      return this.authenticateViaRpc(client, agentMethods);
    }
    return this.authenticateViaTerminal(client, terminalMethods);
  }

  /**
   * Pick an auth method via QuickPick; auto-selects when there is exactly
   * one. Returns `null` when the user dismissed the picker.
   */
  private async pickMethod<T extends AuthMethod>(
    methods: T[],
    agentName: string
  ): Promise<T | null> {
    if (methods.length === 1) return methods[0];
    const items = methods.map((method) => ({
      label: method.name,
      detail: method.description ?? undefined,
      method,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `"${agentName}" requires authentication — select a login method`,
    });
    return picked?.method ?? null;
  }

  /** Agent-type methods: select one and call the ACP `authenticate` RPC. */
  private async authenticateViaRpc(
    client: ACPClient,
    methods: AgentAuthMethod[]
  ): Promise<boolean> {
    const method = await this.pickMethod(methods, client.getAgentName());
    if (!method) return false;

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Authenticating "${client.getAgentName()}" via "${method.name}"…`,
          cancellable: true,
        },
        async (_progress, token) => {
          const request = client.authenticate(method.id);
          const cancelled = new Promise<"cancelled">((resolve) =>
            token.onCancellationRequested(() => resolve("cancelled"))
          );
          const result = await Promise.race([request, cancelled]);
          if (result === "cancelled") {
            // The RPC cannot be aborted; the agent may still complete an
            // OAuth flow in the background. Swallow its eventual outcome.
            void request.catch(() => {});
            throw new vscode.CancellationError();
          }
        }
      );
      return true;
    } catch (error) {
      if (error instanceof vscode.CancellationError) return false;
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(
        `Authentication with "${client.getAgentName()}" failed: ${message}`
      );
      return false;
    }
  }

  /**
   * Terminal-type methods: launch the agent binary in an integrated
   * terminal for interactive TUI login. The spec signals success by a zero
   * process exit, but TUIs that stay open after login make that
   * unreliable — so success is the user's explicit "signed in" choice.
   */
  private async authenticateViaTerminal(
    client: ACPClient,
    methods: TerminalAuthMethod[]
  ): Promise<boolean> {
    const method = await this.pickMethod(methods, client.getAgentName());
    if (!method) return false;

    const config = client.getAgentConfig();
    const terminal = vscode.window.createTerminal({
      name: `${client.getAgentName()} login`,
      shellPath: config.command,
      shellArgs: [...config.args, ...(method.args ?? [])],
      // method.env overrides the agent's base launch env, matching how the
      // normal spawn merges agentConfig.env.
      env: { ...config.env, ...method.env },
    });
    terminal.show();

    const choice = await vscode.window.showInformationMessage(
      `Complete the login for "${client.getAgentName()}" in the terminal, then retry.`,
      "Signed in — retry",
      "Cancel"
    );
    return choice === "Signed in — retry";
  }
}
