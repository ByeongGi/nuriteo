import type { Host } from "./host.ts";
import type { Kernel } from "./kernel.ts";
import type { Loop } from "./loop.ts";

export type SymbolTable = Readonly<Record<string, symbol>>;

/** A compiled builtin: Node calls each with a parameter list chosen by the module id. */
export type BuiltinFunction = (...args: unknown[]) => unknown;

/** Node's `require` for builtins, available once `internal/bootstrap/realm` hands it over. */
export type RequireBuiltin = (id: string) => unknown;

export type ProcessConfig = {
  readonly argv: readonly string[];
  readonly execArgv: readonly string[];
  readonly execPath: string;
  readonly env: Readonly<Record<string, string>>;
};

/** What every binding factory can reach. Fields set during bootstrap start as `undefined`. */
export type Runtime = {
  readonly host: Host;
  readonly kernel: Kernel;
  readonly loop: Loop;
  readonly config: ProcessConfig;
  readonly privateSymbols: SymbolTable;
  readonly perIsolateSymbols: SymbolTable;
  readonly builtinIds: readonly string[];
  readonly compileBuiltin: (id: string) => BuiltinFunction;
  /** What the per-context scripts exported (`primordials`, `DOMException`, ...). */
  readonly perContextExports: Record<string, unknown>;
  /** The process object Node's bootstrap decorates. */
  readonly process: Record<PropertyKey, unknown>;
  /** `process[exit_info_private_symbol]`: kExiting, kExitCode, kHasExitCode. */
  readonly exitInfo: Int32Array;
  requireBuiltin: RequireBuiltin | undefined;
  /** The realm's caching `internalBinding`, handed over with `requireBuiltin`. */
  internalBinding: ((name: string) => unknown) | undefined;
  /** Set by `errors.setPrepareStackTraceCallback` and friends. */
  emitWarningSync: ((message: string, type?: string) => void) | undefined;
  promiseRejectCallback: ((type: number, promise: Promise<unknown>, reason: unknown) => unknown) | undefined;
  /** Ends the process: stops the loop and hands `code` to the host. */
  readonly exit: (code: number) => never;
};

export function requireBuiltin(runtime: Runtime, id: string): unknown {
  if (runtime.requireBuiltin === undefined) throw new Error(`require('${id}') before internal/bootstrap/realm ran`);
  return runtime.requireBuiltin(id);
}
