import { EventEmitter, Readable, Writable } from "stream";
import * as acp from "@agentclientprotocol/sdk/unstable";

export type DemoMode = "ansi" | "plan" | "default" | "usage";

export interface UsageUpdatePayload {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
}

export interface MockACPServerOptions {
  demoMode?: DemoMode;
  enableLoadSession?: boolean;
  enableListSessions?: boolean;
  enableDeleteSession?: boolean;
  enableCloseSession?: boolean;
  enableForkSession?: boolean;
  enableAdditionalDirectories?: boolean;
  enableNesDocument?: boolean;
  useConfigOptions?: boolean;
  /**
   * Shape of the `session/set_config_option` response. `"full"` (default)
   * mirrors real agents; `"omit-config-options"` and `"omit-model"` exercise
   * the client's local fallback for `metadata.models.currentModelId`.
   */
  setConfigOptionResponseMode?: "full" | "omit-config-options" | "omit-model";
  emitUsageUpdate?: UsageUpdatePayload | null;
  /**
   * When set, `session/load` also broadcasts `available_commands_update` for
   * the loaded session, either before (spec-typical replay order) or after
   * the load response. Default: never (mirrors agents that only advertise
   * commands on session/new).
   */
  emitCommandsOnLoad?: "pre-response" | "post-response";
}

interface MockSession {
  id: string;
  cwd: string;
  pendingPrompt: AbortController | null;
  messageHistory: Array<{ role: string; content: string }>;
}

export class MockACPServer {
  private sessions: Map<string, MockSession> = new Map();
  private sessionCounter = 0;
  private demoMode: DemoMode;
  private enableLoadSession: boolean;
  private enableListSessions: boolean;
  private enableDeleteSession: boolean;
  private enableCloseSession: boolean;
  private enableForkSession: boolean;
  private enableAdditionalDirectories: boolean;
  private enableNesDocument: boolean;
  private useConfigOptions: boolean;
  private setConfigOptionResponseMode:
    "full" | "omit-config-options" | "omit-model";
  private emitUsageUpdate: UsageUpdatePayload | null;
  private emitCommandsOnLoad: "pre-response" | "post-response" | null;

  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;

  /** Every JSON-RPC request the mock server has received, in order. */
  readonly receivedRequests: Array<{
    method: string;
    params?: Record<string, unknown>;
  }> = [];

  private stdinBuffer = "";

  constructor(options: MockACPServerOptions = {}) {
    this.demoMode = options.demoMode ?? "default";
    this.enableLoadSession = options.enableLoadSession ?? true;
    this.enableListSessions = options.enableListSessions ?? true;
    this.enableDeleteSession = options.enableDeleteSession ?? false;
    this.enableCloseSession = options.enableCloseSession ?? false;
    this.enableForkSession = options.enableForkSession ?? false;
    this.enableAdditionalDirectories =
      options.enableAdditionalDirectories ?? false;
    this.enableNesDocument = options.enableNesDocument ?? false;
    this.useConfigOptions = options.useConfigOptions ?? false;
    this.setConfigOptionResponseMode =
      options.setConfigOptionResponseMode ?? "full";
    this.emitUsageUpdate = options.emitUsageUpdate ?? null;
    this.emitCommandsOnLoad = options.emitCommandsOnLoad ?? null;

    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.stdinBuffer += chunk.toString();
        this.processInput();
        callback();
      },
    });

    this.stdout = new Readable({
      read() {},
    });

    this.stderr = new Readable({
      read() {},
    });
  }

  private processInput(): void {
    const lines = this.stdinBuffer.split("\n");
    this.stdinBuffer = lines.pop() || "";

    for (const line of lines) {
      if (line.trim()) {
        try {
          const request = JSON.parse(line);
          this.handleRequest(request);
        } catch {
          console.error("[MockACP] Failed to parse:", line);
        }
      }
    }
  }

  private handleRequest(request: {
    jsonrpc: "2.0";
    id: number;
    method: string;
    params?: Record<string, unknown>;
  }): void {
    this.receivedRequests.push({
      method: request.method,
      params: request.params,
    });
    switch (request.method) {
      case "initialize":
        this.sendResponse(request.id, {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: this.enableLoadSession,
            sessionCapabilities: {
              ...(this.enableListSessions ? { list: {} } : {}),
              ...(this.enableDeleteSession ? { delete: {} } : {}),
              ...(this.enableCloseSession ? { close: {} } : {}),
              ...(this.enableForkSession ? { fork: {} } : {}),
              ...(this.enableAdditionalDirectories
                ? { additionalDirectories: {} }
                : {}),
            },
            ...(this.enableNesDocument
              ? {
                  nes: {
                    events: {
                      document: {
                        didOpen: {},
                        didChange: { syncKind: "full" },
                        didClose: {},
                        didSave: {},
                        didFocus: {},
                      },
                    },
                  },
                }
              : {}),
          },
        });
        break;
      case "session/new":
        this.handleNewSession(request.id, request.params);
        break;
      case "session/load":
        this.handleLoadSession(request.id, request.params);
        break;
      case "session/prompt":
        void this.handlePrompt(request.id, request.params);
        break;
      case "session/set_mode":
      case "session/set_model":
        this.sendResponse(request.id, {});
        break;
      case "session/set_config_option":
        this.handleSetConfigOption(request.id, request.params);
        break;
      case "session/cancel":
        this.handleCancel(request.id, request.params);
        break;
      case "session/list":
        this.handleListSessions(request.id);
        break;
      case "session/delete":
        this.handleDeleteSession(request.id, request.params);
        break;
      case "session/close":
        this.handleCloseSession(request.id, request.params);
        break;
      case "session/fork":
        this.handleForkSession(request.id, request.params);
        break;
      default:
        this.sendError(request.id, -32601, `Unknown method: ${request.method}`);
    }
  }

  /** Slash commands advertised on session/new (and optionally on session/load). */
  private broadcastAvailableCommands(sessionId: string): void {
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        {
          name: "web",
          description: "Search the web",
          input: { hint: "query" },
        },
        { name: "test", description: "Run tests" },
        {
          name: "plan",
          description: "Create a plan",
          input: { hint: "description" },
        },
      ],
    });
  }

  /** Fresh configOptions payload (new ACP format), mirroring newer agents. */
  private buildConfigOptions(): acp.SessionConfigOption[] {
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "anthropic/claude-3-sonnet",
        options: [
          {
            value: "anthropic/claude-3-sonnet",
            name: "Anthropic/Claude 3 Sonnet",
          },
          {
            value: "anthropic/claude-3-opus",
            name: "Anthropic/Claude 3 Opus",
          },
        ],
      },
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "code",
        options: [
          { value: "code", name: "Code" },
          { value: "architect", name: "Architect" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "verbose",
        name: "Verbose",
        type: "boolean",
        currentValue: false,
      },
    ];
  }

  private handleNewSession(id: number, params?: Record<string, unknown>): void {
    const sessionId = `mock-session-${++this.sessionCounter}`;
    const cwd = (params?.cwd as string) || process.cwd();

    this.sessions.set(sessionId, {
      id: sessionId,
      cwd,
      pendingPrompt: null,
      messageHistory: [],
    });

    this.broadcastAvailableCommands(sessionId);

    const response: acp.NewSessionResponse = {
      sessionId,
      modes: {
        availableModes: [
          { id: "code", name: "Code" },
          { id: "architect", name: "Architect" },
        ],
        currentModeId: "code",
      },
    };

    // If useConfigOptions is true, also include configOptions (new ACP format)
    // and remove models/modes to simulate newer agents like OpenCode
    if (this.useConfigOptions) {
      response.configOptions = this.buildConfigOptions();
      // Remove old format fields to simulate new agents
      delete response.modes;
    }

    this.sendResponse(id, response);
  }

  private async handlePrompt(
    id: number,
    params?: Record<string, unknown>
  ): Promise<void> {
    const sessionId = params?.sessionId as string | undefined;
    const session = sessionId ? this.sessions.get(sessionId) : null;

    if (!session) {
      this.sendError(id, -32000, "Session not found");
      return;
    }

    // Store the user message in history
    const promptItems = params?.prompt as
      Array<{ type: string; text?: string }> | undefined;
    if (promptItems) {
      for (const item of promptItems) {
        if (item.type === "text" && item.text) {
          session.messageHistory.push({ role: "user", content: item.text });
        }
      }
    }

    session.pendingPrompt?.abort();
    session.pendingPrompt = new AbortController();

    try {
      switch (this.demoMode) {
        case "ansi":
          await this.demoAnsiOutput(session.id);
          break;
        case "plan":
          await this.demoPlanDisplay(session.id);
          break;
        case "usage":
          await this.demoUsageOutput(session.id);
          break;
        default:
          await this.demoDefault(session.id);
      }
    } catch (error) {
      if (session.pendingPrompt?.signal.aborted) {
        this.sendResponse(id, { stopReason: "cancelled" });
        return;
      }
      this.sendError(id, -32603, `Demo error: ${error}`);
      return;
    }

    session.pendingPrompt = null;
    this.sendResponse(id, { stopReason: "end_turn" });
  }

  private async demoUsageOutput(sessionId: string): Promise<void> {
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "Generating answer with usage tracking...",
      },
    });

    if (this.emitUsageUpdate) {
      this.sendSessionUpdate(sessionId, {
        sessionUpdate: "usage_update",
        used: this.emitUsageUpdate.used,
        size: this.emitUsageUpdate.size,
        cost: this.emitUsageUpdate.cost ?? null,
      });
    }

    const session = this.sessions.get(sessionId);
    if (session) {
      session.messageHistory.push({
        role: "assistant",
        content: "Generating answer with usage tracking...",
      });
    }
  }

  private async demoDefault(sessionId: string): Promise<void> {
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hello! " },
    });
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "I'm a mock response." },
    });

    // Store assistant message in history
    const session = this.sessions.get(sessionId);
    if (session) {
      session.messageHistory.push({
        role: "assistant",
        content: "Hello! I'm a mock response.",
      });
    }
  }

  private async demoAnsiOutput(sessionId: string): Promise<void> {
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Running tests to check the codebase..." },
    });

    await this.delay(300);

    const toolCallId = `tool-${Date.now()}`;
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Running tests",
      kind: "execute" satisfies acp.ToolKind,
      status: "in_progress" satisfies acp.ToolCallStatus,
      rawInput: { command: "npm test" },
    });

    await this.delay(500);

    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed" satisfies acp.ToolCallStatus,
      rawOutput: {
        output: [
          "",
          "\x1b[1m PASS \x1b[0m \x1b[2msrc/test/\x1b[0mwebview.test.ts",
          "  ansiToHtml",
          "    \x1b[32m✓\x1b[0m converts red foreground color \x1b[2m(2ms)\x1b[0m",
          "    \x1b[32m✓\x1b[0m converts green foreground color",
          "    \x1b[32m✓\x1b[0m converts bold style \x1b[2m(1ms)\x1b[0m",
          "    \x1b[32m✓\x1b[0m handles nested styles",
          "    \x1b[32m✓\x1b[0m escapes HTML in plain text",
          "",
          "\x1b[1m FAIL \x1b[0m \x1b[2msrc/test/\x1b[0mclient.test.ts",
          "  ACPClient",
          "    \x1b[32m✓\x1b[0m connects successfully",
          "    \x1b[31m✗\x1b[0m \x1b[31mhandles timeout correctly\x1b[0m \x1b[2m(5002ms)\x1b[0m",
          "",
          "\x1b[41m\x1b[37m RUNS \x1b[0m src/test/agents.test.ts",
          "",
          "\x1b[1mTest Suites:\x1b[0m \x1b[31m1 failed\x1b[0m, \x1b[32m1 passed\x1b[0m, 2 total",
          "\x1b[1mTests:\x1b[0m       \x1b[31m1 failed\x1b[0m, \x1b[32m6 passed\x1b[0m, 7 total",
          "\x1b[1mSnapshots:\x1b[0m   0 total",
          "\x1b[2mTime:\x1b[0m        \x1b[36m3.456s\x1b[0m",
          "",
        ].join("\n"),
      },
      content: [],
    });

    await this.delay(200);

    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "\n\nTests completed. Found 1 failing test in `client.test.ts`.",
      },
    });
  }

  private async demoPlanDisplay(sessionId: string): Promise<void> {
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "I'll help you refactor this module. Here's my plan:",
      },
    });

    await this.delay(300);

    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "plan",
      entries: [
        {
          content: "Read existing implementation",
          status: "completed",
          priority: "medium",
        },
        {
          content: "Identify code smells and improvements",
          status: "in_progress",
          priority: "high",
        },
        {
          content: "Extract shared utilities",
          status: "pending",
          priority: "medium",
        },
        {
          content: "Update imports across codebase",
          status: "pending",
          priority: "low",
        },
      ],
    });

    await this.delay(500);

    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "\n\nCurrently analyzing the code structure...",
      },
    });
  }

  private async handleLoadSession(
    id: number,
    params?: Record<string, unknown>
  ): Promise<void> {
    const sessionId = params?.sessionId as string | undefined;
    if (!sessionId) {
      this.sendError(id, -32000, "Session not found");
      return;
    }

    // Simulate agent-side persistence: a history session can be restored even
    // when this process never created it (direct session/load).
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        id: sessionId,
        cwd: (params?.cwd as string) || process.cwd(),
        pendingPrompt: null,
        messageHistory: [],
      };
      this.sessions.set(sessionId, session);
    }

    // Replay the message history as session updates (fire and forget)
    this.replayHistory(session).catch((err) =>
      console.error("[MockServer] Error replaying history:", err)
    );

    // Optionally advertise slash commands for the loaded session, before the
    // response (spec-typical replay order) or after it.
    if (this.emitCommandsOnLoad === "pre-response") {
      this.broadcastAvailableCommands(sessionId);
    }

    const response: acp.LoadSessionResponse = {
      modes: {
        availableModes: [
          { id: "code", name: "Code" },
          { id: "architect", name: "Architect" },
        ],
        currentModeId: "code",
      },
    };

    // If useConfigOptions is true, include configOptions (new ACP format) and
    // remove models/modes, mirroring handleNewSession.
    if (this.useConfigOptions) {
      response.configOptions = this.buildConfigOptions();
      delete response.modes;
    }

    this.sendResponse(id, response);

    if (this.emitCommandsOnLoad === "post-response") {
      this.broadcastAvailableCommands(sessionId);
    }
  }

  private async replayHistory(session: MockSession): Promise<void> {
    // Replay messages in the exact order they were stored
    for (const msg of session.messageHistory) {
      if (msg.role === "user") {
        // Send user message chunk for history restoration
        this.sendSessionUpdate(session.id, {
          sessionUpdate: "user_message_chunk",
          content: {
            type: "text",
            text: msg.content,
          },
        });
        // Small delay to ensure proper ordering
        await this.delay(30);
      } else if (msg.role === "assistant") {
        this.sendSessionUpdate(session.id, {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: msg.content,
          },
        });
        // Small delay to ensure proper ordering
        await this.delay(30);
      }
    }
  }

  private handleListSessions(id: number): void {
    const sessionsList = Array.from(this.sessions.values()).map((s) => ({
      sessionId: s.id,
      title: `Session ${s.id}`,
      cwd: s.cwd,
      updatedAt: new Date().toISOString(),
    }));

    this.sendResponse(id, {
      sessions: sessionsList,
      nextCursor: null,
    });
  }

  private handleDeleteSession(
    id: number,
    params?: Record<string, unknown>
  ): void {
    const sessionId = params?.sessionId as string | undefined;

    if (!sessionId) {
      this.sendError(id, -32602, "Missing sessionId");
      return;
    }

    if (!this.sessions.has(sessionId)) {
      this.sendError(id, -32000, "Session not found");
      return;
    }

    this.sessions.delete(sessionId);
    this.sendResponse(id, {});
  }

  private handleCloseSession(
    id: number,
    params?: Record<string, unknown>
  ): void {
    const sessionId = params?.sessionId as string | undefined;

    if (!sessionId) {
      this.sendError(id, -32602, "Missing sessionId");
      return;
    }

    if (!this.sessions.has(sessionId)) {
      this.sendError(id, -32000, "Session not found");
      return;
    }

    this.sessions.delete(sessionId);
    this.sendResponse(id, {});
  }

  private handleForkSession(
    id: number,
    params?: Record<string, unknown>
  ): void {
    const sourceSessionId = params?.sessionId as string | undefined;
    const source = sourceSessionId ? this.sessions.get(sourceSessionId) : null;

    if (!source) {
      this.sendError(id, -32000, "Session not found");
      return;
    }

    const sessionId = `mock-session-${++this.sessionCounter}`;
    this.sessions.set(sessionId, {
      id: sessionId,
      cwd: source.cwd,
      pendingPrompt: null,
      messageHistory: [...source.messageHistory],
    });

    this.sendResponse(id, {
      sessionId,
      modes: {
        availableModes: [
          { id: "code", name: "Code" },
          { id: "architect", name: "Architect" },
        ],
        currentModeId: "code",
      },
    } satisfies acp.ForkSessionResponse);
  }

  private handleSetConfigOption(
    id: number,
    params?: Record<string, unknown>
  ): void {
    const configId = params?.configId as string | undefined;
    const rawValue = params?.value as unknown;

    if (!configId || rawValue === undefined) {
      this.sendError(id, -32602, "Missing configId or value");
      return;
    }

    const isBooleanRequest =
      (params?.type as string | undefined) === "boolean" ||
      typeof rawValue === "boolean";
    const boolValue = rawValue === true || rawValue === "true";
    const strValue = String(rawValue);

    if (this.setConfigOptionResponseMode === "omit-config-options") {
      this.sendResponse(id, {});
      return;
    }

    // Return configOptions with the updated value
    const configOptions: acp.SessionConfigOption[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue:
          configId === "model" && !isBooleanRequest
            ? strValue
            : "anthropic/claude-3-sonnet",
        options: [
          {
            value: "anthropic/claude-3-sonnet",
            name: "Anthropic/Claude 3 Sonnet",
          },
          {
            value: "anthropic/claude-3-opus",
            name: "Anthropic/Claude 3 Opus",
          },
        ],
      },
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue:
          configId === "mode" && !isBooleanRequest ? strValue : "code",
        options: [
          { value: "code", name: "Code" },
          { value: "architect", name: "Architect" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        type: "select",
        currentValue:
          configId === "thought_level" && !isBooleanRequest
            ? strValue
            : "medium",
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "verbose",
        name: "Verbose",
        type: "boolean",
        currentValue:
          configId === "verbose" && isBooleanRequest ? boolValue : false,
      },
    ];

    const response: acp.SetSessionConfigOptionResponse = {
      configOptions:
        this.setConfigOptionResponseMode === "omit-model"
          ? configOptions.filter((opt) => opt.id !== "model")
          : configOptions,
    };

    this.sendResponse(id, response);
  }

  private handleCancel(id: number, params?: Record<string, unknown>): void {
    const sessionId = params?.sessionId as string | undefined;
    if (sessionId) {
      this.sessions.get(sessionId)?.pendingPrompt?.abort();
    }
    this.sendResponse(id, {});
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private sendResponse(id: number, result: unknown): void {
    const response = { jsonrpc: "2.0", id, result };
    this.stdout.push(JSON.stringify(response) + "\n");
  }

  private sendError(id: number, code: number, message: string): void {
    const response = { jsonrpc: "2.0", id, error: { code, message } };
    this.stdout.push(JSON.stringify(response) + "\n");
  }

  private sendSessionUpdate(
    sessionId: string,
    update: Record<string, unknown>
  ): void {
    const notification = {
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    };
    this.stdout.push(JSON.stringify(notification) + "\n");
  }

  kill(): void {
    this.stdout.push(null);
    this.stderr.push(null);
  }
}

export interface MockChildProcess extends EventEmitter {
  mockServer: MockACPServer;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  pid: number;
  killed: boolean;
  kill: () => boolean;
}

export function createMockProcess(
  options: MockACPServerOptions = {}
): MockChildProcess {
  const server = new MockACPServer(options);
  const mockProcess = new EventEmitter() as MockChildProcess;

  Object.defineProperty(mockProcess, "mockServer", {
    value: server,
    writable: false,
  });

  Object.defineProperty(mockProcess, "stdin", {
    value: server.stdin,
    writable: false,
  });
  Object.defineProperty(mockProcess, "stdout", {
    value: server.stdout,
    writable: false,
  });
  Object.defineProperty(mockProcess, "stderr", {
    value: server.stderr,
    writable: false,
  });
  Object.defineProperty(mockProcess, "pid", { value: 99999, writable: false });

  let killed = false;
  Object.defineProperty(mockProcess, "killed", { get: () => killed });

  mockProcess.kill = () => {
    server.kill();
    killed = true;
    mockProcess.emit("exit", 0);
    return true;
  };

  return mockProcess;
}
