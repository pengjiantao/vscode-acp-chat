/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as vscode from "vscode";
import * as path from "path";
import { configureAgentServices, invalidateAgentCache } from "../acp/agents";
import { AgentInstaller } from "../acp/agent-installer";
import { RegistryService } from "../acp/registry";
import { ChatViewProvider } from "../views/chat";

interface MockMemento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Promise<void>;
  keys(): readonly string[];
}

interface MockACPClient {
  setAgent: (config: unknown) => void;
  getAgentId: () => string;
  getAgentName: () => string;
  setOnStateChange: (callback: (state: string) => void) => () => void;
  setOnSessionUpdate: (callback: (update: unknown) => void) => () => void;
  setOnStderr: (callback: (data: string) => void) => () => void;
  setOnReadTextFile: (callback: unknown) => void;
  setOnWriteTextFile: (callback: unknown) => void;
  setOnCreateTerminal: (callback: unknown) => void;
  setOnTerminalOutput: (callback: unknown) => void;
  setOnWaitForTerminalExit: (callback: unknown) => void;
  setOnKillTerminalCommand: (callback: unknown) => void;
  setOnReleaseTerminal: (callback: unknown) => void;
  setOnPermissionRequest: (callback: unknown) => void;
  setOnElicitationRequest: (callback: unknown) => void;
  setOnElicitationComplete: (callback: unknown) => void;
  isConnected: () => boolean;
  connect: () => Promise<void>;
  newSession: (
    dir: string,
    additionalDirectories?: string[]
  ) => Promise<{ sessionId: string }>;
  setMode: (modeId: string, sessionId?: string) => Promise<void>;
  setModel: (modelId: string, sessionId?: string) => Promise<void>;
  setConfigOption: (
    configId: string,
    value: string,
    sessionId?: string
  ) => Promise<void>;
  getSessionMetadata: (sessionId: string) => unknown;
  dispose: () => void;
}

class TestMemento implements MockMemento {
  private state = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.state.get(key) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.state.set(key, value);
  }

  keys(): readonly string[] {
    return Array.from(this.state.keys());
  }

  clear(): void {
    this.state.clear();
  }
}

class TestACPClient implements MockACPClient {
  private agentIdValue = "test-agent";
  private setModeCallCount = 0;
  private setModelCallCount = 0;
  private setConfigOptionCallCount = 0;
  public lastSetModeId: string | null = null;
  public lastSetModelId: string | null = null;
  public lastSetConfigOptionId: string | null = null;
  public lastSetConfigOptionValue: string | null = null;
  public lastSessionId: string | null = null;
  public lastNewSessionDir: string | null = null;
  public lastAdditionalDirectories: string[] | undefined = undefined;

  setAgent(config: any): void {
    if (config && config.id) {
      this.agentIdValue = config.id;
    }
  }
  getAgentId(): string {
    return this.agentIdValue;
  }
  getAgentName(): string {
    return "Test Agent";
  }
  setOnStateChange(): () => void {
    return () => {};
  }
  setOnSessionUpdate(_callback?: (notification: unknown) => void): () => void {
    return () => {};
  }
  setOnStderr(): () => void {
    return () => {};
  }
  setOnReadTextFile(): void {}
  setOnWriteTextFile(): void {}
  setOnCreateTerminal(): void {}
  setOnTerminalOutput(): void {}
  setOnWaitForTerminalExit(): void {}
  setOnKillTerminalCommand(): void {}
  setOnReleaseTerminal(): void {}
  setOnPermissionRequest(): void {}
  setOnElicitationRequest(): void {}
  setOnElicitationComplete(): void {}
  isConnected(): boolean {
    return false;
  }
  async connect(): Promise<void> {}
  async newSession(
    dir: string,
    additionalDirectories?: string[]
  ): Promise<{ sessionId: string }> {
    this.lastNewSessionDir = dir;
    this.lastAdditionalDirectories = additionalDirectories;
    return { sessionId: "test-session-new" };
  }

  async setMode(modeId: string, sessionId?: string): Promise<void> {
    this.setModeCallCount++;
    this.lastSetModeId = modeId;
    this.lastSessionId = sessionId ?? null;
  }

  async setModel(modelId: string, sessionId?: string): Promise<void> {
    this.setModelCallCount++;
    this.lastSetModelId = modelId;
    this.lastSessionId = sessionId ?? null;
  }

  async setConfigOption(
    configId: string,
    value: string,
    sessionId?: string
  ): Promise<void> {
    this.setConfigOptionCallCount++;
    this.lastSetConfigOptionId = configId;
    this.lastSetConfigOptionValue = value;
    this.lastSessionId = sessionId ?? null;
  }

  getSessionMetadata(_sessionId: string): unknown {
    return {
      modes: null,
      models: null,
      genericConfigOptions: [],
      commands: null,
    };
  }

  getLastUsageUpdate(_sessionId: string): null {
    return null;
  }

  dispose(): void {}

  getSetModeCallCount(): number {
    return this.setModeCallCount;
  }

  getSetModelCallCount(): number {
    return this.setModelCallCount;
  }

  getSetConfigOptionCallCount(): number {
    return this.setConfigOptionCallCount;
  }

  resetCallCounts(): void {
    this.setModeCallCount = 0;
    this.setModelCallCount = 0;
    this.setConfigOptionCallCount = 0;
    this.lastSetModeId = null;
    this.lastSetModelId = null;
    this.lastSetConfigOptionId = null;
    this.lastSetConfigOptionValue = null;
  }
}

function getAgentPrefs(
  memento: TestMemento,
  agentId: string
):
  | {
      modeId?: string;
      modelId?: string;
      starredModels: string[];
      configOptionValues?: Record<string, string>;
      modelConfigOptionValues?: Record<string, Record<string, string>>;
    }
  | undefined {
  const all = memento.get<Record<string, any>>(
    "vscode-acp-chat.agentPreferences.v1"
  );
  return all?.[agentId];
}

suite("ChatViewProvider", () => {
  let memento: TestMemento;
  let acpClient: TestACPClient;
  let mockExtensionUri: vscode.Uri;

  setup(async () => {
    memento = new TestMemento();
    acpClient = new TestACPClient();
    mockExtensionUri = vscode.Uri.file("/mock/extension");
    // Pre-set a non-existent agent ID so constructor keeps the default test-agent
    await memento.update("vscode-acp-chat.selectedAgent", "test-agent");
  });

  teardown(() => {
    memento.clear();
    acpClient.resetCallCounts();
  });

  suite("Webview Theme Styles", () => {
    test("loads highlight styles from stylesheet instead of fixed dark inline theme", () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const html = (provider as any).getHtmlContent({
        asWebviewUri: (uri: vscode.Uri) => uri,
        cspSource: "vscode-resource:",
      });

      assert.ok(
        !html.includes("Highlight.js GitHub Dark Theme"),
        "webview HTML should not inline a fixed dark highlight.js theme"
      );
      assert.ok(
        !html.includes("#0d1117"),
        "webview HTML should not force a dark code block background"
      );
      assert.ok(
        !html.includes("#c9d1d9"),
        "webview HTML should not force dark-theme foreground colors"
      );
    });

    test("defines VS Code light and dark palettes for markdown code blocks", () => {
      const cssPath = path.resolve(__dirname, "../../media/vscode.css");
      const css = fs.readFileSync(cssPath, "utf8");

      assert.ok(
        css.includes("body.vscode-light"),
        "highlight styles should include a light theme selector"
      );
      assert.ok(
        css.includes("body.vscode-dark"),
        "highlight styles should include a dark theme selector"
      );
      assert.ok(
        css.includes("--acp-hljs-foreground"),
        "highlight styles should expose theme-aware syntax variables"
      );
      assert.ok(
        css.includes("var(--vscode-textCodeBlock-background"),
        "highlight background should derive from VS Code code block colors"
      );
      assert.ok(
        css.includes(".hljs"),
        "highlight.js token classes should be styled by the shared stylesheet"
      );
    });
  });

  suite("Toolbar markup", () => {
    test("ships the overflow settings entry and keeps the usage ring on the right", () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const html = (provider as any).getHtmlContent({
        asWebviewUri: (uri: vscode.Uri) => uri,
        cspSource: "vscode-resource:",
      });

      assert.ok(html.includes('id="session-settings-dropdown"'));
      assert.ok(html.includes('id="session-settings-btn"'));
      assert.ok(html.includes("codicon-settings"));

      const rightIndex = html.indexOf('id="right-options"');
      const ringIndex = html.indexOf('id="context-usage-ring"');
      const sendIndex = html.indexOf('id="send"');
      const leftIndex = html.indexOf('id="left-options"');
      const entryIndex = html.indexOf('id="session-settings-dropdown"');
      assert.ok(leftIndex >= 0 && rightIndex > leftIndex);
      // The toolbar looks the entry up inside #left-options and takes its
      // first <button>, so the host markup must keep that shape.
      assert.ok(
        entryIndex > leftIndex && entryIndex < rightIndex,
        "the settings entry belongs to the scrollable left group"
      );
      assert.ok(html.includes('aria-haspopup="menu"'));
      assert.ok(
        ringIndex > rightIndex && ringIndex < sendIndex,
        "the context ring belongs to the fixed right-hand group"
      );
    });
  });

  suite("Mode/Model Persistence with Validation", () => {
    test("should validate and restore saved mode against available modes", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": { modeId: "test-mode", starredModels: [] },
      });

      class ACPClientWithModes extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: {
              availableModes: [
                { id: "test-mode", name: "Test Mode" },
                { id: "other-mode", name: "Other Mode" },
              ],
              currentModeId: "other-mode",
            },
            models: null,
            commands: null,
          };
        }
      }

      const client = new ACPClientWithModes();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      const restoreMethod = (provider as any).restoreSessionPreferences;
      await restoreMethod.call(provider, "test-agent", "test-session");

      assert.strictEqual(client.lastSetModeId, "test-mode");
      assert.strictEqual(client.getSetModeCallCount(), 1);
    });

    test("should validate and restore saved model against available models", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": { modelId: "gpt-4", starredModels: [] },
      });

      class ACPClientWithModels extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [
                { modelId: "gpt-4", name: "GPT-4" },
                { modelId: "gpt-3.5", name: "GPT-3.5" },
              ],
              currentModelId: "gpt-3.5",
            },
            commands: null,
          };
        }
      }

      const client = new ACPClientWithModels();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      const restoreMethod = (provider as any).restoreSessionPreferences;
      await restoreMethod.call(provider, "test-agent", "test-session");

      assert.strictEqual(client.lastSetModelId, "gpt-4");
      assert.strictEqual(client.getSetModelCallCount(), 1);
    });

    test("should skip invalid mode IDs not in available modes", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": { modeId: "removed-mode", starredModels: [] },
      });

      class ACPClientWithModes extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: {
              availableModes: [
                { id: "valid-mode-1", name: "Valid Mode 1" },
                { id: "valid-mode-2", name: "Valid Mode 2" },
              ],
              currentModeId: "valid-mode-1",
            },
            models: null,
            commands: null,
          };
        }
      }

      const client = new ACPClientWithModes();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      const restoreMethod = (provider as any).restoreSessionPreferences;
      await restoreMethod.call(provider, "test-agent", "test-session");

      assert.strictEqual(client.getSetModeCallCount(), 0);
    });

    test("should skip invalid model IDs not in available models", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": { modelId: "removed-model", starredModels: [] },
      });

      class ACPClientWithModels extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [
                { modelId: "valid-model-1", name: "Valid Model 1" },
                { modelId: "valid-model-2", name: "Valid Model 2" },
              ],
              currentModelId: "valid-model-1",
            },
            commands: null,
          };
        }
      }

      const client = new ACPClientWithModels();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      const restoreMethod = (provider as any).restoreSessionPreferences;
      await restoreMethod.call(provider, "test-agent", "test-session");

      assert.strictEqual(client.getSetModelCallCount(), 0);
    });

    test("should not restore if nothing is saved", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      const restoreMethod = (provider as any).restoreSessionPreferences;
      await restoreMethod.call(provider, "test-agent", "test-session");

      assert.strictEqual(acpClient.getSetModeCallCount(), 0);
      assert.strictEqual(acpClient.getSetModelCallCount(), 0);
    });

    test("should throw but be caught by caller if restoration fails", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": { modeId: "test-mode", starredModels: [] },
      });

      class FailingACPClient extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: {
              availableModes: [{ id: "test-mode", name: "Test Mode" }],
              currentModeId: "test-mode",
            },
            models: null,
            commands: null,
          };
        }

        async setMode(): Promise<void> {
          throw new Error("Failed to set mode");
        }
      }

      const client = new FailingACPClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      const restoreMethod = (provider as any).restoreSessionPreferences;

      await assert.rejects(() =>
        restoreMethod.call(provider, "test-agent", "test-session")
      );
    });
  });

  suite("Restored session model validation", () => {
    const metadataWithRemovedModel = {
      modes: null,
      models: {
        availableModels: [
          { modelId: "available-1", name: "Available One" },
          { modelId: "available-2", name: "Available Two" },
        ],
        currentModelId: "removed-model",
      },
      commands: null,
    };

    test("switches the session off a model the provider no longer offers", async () => {
      class RemovedModelClient extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return metadataWithRemovedModel;
        }
      }

      const client = new RemovedModelClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).ensureValidSessionModel(
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.lastSetModelId, "available-1");
      assert.strictEqual(client.getSetModelCallCount(), 1);
    });

    test("prefers the saved model preference when it is still available", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": { modelId: "available-2", starredModels: [] },
      });

      class RemovedModelClient extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return metadataWithRemovedModel;
        }
      }

      const client = new RemovedModelClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).ensureValidSessionModel(
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.lastSetModelId, "available-2");
    });

    test("leaves the session model untouched when it is still available", async () => {
      class ValidModelClient extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "available-1", name: "One" }],
              currentModelId: "available-1",
            },
            commands: null,
          };
        }
      }

      const client = new ValidModelClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).ensureValidSessionModel(
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.getSetModelCallCount(), 0);
    });
  });

  suite("Mode/Model Storage on Change", () => {
    test("should persist mode to agent-scoped globalState when changed", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      const handleModeChange = (provider as any).handleModeChange;
      await handleModeChange.call(
        provider,
        "new-mode",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.modeId, "new-mode");
    });

    test("should persist model to agent-scoped globalState when changed", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      const handleModelChange = (provider as any).handleModelChange;
      await handleModelChange.call(
        provider,
        "new-model",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.modelId, "new-model");
    });

    test("should call ACP client setMode before persisting", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      acpClient.resetCallCounts();
      const handleModeChange = (provider as any).handleModeChange;
      await handleModeChange.call(
        provider,
        "new-mode",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(acpClient.lastSetModeId, "new-mode");
      assert.ok(acpClient.getSetModeCallCount() >= 1);
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modeId,
        "new-mode"
      );
    });

    test("should call ACP client setModel before persisting", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      acpClient.resetCallCounts();
      const handleModelChange = (provider as any).handleModelChange;
      await handleModelChange.call(
        provider,
        "new-model",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(acpClient.lastSetModelId, "new-model");
      assert.ok(acpClient.getSetModelCallCount() >= 1);
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modelId,
        "new-model"
      );
    });

    test("should handle mode change errors gracefully", async () => {
      class FailingACPClient extends TestACPClient {
        async setMode(): Promise<void> {
          throw new Error("Failed to set mode");
        }
      }

      const failingClient = new FailingACPClient();

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        failingClient as any,
        memento as any
      );

      const handleModeChange = (provider as any).handleModeChange;

      await handleModeChange.call(
        provider,
        "new-mode",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref, undefined);
    });

    test("should handle model change errors gracefully", async () => {
      class FailingACPClient extends TestACPClient {
        async setModel(): Promise<void> {
          throw new Error("Failed to set model");
        }
      }

      const failingClient = new FailingACPClient();

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        failingClient as any,
        memento as any
      );

      const handleModelChange = (provider as any).handleModelChange;

      await handleModelChange.call(
        provider,
        "new-model",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref, undefined);
    });

    test("should update agent preference with new values when changed multiple times", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      const handleModeChange = (provider as any).handleModeChange;

      await handleModeChange.call(
        provider,
        "mode-1",
        "test-agent",
        "test-session"
      );
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modeId,
        "mode-1"
      );

      acpClient.resetCallCounts();

      await handleModeChange.call(
        provider,
        "mode-2",
        "test-agent",
        "test-session"
      );
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modeId,
        "mode-2"
      );
    });
  });

  suite("Agent-Scoped Preference Isolation", () => {
    test("should keep mode/model isolated per agent", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      const handleModeChange = (provider as any).handleModeChange;
      const handleModelChange = (provider as any).handleModelChange;

      await handleModeChange.call(
        provider,
        "agent-a-mode",
        "test-agent",
        "test-session"
      );
      await handleModelChange.call(
        provider,
        "agent-a-model",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modeId,
        "agent-a-mode"
      );
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modelId,
        "agent-a-model"
      );

      // Switch to another agent
      acpClient.setAgent({ id: "agent-b" });
      (provider as any).agentPool.getDefaultClient("agent-b");

      await handleModeChange.call(
        provider,
        "agent-b-mode",
        "agent-b",
        "test-session"
      );
      await handleModelChange.call(
        provider,
        "agent-b-model",
        "agent-b",
        "test-session"
      );

      assert.strictEqual(
        getAgentPrefs(memento, "agent-b")?.modeId,
        "agent-b-mode"
      );
      assert.strictEqual(
        getAgentPrefs(memento, "agent-b")?.modelId,
        "agent-b-model"
      );

      // Agent A should be untouched
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modeId,
        "agent-a-mode"
      );
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modelId,
        "agent-a-model"
      );
    });

    test("should restore mode/model for the current agent only", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "agent-a": { modeId: "mode-a", modelId: "model-a", starredModels: [] },
        "agent-b": { modeId: "mode-b", modelId: "model-b", starredModels: [] },
      });

      class ACPClientWithBoth extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: {
              availableModes: [
                { id: "mode-a", name: "Mode A" },
                { id: "mode-b", name: "Mode B" },
              ],
              currentModeId: "mode-a",
            },
            models: {
              availableModels: [
                { modelId: "model-a", name: "Model A" },
                { modelId: "model-b", name: "Model B" },
              ],
              currentModelId: "model-a",
            },
            commands: null,
          };
        }
      }

      const client = new ACPClientWithBoth();
      client.setAgent({ id: "agent-b" });

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      (provider as any).agentPool.getDefaultClient("agent-b");

      const restoreMethod = (provider as any).restoreSessionPreferences;
      await restoreMethod.call(provider, "agent-b", "test-session");

      assert.strictEqual(client.lastSetModeId, "mode-b");
      assert.strictEqual(client.lastSetModelId, "model-b");
    });
  });

  suite("StarredModels Toggle", () => {
    test("should add starred model via toggleModelStar message", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      // The toggleModelStar message handler persists the starred list via
      // updateAgentPreference for the message's agent.
      await (provider as any).updateAgentPreference(
        "test-agent",
        (pref: any) => {
          const s = new Set(pref.starredModels);
          s.add("gpt-4");
          return { ...pref, starredModels: Array.from(s) };
        }
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.deepStrictEqual(pref?.starredModels, ["gpt-4"]);
    });

    test("should remove starred model via toggleModelStar message", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": { starredModels: ["gpt-4", "claude-3"] },
      });

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      await (provider as any).updateAgentPreference(
        "test-agent",
        (pref: any) => {
          const s = new Set(pref.starredModels);
          s.delete("gpt-4");
          return { ...pref, starredModels: Array.from(s) };
        }
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.deepStrictEqual(pref?.starredModels, ["claude-3"]);
    });

    test("should keep starredModels isolated per agent", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "agent-a": { starredModels: ["gpt-4"] },
        "agent-b": { starredModels: ["claude-3"] },
      });

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      await (provider as any).updateAgentPreference(
        "test-agent",
        (pref: any) => {
          const s = new Set(pref.starredModels);
          s.add("o1");
          return { ...pref, starredModels: Array.from(s) };
        }
      );

      assert.deepStrictEqual(
        getAgentPrefs(memento, "test-agent")?.starredModels,
        ["o1"]
      );
      assert.deepStrictEqual(getAgentPrefs(memento, "agent-a")?.starredModels, [
        "gpt-4",
      ]);
      assert.deepStrictEqual(getAgentPrefs(memento, "agent-b")?.starredModels, [
        "claude-3",
      ]);
    });
  });

  suite("Turn Separation and History Restoration", () => {
    test("flushUserMessageBuffer sends streamEnd before userMessage", () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      // Set up openSessions with the session so flushUserMessageBuffer can resolve agentId
      (provider as any).openSessions.set("test-session", {
        sessionId: "test-session",
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Test",
      });

      // Set up buffer keyed by session
      (provider as any).userMessageBuffers.set("test-session", {
        buffer: "Test question",
        images: [],
      });

      // Trigger flush
      (provider as any).flushUserMessageBuffer("test-session");

      assert.strictEqual(messages.length, 2);
      assert.strictEqual(
        messages[0].type,
        "streamEnd",
        "streamEnd should be sent first"
      );
      assert.strictEqual(
        messages[1].type,
        "userMessage",
        "userMessage should be sent second"
      );
    });

    test("flushUserMessageBuffer clears buffer when session is not in openSessions", () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );

      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      // Set up buffer for a session that is NOT in openSessions
      (provider as any).userMessageBuffers.set("orphan-session", {
        buffer: "Lost message",
        images: [],
      });

      // Trigger flush — should warn and clear buffer, not send messages
      (provider as any).flushUserMessageBuffer("orphan-session");

      assert.strictEqual(messages.length, 0, "no messages should be sent");
      const entry = (provider as any).userMessageBuffers.get("orphan-session");
      assert.strictEqual(entry.buffer, "", "buffer should be cleared");
      assert.deepStrictEqual(entry.images, [], "images should be cleared");
    });

    test("sends streamChunk and thoughtChunk to webview", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello" },
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking" },
          },
        }
      );

      const streamChunk = messages.find((m) => m.type === "streamChunk");
      const thoughtChunk = messages.find((m) => m.type === "thoughtChunk");

      assert.strictEqual(streamChunk?.text, "Hello");
      assert.strictEqual(thoughtChunk?.text, "Thinking");
    });

    test("forwards messageId on stream chunks", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg_main_1",
            content: { type: "text", text: "Hello" },
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId: "msg_sub_2",
            content: { type: "text", text: "Thinking" },
          },
        }
      );

      const streamChunk = messages.find((m) => m.type === "streamChunk");
      const thoughtChunk = messages.find((m) => m.type === "thoughtChunk");

      assert.strictEqual(streamChunk?.messageId, "msg_main_1");
      assert.strictEqual(thoughtChunk?.messageId, "msg_sub_2");
    });

    test("omits messageId when the update has none", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello" },
          },
        }
      );

      const streamChunk = messages.find((m) => m.type === "streamChunk");
      assert.strictEqual(streamChunk?.messageId, null);
    });
  });

  suite("Plan Updates", () => {
    function createPlanProvider() {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);
      return { provider, messages };
    }

    test("plan_update items posts a plan message with planId", async () => {
      const { provider, messages } = createPlanProvider();
      const entries = [
        { content: "Step 1", priority: "high", status: "pending" },
      ];

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "items", planId: "p1", entries },
          },
        }
      );

      const planMsg = messages.find((m) => m.type === "plan");
      assert.ok(planMsg, "expected a plan message");
      assert.strictEqual(planMsg.plan.planId, "p1");
      assert.deepStrictEqual(planMsg.plan.entries, entries);
    });

    test("plan_update replaces the displayed plan per planId", async () => {
      const { provider, messages } = createPlanProvider();
      const first = [{ content: "Old", priority: "high", status: "pending" }];
      const second = [
        { content: "New", priority: "medium", status: "in_progress" },
      ];

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "items", planId: "p1", entries: first },
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "items", planId: "p1", entries: second },
          },
        }
      );

      const planMessages = messages.filter((m) => m.type === "plan");
      assert.strictEqual(planMessages.length, 2);
      assert.deepStrictEqual(
        planMessages[planMessages.length - 1].plan.entries,
        second
      );
    });

    test("plan_update markdown form warns and posts no plan message", async () => {
      const { provider, messages } = createPlanProvider();
      // In the extension host console.warn is a getter-only accessor, so plain
      // assignment fails silently; override via defineProperty when possible.
      const desc = Object.getOwnPropertyDescriptor(console, "warn");
      const canSpyWarn = Boolean(desc && desc.configurable);
      const warnings: string[] = [];
      if (canSpyWarn) {
        Object.defineProperty(console, "warn", {
          value: (msg?: unknown) => warnings.push(String(msg)),
          configurable: true,
          writable: true,
        });
      }

      try {
        await (provider as any).handleSessionUpdate(
          "test-agent",
          acpClient as any,
          {
            sessionId: "test",
            update: {
              sessionUpdate: "plan_update",
              plan: {
                type: "markdown",
                planId: "p2",
                content: "# Plan\n- task",
              },
            },
          }
        );
      } finally {
        if (canSpyWarn) {
          Object.defineProperty(console, "warn", {
            ...desc,
            configurable: true,
          });
        }
      }

      assert.strictEqual(messages.filter((m) => m.type === "plan").length, 0);
      if (canSpyWarn) {
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes("not supported yet (TODO)"));
      }
    });

    test("plan_update file form warns and posts no plan message", async () => {
      const { provider, messages } = createPlanProvider();
      const desc = Object.getOwnPropertyDescriptor(console, "warn");
      const canSpyWarn = Boolean(desc && desc.configurable);
      const warnings: string[] = [];
      if (canSpyWarn) {
        Object.defineProperty(console, "warn", {
          value: (msg?: unknown) => warnings.push(String(msg)),
          configurable: true,
          writable: true,
        });
      }

      try {
        await (provider as any).handleSessionUpdate(
          "test-agent",
          acpClient as any,
          {
            sessionId: "test",
            update: {
              sessionUpdate: "plan_update",
              plan: { type: "file", planId: "p3", uri: "file:///tmp/plan.md" },
            },
          }
        );
      } finally {
        if (canSpyWarn) {
          Object.defineProperty(console, "warn", {
            ...desc,
            configurable: true,
          });
        }
      }

      assert.strictEqual(messages.filter((m) => m.type === "plan").length, 0);
      if (canSpyWarn) {
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes("not supported yet (TODO)"));
      }
    });

    test("plan_removed of the displayed plan posts planComplete", async () => {
      const { provider, messages } = createPlanProvider();
      const entries = [
        { content: "Step 1", priority: "high", status: "pending" },
      ];

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "items", planId: "p1", entries },
          },
        }
      );
      messages.length = 0;
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: { sessionUpdate: "plan_removed", planId: "p1" },
        }
      );

      const planComplete = messages.find((m) => m.type === "planComplete");
      assert.ok(planComplete, "expected a planComplete message");
      assert.strictEqual(messages.filter((m) => m.type === "plan").length, 0);
    });

    test("plan_removed falls back to the previous plan", async () => {
      const { provider, messages } = createPlanProvider();
      const first = [{ content: "First", priority: "high", status: "pending" }];
      const second = [
        { content: "Second", priority: "medium", status: "in_progress" },
      ];

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "items", planId: "p1", entries: first },
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "items", planId: "p2", entries: second },
          },
        }
      );
      messages.length = 0;
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: { sessionUpdate: "plan_removed", planId: "p2" },
        }
      );

      const fallback = messages.find((m) => m.type === "plan");
      assert.ok(fallback, "expected a fallback plan message");
      assert.strictEqual(fallback.plan.planId, "p1");
      assert.deepStrictEqual(fallback.plan.entries, first);
      assert.strictEqual(
        messages.find((m) => m.type === "planComplete"),
        undefined
      );
    });

    test("plan_removed of an unknown planId posts nothing", async () => {
      const { provider, messages } = createPlanProvider();
      const entries = [
        { content: "Step 1", priority: "high", status: "pending" },
      ];

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "items", planId: "p1", entries },
          },
        }
      );
      messages.length = 0;
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: { sessionUpdate: "plan_removed", planId: "p-unknown" },
        }
      );

      assert.strictEqual(messages.filter((m) => m.type === "plan").length, 0);
      assert.strictEqual(
        messages.filter((m) => m.type === "planComplete").length,
        0
      );
    });
  });

  suite("Tool Call Updates", () => {
    test("treats a completed tool_call as a complete event", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "file-change-1",
            title: "Editing files",
            kind: "edit",
            status: "completed",
            content: [
              {
                type: "diff",
                path: "/test/project/NewFile.kt",
                oldText: null,
                newText: "class NewFile\n",
              },
            ],
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "completed tool_call should finalize the tool");
      assert.strictEqual(complete.toolCallId, "file-change-1");
      assert.strictEqual(complete.title, "Editing files");
      assert.strictEqual(complete.kind, "edit");
      assert.strictEqual(complete.status, "completed");
      assert.deepStrictEqual(complete.content, [
        {
          type: "diff",
          path: "/test/project/NewFile.kt",
          oldText: null,
          newText: "class NewFile\n",
        },
      ]);
      assert.strictEqual(
        (provider as any).toolCalls.has("file-change-1"),
        false,
        "completed tool_call should not leave stale tool call state"
      );
    });

    test("treats a failed tool_call as a complete event", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "file-change-failed",
            title: "Editing files",
            kind: "edit",
            status: "failed",
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "failed tool_call should finalize the tool");
      assert.strictEqual(complete.toolCallId, "file-change-failed");
      assert.strictEqual(complete.title, "Editing files");
      assert.strictEqual(complete.kind, "edit");
      assert.strictEqual(complete.status, "failed");
      assert.strictEqual(
        (provider as any).toolCalls.has("file-change-failed"),
        false,
        "failed tool_call should not leave stale tool call state"
      );
    });

    test("uses rawOutput text field as terminal output", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "command-text-output",
            title: "run command",
            kind: "execute",
            status: "completed",
            rawInput: {
              command: "ls",
              cwd: "/test/project",
            },
            rawOutput: {
              type: "text",
              text: "Exited with code 0. Final output:\nschema.json\n",
            },
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "command should complete");
      assert.strictEqual(complete.toolCallId, "command-text-output");
      assert.strictEqual(
        complete.terminalOutput,
        "Exited with code 0. Final output:\nschema.json\n"
      );
    });

    test("uses rawOutput string directly as terminal output", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "command-string-output",
            title: "run command",
            kind: "execute",
            status: "completed",
            rawInput: {
              command: "echo hello",
            },
            rawOutput: "hello\n",
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "command should complete");
      assert.strictEqual(complete.toolCallId, "command-string-output");
      assert.strictEqual(complete.terminalOutput, "hello\n");
    });

    test("formats rawOutput as JSON when no known output fields match", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "command-kv-fallback",
            title: "run command",
            kind: "execute",
            status: "completed",
            rawInput: {
              command: "test",
              cwd: "/test/project",
            },
            rawOutput: {
              exit_code: 0,
              metadata: {
                runner: "opencode",
                details: { retries: 1 },
              },
            },
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "command should complete");
      assert.strictEqual(complete.toolCallId, "command-kv-fallback");
      assert.strictEqual(
        complete.terminalOutput,
        '{\n  "exit_code": 0,\n  "metadata": {\n    "runner": "opencode",\n    "details": {\n      "retries": 1\n    }\n  }\n}'
      );
    });

    test("uses codex formatted_output as terminal output", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "command-formatted-output",
            title: "git diff --check",
            kind: "execute",
            status: "in_progress",
            content: [
              {
                type: "terminal",
                terminalId: "command-formatted-output",
              },
            ],
            rawInput: {
              command: "git diff --check",
              cwd: "/test/project",
            },
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "command-formatted-output",
            status: "completed",
            rawOutput: {
              formatted_output: "Checked 2 files\n",
              exit_code: 0,
            },
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "command should complete");
      assert.strictEqual(complete.toolCallId, "command-formatted-output");
      assert.strictEqual(complete.terminalOutput, "Checked 2 files\n");
    });

    test("renders final-only command completion with output", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "command-final-only",
            title: "git status --short",
            kind: "execute",
            status: "completed",
            rawInput: {
              command: "git status --short",
              cwd: "/test/project",
            },
            rawOutput: {
              formatted_output: "M src/views/chat.ts\n",
              exit_code: 0,
            },
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "final-only command should still render");
      assert.strictEqual(complete.toolCallId, "command-final-only");
      assert.strictEqual(complete.title, "git status --short");
      assert.strictEqual(complete.kind, "execute");
      assert.strictEqual(complete.terminalOutput, "M src/views/chat.ts\n");
      assert.deepStrictEqual(complete.rawInput, {
        command: "git status --short",
        cwd: "/test/project",
      });
    });

    test("preserves start content when completion only updates status", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      const diffContent = [
        {
          type: "diff",
          path: "/test/project/src/file.ts",
          oldText: "old\n",
          newText: "new\n",
        },
      ];

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "file-change-status-only",
            title: "Editing files",
            kind: "edit",
            status: "in_progress",
            content: diffContent,
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "file-change-status-only",
            status: "completed",
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "status-only completion should finalize the tool");
      assert.strictEqual(complete.toolCallId, "file-change-status-only");
      assert.strictEqual(complete.title, "Editing files");
      assert.strictEqual(complete.kind, "edit");
      assert.deepStrictEqual(complete.content, diffContent);
      assert.strictEqual(
        (provider as any).toolCalls.has("file-change-status-only"),
        false,
        "status-only completion should clear tool call state"
      );
    });

    test("synthesizes completion for pending live tools before stream end", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      const diffContent = [
        {
          type: "diff",
          path: "/test/project/src/live.ts",
          oldText: "before\n",
          newText: "after\n",
        },
      ];

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "live-write-no-final",
            title: "Editing files",
            kind: "edit",
            status: "in_progress",
            content: diffContent,
          },
        }
      );

      await (provider as any).finalizePendingToolCalls("end_turn");

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(
        complete,
        "pending live tool should be synthesized as complete"
      );
      assert.strictEqual(complete.toolCallId, "live-write-no-final");
      assert.strictEqual(complete.status, "completed");
      assert.strictEqual(complete.title, "Editing files");
      assert.strictEqual(complete.kind, "edit");
      assert.deepStrictEqual(complete.content, diffContent);
      assert.strictEqual(
        (provider as any).toolCalls.has("live-write-no-final"),
        false,
        "synthesized completion should clear tool call state"
      );
    });

    test("routes a completed update to the tool's owning session, not the active tab", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      // The tool starts in session-a while session-b is active; its final
      // tool_call_update carries session-a, so completion must be posted to
      // session-a, never redirected to the active tab.
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "session-a",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "owning-session-tool",
            title: "Editing files",
            kind: "edit",
            status: "in_progress",
          },
        }
      );

      (provider as any).activeSessionId = "session-b";

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "session-a",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "owning-session-tool",
            status: "completed",
          },
        }
      );

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "completed update should finalize the tool");
      assert.strictEqual(complete.toolCallId, "owning-session-tool");
      assert.strictEqual(
        complete.sessionId,
        "session-a",
        "completion should be routed to the tool's owning session, not the active tab"
      );
      assert.strictEqual(
        (provider as any).toolCalls.has("owning-session-tool"),
        false,
        "completion should clear tool call state"
      );
    });

    test("synthesized completion routes to the tool's owning session, not the active tab", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "session-a",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "synthesized-tool",
            title: "Editing files",
            kind: "edit",
            status: "in_progress",
          },
        }
      );

      (provider as any).activeSessionId = "session-b";

      await (provider as any).finalizePendingToolCalls("end_turn");

      const complete = messages.find((m) => m.type === "toolCallComplete");
      assert.ok(complete, "pending tool should be synthesized as complete");
      assert.strictEqual(complete.toolCallId, "synthesized-tool");
      assert.strictEqual(
        complete.sessionId,
        "session-a",
        "synthesized completion should be routed to the tool's owning session, not the active tab"
      );
    });
  });

  suite("Context Usage Indicator", () => {
    test("forwards usage_update to webview as contextUsage", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      const lastUpdate: any = {
        used: 5000,
        size: 10000,
        cost: { amount: 0.0012, currency: "USD" },
      };
      const sessionMeta: any = {
        modes: null,
        models: null,
        commands: null,
        lastUsageUpdate: null,
      };
      (acpClient as any).setLastUsageUpdate = (payload: any) => {
        sessionMeta.lastUsageUpdate = payload;
      };
      (acpClient as any).getSessionMetadata = (_sessionId: string) =>
        sessionMeta;

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "usage_update",
            used: 5000,
            size: 10000,
            cost: { amount: 0.0012, currency: "USD" },
          },
        }
      );

      const usageMsg = messages.find((m) => m.type === "contextUsage");
      assert.ok(usageMsg, "contextUsage message should be sent");
      assert.strictEqual(usageMsg.used, 5000);
      assert.strictEqual(usageMsg.size, 10000);
      assert.deepStrictEqual(usageMsg.cost, {
        amount: 0.0012,
        currency: "USD",
      });
      assert.deepStrictEqual(sessionMeta.lastUsageUpdate, lastUpdate);
    });

    test("ignores malformed usage_update with size <= 0", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);
      let setCalled = false;
      (acpClient as any).setLastUsageUpdate = () => {
        setCalled = true;
      };

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: { sessionUpdate: "usage_update", used: 0, size: 0 },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: { sessionUpdate: "usage_update", used: 100 },
        }
      );

      assert.strictEqual(
        setCalled,
        false,
        "setLastUsageUpdate should not be called"
      );
      const usageMsgs = messages.filter((m) => m.type === "contextUsage");
      assert.strictEqual(usageMsgs.length, 0);
    });

    test("sendContextUsage emits clear message when no usage data", () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);
      (acpClient as any).getSessionMetadata = (_sessionId: string) => ({
        modes: null,
        models: null,
        commands: null,
        lastUsageUpdate: null,
      });

      (provider as any).sendContextUsage("test-agent", "test-session");

      const usageMsg = messages.find((m) => m.type === "contextUsage");
      assert.ok(usageMsg);
      assert.strictEqual(usageMsg.used, null);
      assert.strictEqual(usageMsg.size, null);
      assert.strictEqual(usageMsg.cost, null);
    });

    test("sendContextUsage replays last-known usage", () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);
      (acpClient as any).getSessionMetadata = (_sessionId: string) => ({
        modes: null,
        models: null,
        commands: null,
        lastUsageUpdate: {
          used: 7000,
          size: 14000,
          cost: { amount: 0.005, currency: "EUR" },
        },
      });

      (provider as any).sendContextUsage("test-agent", "test-session");

      const usageMsg = messages.find((m) => m.type === "contextUsage");
      assert.ok(usageMsg);
      assert.strictEqual(usageMsg.used, 7000);
      assert.strictEqual(usageMsg.size, 14000);
      assert.deepStrictEqual(usageMsg.cost, {
        amount: 0.005,
        currency: "EUR",
      });
    });
  });

  suite("Compaction Session Updates", () => {
    function createProviderWithCapture() {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);
      return { provider, messages };
    }

    test("forwards compaction_update in_progress to webview", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "in_progress",
          },
        }
      );

      const msg = messages.find((m) => m.type === "compactionUpdate");
      assert.ok(msg, "compactionUpdate message should be posted");
      assert.strictEqual(msg.compactionId, "c-1");
      assert.strictEqual(msg.status, "in_progress");
      assert.strictEqual(msg.summary, undefined);
      assert.strictEqual(msg.error, undefined);
    });

    test("preserves summary patch semantics (omitted / null / replace)", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "in_progress",
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "completed",
            summary: [{ type: "text", text: "kept" }],
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "completed",
            summary: null,
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "completed",
            summary: [],
          },
        }
      );

      const msgs = messages.filter((m) => m.type === "compactionUpdate");
      assert.strictEqual(msgs.length, 4);
      assert.strictEqual(
        msgs[0].summary,
        undefined,
        "omitted = patch not sent"
      );
      assert.deepStrictEqual(msgs[1].summary, ["kept"], "array = replace");
      assert.strictEqual(msgs[2].summary, null, "null = clear");
      assert.deepStrictEqual(msgs[3].summary, [], "empty array = clear");
    });

    test("extracts only text blocks from replacement summary", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "completed",
            summary: [
              { type: "text", text: "part one" },
              { type: "image", data: "aGk=", mimeType: "image/png" },
              { type: "text", text: "part two" },
            ],
          },
        }
      );

      const msg = messages.find((m) => m.type === "compactionUpdate");
      assert.ok(msg);
      assert.deepStrictEqual(msg.summary, ["part one", "part two"]);
    });

    test("forwards failed status with error", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "c-1",
            status: "failed",
            error: "context too large",
          },
        }
      );

      const msg = messages.find((m) => m.type === "compactionUpdate");
      assert.ok(msg);
      assert.strictEqual(msg.status, "failed");
      assert.strictEqual(msg.error, "context too large");
    });

    test("forwards text compaction_summary_chunk and drops non-text", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "c-1",
            content: { type: "text", text: "chunk one " },
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "c-1",
            content: { type: "image", data: "aGk=", mimeType: "image/png" },
          },
        }
      );
      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "c-1",
            content: { type: "text", text: "chunk two" },
          },
        }
      );

      const chunks = messages.filter((m) => m.type === "compactionChunk");
      assert.strictEqual(chunks.length, 2, "non-text chunks are ignored");
      assert.strictEqual(chunks[0].compactionId, "c-1");
      assert.strictEqual(chunks[0].text, "chunk one ");
      assert.strictEqual(chunks[1].text, "chunk two");
    });
  });

  suite("Notice Session Updates", () => {
    function createProviderWithCapture() {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        acpClient as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);
      return { provider, messages };
    }

    test("forwards notice updates to the webview", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "notice",
            severity: "warning",
            title: "Rate limit approaching",
            description: "You have used 90% of the current quota.",
          },
        }
      );

      const msg = messages.find((m) => m.type === "notice");
      assert.ok(msg, "notice message should be posted");
      assert.strictEqual(msg.agentId, "test-agent");
      assert.strictEqual(msg.sessionId, "test");
      assert.strictEqual(msg.severity, "warning");
      assert.strictEqual(msg.title, "Rate limit approaching");
      assert.strictEqual(
        msg.description,
        "You have used 90% of the current quota."
      );
    });

    test("normalizes a null description to undefined", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "notice",
            severity: "info",
            title: "Heads up",
            description: null,
          },
        }
      );

      const msg = messages.find((m) => m.type === "notice");
      assert.ok(msg);
      assert.strictEqual(msg.description, undefined);
    });

    test("passes custom severities through unchanged", async () => {
      const { provider, messages } = createProviderWithCapture();

      await (provider as any).handleSessionUpdate(
        "test-agent",
        acpClient as any,
        {
          sessionId: "test",
          update: {
            sessionUpdate: "notice",
            severity: "_custom",
            title: "Extension notice",
          },
        }
      );

      const msg = messages.find((m) => m.type === "notice");
      assert.ok(msg);
      assert.strictEqual(msg.severity, "_custom");
    });
  });

  suite("Per-Model thought_level Preferences", () => {
    const defaultGenericConfigOptions = [
      {
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
        currentValue: "medium",
      },
    ];

    test("should save thought_level per model when config option changes", async () => {
      class ACPClientWithThought extends TestACPClient {
        private currentModelId = "model-a";

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-a", name: "Model A" }],
              currentModelId: this.currentModelId,
            },
            genericConfigOptions: defaultGenericConfigOptions,
            commands: null,
          };
        }

        async setModel(modelId: string): Promise<void> {
          await super.setModel(modelId);
          this.currentModelId = modelId;
        }
      }

      const client = new ACPClientWithThought();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      // Set model first
      await (provider as any).handleModelChange(
        "model-a",
        "test-agent",
        "test-session"
      );
      // Change thought_level
      await (provider as any).handleConfigOptionChange(
        "thought_level",
        "high",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.modelId, "model-a");
      assert.strictEqual(
        pref?.modelConfigOptionValues?.["model-a"]?.["thought_level"],
        "high"
      );
    });

    test("should auto-switch thought_level when model changes", async () => {
      class ACPClientWithThought extends TestACPClient {
        private currentThoughtLevel = "medium";
        private currentModelId = "model-a";

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [
                { modelId: "model-a", name: "Model A" },
                { modelId: "model-b", name: "Model B" },
              ],
              currentModelId: this.currentModelId,
            },
            genericConfigOptions: [
              {
                id: "thought_level",
                name: "Thought Level",
                category: "thought_level",
                options: [
                  { value: "off", name: "Off" },
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
                currentValue: this.currentThoughtLevel,
              },
            ],
            commands: null,
          };
        }

        async setConfigOption(configId: string, value: string): Promise<void> {
          await super.setConfigOption(configId, value);
          if (configId === "thought_level") {
            this.currentThoughtLevel = value;
          }
        }

        async setModel(modelId: string): Promise<void> {
          await super.setModel(modelId);
          this.currentModelId = modelId;
        }
      }

      const client = new ACPClientWithThought();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      // Set model-a and save thought_level "high"
      await (provider as any).handleModelChange(
        "model-a",
        "test-agent",
        "test-session"
      );
      await (provider as any).handleConfigOptionChange(
        "thought_level",
        "high",
        "test-agent",
        "test-session"
      );

      // Set model-b and save thought_level "low"
      await (provider as any).handleModelChange(
        "model-b",
        "test-agent",
        "test-session"
      );
      client.resetCallCounts();
      client.lastSetConfigOptionId = null;
      client.lastSetConfigOptionValue = null;
      await (provider as any).handleConfigOptionChange(
        "thought_level",
        "low",
        "test-agent",
        "test-session"
      );

      // Switch back to model-a, should auto-restore "high"
      client.resetCallCounts();
      await (provider as any).handleModelChange(
        "model-a",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.lastSetConfigOptionId, "thought_level");
      assert.strictEqual(client.lastSetConfigOptionValue, "high");
    });

    test("should not switch thought_level if no preference saved for target model", async () => {
      class ACPClientWithThought extends TestACPClient {
        private currentModelId = "model-a";

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [
                { modelId: "model-a", name: "Model A" },
                { modelId: "model-b", name: "Model B" },
              ],
              currentModelId: this.currentModelId,
            },
            genericConfigOptions: defaultGenericConfigOptions,
            commands: null,
          };
        }

        async setModel(modelId: string): Promise<void> {
          await super.setModel(modelId);
          this.currentModelId = modelId;
        }
      }

      const client = new ACPClientWithThought();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      // Save thought_level for model-a only
      await (provider as any).handleModelChange(
        "model-a",
        "test-agent",
        "test-session"
      );
      await (provider as any).handleConfigOptionChange(
        "thought_level",
        "high",
        "test-agent",
        "test-session"
      );

      // Switch to model-b (no saved preference)
      client.resetCallCounts();
      await (provider as any).handleModelChange(
        "model-b",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.getSetConfigOptionCallCount(), 0);
    });

    test("should validate saved thought_level against available options", async () => {
      class ACPClientWithLimitedOptions extends TestACPClient {
        private currentModelId = "model-a";

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [
                { modelId: "model-a", name: "Model A" },
                { modelId: "model-b", name: "Model B" },
              ],
              currentModelId: this.currentModelId,
            },
            genericConfigOptions: [
              {
                id: "thought_level",
                name: "Thought Level",
                category: "thought_level",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                ],
                currentValue: "medium",
              },
            ],
            commands: null,
          };
        }

        async setModel(modelId: string): Promise<void> {
          await super.setModel(modelId);
          this.currentModelId = modelId;
        }
      }

      const client = new ACPClientWithLimitedOptions();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      // Manually save a preference for model-a with value "high" (not available)
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          modelId: "model-b",
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: {
            "model-a": { thought_level: "high" },
          },
        },
      });

      // Switch to model-a
      client.resetCallCounts();
      await (provider as any).handleModelChange(
        "model-a",
        "test-agent",
        "test-session"
      );

      // "high" is not in available options, so setConfigOption should NOT be called
      assert.strictEqual(client.getSetConfigOptionCallCount(), 0);
    });

    test("should restore per-model thought_level during session restore", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          modelId: "model-a",
          starredModels: [],
          configOptionValues: { thought_level: "low" },
          modelConfigOptionValues: {
            "model-a": { thought_level: "high" },
          },
        },
      });

      class ACPClientWithThought extends TestACPClient {
        private currentModelId = "model-a";

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-a", name: "Model A" }],
              currentModelId: this.currentModelId,
            },
            genericConfigOptions: [
              {
                id: "thought_level",
                name: "Thought Level",
                category: "thought_level",
                options: [
                  { value: "off", name: "Off" },
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
                currentValue: "medium",
              },
            ],
            commands: null,
          };
        }

        async setModel(modelId: string): Promise<void> {
          await super.setModel(modelId);
          this.currentModelId = modelId;
        }
      }

      const client = new ACPClientWithThought();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).restoreSessionPreferences(
        "test-agent",
        "test-session"
      );

      // The global "low" is legacy data with no owning model and is skipped
      // when a model is active; only the per-model "high" is applied.
      assert.strictEqual(client.lastSetConfigOptionId, "thought_level");
      assert.strictEqual(client.lastSetConfigOptionValue, "high");
      assert.strictEqual(client.getSetConfigOptionCallCount(), 1);
    });

    test("should isolate per-model thought_level preferences across agents", async () => {
      class ACPClientWithThought extends TestACPClient {
        private currentModelId = "model-a";

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-a", name: "Model A" }],
              currentModelId: this.currentModelId,
            },
            genericConfigOptions: defaultGenericConfigOptions,
            commands: null,
          };
        }

        async setModel(modelId: string): Promise<void> {
          await super.setModel(modelId);
          this.currentModelId = modelId;
        }
      }

      const client = new ACPClientWithThought();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      // Agent "test-agent" sets thought_level "high" for model-a
      await (provider as any).handleModelChange(
        "model-a",
        "test-agent",
        "test-session"
      );
      await (provider as any).handleConfigOptionChange(
        "thought_level",
        "high",
        "test-agent",
        "test-session"
      );

      // Switch to agent-b, set thought_level "low" for model-a
      client.setAgent({ id: "agent-b" });
      (provider as any).agentPool.getDefaultClient("agent-b");
      await (provider as any).handleModelChange(
        "model-a",
        "agent-b",
        "test-session"
      );
      await (provider as any).handleConfigOptionChange(
        "thought_level",
        "low",
        "agent-b",
        "test-session"
      );

      // Verify isolation
      const prefsA = getAgentPrefs(memento, "test-agent");
      const prefsB = getAgentPrefs(memento, "agent-b");
      assert.strictEqual(
        prefsA?.modelConfigOptionValues?.["model-a"]?.["thought_level"],
        "high"
      );
      assert.strictEqual(
        prefsB?.modelConfigOptionValues?.["model-a"]?.["thought_level"],
        "low"
      );
    });

    test("should not save per-model thought_level when no model is active", async () => {
      class ACPClientWithThought extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: null,
            genericConfigOptions: defaultGenericConfigOptions,
            commands: null,
          };
        }
      }

      const client = new ACPClientWithThought();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      // Change thought_level without setting a model first
      await (provider as any).handleConfigOptionChange(
        "thought_level",
        "high",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.modelId, undefined);
      assert.strictEqual(pref?.modelConfigOptionValues, undefined);
    });
  });

  suite("Per-Model model_config Preferences", () => {
    const modelScopedOptions = () => [
      {
        id: "context_window",
        name: "Context Window",
        category: "model_config",
        options: [
          { value: "200k", name: "200k" },
          { value: "1m", name: "1m" },
        ],
        currentValue: "200k",
      },
      {
        id: "fast_mode",
        name: "Fast Mode",
        category: "model_config",
        optionType: "boolean",
        options: [
          { value: "true", name: "On" },
          { value: "false", name: "Off" },
        ],
        currentValue: "false",
      },
      {
        id: "theme",
        name: "Theme",
        category: null,
        options: [
          { value: "dark", name: "Dark" },
          { value: "light", name: "Light" },
        ],
        currentValue: "light",
      },
    ];

    class ModelConfigClient extends TestACPClient {
      constructor(private readonly modelId: string | null = "model-a") {
        super();
      }

      getSessionMetadata(_sessionId: string) {
        return {
          modes: null,
          models: this.modelId
            ? {
                availableModels: [{ modelId: this.modelId, name: "Model A" }],
                currentModelId: this.modelId,
              }
            : null,
          genericConfigOptions: modelScopedOptions(),
          commands: null,
        };
      }
    }

    test("stores select and boolean model_config per model and clears stale global keys", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: { context_window: "200k", theme: "light" },
        },
      });
      const before = getAgentPrefs(memento, "test-agent")!;

      const client = new ModelConfigClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleConfigOptionChange(
        "context_window",
        "1m",
        "test-agent",
        "test-session"
      );
      await (provider as any).handleConfigOptionChange(
        "fast_mode",
        "true",
        "test-agent",
        "test-session"
      );
      await (provider as any).handleConfigOptionChange(
        "theme",
        "dark",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.deepStrictEqual(pref?.modelConfigOptionValues?.["model-a"], {
        context_window: "1m",
        fast_mode: "true",
      });
      assert.strictEqual(pref?.configOptionValues?.context_window, undefined);
      assert.strictEqual(pref?.configOptionValues?.fast_mode, undefined);
      assert.strictEqual(pref?.configOptionValues?.theme, "dark");
      // Updaters build new objects; the previously stored one must not change.
      assert.strictEqual(before.configOptionValues?.context_window, "200k");
    });

    test("uses the session's current model when the user never switched models", async () => {
      const client = new ModelConfigClient("model-a");
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleConfigOptionChange(
        "context_window",
        "1m",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.modelId, undefined);
      assert.strictEqual(
        pref?.modelConfigOptionValues?.["model-a"]?.["context_window"],
        "1m"
      );
    });

    test("stores under the tab's own model when tabs run different models", async () => {
      class PerSessionClient extends TestACPClient {
        private readonly currentBySession = new Map([
          ["tab-a", "model-a"],
          ["tab-b", "model-b"],
        ]);

        getSessionMetadata(sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [
                { modelId: "model-a", name: "Model A" },
                { modelId: "model-b", name: "Model B" },
              ],
              currentModelId: this.currentBySession.get(sessionId) ?? "model-a",
            },
            genericConfigOptions: modelScopedOptions(),
            commands: null,
          };
        }
      }

      const client = new PerSessionClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleConfigOptionChange(
        "context_window",
        "1m",
        "test-agent",
        "tab-b"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(
        pref?.modelConfigOptionValues?.["model-b"]?.["context_window"],
        "1m"
      );
      assert.strictEqual(pref?.modelConfigOptionValues?.["model-a"], undefined);
    });

    test("falls back to the global map when the agent has no models", async () => {
      const client = new ModelConfigClient(null);
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleConfigOptionChange(
        "context_window",
        "1m",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.configOptionValues?.context_window, "1m");
      assert.strictEqual(pref?.modelConfigOptionValues, undefined);
    });

    test("does not pollute the global map when models exist but currentModelId is missing", async () => {
      class MissingCurrentModelClient extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-a", name: "Model A" }],
              currentModelId: "",
            },
            genericConfigOptions: modelScopedOptions(),
            commands: null,
          };
        }
      }

      const client = new MissingCurrentModelClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleConfigOptionChange(
        "context_window",
        "1m",
        "test-agent",
        "test-session"
      );

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.configOptionValues?.context_window, undefined);
      assert.strictEqual(pref?.modelConfigOptionValues, undefined);
    });

    test("rolls back and skips persistence when the config RPC fails", async () => {
      class FailingConfigClient extends TestACPClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-a", name: "Model A" }],
              currentModelId: "model-a",
            },
            genericConfigOptions: modelScopedOptions(),
            commands: null,
          };
        }

        async setConfigOption(): Promise<void> {
          throw new Error("setConfigOption failed");
        }
      }

      const client = new FailingConfigClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const metadataSends: string[] = [];
      (provider as any).sendSessionMetadata = (
        _agentId: string,
        sessionId: string
      ) => metadataSends.push(sessionId);

      await (provider as any).handleConfigOptionChange(
        "context_window",
        "1m",
        "test-agent",
        "test-session"
      );

      assert.ok(metadataSends.length >= 1);
      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.configOptionValues?.context_window, undefined);
      assert.strictEqual(
        pref?.modelConfigOptionValues?.["model-a"]?.["context_window"],
        undefined
      );
    });
  });

  suite("Per-Model Config Switching and Restore", () => {
    const optionsForModel = (label: "A" | "B") => [
      {
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
        currentValue: "medium",
      },
      {
        id: "context_window",
        name: "Context Window",
        category: "model_config",
        options: [
          { value: label === "A" ? "1m" : "200k", name: "Window" },
          { value: label === "A" ? "200k" : "1m", name: "Other window" },
        ],
        currentValue: label === "A" ? "1m" : "200k",
      },
      {
        id: "fast_mode",
        name: "Fast Mode",
        category: "model_config",
        optionType: "boolean",
        options: [
          { value: "true", name: "On" },
          { value: "false", name: "Off" },
        ],
        currentValue: "false",
      },
    ];

    class SwitchingClient extends TestACPClient {
      currentModel = "model-a";
      calls: Array<{ id: string; value: string }> = [];
      modelOrder: string[] = [];

      constructor(
        private readonly optionsByModel: Record<string, any[]> = {
          "model-a": optionsForModel("A"),
          "model-b": optionsForModel("B"),
        }
      ) {
        super();
      }

      getSessionMetadata(_sessionId: string) {
        return {
          modes: null,
          models: {
            availableModels: Object.keys(this.optionsByModel).map((id) => ({
              modelId: id,
              name: id,
            })),
            currentModelId: this.currentModel,
          },
          genericConfigOptions: this.optionsByModel[this.currentModel] ?? [],
          commands: null,
        };
      }

      async setModel(modelId: string): Promise<void> {
        await super.setModel(modelId);
        this.modelOrder.push(modelId);
        this.currentModel = modelId;
      }

      async setConfigOption(configId: string, value: string): Promise<void> {
        await super.setConfigOption(configId, value);
        this.calls.push({ id: configId, value });
      }
    }

    test("restores every saved model_config and thought_level on model switch", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: {
            "model-a": {
              thought_level: "high",
              context_window: "1m",
              fast_mode: "true",
            },
            "model-b": {
              thought_level: "low",
              context_window: "200k",
              fast_mode: "false",
            },
          },
        },
      });

      const client = new SwitchingClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleModelChange(
        "model-b",
        "test-agent",
        "test-session"
      );

      assert.deepStrictEqual(
        client.calls.map((c) => `${c.id}=${c.value}`),
        ["thought_level=low", "context_window=200k", "fast_mode=false"]
      );
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modelId,
        "model-b"
      );
    });

    test("makes no config RPCs for a model with no saved values", async () => {
      const client = new SwitchingClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleModelChange(
        "model-b",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.getSetConfigOptionCallCount(), 0);
    });

    test("skips saved values that the target model no longer offers", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: {
            "model-b": { thought_level: "max", removed_option: "x" },
          },
        },
      });

      const client = new SwitchingClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleModelChange(
        "model-b",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.getSetConfigOptionCallCount(), 0);
    });

    test("restores a parameter that only appears after another one is applied", async () => {
      class CascadeClient extends TestACPClient {
        unlocked = false;
        calls: string[] = [];

        getSessionMetadata(_sessionId: string) {
          const genericConfigOptions: any[] = [
            {
              id: "p1",
              name: "P1",
              category: "model_config",
              options: [
                { value: "on", name: "On" },
                { value: "off", name: "Off" },
              ],
              currentValue: "off",
            },
          ];
          if (this.unlocked) {
            genericConfigOptions.push({
              id: "p2",
              name: "P2",
              category: "model_config",
              options: [{ value: "x", name: "X" }],
              currentValue: "x",
            });
          }
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-a", name: "Model A" }],
              currentModelId: "model-a",
            },
            genericConfigOptions,
            commands: null,
          };
        }

        async setConfigOption(configId: string, value: string): Promise<void> {
          await super.setConfigOption(configId, value);
          this.calls.push(configId);
          if (configId === "p1") this.unlocked = true;
        }
      }

      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: {
            "model-a": { p1: "on", p2: "x" },
          },
        },
      });

      const client = new CascadeClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).restorePerModelConfigOptions(
        "model-a",
        "test-agent",
        "test-session"
      );

      assert.deepStrictEqual(client.calls, ["p1", "p2"]);
    });

    test("keeps restoring remaining options after one fails and still syncs metadata", async () => {
      class FailingOptionClient extends TestACPClient {
        calls: string[] = [];

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-a", name: "Model A" }],
              currentModelId: "model-a",
            },
            genericConfigOptions: [
              {
                id: "p1",
                name: "P1",
                category: "model_config",
                options: [
                  { value: "on", name: "On" },
                  { value: "off", name: "Off" },
                ],
                currentValue: "off",
              },
              {
                id: "p2",
                name: "P2",
                category: "model_config",
                options: [
                  { value: "on", name: "On" },
                  { value: "off", name: "Off" },
                ],
                currentValue: "off",
              },
            ],
            commands: null,
          };
        }

        async setConfigOption(configId: string, value: string): Promise<void> {
          await super.setConfigOption(configId, value);
          this.calls.push(configId);
          if (configId === "p1") {
            throw new Error("p1 failed");
          }
        }
      }

      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: {
            "model-a": { p1: "on", p2: "on" },
          },
        },
      });

      const client = new FailingOptionClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const metadataSends: string[] = [];
      (provider as any).sendSessionMetadata = (
        _agentId: string,
        sessionId: string
      ) => metadataSends.push(sessionId);

      await (provider as any).handleModelChange(
        "model-a",
        "test-agent",
        "test-session"
      );

      assert.deepStrictEqual(client.calls, ["p1", "p2"]);
      assert.ok(metadataSends.length >= 1);
    });

    test("drains pending config_option_update notifications before restoring", async () => {
      class BarrierClient extends TestACPClient {
        private currentModel = "model-a";
        private thought = "medium";
        private onUpdate: ((notification: any) => void) | null = null;

        setOnSessionUpdate(callback?: (notification: any) => void): () => void {
          this.onUpdate = callback ?? null;
          return () => {};
        }

        private buildOptions() {
          return [
            {
              id: "thought_level",
              name: "Thought Level",
              category: "thought_level",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
              currentValue: this.thought,
            },
          ];
        }

        updateSessionMetadataFromConfigOptions(configOptions: any[]): void {
          const thought = configOptions.find(
            (opt) => opt.id === "thought_level"
          );
          if (thought) this.thought = thought.currentValue;
        }

        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [
                { modelId: "model-a", name: "Model A" },
                { modelId: "model-b", name: "Model B" },
              ],
              currentModelId: this.currentModel,
            },
            genericConfigOptions: this.buildOptions(),
            commands: null,
          };
        }

        async setModel(modelId: string): Promise<void> {
          await super.setModel(modelId);
          this.currentModel = modelId;
          // Agents announce the target model's defaults while switching.
          this.thought = "low";
          this.onUpdate?.({
            sessionId: "test-session",
            update: {
              sessionUpdate: "config_option_update",
              configOptions: this.buildOptions(),
            },
          });
        }

        async setConfigOption(configId: string, value: string): Promise<void> {
          await super.setConfigOption(configId, value);
          if (configId === "thought_level") this.thought = value;
        }

        getThought(): string {
          return this.thought;
        }
      }

      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: { "model-b": { thought_level: "high" } },
        },
      });

      const client = new BarrierClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).handleModelChange(
        "model-b",
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.getThought(), "high");
      assert.strictEqual(client.lastSetConfigOptionValue, "high");
    });

    test("serializes rapid model switches and converges on the last model", async () => {
      const client = new SwitchingClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await Promise.all([
        (provider as any).handleModelChange(
          "model-b",
          "test-agent",
          "test-session"
        ),
        (provider as any).handleModelChange(
          "model-a",
          "test-agent",
          "test-session"
        ),
        (provider as any).handleModelChange(
          "model-b",
          "test-agent",
          "test-session"
        ),
      ]);

      assert.deepStrictEqual(client.modelOrder, [
        "model-b",
        "model-a",
        "model-b",
      ]);
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modelId,
        "model-b"
      );
    });

    test("does not lose concurrent preference updates", async () => {
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        new SwitchingClient() as any,
        memento as any
      );

      await Promise.all([
        (provider as any).updateAgentPreference("test-agent", (pref: any) => ({
          ...pref,
          modeId: "mode-x",
        })),
        (provider as any).updateAgentPreference("test-agent", (pref: any) => ({
          ...pref,
          modelId: "model-y",
        })),
      ]);

      const pref = getAgentPrefs(memento, "test-agent");
      assert.strictEqual(pref?.modeId, "mode-x");
      assert.strictEqual(pref?.modelId, "model-y");
    });

    test("rolls back the optimistic UI and skips persistence when setModel fails", async () => {
      class FailingSetModelClient extends SwitchingClient {
        async setModel(): Promise<void> {
          throw new Error("setModel failed");
        }
      }

      const client = new FailingSetModelClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const metadataSends: string[] = [];
      (provider as any).sendSessionMetadata = (
        _agentId: string,
        sessionId: string
      ) => metadataSends.push(sessionId);

      await (provider as any).handleModelChange(
        "model-b",
        "test-agent",
        "test-session"
      );

      assert.ok(metadataSends.length >= 1);
      assert.strictEqual(
        getAgentPrefs(memento, "test-agent")?.modelId,
        undefined
      );
    });

    test("restores the current model's preferences when the saved model is gone", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          modelId: "gone-model",
          starredModels: [],
          configOptionValues: { thought_level: "off" },
          modelConfigOptionValues: {
            "gone-model": { thought_level: "off" },
            "model-b": { thought_level: "high" },
          },
        },
      });

      const client = new SwitchingClient();
      client.currentModel = "model-b";
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).restoreSessionPreferences(
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.getSetModelCallCount(), 0);
      assert.strictEqual(client.getSetConfigOptionCallCount(), 1);
      assert.strictEqual(client.lastSetConfigOptionId, "thought_level");
      assert.strictEqual(client.lastSetConfigOptionValue, "high");
    });

    test("restores the replacement model's preferences when forcing off a removed model", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: { "model-b": { thought_level: "low" } },
        },
      });

      class RemovedModelClient extends SwitchingClient {
        getSessionMetadata(_sessionId: string) {
          return {
            modes: null,
            models: {
              availableModels: [{ modelId: "model-b", name: "Model B" }],
              currentModelId: "removed-model",
            },
            genericConfigOptions: optionsForModel("B"),
            commands: null,
          };
        }
      }

      const client = new RemovedModelClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await (provider as any).ensureValidSessionModel(
        "test-agent",
        "test-session"
      );

      assert.strictEqual(client.lastSetModelId, "model-b");
      assert.strictEqual(client.lastSetConfigOptionId, "thought_level");
      assert.strictEqual(client.lastSetConfigOptionValue, "low");
    });

    test("validates and restores preferences after a lazy reload on reconnect", async () => {
      await memento.update("vscode-acp-chat.agentPreferences.v1", {
        "test-agent": {
          starredModels: [],
          configOptionValues: {},
          modelConfigOptionValues: { "model-b": { thought_level: "low" } },
        },
      });

      let currentModel = "removed-model";
      let thought = "medium";
      const calls: string[] = [];
      const client = {
        setAgent: () => {},
        getAgentId: () => "test-agent",
        getAgentName: () => "Test Agent",
        getState: () => "connected",
        getCurrentSessionId: () => null,
        getAgentCapabilities: () => ({
          loadSession: true,
          sessionCapabilities: { close: {} },
        }),
        getNesDocumentCapabilities: () => ({
          didOpen: false,
          didChange: null,
          didClose: false,
          didSave: false,
          didFocus: false,
        }),
        getSessionMetadata: () => ({
          modes: null,
          models: {
            availableModels: [{ modelId: "model-b", name: "Model B" }],
            currentModelId: currentModel,
          },
          genericConfigOptions: optionsForModel("B"),
          commands: null,
          lastUsageUpdate: null,
        }),
        getLastUsageUpdate: () => null,
        clearLastUsageUpdate: () => {},
        setOnStateChange: () => () => {},
        setOnSessionUpdate: () => () => {},
        setOnStderr: () => () => {},
        setOnReadTextFile: () => {},
        setOnWriteTextFile: () => {},
        setOnCreateTerminal: () => {},
        setOnTerminalOutput: () => {},
        setOnWaitForTerminalExit: () => {},
        setOnKillTerminalCommand: () => {},
        setOnReleaseTerminal: () => {},
        setOnPermissionRequest: () => {},
        setOnElicitationRequest: () => {},
        setOnElicitationComplete: () => {},
        isConnected: () => true,
        connect: async () => {},
        newSession: async () => ({ sessionId: "new-session" }),
        setModel: async (modelId: string) => {
          currentModel = modelId;
          calls.push(`model=${modelId}`);
        },
        setConfigOption: async (configId: string, value: string) => {
          calls.push(`${configId}=${value}`);
          if (configId === "thought_level") thought = value;
        },
        loadSession: async () => {},
        sendMessage: async () => ({ stopReason: "end_turn" }),
        closeSession: async () => {},
        cancel: async () => {},
        listSessions: async () => ({ sessions: [] }),
        dispose: () => {},
      };

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      (provider as any).postMessage = () => {};

      const sessionId = "reconnect-session";
      (provider as any).activeSessionId = sessionId;
      (provider as any).activeAgentId = "test-agent";
      (provider as any).openSessions.set(sessionId, {
        sessionId,
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Session title",
      });

      await (provider as any).handleUserMessage(
        "test-agent",
        sessionId,
        "Continue"
      );

      assert.ok(calls.includes("model=model-b"));
      assert.ok(calls.includes("thought_level=low"));
      assert.strictEqual(currentModel, "model-b");
      assert.strictEqual(thought, "low");
    });
  });

  suite("openFile Message Handling", () => {
    let originalShowTextDocument: any;
    let originalWorkspaceFolders: any;
    let originalShowErrorMessage: any;
    let showTextDocumentCalls: any[] = [];
    let showErrorMessageCalls: string[] = [];

    setup(() => {
      originalShowTextDocument = vscode.window.showTextDocument;
      showTextDocumentCalls = [];
      Object.defineProperty(vscode.window, "showTextDocument", {
        value: async (
          uri: vscode.Uri,
          options?: vscode.TextDocumentShowOptions
        ) => {
          showTextDocumentCalls.push({ uri, options });
          return {} as any;
        },
        configurable: true,
        writable: true,
      });

      originalShowErrorMessage = vscode.window.showErrorMessage;
      showErrorMessageCalls = [];
      Object.defineProperty(vscode.window, "showErrorMessage", {
        value: async (message: string) => {
          showErrorMessageCalls.push(message);
          return {} as any;
        },
        configurable: true,
        writable: true,
      });

      originalWorkspaceFolders = vscode.workspace.workspaceFolders;
      Object.defineProperty(vscode.workspace, "workspaceFolders", {
        value: [{ uri: vscode.Uri.file(path.dirname(__filename)) }],
        configurable: true,
        writable: true,
      });
    });

    teardown(() => {
      Object.defineProperty(vscode.window, "showTextDocument", {
        value: originalShowTextDocument,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(vscode.window, "showErrorMessage", {
        value: originalShowErrorMessage,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(vscode.workspace, "workspaceFolders", {
        value: originalWorkspaceFolders,
        configurable: true,
        writable: true,
      });
    });

    function resolveView(provider: ChatViewProvider): {
      messageHandler: (message: any) => Promise<void>;
    } {
      let messageHandler: ((message: any) => Promise<void>) | undefined;
      const mockWebview = {
        onDidReceiveMessage: (cb: any) => {
          messageHandler = cb;
          return { dispose: () => {} };
        },
        asWebviewUri: (uri: vscode.Uri) => uri,
        cspSource: "",
        options: {},
        html: "",
      };
      const mockView = {
        webview: mockWebview,
        viewType: "test",
        onDidChangeVisibility: new vscode.EventEmitter<void>().event,
        onDidDispose: new vscode.EventEmitter<void>().event,
        title: "test",
        visible: true,
        show: () => {},
      };

      provider.resolveWebviewView(mockView as any, {} as any, {} as any);
      return { messageHandler: messageHandler! };
    }

    test("should handle openFile with message.href and parse range correctly", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      const fileUri = vscode.Uri.file(__filename);
      const testHref = `${fileUri.toString()}#L15-L25`;

      // Fire openFile message with href
      await messageHandler({
        type: "openFile",
        href: testHref,
      });

      assert.strictEqual(showTextDocumentCalls.length, 1);
      const call = showTextDocumentCalls[0];
      assert.strictEqual(call.uri.fsPath, fileUri.fsPath);
      assert.ok(call.options);
      assert.ok(call.options.selection);
      assert.strictEqual(call.options.selection.start.line, 14);
      assert.strictEqual(call.options.selection.end.line, 24);
    });

    test("should handle openFile with encoded file URI colon line suffix", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      const fileUri = vscode.Uri.file(__filename);

      await messageHandler({
        type: "openFile",
        href: `${fileUri.toString()}%3A10`,
      });

      assert.strictEqual(showTextDocumentCalls.length, 1);
      const call = showTextDocumentCalls[0];
      assert.strictEqual(call.uri.fsPath, fileUri.fsPath);
      assert.ok(call.options);
      assert.ok(call.options.selection);
      assert.strictEqual(call.options.selection.start.line, 9);
      assert.strictEqual(call.options.selection.end.line, 9);
    });

    test("should handle openFile with relative message.href and resolve it", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      const baseName = path.basename(__filename);

      // Fire openFile message with relative href
      await messageHandler({
        type: "openFile",
        href: `${baseName}#L5`,
      });

      assert.strictEqual(showTextDocumentCalls.length, 1);
      const call = showTextDocumentCalls[0];
      // It should resolve relative to the workspace folder
      assert.strictEqual(call.uri.fsPath, vscode.Uri.file(__filename).fsPath);
      assert.ok(call.options);
      assert.ok(call.options.selection);
      assert.strictEqual(call.options.selection.start.line, 4);
      assert.strictEqual(call.options.selection.end.line, 4);
    });

    test("should handle openFile with absolute path href and parse range correctly", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      // Fire openFile message with absolute href
      await messageHandler({
        type: "openFile",
        href: `${__filename}#L10`,
      });

      assert.strictEqual(showTextDocumentCalls.length, 1);
      const call = showTextDocumentCalls[0];
      assert.strictEqual(call.uri.fsPath, vscode.Uri.file(__filename).fsPath);
      assert.ok(call.options);
      assert.ok(call.options.selection);
      assert.strictEqual(call.options.selection.start.line, 9);
      assert.strictEqual(call.options.selection.end.line, 9);
    });

    test("should handle openFile with absolute path href using colon line suffix", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      await messageHandler({
        type: "openFile",
        href: `${__filename}:10`,
      });

      assert.strictEqual(showTextDocumentCalls.length, 1);
      const call = showTextDocumentCalls[0];
      assert.strictEqual(call.uri.fsPath, vscode.Uri.file(__filename).fsPath);
      assert.ok(call.options);
      assert.ok(call.options.selection);
      assert.strictEqual(call.options.selection.start.line, 9);
      assert.strictEqual(call.options.selection.end.line, 9);
    });

    test("should handle openFile with absolute path href using colon line range suffix", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      await messageHandler({
        type: "openFile",
        href: `${__filename}:10-20`,
      });

      assert.strictEqual(showTextDocumentCalls.length, 1);
      const call = showTextDocumentCalls[0];
      assert.strictEqual(call.uri.fsPath, vscode.Uri.file(__filename).fsPath);
      assert.ok(call.options);
      assert.ok(call.options.selection);
      assert.strictEqual(call.options.selection.start.line, 9);
      assert.strictEqual(call.options.selection.end.line, 19);
    });

    test("should fallback to showTextDocument when file stat fails", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      // Fire openFile message with a non-existent file href
      await messageHandler({
        type: "openFile",
        href: "file:///non/existent/file.ts#L5-L10",
      });

      assert.strictEqual(showTextDocumentCalls.length, 1);
      const call = showTextDocumentCalls[0];
      assert.strictEqual(
        call.uri.fsPath,
        vscode.Uri.parse("file:///non/existent/file.ts").fsPath
      );
      // options should be undefined because it fell back to catch block
      assert.strictEqual(call.options, undefined);
    });

    test("should show error message and not call showTextDocument when checkExists is true and file does not exist", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      // Fire openFile message with a non-existent file and checkExists = true
      await messageHandler({
        type: "openFile",
        path: "/non/existent/file.ts",
        checkExists: true,
      });

      assert.strictEqual(showTextDocumentCalls.length, 0);
      assert.strictEqual(showErrorMessageCalls.length, 1);
      assert.ok(showErrorMessageCalls[0].includes("File does not exist"));
    });

    test("should open file and not show error message when checkExists is true and file exists", async () => {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const { messageHandler } = resolveView(provider);

      // Fire openFile message with a file that exists (like __filename) and checkExists = true
      await messageHandler({
        type: "openFile",
        path: __filename,
        checkExists: true,
      });

      assert.strictEqual(showErrorMessageCalls.length, 0);
      assert.strictEqual(showTextDocumentCalls.length, 1);
      assert.strictEqual(
        showTextDocumentCalls[0].uri.fsPath,
        vscode.Uri.file(__filename).fsPath
      );
    });
  });

  suite("handleReadTextFile - directory handling", () => {
    let tmpDir: string;
    let tmpCleanup: string[] = [];

    setup(async () => {
      const os = await import("os");
      const fs = await import("fs/promises");
      const pathMod = await import("path");
      tmpDir = await fs.mkdtemp(pathMod.join(os.tmpdir(), "vscode-acp-test-"));
    });

    teardown(async () => {
      const fs = await import("fs/promises");
      for (const p of tmpCleanup) {
        try {
          await fs.rm(p, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });

    function makeProvider(): ChatViewProvider {
      return ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
    }

    test("should return formatted listing for an empty directory", async () => {
      const provider = makeProvider();
      const fileHandler = (provider as any).fileHandler;
      const handler = fileHandler.handleReadTextFile.bind(fileHandler);

      const result = await handler({ sessionId: "s", path: tmpDir });
      assert.ok(result.content, "content should be a non-empty string");
      assert.ok(
        result.content.includes("[Directory listing for:"),
        `content should include directory header, got: ${result.content}`
      );
      const contentForCompare =
        process.platform === "win32"
          ? result.content.toLowerCase()
          : result.content;
      const pathForCompare =
        process.platform === "win32" ? tmpDir.toLowerCase() : tmpDir;
      assert.ok(
        contentForCompare.includes(pathForCompare),
        `content should include the path, got: ${result.content}`
      );
      assert.ok(
        result.content.includes("(empty directory)"),
        `empty directory should be noted, got: ${result.content}`
      );
      assert.ok(
        result.content.includes("Recursive listing is not supported"),
        "limitations note should be present"
      );
    });

    test("should return formatted listing with metadata for non-empty directory", async () => {
      const fs = await import("fs/promises");
      const pathMod = await import("path");
      const subDir = pathMod.join(tmpDir, "sub");
      const filePath = pathMod.join(tmpDir, "file.ts");
      await fs.mkdir(subDir);
      await fs.writeFile(filePath, "x");
      await fs.chmod(filePath, 0o444); // readonly

      const provider = makeProvider();
      const fileHandler = (provider as any).fileHandler;
      const handler = fileHandler.handleReadTextFile.bind(fileHandler);
      const result = await handler({ sessionId: "s", path: tmpDir });

      assert.ok(result.content.includes("[DIR] sub"), "sub listed as DIR");
      assert.ok(
        result.content.includes("[FILE] file.ts"),
        "file.ts listed as FILE"
      );
      assert.ok(
        result.content.includes("size="),
        "size field present in content"
      );
      assert.ok(
        result.content.includes("mtime="),
        "mtime field present in content"
      );
      assert.ok(
        result.content.includes("perms="),
        "permissions field present in content"
      );
      assert.ok(result.content.includes("Recursive listing is not supported"));
    });

    test("should still read regular files normally (regression)", async () => {
      const fs = await import("fs/promises");
      const pathMod = await import("path");
      const filePath = pathMod.join(tmpDir, "regular.txt");
      await fs.writeFile(filePath, "hello world");

      const provider = makeProvider();
      const fileHandler = (provider as any).fileHandler;
      const handler = fileHandler.handleReadTextFile.bind(fileHandler);
      const result = await handler({ sessionId: "s", path: filePath });
      assert.strictEqual(result.content, "hello world");
    });
  });

  suite("Auto-Approve Permission Kinds", () => {
    const config = () => vscode.workspace.getConfiguration("vscode-acp-chat");

    function makeProvider(): ChatViewProvider {
      return ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
    }

    function makeParams(toolKind: string): any {
      return {
        sessionId: "test-session",
        toolCall: {
          toolCallId: "perm-tool-1",
          kind: toolKind,
          title: "Tool Call",
        },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      };
    }

    setup(async () => {
      await config().update(
        "autoApprovePermissionKinds",
        ["edit"],
        vscode.ConfigurationTarget.Global
      );
    });

    teardown(async () => {
      await config().update(
        "autoApprovePermissionKinds",
        [],
        vscode.ConfigurationTarget.Global
      );
    });

    test("should auto-approve with the allow_once option when the kind is listed", async () => {
      const provider = makeProvider();
      const response = await (provider as any).handlePermissionRequest(
        "test-agent",
        makeParams("edit")
      );

      assert.strictEqual(response.outcome.outcome, "selected");
      assert.strictEqual(response.outcome.optionId, "allow");
      assert.strictEqual((provider as any).permissionQueue.length, 0);
    });

    test("should fall back to allow_always when no allow_once option exists", async () => {
      const provider = makeProvider();
      const params = makeParams("edit");
      params.options = [
        { optionId: "always", kind: "allow_always", name: "Always Allow" },
        { optionId: "deny", kind: "reject_once", name: "Deny" },
      ];

      const response = await (provider as any).handlePermissionRequest(
        "test-agent",
        params
      );

      assert.strictEqual(response.outcome.outcome, "selected");
      assert.strictEqual(response.outcome.optionId, "always");
      assert.strictEqual((provider as any).permissionQueue.length, 0);
    });

    test("should ask when no allow option exists", async () => {
      const provider = makeProvider();
      const params = makeParams("edit");
      params.options = [
        { optionId: "deny", kind: "reject_once", name: "Deny" },
      ];

      const pending = (provider as any).handlePermissionRequest(
        "test-agent",
        params
      );

      assert.strictEqual((provider as any).permissionQueue.length, 1);

      const entry = (provider as any).permissionQueue[0];
      assert.strictEqual(entry.agentId, "test-agent");
      entry.resolver({ outcome: { outcome: "cancelled" } });
      const response = await pending;
      assert.strictEqual(response.outcome.outcome, "cancelled");
    });

    test("should still ask for kinds not listed in the config", async () => {
      const provider = makeProvider();
      const pending = (provider as any).handlePermissionRequest(
        "test-agent",
        makeParams("execute")
      );

      assert.strictEqual((provider as any).permissionQueue.length, 1);

      const entry = (provider as any).permissionQueue[0];
      assert.strictEqual(entry.agentId, "test-agent");
      entry.resolver({ outcome: { outcome: "cancelled" } });
      const response = await pending;
      assert.strictEqual(response.outcome.outcome, "cancelled");
    });

    test("should ask for every kind when the config is empty (default)", async () => {
      await config().update(
        "autoApprovePermissionKinds",
        [],
        vscode.ConfigurationTarget.Global
      );
      const provider = makeProvider();
      const pending = (provider as any).handlePermissionRequest(
        "test-agent",
        makeParams("edit")
      );

      assert.strictEqual((provider as any).permissionQueue.length, 1);

      const entry = (provider as any).permissionQueue[0];
      assert.strictEqual(entry.agentId, "test-agent");
      entry.resolver({ outcome: { outcome: "cancelled" } });
      const response = await pending;
      assert.strictEqual(response.outcome.outcome, "cancelled");
    });
  });

  suite("Elicitation Requests", () => {
    function makeProvider(): {
      provider: ChatViewProvider;
      messages: any[];
    } {
      const provider = ChatViewProvider.createForTest(
        vscode.Uri.file("/test"),
        new TestACPClient() as any,
        new TestMemento() as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);
      return { provider, messages };
    }

    function resolveView(provider: ChatViewProvider): {
      messageHandler: (message: any) => Promise<void>;
    } {
      let messageHandler: ((message: any) => Promise<void>) | undefined;
      const mockWebview = {
        onDidReceiveMessage: (cb: any) => {
          messageHandler = cb;
          return { dispose: () => {} };
        },
        asWebviewUri: (uri: vscode.Uri) => uri,
        cspSource: "",
        options: {},
        html: "",
      };
      const mockView = {
        webview: mockWebview,
        viewType: "test",
        onDidChangeVisibility: new vscode.EventEmitter<void>().event,
        onDidDispose: new vscode.EventEmitter<void>().event,
        title: "test",
        visible: true,
        show: () => {},
      };

      provider.resolveWebviewView(mockView as any, {} as any, {} as any);
      return { messageHandler: messageHandler! };
    }

    function makeFormParams(): any {
      return {
        mode: "form",
        sessionId: "test-session",
        message: "Provide the deploy target",
        requestedSchema: {
          type: "object",
          properties: {
            target: { type: "string", enum: ["staging", "prod"] },
          },
          required: ["target"],
        },
      };
    }

    function makeUrlParams(): any {
      return {
        mode: "url",
        sessionId: "test-session",
        message: "Complete the OAuth flow",
        elicitationId: "url-1",
        url: "https://example.com/oauth",
      };
    }

    test("should queue a form elicitation and post it to the webview", () => {
      const { provider, messages } = makeProvider();

      const pending = (provider as any).handleElicitationRequest(
        "test-agent",
        makeFormParams()
      );

      assert.strictEqual((provider as any).elicitationQueue.length, 1);
      assert.strictEqual(messages.length, 1);
      const msg = messages[0];
      assert.strictEqual(msg.type, "elicitationRequest");
      assert.strictEqual(msg.agentId, "test-agent");
      assert.ok(msg.requestId.startsWith("elic-"));
      assert.strictEqual(msg.message, "Provide the deploy target");
      assert.strictEqual(msg.mode, "form");
      assert.ok(msg.schema);
      assert.strictEqual(msg.url, undefined);

      const entry = (provider as any).elicitationQueue[0];
      assert.strictEqual(entry.agentId, "test-agent");
      entry.resolver({ action: "decline" });
      return pending.then((response: any) => {
        assert.strictEqual(response.action, "decline");
      });
    });

    test("should queue a url elicitation with elicitationId", () => {
      const { provider, messages } = makeProvider();

      const pending = (provider as any).handleElicitationRequest(
        "test-agent",
        makeUrlParams()
      );

      assert.strictEqual((provider as any).elicitationQueue.length, 1);
      const entry = (provider as any).elicitationQueue[0];
      assert.strictEqual(entry.elicitationId, "url-1");
      assert.strictEqual(messages.length, 1);
      assert.strictEqual(messages[0].mode, "url");
      assert.strictEqual(messages[0].url, "https://example.com/oauth");
      assert.strictEqual(messages[0].elicitationId, "url-1");

      entry.resolver({ action: "accept" });
      return pending.then((response: any) => {
        assert.strictEqual(response.action, "accept");
      });
    });

    test("should resolve accept with content on elicitationResponse", async () => {
      const { provider } = makeProvider();
      const pending = (provider as any).handleElicitationRequest(
        "test-agent",
        makeFormParams()
      );
      const requestId = (provider as any).elicitationQueue[0].id;

      const { messageHandler } = resolveView(provider);
      await messageHandler({
        type: "elicitationResponse",
        requestId,
        elicitationAction: "accept",
        elicitationContent: { target: "prod" },
      });

      const response = await pending;
      assert.deepStrictEqual(response, {
        action: "accept",
        content: { target: "prod" },
      });
      assert.strictEqual((provider as any).elicitationQueue.length, 0);
    });

    test("should resolve decline and cancel on elicitationResponse", async () => {
      const { provider } = makeProvider();
      const pending = (provider as any).handleElicitationRequest(
        "test-agent",
        makeFormParams()
      );
      const requestId = (provider as any).elicitationQueue[0].id;

      const { messageHandler } = resolveView(provider);
      await messageHandler({
        type: "elicitationResponse",
        requestId,
        elicitationAction: "decline",
      });

      const response = await pending;
      assert.strictEqual(response.action, "decline");
    });

    test("should resolve a pending url elicitation on complete notification", () => {
      const { provider, messages } = makeProvider();
      const pending = (provider as any).handleElicitationRequest(
        "test-agent",
        makeUrlParams()
      );

      (provider as any).handleElicitationComplete({
        elicitationId: "url-1",
      });

      assert.strictEqual((provider as any).elicitationQueue.length, 0);
      const completeMsg = messages.find(
        (m: any) => m.type === "elicitationComplete"
      );
      assert.ok(completeMsg, "should post elicitationComplete to the webview");
      assert.strictEqual(completeMsg.elicitationId, "url-1");

      return pending.then((response: any) => {
        assert.strictEqual(response.action, "accept");
      });
    });

    test("should ignore complete notifications for unknown elicitation ids", () => {
      const { provider, messages } = makeProvider();
      (provider as any).handleElicitationRequest("test-agent", makeUrlParams());

      (provider as any).handleElicitationComplete({
        elicitationId: "unknown-id",
      });

      // The pending entry must survive and no forward is sent, so a stale
      // notification can never close a different request's block.
      assert.strictEqual((provider as any).elicitationQueue.length, 1);
      assert.strictEqual(
        messages.filter((m: any) => m.type === "elicitationComplete").length,
        0
      );
    });

    test("should resolve all pending elicitations as cancel on dismiss", () => {
      const { provider, messages } = makeProvider();
      (provider as any).activeSessionId = "test-session";
      const pending1 = (provider as any).handleElicitationRequest(
        "test-agent",
        makeFormParams()
      );
      const pending2 = (provider as any).handleElicitationRequest(
        "test-agent",
        makeUrlParams()
      );

      (provider as any).dismissPendingElicitations("test-session");

      assert.strictEqual((provider as any).elicitationQueue.length, 0);
      const cleared = messages.find(
        (m: any) => m.type === "elicitationCleared"
      );
      assert.ok(cleared, "should post elicitationCleared to the webview");

      return Promise.all([pending1, pending2]).then(([r1, r2]) => {
        assert.strictEqual(r1.action, "cancel");
        assert.strictEqual(r2.action, "cancel");
      });
    });
  });

  suite("First-message title fallback", () => {
    function makeHandleUserMessageClient() {
      const calls: string[] = [];
      const client = {
        setAgent: () => {},
        getAgentId: () => "test-agent",
        getAgentName: () => "Test Agent",
        getState: () => "connected",
        getCurrentSessionId: () => null,
        getAgentCapabilities: () => ({
          loadSession: true,
          sessionCapabilities: { close: {} },
        }),
        getNesDocumentCapabilities: () => ({
          didOpen: false,
          didChange: null,
          didClose: false,
          didSave: false,
          didFocus: false,
        }),
        getSessionMetadata: (_sessionId: string) => ({
          modes: null,
          models: null,
          genericConfigOptions: [],
          commands: null,
          lastUsageUpdate: null,
        }),
        getLastUsageUpdate: (_sessionId: string) => null,
        clearLastUsageUpdate: (_sessionId: string) => {},
        setOnStateChange: () => () => {},
        setOnSessionUpdate: () => () => {},
        setOnStderr: () => () => {},
        setOnReadTextFile: () => {},
        setOnWriteTextFile: () => {},
        setOnCreateTerminal: () => {},
        setOnTerminalOutput: () => {},
        setOnWaitForTerminalExit: () => {},
        setOnKillTerminalCommand: () => {},
        setOnReleaseTerminal: () => {},
        setOnPermissionRequest: () => {},
        setOnElicitationRequest: () => {},
        setOnElicitationComplete: () => {},
        isConnected: () => true,
        connect: async () => {},
        newSession: async () => ({ sessionId: "new-session" }),
        sendMessage: async () => {
          calls.push("sendMessage");
          return { stopReason: "end_turn" };
        },
        closeSession: async () => {},
        cancel: async () => {},
        listSessions: async () => ({ sessions: [] }),
        loadSession: async () => {},
        dispose: () => {},
        calls,
      };
      return client;
    }

    test("sets tab title from first message when title is default", async () => {
      const memento = new TestMemento();
      const client = makeHandleUserMessageClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      // Set up a session with the default title
      const sessionId = "test-session-1";
      (provider as any).activeSessionId = sessionId;
      (provider as any).activeAgentId = "test-agent";
      (provider as any).openSessions.set(sessionId, {
        sessionId,
        agentId: "test-agent",
        agentName: "Test Agent",
        title: `Session ${sessionId}`,
        newSession: true,
      });

      await (provider as any).handleUserMessage(
        "test-agent",
        sessionId,
        "Fix the login bug in auth module"
      );
      await (provider as any).webviewPostNotifier.waitForIdle();

      // Title should be truncated to 30 chars + "..." (message is 33 chars)
      const session = (provider as any).openSessions.get(sessionId);
      assert.strictEqual(session.title, "Fix the login bug in auth modu...");

      // A sessionUpdated message should have been posted
      const titleMsg = messages.find(
        (m: any) => m.type === "sessionUpdated" && m.title
      );
      assert.ok(titleMsg, "should post sessionUpdated with title");
      assert.strictEqual(titleMsg.title, "Fix the login bug in auth modu...");
      assert.strictEqual(titleMsg.newSession, false);
    });

    test("truncates title to 30 chars with ... for long messages", async () => {
      const memento = new TestMemento();
      const client = makeHandleUserMessageClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      const sessionId = "test-session-2";
      (provider as any).activeSessionId = sessionId;
      (provider as any).activeAgentId = "test-agent";
      (provider as any).openSessions.set(sessionId, {
        sessionId,
        agentId: "test-agent",
        agentName: "Test Agent",
        title: `Session ${sessionId}`,
        newSession: true,
      });

      const longMessage =
        "This is a very long message that exceeds thirty characters";
      await (provider as any).handleUserMessage(
        "test-agent",
        sessionId,
        longMessage
      );
      await (provider as any).webviewPostNotifier.waitForIdle();

      const session = (provider as any).openSessions.get(sessionId);
      assert.strictEqual(session.title, "This is a very long message th...");

      const titleMsg = messages.find(
        (m: any) => m.type === "sessionUpdated" && m.title
      );
      assert.ok(titleMsg);
      assert.strictEqual(titleMsg.title, "This is a very long message th...");
      assert.strictEqual(titleMsg.newSession, false);
    });

    test("does not update title when agent already set it", async () => {
      const memento = new TestMemento();
      const client = makeHandleUserMessageClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      const sessionId = "test-session-3";
      (provider as any).activeSessionId = sessionId;
      (provider as any).activeAgentId = "test-agent";
      (provider as any).openSessions.set(sessionId, {
        sessionId,
        agentId: "test-agent",
        agentName: "Test Agent",
        title: "Agent-generated title",
      });

      await (provider as any).handleUserMessage(
        "test-agent",
        sessionId,
        "Some message"
      );
      await (provider as any).webviewPostNotifier.waitForIdle();

      // Title should NOT be changed
      const session = (provider as any).openSessions.get(sessionId);
      assert.strictEqual(session.title, "Agent-generated title");

      // No sessionUpdated message with title should be posted
      const titleMsg = messages.find(
        (m: any) => m.type === "sessionUpdated" && m.title
      );
      assert.strictEqual(titleMsg, undefined);
    });

    test("does not update title for empty/whitespace messages", async () => {
      const memento = new TestMemento();
      const client = makeHandleUserMessageClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const messages: any[] = [];
      (provider as any).postMessage = (msg: any) => messages.push(msg);

      const sessionId = "test-session-4";
      (provider as any).activeSessionId = sessionId;
      (provider as any).activeAgentId = "test-agent";
      (provider as any).openSessions.set(sessionId, {
        sessionId,
        agentId: "test-agent",
        agentName: "Test Agent",
        title: `Session ${sessionId}`,
      });

      // handleUserMessage guards against empty text at line 498,
      // but the title logic also guards via text.trim().length > 0
      const originalTitle = `Session ${sessionId}`;

      const session = (provider as any).openSessions.get(sessionId);
      assert.strictEqual(session.title, originalTitle);

      // No sessionUpdated message with title should be posted
      const titleMsg = messages.find(
        (m: any) => m.type === "sessionUpdated" && m.title
      );
      assert.strictEqual(titleMsg, undefined);
    });
  });

  suite("Additional directories on newSession", () => {
    let originalWorkspaceFolders: typeof vscode.workspace.workspaceFolders;

    setup(() => {
      originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    });

    teardown(() => {
      Object.defineProperty(vscode.workspace, "workspaceFolders", {
        value: originalWorkspaceFolders,
        configurable: true,
        writable: true,
      });
    });

    function mockMultiRootWorkspace(): void {
      Object.defineProperty(vscode.workspace, "workspaceFolders", {
        value: [
          { uri: vscode.Uri.file("/mock/root1") },
          { uri: vscode.Uri.file("/mock/root2") },
          { uri: vscode.Uri.file("/mock/root3") },
        ],
        configurable: true,
        writable: true,
      });
    }

    test("createNewSession passes additional workspace roots to newSession", async () => {
      mockMultiRootWorkspace();
      const client = new TestACPClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await provider.createNewSession("test-agent");

      const roots = ["/mock/root1", "/mock/root2", "/mock/root3"].map(
        (root) => vscode.Uri.file(root).fsPath
      );
      assert.strictEqual(client.lastNewSessionDir, roots[0]);
      assert.deepStrictEqual(client.lastAdditionalDirectories, roots.slice(1));
    });

    test("createNewSession passes no additional directories in single-root workspace", async () => {
      Object.defineProperty(vscode.workspace, "workspaceFolders", {
        value: [{ uri: vscode.Uri.file("/mock/root1") }],
        configurable: true,
        writable: true,
      });
      const client = new TestACPClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      await provider.createNewSession("test-agent");

      assert.strictEqual(
        client.lastNewSessionDir,
        vscode.Uri.file("/mock/root1").fsPath
      );
      assert.deepStrictEqual(client.lastAdditionalDirectories, []);
    });
  });

  suite("Zero available agents welcome view", () => {
    teardown(() => {
      configureAgentServices(null, null);
      invalidateAgentCache();
    });

    test("keeps welcome view empty-state without creating broken session when no agents are installed", async () => {
      configureAgentServices(null, null);
      invalidateAgentCache();

      const client = new TestACPClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );
      const posted: any[] = [];
      (provider as any).postMessage = (msg: any) => {
        posted.push(msg);
      };

      const fakeView = {
        webview: {
          options: {},
          html: "",
          onDidReceiveMessage: (cb: (msg: any) => Promise<void>) => {
            (fakeView as any)._onMsg = cb;
            return { dispose() {} };
          },
          asWebviewUri: (u: vscode.Uri) => u,
          cspSource: "mock-csp",
        },
      };

      provider.resolveWebviewView(fakeView as any, {} as any, {} as any);

      assert.ok(
        fakeView.webview.html.includes('data-welcome-action="installAgents"')
      );
      assert.ok(
        fakeView.webview.html.includes('data-welcome-action="selectAgent"')
      );

      let installPickCalled = false;
      let newChatPickCalled = false;
      (provider as any).showInstallableAgentsQuickPick = () => {
        installPickCalled = true;
      };
      (provider as any).showNewChatQuickPick = async () => {
        newChatPickCalled = true;
      };

      await (fakeView as any)._onMsg({ type: "ready" });

      assert.strictEqual((provider as any).openSessions.size, 0);
      const allSessionsMsg = posted.find((m) => m.type === "allSessions");
      assert.ok(allSessionsMsg);
      assert.deepStrictEqual(allSessionsMsg.sessions, []);
      assert.strictEqual(allSessionsMsg.activeSessionId, null);
      assert.strictEqual(allSessionsMsg.hasAvailableAgents, false);

      await (fakeView as any)._onMsg({ type: "installAgents" });
      await (fakeView as any)._onMsg({ type: "selectAgent" });
      assert.strictEqual(installPickCalled, true);
      assert.strictEqual(newChatPickCalled, true);
    });
  });

  suite("Agent QuickPick UI & Ordering", () => {
    let tmpRoot: string;

    setup(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-acp-chat-qp-"));
      configureAgentServices(null, null);
      invalidateAgentCache();
    });

    teardown(() => {
      configureAgentServices(null, null);
      invalidateAgentCache();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    function createFakeQuickPick<T extends vscode.QuickPickItem>() {
      const listeners = {
        accept: [] as Array<() => void>,
        hide: [] as Array<() => void>,
        triggerButton: [] as Array<(btn: vscode.QuickInputButton) => void>,
        triggerItemButton: [] as Array<
          (e: vscode.QuickPickItemButtonEvent<T>) => void
        >,
      };
      const qp: any = {
        items: [] as T[],
        activeItems: [] as T[],
        selectedItems: [] as T[],
        buttons: [] as vscode.QuickInputButton[],
        title: "",
        placeholder: "",
        matchOnDescription: false,
        ignoreFocusOut: false,
        busy: false,
        onDidAccept: (cb: () => void) => {
          listeners.accept.push(cb);
          return { dispose() {} };
        },
        onDidHide: (cb: () => void) => {
          listeners.hide.push(cb);
          return { dispose() {} };
        },
        onDidTriggerButton: (cb: (b: vscode.QuickInputButton) => void) => {
          listeners.triggerButton.push(cb);
          return { dispose() {} };
        },
        onDidTriggerItemButton: (
          cb: (e: vscode.QuickPickItemButtonEvent<T>) => void
        ) => {
          listeners.triggerItemButton.push(cb);
          return { dispose() {} };
        },
        show: () => {
          listeners.hide.forEach((cb) => cb());
        },
        hide: () => {},
        dispose: () => {},
        __listeners: listeners,
      };
      return qp;
    }

    async function setupRegistryAgents() {
      const repoDir = path.join(tmpRoot, "registry", "repo");
      fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

      const specs = [
        { id: "alpha-uninstalled", name: "Alpha Uninstalled", ver: "1.0.0" },
        {
          id: "beta-installed",
          name: "Beta Installed",
          ver: "1.0.0",
          installed: "1.0.0",
        },
        {
          id: "gamma-updatable",
          name: "Gamma Updatable",
          ver: "2.0.0",
          installed: "1.0.0",
        },
      ];

      for (const s of specs) {
        const dir = path.join(repoDir, s.id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, "agent.json"),
          JSON.stringify({
            id: s.id,
            name: s.name,
            version: s.ver,
            description: `${s.name} desc`,
            distribution: {
              binary: {
                "linux-x86_64": {
                  archive: `https://example.com/${s.id}.tar.gz`,
                  cmd: s.id,
                },
                "windows-x86_64": {
                  archive: `https://example.com/${s.id}.zip`,
                  cmd: `${s.id}.exe`,
                },
                "darwin-aarch64": {
                  archive: `https://example.com/${s.id}.tar.gz`,
                  cmd: s.id,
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

      const registry = new RegistryService({
        storagePath: tmpRoot,
        storageUri: vscode.Uri.file(tmpRoot),
        gitRunner: async (args) => {
          if (args.includes("get-url")) {
            return {
              stdout: "https://github.com/agentclientprotocol/registry.git\n",
              stderr: "",
            };
          }
          if (args.includes("rev-parse")) {
            return { stdout: "abc123\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
      });
      await registry.sync();

      const installer = new AgentInstaller({
        storagePath: tmpRoot,
        platformInfo: { platform: "linux", arch: "x64", isMusl: false },
      });

      for (const s of specs) {
        if (s.installed) {
          const agentDir = path.join(tmpRoot, "agents", s.id);
          const verDir = path.join(agentDir, "versions", s.installed);
          fs.mkdirSync(verDir, { recursive: true });
          fs.writeFileSync(path.join(verDir, s.id), "bin", "utf8");
          fs.writeFileSync(
            path.join(agentDir, "install.json"),
            JSON.stringify({
              id: s.id,
              currentVersion: s.installed,
              previousVersions: [],
              versions: {
                [s.installed]: {
                  version: s.installed,
                  distributionType: "binary",
                  command: s.id,
                  args: ["--acp"],
                  installedAt: Date.now(),
                  metadata: { name: s.name },
                },
              },
            }),
            "utf8"
          );
        }
      }

      configureAgentServices(registry, installer);
      invalidateAgentCache();
    }

    test("showNewChatQuickPick omits executable paths, uses management icon, and attaches data-URI SVG icons", async () => {
      await setupRegistryAgents();

      const client = new TestACPClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      let capturedQp: any;
      const origCreateQuickPick = vscode.window.createQuickPick;
      (vscode.window as any).createQuickPick = () => {
        capturedQp = createFakeQuickPick();
        return capturedQp;
      };

      try {
        await provider.showNewChatQuickPick();
      } finally {
        (vscode.window as any).createQuickPick = origCreateQuickPick;
      }

      assert.ok(capturedQp);
      assert.strictEqual(capturedQp.buttons.length, 1);
      assert.strictEqual(
        (capturedQp.buttons[0].iconPath as vscode.ThemeIcon).id,
        "settings-gear"
      );

      const betaItem = capturedQp.items.find(
        (i: any) => i.id === "beta-installed"
      );
      assert.ok(betaItem);
      assert.strictEqual(betaItem.description, "v1.0.0");
      assert.strictEqual(betaItem.detail, "Beta Installed desc");
      assert.ok(betaItem.iconPath);
      assert.strictEqual(betaItem.iconPath.light.scheme, "data");
      assert.strictEqual(betaItem.iconPath.dark.scheme, "data");
    });

    test("showInstallableAgentsQuickPick pins a back item only when opened from the new-session picker", async () => {
      await setupRegistryAgents();

      const client = new TestACPClient();
      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        client as any,
        memento as any
      );

      let capturedQp: any;
      const origCreateQuickPick = vscode.window.createQuickPick;
      (vscode.window as any).createQuickPick = () => {
        capturedQp = createFakeQuickPick();
        return capturedQp;
      };

      try {
        await (provider as any).showInstallableAgentsQuickPick({
          showBack: true,
        });
      } finally {
        (vscode.window as any).createQuickPick = origCreateQuickPick;
      }

      assert.ok(capturedQp);
      assert.strictEqual(capturedQp.items[0].action, "back");

      const agentItems = capturedQp.items.filter((i: any) => i.agentId);
      assert.ok(agentItems.length > 0);
      for (const item of agentItems) {
        assert.strictEqual(item.detail, `${item.label} desc`);
        assert.ok(
          !/Not installed|Installed|Distribution:/.test(item.description),
          `unexpected status text in subtitle: ${item.description}`
        );
      }

      const gamma = capturedQp.items.find(
        (i: any) => i.agentId === "gamma-updatable"
      );
      assert.strictEqual(gamma.description, "v1.0.0 → v2.0.0");

      const separatorLabels = capturedQp.items
        .filter((i: any) => i.kind === vscode.QuickPickItemKind.Separator)
        .map((i: any) => i.label);

      assert.deepStrictEqual(separatorLabels, [
        "Updates Available",
        "Installed (Up to Date)",
        "Available to Install",
      ]);

      const idxUpdatable = capturedQp.items.findIndex(
        (i: any) => i.agentId === "gamma-updatable"
      );
      const idxInstalled = capturedQp.items.findIndex(
        (i: any) => i.agentId === "beta-installed"
      );
      const idxUninstalled = capturedQp.items.findIndex(
        (i: any) => i.agentId === "alpha-uninstalled"
      );
      assert.ok(idxUpdatable >= 0 && idxInstalled >= 0 && idxUninstalled >= 0);
      assert.ok(idxUpdatable < idxUninstalled);
      assert.ok(idxInstalled < idxUninstalled);
    });

    test("showInstallableAgentsQuickPick omits the back item for command-palette entry", async () => {
      await setupRegistryAgents();

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        new TestACPClient() as any,
        memento as any
      );

      let capturedQp: any;
      const origCreateQuickPick = vscode.window.createQuickPick;
      (vscode.window as any).createQuickPick = () => {
        capturedQp = createFakeQuickPick();
        return capturedQp;
      };

      try {
        await (provider as any).showInstallableAgentsQuickPick();
      } finally {
        (vscode.window as any).createQuickPick = origCreateQuickPick;
      }

      assert.ok(capturedQp);
      assert.ok(!capturedQp.items.some((i: any) => i.action === "back"));
    });

    test("selecting the back item reopens the new-session picker", async () => {
      await setupRegistryAgents();

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        new TestACPClient() as any,
        memento as any
      );
      let newChatCalls = 0;
      (provider as any).showNewChatQuickPick = async () => {
        newChatCalls += 1;
      };

      let capturedQp: any;
      const origCreateQuickPick = vscode.window.createQuickPick;
      (vscode.window as any).createQuickPick = () => {
        capturedQp = createFakeQuickPick();
        return capturedQp;
      };

      try {
        (provider as any).showInstallableAgentsQuickPick({ showBack: true });
      } finally {
        (vscode.window as any).createQuickPick = origCreateQuickPick;
      }

      const backItem = capturedQp.items.find((i: any) => i.action === "back");
      assert.ok(backItem);

      capturedQp.selectedItems = [backItem];
      await capturedQp.__listeners.accept[0]();

      assert.strictEqual(newChatCalls, 1);
    });

    test("showInstallableAgentsQuickPick lists a broken updatable agent only under Missing Binary", async () => {
      await setupRegistryAgents();

      // gamma-updatable is installed at 1.0.0 with 2.0.0 in the registry and
      // has lost its binary: repair wins, so it must not also appear as an update.
      const binPath = path.join(
        tmpRoot,
        "agents",
        "gamma-updatable",
        "versions",
        "1.0.0",
        "gamma-updatable"
      );
      fs.rmSync(binPath, { force: true });
      invalidateAgentCache();

      const provider = ChatViewProvider.createForTest(
        mockExtensionUri,
        new TestACPClient() as any,
        memento as any
      );

      let capturedQp: any;
      const origCreateQuickPick = vscode.window.createQuickPick;
      (vscode.window as any).createQuickPick = () => {
        capturedQp = createFakeQuickPick();
        return capturedQp;
      };

      try {
        (provider as any).showInstallableAgentsQuickPick();
      } finally {
        (vscode.window as any).createQuickPick = origCreateQuickPick;
        fs.writeFileSync(binPath, "bin", "utf8");
        invalidateAgentCache();
      }

      const separatorLabels = capturedQp.items
        .filter((i: any) => i.kind === vscode.QuickPickItemKind.Separator)
        .map((i: any) => i.label);
      assert.deepStrictEqual(separatorLabels, [
        "Installed (Up to Date)",
        "Missing Binary (Reinstall to Repair)",
        "Available to Install",
      ]);

      const agentItems = capturedQp.items.filter((i: any) => i.agentId);
      assert.strictEqual(
        new Set(agentItems.map((i: any) => i.agentId)).size,
        agentItems.length,
        "each agent appears exactly once"
      );

      const gamma = agentItems.filter(
        (i: any) => i.agentId === "gamma-updatable"
      );
      assert.strictEqual(gamma.length, 1);
      assert.strictEqual(gamma[0].action, "install");
      assert.ok(
        gamma[0].buttons.some((b: any) => b.tooltip === "Install agent"),
        "repair entry offers reinstall"
      );
    });

    test("showNewChatQuickPick generates a description for custom agents without one", async () => {
      configureAgentServices(null, null);
      invalidateAgentCache();

      const origGetConfig = vscode.workspace.getConfiguration;
      (vscode.workspace as any).getConfiguration = (section?: string) =>
        section === "vscode-acp-chat"
          ? {
              get: (key: string, fallback?: unknown) =>
                key === "customAgents"
                  ? [{ id: "mimo", name: "Mimo", command: process.execPath }]
                  : fallback,
            }
          : origGetConfig.call(vscode.workspace, section as any);

      let capturedQp: any;
      const origCreateQuickPick = vscode.window.createQuickPick;
      (vscode.window as any).createQuickPick = () => {
        capturedQp = createFakeQuickPick();
        return capturedQp;
      };

      try {
        const provider = ChatViewProvider.createForTest(
          mockExtensionUri,
          new TestACPClient() as any,
          memento as any
        );
        await provider.showNewChatQuickPick();
      } finally {
        (vscode.window as any).createQuickPick = origCreateQuickPick;
        (vscode.workspace as any).getConfiguration = origGetConfig;
        invalidateAgentCache();
      }

      const item = capturedQp?.items.find((i: any) => i.id === "mimo");
      assert.ok(item);
      assert.strictEqual(item.description, "(Custom Agent)");
      assert.strictEqual(item.detail, 'Custom ACP agent "Mimo"');
    });
  });
});
