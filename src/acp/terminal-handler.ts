import * as vscode from "vscode";
import { spawn } from "child_process";
import { killProcessTree } from "../utils/process-utils";
import {
  RequestError,
  type CreateTerminalRequest,
  type CreateTerminalResponse,
  type TerminalOutputRequest,
  type TerminalOutputResponse,
  type WaitForTerminalExitRequest,
  type WaitForTerminalExitResponse,
  type KillTerminalRequest,
  type KillTerminalResponse,
  type ReleaseTerminalRequest,
  type ReleaseTerminalResponse,
} from "@agentclientprotocol/sdk/unstable";

const FORCE_KILL_DELAY_MS = 1000;

interface ManagedTerminal {
  id: string;
  proc: ReturnType<typeof spawn> | null;
  output: string;
  outputByteLimit: number | null;
  truncated: boolean;
  // Keep completion separate from exitCode because signal termination reports a null code.
  hasExited: boolean;
  exitCode: number | null;
  signal: string | null;
  forceKillTimer: NodeJS.Timeout | null;
  exitPromise: Promise<void>;
  exitResolve: () => void;
  /**
   * Set once a kill was requested. Lets `exit` alone complete the terminal:
   * after a kill the surviving descendants of a Windows shell keep the
   * inherited stdio handles open, so `close` can lag by the command's natural
   * lifetime.
   */
  killRequested: boolean;
}

export class TerminalHandler {
  private terminals: Map<string, ManagedTerminal> = new Map();
  private terminalCounter = 0;

  /**
   * Spawn a managed terminal for the agent (cwd defaults to the first workspace
   * folder or HOME). Returns a terminalId used by all other handlers.
   */
  async handleCreateTerminal(
    params: CreateTerminalRequest
  ): Promise<CreateTerminalResponse> {
    const terminalId = `term-${++this.terminalCounter}-${Date.now()}`;

    let exitResolve: () => void = () => {};
    const exitPromise = new Promise<void>((resolve) => {
      exitResolve = resolve;
    });

    const managedTerminal: ManagedTerminal = {
      id: terminalId,
      proc: null,
      output: "",
      outputByteLimit: params.outputByteLimit ?? null,
      truncated: false,
      hasExited: false,
      exitCode: null,
      signal: null,
      forceKillTimer: null,
      exitPromise,
      exitResolve,
      killRequested: false,
    };

    const workspaceCwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const cwd =
      params.cwd && params.cwd.trim() !== ""
        ? params.cwd
        : workspaceCwd ||
          process.env.HOME ||
          process.env.USERPROFILE ||
          process.cwd();

    const proc = spawn(params.command, params.args || [], {
      cwd,
      env: {
        ...process.env,
        ...(params.env?.reduce(
          (acc, e) => ({ ...acc, [e.name]: e.value }),
          {}
        ) || {}),
      },
      shell: true,
      // On POSIX this creates a process group, so shell-wrapped commands and
      // their children can be terminated together via a negative PID.
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    managedTerminal.proc = proc;

    proc.stdout?.on("data", (data: Buffer) => {
      this.appendTerminalOutput(managedTerminal, data.toString());
    });

    proc.stderr?.on("data", (data: Buffer) => {
      this.appendTerminalOutput(managedTerminal, data.toString());
    });

    proc.on("exit", (code: number | null, signal: string | null) => {
      // After a kill, completion must not wait for orphaned descendants. On
      // Windows the shell wrapper can die while a grandchild that inherited its
      // stdio keeps running (`taskkill /t` is best effort), so `close` may not
      // fire until that command finishes on its own — hanging
      // `terminal/wait_for_exit` long past the kill.
      if (managedTerminal.killRequested) {
        this.markExited(managedTerminal, code, signal);
      }
    });

    proc.on("close", (code: number | null, signal: string | null) => {
      this.markExited(managedTerminal, code, signal);
    });

    proc.on("error", (err: Error) => {
      this.appendTerminalOutput(managedTerminal, `Error: ${err.message}\n`);
      this.markExited(managedTerminal, 1, null);
    });

    this.terminals.set(terminalId, managedTerminal);

    return { terminalId };
  }

  /**
   * Return the captured output (capped at outputByteLimit) and exit status for
   * a terminal. Throws if the terminalId is unknown.
   */
  async handleTerminalOutput(
    params: TerminalOutputRequest
  ): Promise<TerminalOutputResponse> {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) {
      throw new Error(`Terminal not found: ${params.terminalId}`);
    }

    const exitStatus = terminal.hasExited
      ? {
          exitCode: terminal.exitCode,
          ...(terminal.signal !== null && { signal: terminal.signal }),
        }
      : null;

    return {
      output: terminal.output,
      truncated: terminal.truncated,
      exitStatus,
    };
  }

  /**
   * Resolve once the terminal's process has exited, returning its exit code
   * and signal. Honors the ACP request's cancellation signal: when the agent
   * cancels the wait (via `$/cancel_request`), rejects with RequestCancelled
   * instead of waiting for the process to finish.
   */
  async handleWaitForTerminalExit(
    params: WaitForTerminalExitRequest,
    options: { signal?: AbortSignal } = {}
  ): Promise<WaitForTerminalExitResponse> {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) {
      throw new Error(`Terminal not found: ${params.terminalId}`);
    }

    await this.waitForExitOrCancelled(terminal, options.signal);

    return {
      exitCode: terminal.exitCode,
      ...(terminal.signal !== null && { signal: terminal.signal }),
    };
  }

  /** Await `terminal`'s exit, rejecting early if `signal` aborts first. */
  private async waitForExitOrCancelled(
    terminal: ManagedTerminal,
    signal: AbortSignal | undefined
  ): Promise<void> {
    if (!signal) {
      await terminal.exitPromise;
      return;
    }

    let onAbort: (() => void) | null = null;
    const cancelled = new Promise<never>((_, reject) => {
      // Preserve the peer's reason when it already is a RequestCancelled error.
      const cancelledError = (): RequestError => {
        const reason = signal.reason;
        return reason instanceof RequestError && reason.code === -32800
          ? reason
          : RequestError.requestCancelled();
      };
      if (signal.aborted) {
        reject(cancelledError());
        return;
      }
      onAbort = () => reject(cancelledError());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    // Avoid an unhandled rejection when the exit promise wins the race.
    cancelled.catch(() => {});

    try {
      await Promise.race([terminal.exitPromise, cancelled]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** Send SIGTERM (then SIGKILL after a delay) to a terminal's process tree. */
  async handleKillTerminalCommand(
    params: KillTerminalRequest
  ): Promise<KillTerminalResponse> {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) {
      throw new Error(`Terminal not found: ${params.terminalId}`);
    }

    this.killTerminalProcess(terminal);
    return {};
  }

  /** Record a terminal's exit exactly once and wake any waiter. */
  private markExited(
    terminal: ManagedTerminal,
    code: number | null,
    signal: string | null
  ): void {
    if (terminal.hasExited) {
      return;
    }
    terminal.hasExited = true;
    terminal.exitCode = code;
    terminal.signal = signal;
    this.clearForceKillTimer(terminal);
    terminal.exitResolve();
  }

  /**
   * Kill the terminal process and remove it from tracking. Safe to call with an
   * unknown terminalId (returns an empty response).
   */
  async handleReleaseTerminal(
    params: ReleaseTerminalRequest
  ): Promise<ReleaseTerminalResponse> {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) {
      return {};
    }

    this.killTerminalProcess(terminal);
    this.terminals.delete(params.terminalId);
    return {};
  }

  /** Kill every managed terminal and clear tracking. */
  dispose(): void {
    for (const terminal of this.terminals.values()) {
      this.killTerminalProcess(terminal);
    }
    this.terminals.clear();
  }

  /** Append output to a terminal, truncating from the front once the byte limit is exceeded. */
  private appendTerminalOutput(terminal: ManagedTerminal, text: string): void {
    terminal.output += text;
    if (terminal.outputByteLimit !== null) {
      const byteLength = Buffer.byteLength(terminal.output, "utf8");
      if (byteLength > terminal.outputByteLimit) {
        const encoded = Buffer.from(terminal.output, "utf8");
        const sliced = encoded.slice(-terminal.outputByteLimit);
        terminal.output = sliced.toString("utf8");
        terminal.truncated = true;
      }
    }
  }

  /**
   * Request a clean SIGTERM for the terminal's process tree, scheduling a
   * SIGKILL escalation if the process hasn't exited within FORCE_KILL_DELAY_MS.
   */
  private killTerminalProcess(terminal: ManagedTerminal): void {
    if (terminal.hasExited || !terminal.proc?.pid) {
      return;
    }

    terminal.killRequested = true;

    // The shell may already be gone while `close` is still pending on stdio
    // inherited by a surviving descendant; the `exit` listener has already run
    // (before the flag was set), so complete the terminal here.
    if (terminal.proc.exitCode !== null || terminal.proc.signalCode !== null) {
      this.markExited(
        terminal,
        terminal.proc.exitCode,
        terminal.proc.signalCode
      );
      return;
    }

    // Ask the process tree to exit cleanly first, then escalate if close never fires.
    this.sendSignalToTerminalProcess(terminal.proc, "SIGTERM");

    if (terminal.forceKillTimer === null) {
      terminal.forceKillTimer = setTimeout(() => {
        terminal.forceKillTimer = null;
        if (!terminal.hasExited && terminal.proc?.pid) {
          this.sendSignalToTerminalProcess(terminal.proc, "SIGKILL");
        }
      }, FORCE_KILL_DELAY_MS);
      terminal.forceKillTimer.unref?.();
    }
  }

  /** Forward a signal to the terminal's whole process tree. */
  private sendSignalToTerminalProcess(
    proc: ReturnType<typeof spawn>,
    signal: NodeJS.Signals
  ): void {
    killProcessTree(proc, signal);
  }

  /** Cancel a pending SIGKILL escalation timer for a terminal. */
  private clearForceKillTimer(terminal: ManagedTerminal): void {
    if (terminal.forceKillTimer !== null) {
      clearTimeout(terminal.forceKillTimer);
      terminal.forceKillTimer = null;
    }
  }
}
