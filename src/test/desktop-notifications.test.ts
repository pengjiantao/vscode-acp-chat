import * as assert from "assert";
import * as path from "path";
import * as vscode from "vscode";
import type {
  PromptResponse,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk/unstable";
import { ACPClient } from "../acp/client";
import { ChatViewProvider } from "../views/chat";
import {
  DesktopNotificationHandler,
  type DesktopNotificationOptions,
} from "../notifications/handler";
import {
  DesktopNotificationInputSchema,
  type DesktopNotificationInput,
  type DesktopNotificationResult,
} from "../notifications/spec";

suite("Desktop notifications", () => {
  const input = { title: "VSCode ACP Chat", message: "Response finished" };
  let sent: DesktopNotificationOptions[];
  let settings: { enabled: boolean; onlyWhenUnfocused: boolean };
  let focused: boolean;
  let handler: DesktopNotificationHandler;

  setup(() => {
    sent = [];
    settings = { enabled: true, onlyWhenUnfocused: true };
    focused = false;
    handler = new DesktopNotificationHandler("/extension", {
      getSettings: () => settings,
      isFocused: () => focused,
      send: (options, callback) => {
        sent.push(options);
        callback(null);
      },
    });
  });

  test("sends a native notification with the extension icon", async () => {
    assert.deepStrictEqual(await handler.execute(input), {
      success: true,
      data: "sent",
    });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].message, input.message);
    assert.strictEqual(
      sent[0].icon,
      path.join("/extension", "assets", "icon.png")
    );
  });

  test("does not send when notifications are disabled", async () => {
    settings.enabled = false;
    assert.deepStrictEqual(await handler.execute(input), {
      success: true,
      data: "skipped",
    });
    assert.strictEqual(sent.length, 0);
  });

  test("honors focus changes and settings changes without restarting", async () => {
    focused = true;
    await handler.execute(input);
    assert.strictEqual(sent.length, 0);
    focused = false;
    await handler.execute(input);
    assert.strictEqual(sent.length, 1);
    focused = true;
    settings.onlyWhenUnfocused = false;
    await handler.execute(input);
    assert.strictEqual(sent.length, 2);
  });

  test("test notifications bypass enablement and focus restrictions", async () => {
    settings.enabled = false;
    focused = true;
    await handler.execute({ ...input, force: true });
    assert.strictEqual(sent.length, 1);
  });

  test("returns native delivery errors instead of rejecting", async () => {
    const failingHandler = new DesktopNotificationHandler("/extension", {
      send: (_options, callback) =>
        callback(new Error("notify-send not found")),
    });
    const result = await failingHandler.execute({ ...input, force: true });
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.code, "NOTIFICATION_FAILED");
      assert.ok(result.error.message.includes("notify-send not found"));
    }
  });

  test("contains synchronous backend errors", async () => {
    const failingHandler = new DesktopNotificationHandler("/extension", {
      send: () => {
        throw new Error("Cannot launch notification helper");
      },
    });
    const result = await failingHandler.execute({ ...input, force: true });
    assert.strictEqual(result.success, false);
  });

  test("rejects empty notification text before launching a process", async () => {
    assert.strictEqual(
      DesktopNotificationInputSchema.safeParse({ ...input, title: "  " })
        .success,
      false
    );
    const result = await handler.execute({ ...input, message: "\0" });
    assert.strictEqual(result.success, false);
    assert.strictEqual(sent.length, 0);
  });

  test("bounds notification text and removes control characters", () => {
    const parsed = DesktopNotificationInputSchema.parse({
      title: "  Hello\0world  ",
      message: "x".repeat(1000),
    });
    assert.strictEqual(parsed.title, "Hello world");
    assert.strictEqual(parsed.message.length, 500);
    assert.strictEqual(parsed.force, false);
  });
});

suite("Chat desktop notification events", () => {
  let client: ACPClient;
  let provider: ChatViewProvider;
  let notifications: DesktopNotificationInput[];
  let notificationResult: Promise<DesktopNotificationResult>;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration("vscode-acp-chat");
  let originalAutoApprove: string[] | undefined;

  setup(async () => {
    originalAutoApprove = config().inspect<string[]>(
      "autoApprovePermissionKinds"
    )?.globalValue;
    await config().update(
      "autoApprovePermissionKinds",
      [],
      vscode.ConfigurationTarget.Global
    );
    const state = new Map<string, unknown>([
      ["vscode-acp-chat.selectedAgent", "opencode"],
    ]);
    const memento: vscode.Memento = {
      get: <T>(key: string, defaultValue?: T) =>
        (state.get(key) ?? defaultValue) as T,
      update: async (key, value) => {
        state.set(key, value);
      },
      keys: () => [...state.keys()],
    };
    client = new ACPClient();
    client.isConnected = () => true;
    client.cancel = async () => {};
    let nextSession = 0;
    client.newSession = async () => ({
      sessionId: `notification-session-${++nextSession}`,
    });
    client.sendMessage = async () => ({ stopReason: "end_turn" });
    notifications = [];
    notificationResult = Promise.resolve({ success: true, data: "sent" });
    provider = ChatViewProvider.createForTest(
      vscode.Uri.file("/extension"),
      client,
      memento,
      {
        execute: (input) => {
          notifications.push(input);
          return notificationResult;
        },
      }
    );
    sessionId = (await provider.createNewSession("opencode")).sessionId;
  });

  teardown(async () => {
    client.dispose();
    (
      provider as unknown as { documentSyncManager: vscode.Disposable }
    ).documentSyncManager.dispose();
    await config().update(
      "autoApprovePermissionKinds",
      originalAutoApprove,
      vscode.ConfigurationTarget.Global
    );
  });

  test("a completed response identifies its conversation", async () => {
    await provider.handleUserMessage(
      "opencode",
      sessionId,
      "Update the README"
    );
    assert.strictEqual(notifications.length, 1);
    assert.ok(notifications[0].title.includes("Response finished"));
    assert.ok(notifications[0].message.includes("Update the README"));
  });

  test("cancelled responses do not produce completion notifications", async () => {
    client.sendMessage = async () => ({ stopReason: "cancelled" });
    await provider.handleUserMessage("opencode", sessionId, "Hello");
    assert.strictEqual(notifications.length, 0);
  });

  test("closing a running conversation suppresses a late completion", async () => {
    await provider.createNewSession("opencode");
    let finish!: (response: PromptResponse) => void;
    let started!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    client.sendMessage = () =>
      new Promise((resolve) => {
        finish = resolve;
        started();
      });
    const prompt = provider.handleUserMessage("opencode", sessionId, "Hello");
    await promptStarted;
    await provider.closeSession("opencode", sessionId);
    finish({ stopReason: "end_turn" });
    await prompt;
    assert.strictEqual(notifications.length, 0);
  });

  test("failed prompts produce an error notification", async () => {
    client.sendMessage = async () => {
      throw new Error("Agent disconnected");
    };
    await provider.handleUserMessage("opencode", sessionId, "Hello");
    assert.strictEqual(notifications.length, 1);
    assert.ok(notifications[0].title.includes("Response failed"));
  });

  test("notification failures and pending callbacks do not block prompts", async () => {
    notificationResult = Promise.resolve({
      success: false,
      error: { code: "NOTIFICATION_FAILED", message: "Desktop unavailable" },
    });
    await provider.handleUserMessage("opencode", sessionId, "First prompt");
    notificationResult = new Promise(() => {});
    await provider.handleUserMessage("opencode", sessionId, "Second prompt");
    assert.strictEqual(notifications.length, 2);
  });

  test("manual approvals notify, while automatic approvals do not", async () => {
    const request = {
      sessionId,
      toolCall: {
        toolCallId: "tool-1",
        kind: "edit" as const,
        title: "Edit file",
      },
      options: [
        { optionId: "allow", kind: "allow_once" as const, name: "Allow" },
      ],
    };
    const pending = provider.handlePermissionRequest("opencode", request);
    assert.strictEqual(notifications.length, 1);
    assert.ok(notifications[0].title.includes("Approval required"));
    const queue = (
      provider as unknown as {
        permissionQueue: {
          resolver: (response: RequestPermissionResponse) => void;
        }[];
      }
    ).permissionQueue;
    queue[0].resolver({ outcome: { outcome: "selected", optionId: "allow" } });
    await pending;
    await config().update(
      "autoApprovePermissionKinds",
      ["edit"],
      vscode.ConfigurationTarget.Global
    );
    await provider.handlePermissionRequest("opencode", request);
    assert.strictEqual(notifications.length, 1);
  });

  test("elicitation requests notify when user input is needed", () => {
    void provider.handleElicitationRequest("opencode", {
      mode: "form",
      sessionId,
      message: "Select a deployment target",
      requestedSchema: { type: "object", properties: {} },
    });
    assert.strictEqual(notifications.length, 1);
    assert.ok(notifications[0].title.includes("Input required"));
  });

  test("attention requests identify the requesting agent across conversations", () => {
    void provider.handleElicitationRequest("another-agent", {
      mode: "form",
      sessionId,
      message: "Select a deployment target",
      requestedSchema: { type: "object", properties: {} },
    });
    assert.strictEqual(notifications[0].message, "another-agent");
  });
});
