import type { ProjectWorkspaceStore } from "../../browser-host/src/storage/index.ts";
import {
  createHostProcessShellCommand,
  type HostProcessStatus,
  type HostProcessTable
} from "../../browser-host/src/process/index.ts";
import type { CompletionResult, TerminalRunOptions, TerminalRunResult } from "../../node-runtime/src/shell/index.ts";
import { createPreviewShellSession, type PreviewShellSession } from "./shell.ts";
import type { PreviewPackageInstallRequest } from "./shell.ts";

type ShellOutputChunk = { stream: "stdout" | "stderr"; data: string };

interface ShellCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface PreviewShellLifecycleOptions {
  getCwd(): string;
  getProject(): ProjectWorkspaceStore | null;
  install(request?: PreviewPackageInstallRequest): Promise<ShellCommandResult>;
  log(line: unknown): void;
  onProcessFinish(command: string, exitCode: number): void;
  onProcessStart(terminalId: string, command: string): void;
  restartDev(): Promise<ShellCommandResult>;
  runNode(cwd: string, args: string[], stdin?: string): Promise<ShellCommandResult>;
  runScript(name: string, args?: string[]): Promise<ShellCommandResult>;
  terminalProcessTable?: HostProcessTable | null;
  getEnv?(): Readonly<Record<string, string>>;
}

type PreviewShellProcess = {
  pid: number;
  generation?: number;
  terminalId: string;
  command: string;
  argv?: string[];
  cwd: string;
  status: "running" | HostProcessStatus;
  terminalMode?: { canonical: boolean; echo: boolean; signals: boolean };
  terminalSize?: { cols: number; rows: number };
};

export interface PreviewShellLifecycle {
  cancelShellCommand(terminalId?: string): boolean;
  closeShell(terminalId: string): boolean;
  completeShell(before: string, terminalId?: string): CompletionResult;
  dispose(): void;
  listShellProcesses(): PreviewShellProcess[];
  resizeShell(cols: number, rows: number, terminalId?: string): void;
  runShellCommand(
    command: string,
    terminalId?: string,
    onOutput?: (chunk: ShellOutputChunk) => void,
    options?: TerminalRunOptions
  ): Promise<TerminalRunResult>;
  shellInputContinues(command: string, terminalId?: string): boolean;
  signalShell(signal?: "SIGINT" | "SIGTERM" | "SIGKILL", terminalId?: string): boolean;
  writeShellInput(data: string, terminalId?: string): boolean;
}

export function createPreviewShellLifecycle(options: PreviewShellLifecycleOptions): PreviewShellLifecycle {
  const outputListeners = new Map<string, (chunk: ShellOutputChunk) => void>();
  const shells = new Map<string, PreviewShellSession>();
  const terminalProcessTable = options.terminalProcessTable || null;

  const createShell = (terminalId: string): PreviewShellSession =>
    createPreviewShellSession({
      getCwd: options.getCwd,
      getProject: options.getProject,
      ...(options.getEnv ? { getEnv: options.getEnv } : {}),
      onChunk(chunk) {
        options.log(`[${chunk.stream}] ${chunk.data.replace(/\n$/, "")}`);
        outputListeners.get(terminalId)?.(chunk);
      },
      ...(terminalProcessTable
        ? {
            processCommands: createTerminalProcessCommands(terminalProcessTable, terminalId)
          }
        : {}),
      install: options.install,
      runNode: options.runNode,
      runScript: options.runScript,
      restartDev: options.restartDev
    });

  function shellFor(terminalId = "default"): PreviewShellSession {
    const existing = shells.get(terminalId);
    if (existing) return existing;
    const shell = createShell(terminalId);
    shells.set(terminalId, shell);
    return shell;
  }

  async function runShellCommand(
    command: string,
    terminalId = "default",
    onOutput?: (chunk: ShellOutputChunk) => void,
    runOptions?: TerminalRunOptions
  ): Promise<TerminalRunResult> {
    const trimmed = command.trim();
    if (!trimmed) {
      return {
        stdout: "",
        stderr: "",
        exitCode: 0,
        files: {},
        entry: {
          id: 0,
          command: "",
          cwd: options.getCwd(),
          exitCode: 0,
          finishedAt: Date.now(),
          startedAt: Date.now(),
          status: "completed",
          stderr: "",
          stdout: "",
          outputTruncatedBytes: 0
        }
      };
    }

    options.log(`$ ${trimmed}`);
    try {
      // The listener stays after the run: `cmd &` jobs keep writing to this terminal.
      if (onOutput) outputListeners.set(terminalId, onOutput);
      const pending = shellFor(terminalId).run(trimmed, runOptions);
      options.onProcessStart(terminalId, trimmed);
      const result = await pending;
      options.onProcessFinish(trimmed, result.exitCode);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log(`shell error: ${message}`);
      throw error;
    }
  }

  return {
    cancelShellCommand(terminalId = "default") {
      return shellFor(terminalId).cancel();
    },
    closeShell(terminalId) {
      const shell = shells.get(terminalId);
      if (!shell) return false;
      shell.session.kill();
      outputListeners.delete(terminalId);
      return shells.delete(terminalId);
    },
    completeShell(before, terminalId = "default") {
      return shellFor(terminalId).complete(before);
    },
    dispose() {
      for (const terminalId of [...shells.keys()]) {
        const shell = shells.get(terminalId);
        shell?.session.kill();
        outputListeners.delete(terminalId);
        shells.delete(terminalId);
      }
      terminalProcessTable?.teardown();
    },
    listShellProcesses() {
      const processes: PreviewShellProcess[] = [];
      const workerTerminals = new Set<string>();
      for (const process of terminalProcessTable?.list({ activeOnly: true }) || []) {
        const terminalId = process.projectId || "default";
        workerTerminals.add(terminalId);
        processes.push({
          pid: process.pid,
          generation: process.generation,
          terminalId,
          command: process.argv.join(" "),
          argv: [...process.argv],
          cwd: process.cwd,
          status: process.status,
          terminalMode: { ...process.terminalMode },
          terminalSize: { ...process.terminalSize }
        });
      }
      for (const [terminalId, shell] of shells) {
        const current = shell.session.snapshot();
        if (current.activeEntry && !workerTerminals.has(terminalId)) {
          processes.push({
            pid: current.activeEntry.id,
            terminalId,
            command: current.activeEntry.command,
            cwd: current.cwd,
            status: "running"
          });
        }
      }
      return processes;
    },
    resizeShell(cols, rows, terminalId = "default") {
      shellFor(terminalId).session.resize(cols, rows);
    },
    runShellCommand,
    shellInputContinues(command, terminalId = "default") {
      return shellFor(terminalId).continues(command);
    },
    signalShell(signal = "SIGTERM", terminalId = "default") {
      return shellFor(terminalId).session.signal(signal);
    },
    writeShellInput(data, terminalId = "default") {
      return shellFor(terminalId).session.write(data);
    }
  };
}

function createTerminalProcessCommands(table: HostProcessTable, terminalId: string) {
  const command = createHostProcessShellCommand({
    table,
    projectId: terminalId,
    releaseOnExit: true,
    url: "worker://nuriteo/process-worker"
  });
  const ptyCommand = createHostProcessShellCommand({
    table,
    projectId: terminalId,
    releaseOnExit: true,
    terminalMode: { canonical: true, echo: true, signals: true },
    url: "worker://nuriteo/process-worker"
  });
  return {
    "worker-cat": (context: Parameters<typeof command>[0]) =>
      command({ ...context, argv: ["cat", ...context.argv.slice(1)] }),
    "worker-env": (context: Parameters<typeof command>[0]) =>
      command({ ...context, argv: ["env", ...context.argv.slice(1)] }),
    "worker-pty": (context: Parameters<typeof ptyCommand>[0]) =>
      ptyCommand({ ...context, argv: ["cat", ...context.argv.slice(1)] }),
    "worker-pwd": (context: Parameters<typeof command>[0]) =>
      command({ ...context, argv: ["pwd", ...context.argv.slice(1)] }),
    "worker-tty": (context: Parameters<typeof command>[0]) =>
      command({ ...context, argv: ["terminal-size", ...context.argv.slice(1)] })
  };
}
