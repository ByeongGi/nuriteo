import type { RuntimeEnv } from "../types.ts";

export interface ShellCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  argv?: string[];
  outputTruncatedBytes?: number;
}

export interface ShellCommandContext {
  argv: string[];
  cwd: string;
  env: RuntimeEnv;
  stdin: string;
  files: Map<string, string>;
  output?: ShellOutputSink;
  signal?: AbortSignal;
  terminal?: ShellTerminalControl;
}

export type ShellCommand = (context: ShellCommandContext) => ShellCommandResult | Promise<ShellCommandResult>;
export type ShellCommandMap = Record<string, ShellCommand>;

export interface ShellCommandRegistry {
  resolve(name: string, env?: RuntimeEnv, cwd?: string): ShellCommand;
}

export type ShellOp = "&&" | "||" | "|" | ";" | null;

export interface ShellStep {
  op: ShellOp;
  argv: string[];
}

export interface ShellRuntimeOptions {
  cwd?: string;
  filesystemRoot?: string;
  env?: RuntimeEnv;
  files?: Record<string, string>;
  commands?: ShellCommandMap;
  onFileWrite?: (path: string, data: string) => void;
  /** Reads a file's current text for `<`, `>>` and completion; falls back to `files`. Undefined when missing. */
  readFile?: (path: string) => string | undefined;
  maxOutputBytes?: number;
  maxInputChunkBytes?: number;
}

export interface ShellRunOptions {
  onOutput?: ShellOutputSink;
  signal?: AbortSignal;
  terminal?: ShellTerminalControl;
  /** Where `cmd &` jobs started by this run write, after the run has returned too. */
  onBackgroundOutput?: ShellOutputSink;
  /** The terminal's command history, oldest first, for the `history` builtin. */
  history?: readonly string[];
}

export type ShellJobState = "running" | "done";

export interface ShellJobSnapshot {
  id: number;
  pid: number;
  command: string;
  state: ShellJobState;
  exitCode: number | null;
}

export interface ShellTerminalSize {
  cols: number;
  rows: number;
}

export interface ShellTerminalControl {
  size: ShellTerminalSize;
  onInput(listener: (data: string) => void): () => void;
  onResize(listener: (size: ShellTerminalSize) => void): () => void;
}

export type ShellOutputStream = "stdout" | "stderr";

export interface ShellOutputChunk {
  stream: ShellOutputStream;
  data: string;
}

export type ShellOutputSink = (chunk: ShellOutputChunk) => void;

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  files: Record<string, string>;
  outputTruncatedBytes?: number;
}
