import * as path from "path";
import * as vscode from "vscode";
import notifier from "node-notifier";
import {
  DesktopNotificationInputSchema,
  type DesktopNotificationInput,
  type DesktopNotificationResult,
  type DesktopNotificationSpec,
} from "./spec";

export interface DesktopNotificationOptions {
  title: string;
  message: string;
  icon: string;
  sound: boolean;
  wait: boolean;
  timeout: number;
}

interface DesktopNotificationDependencies {
  send?: (
    options: DesktopNotificationOptions,
    callback: (error: Error | null) => void
  ) => void;
  getSettings?: () => { enabled: boolean; onlyWhenUnfocused: boolean };
  isFocused?: () => boolean;
}

export class DesktopNotificationHandler implements DesktopNotificationSpec {
  private nativeSender?: DesktopNotificationDependencies["send"];

  constructor(
    private readonly extensionPath: string,
    private readonly dependencies: DesktopNotificationDependencies = {}
  ) {}

  async execute(
    input: DesktopNotificationInput
  ): Promise<DesktopNotificationResult> {
    try {
      const parsed = DesktopNotificationInputSchema.safeParse(input);
      if (!parsed.success) {
        return {
          success: false,
          error: {
            code: "INVALID_INPUT",
            message: "A notification needs a non-empty title and message.",
          },
        };
      }

      if (!parsed.data.force) {
        const settings = this.dependencies.getSettings
          ? this.dependencies.getSettings()
          : this.getSettings();
        if (
          !settings.enabled ||
          (settings.onlyWhenUnfocused &&
            (this.dependencies.isFocused?.() ?? vscode.window.state.focused))
        ) {
          return { success: true, data: "skipped" };
        }
      }

      await new Promise<void>((resolve, reject) => {
        this.getSender()(
          {
            title: parsed.data.title,
            message: parsed.data.message,
            icon: path.join(this.extensionPath, "assets", "icon.png"),
            sound: false,
            wait: false,
            timeout: 5,
          },
          (error) => (error ? reject(error) : resolve())
        );
      });
      return { success: true, data: "sent" };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "NOTIFICATION_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private getSettings() {
    const config = vscode.workspace.getConfiguration("vscode-acp-chat");
    return {
      enabled: config.get<boolean>("desktopNotifications.enabled", false),
      onlyWhenUnfocused: config.get<boolean>(
        "desktopNotifications.onlyWhenUnfocused",
        true
      ),
    };
  }

  private getSender(): NonNullable<DesktopNotificationDependencies["send"]> {
    if (this.dependencies.send) return this.dependencies.send;
    if (!this.nativeSender) {
      // esbuild bundles the JavaScript; helper executables are copied separately.
      const vendorPath = path.join(this.extensionPath, "dist", "notifier");
      const backend =
        process.platform === "darwin"
          ? new notifier.NotificationCenter({
              withFallback: false,
              customPath: path.join(
                vendorPath,
                "mac.noindex",
                "terminal-notifier.app",
                "Contents",
                "MacOS",
                "terminal-notifier"
              ),
            })
          : process.platform === "win32"
            ? new notifier.WindowsToaster({
                withFallback: false,
                customPath: path.join(
                  vendorPath,
                  "snoreToast",
                  `snoretoast-${process.arch === "x64" ? "x64" : "x86"}.exe`
                ),
              })
            : new notifier.NotifySend();
      this.nativeSender = (options, callback) =>
        backend.notify(options, callback);
    }
    return this.nativeSender;
  }
}
