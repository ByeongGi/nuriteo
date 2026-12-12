import type { NodeEsm } from "./esm.ts";
import type { CliOptionValue } from "./generated/node-data.ts";
import type { Host } from "./host.ts";
import type { Kernel } from "./kernel.ts";
import type { Loop } from "./loop.ts";
import type { SignalRouter } from "./signal-router.ts";
import type { Threads } from "./threads.ts";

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
  /** Option values the command line set; everything else has Node's default. */
  readonly options: ReadonlyMap<string, CliOptionValue>;
};

/** What every binding factory can reach. Fields set during bootstrap start as `undefined`. */
export type Runtime = {
  readonly host: Host;
  readonly kernel: Kernel;
  /** Signal listeners, multiplexed onto one kernel handler per signal. */
  readonly signals: SignalRouter;
  readonly loop: Loop;
  readonly config: ProcessConfig;
  /** Which thread this is, and what the process's threads share. */
  readonly threads: Threads;
  readonly privateSymbols: SymbolTable;
  readonly perIsolateSymbols: SymbolTable;
  readonly builtinIds: readonly string[];
  readonly compileBuiltin: (id: string) => BuiltinFunction;
  /**
   * Runs `patch` on builtin `id`'s exports once it has loaded: now if it has, else right after its
   * body runs, before the module that required it sees them. Lets the layer adjust a module
   * without loading it before Node would.
   */
  readonly patchBuiltin: (id: string, patch: (exports: Record<string, unknown>) => void) => void;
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
  /** The ES module runtime, installed after bootstrap and before the entry point runs. */
  esm: NodeEsm | undefined;
  /** Writes to fd 2, ignoring failure; `process._rawDebug` and fatal reports go here. */
  readonly writeStderr: (text: string) => void;
  /** Registers work to do as the process exits, such as restoring a terminal's mode. */
  readonly onExit: (hook: () => void) => void;
  /** Ends the process: stops the loop and calls `exit_group(code)`. */
  readonly exit: (code: number) => never;
};

export function requireBuiltin(runtime: Runtime, id: string): unknown {
  if (runtime.requireBuiltin === undefined) throw new Error(`require('${id}') before internal/bootstrap/realm ran`);
  return runtime.requireBuiltin(id);
}
