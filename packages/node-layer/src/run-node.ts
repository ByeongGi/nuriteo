import { attachChannel, ParkClient, SyncClient } from "../../protocol/src/kernel-channel/index.ts";
import type { ChannelEndpoint } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { parkSys, syncSys } from "../../protocol/src/sys/index.ts";

import { bindingSpecs } from "./bindings/index.ts";
import type { ResourceProbe } from "./bindings/process.ts";
import { Builtins, isCallable } from "./builtins.ts";
import type { BuiltinSources } from "./builtins.ts";
import { NODE_RELEASE, NODE_VERSIONS, PRIVATE_SYMBOLS, PER_ISOLATE_SYMBOLS } from "./generated/node-data.ts";
import type { Host } from "./host.ts";
import type { Kernel } from "./kernel.ts";
import { Loop } from "./loop.ts";
import { PROMISE_REJECT_EVENTS, UTIL_CONSTANTS } from "./bindings/core.ts";
import { BindingRegistry } from "./registry.ts";
import type { BindingUse } from "./registry.ts";
import type { Runtime, SymbolTable } from "./runtime.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;
const encoder = new TextEncoder();

export type RunNodeOptions = {
  /** argv as the process sees it: `[execPath, script, ...args]`. */
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly channel: ChannelEndpoint;
  readonly lib: BuiltinSources;
  /** native/node-native.wasm, compiled once by the host and shared by its processes. */
  readonly native: WebAssembly.Module;
  readonly host: Host;
  readonly probe: ResourceProbe;
  /**
   * Paths opened as descriptors 0, 1, and 2 before Node starts, in order. A process starts with no
   * descriptors until nuriteo_spawn passes its parent's; `/dev/null` fills an omitted slot.
   */
  readonly stdio?: readonly [string | undefined, string | undefined, string | undefined];
  readonly execPath?: string;
  /** Called once bootstrap finishes and before user code runs, for boot-time measurements. */
  readonly onBootstrapped?: () => void;
};

export type RunNodeHandle = {
  /** Every binding member the guest read, and those it read but this layer lacks. */
  readonly bindingUse: () => BindingUse;
  readonly compiledBuiltins: () => readonly string[];
};

const DEFAULT_EXEC_PATH = "/usr/local/bin/node";

function symbolTable(entries: readonly (readonly [string, string])[], key: "name" | "description"): SymbolTable {
  return Object.fromEntries(entries.map(([name, description]) => [key === "name" ? name : description, Symbol(description)]));
}

/** `process.env`: string values only, as node_env_var.cc's interceptors enforce. */
function environment(initial: Readonly<Record<string, string>>): Record<string, string> {
  const values = new Map(Object.entries(initial));
  return new Proxy(Object.create(null) as Record<string, string>, {
    get: (_target, key) => (typeof key === "string" ? values.get(key) : undefined),
    set(_target, key, value: unknown) {
      if (typeof key === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
      values.set(key, String(value));
      return true;
    },
    has: (_target, key) => typeof key === "string" && values.has(key),
    deleteProperty: (_target, key) => typeof key === "string" && (values.delete(key), true),
    ownKeys: () => [...values.keys()],
    getOwnPropertyDescriptor: (_target, key) =>
      typeof key === "string" && values.has(key) ? { value: values.get(key), writable: true, enumerable: true, configurable: true } : undefined,
    defineProperty(_target, key, descriptor) {
      if (typeof key === "symbol" || !("value" in descriptor)) return false;
      values.set(key, String(descriptor.value));
      return true;
    }
  });
}

/** The object CreateProcessObject builds in C++: its prototype is the one Node rebases onto EventEmitter. */
function processObject(options: RunNodeOptions, exitInfo: Int32Array, privateSymbols: SymbolTable, host: Host): Record<PropertyKey, unknown> {
  const constructor = function process(): void {};
  const process: Record<PropertyKey, unknown> = Object.create(Object.create(Object.prototype, { constructor: { value: constructor, writable: true, configurable: true } }));
  Object.assign(process, {
    version: `v${NODE_VERSIONS.node}`,
    versions: { ...NODE_VERSIONS },
    arch: "wasm32",
    platform: "linux",
    release: { ...NODE_RELEASE },
    _rawDebug: (...args: unknown[]) => host.writeDebug(`${args.map(String).join(" ")}\n`),
    env: environment(options.env),
    argv: [...options.argv],
    execArgv: []
  });
  const exitSymbol = privateSymbols["exit_info_private_symbol"];
  if (exitSymbol !== undefined) Object.defineProperty(process, exitSymbol, { value: exitInfo, enumerable: false });
  return process;
}

function openStdio(kernel: Kernel, stdio: RunNodeOptions["stdio"]): void {
  const { sys } = kernel;
  ([0, 1, 2] as const).forEach((fd) => {
    const path = stdio?.[fd] ?? "/dev/null";
    const opened = sys.openat(AT.AT_FDCWD, path, fd === 0 ? O.O_RDONLY : O.O_WRONLY, 0);
    if (opened !== fd) throw new Error(`stdio ${fd} opened as descriptor ${opened}; the process must start with no descriptors`);
  });
}

/**
 * Boots Node's lib/ in this worker against the kernel behind `channel` and runs `argv[1]` as a
 * CommonJS main module. The returned promise never settles: the process ends through
 * `host.exit`, as `exit_group` would end it.
 */
export function runNode(options: RunNodeOptions): RunNodeHandle {
  const { host } = options;
  const startNow = host.clock.now();
  const channel = attachChannel(options.channel);
  const kernel: Kernel = { sys: syncSys(new SyncClient(channel)), park: parkSys(new ParkClient(channel)) };
  openStdio(kernel, options.stdio);
  kernel.sys.chdir(options.cwd);

  const builtins = new Builtins(options.lib);
  const privateSymbols = symbolTable(PRIVATE_SYMBOLS, "name");
  const perIsolateSymbols = symbolTable(PER_ISOLATE_SYMBOLS, "description");
  const exitInfo = new Int32Array(3);
  const perContextExports: Record<string, unknown> = {};
  let enhanceStack: { before: unknown; after: unknown } | undefined;
  let exiting = false;

  const exit = (code: number): never => {
    exiting = true;
    loop.stop();
    host.closeMacrotasks();
    // What exit_group will do to the descriptor table; until then the kernel keeps them open.
    try {
      kernel.sys.close_range(0, 0x7fffffff, 0);
    } catch {
      // The process is ending either way.
    }
    return host.exit(code);
  };

  const exitCode = (fallback: number): number =>
    exitInfo[UTIL_CONSTANTS.kHasExitCode] === 1 ? (exitInfo[UTIL_CONSTANTS.kExitCode] ?? fallback) : fallback;

  const writeStderr = (message: string): void => {
    try {
      const bytes = encoder.encode(message);
      for (let done = 0; done < bytes.byteLength; ) done += kernel.sys.write(2, bytes.subarray(done));
    } catch {
      host.writeDebug(message);
    }
  };

  /** node::errors::TriggerUncaughtException: give process._fatalException a chance, else print and exit. */
  const onFatal = (error: unknown, fromPromise: boolean): void => {
    if (exiting) return;
    const fatalException = process["_fatalException"];
    let handled = false;
    try {
      handled = isCallable(fatalException) && fatalException(error, fromPromise) === true;
    } catch (inner) {
      writeStderr(`${describe(inner)}\n`);
      exit(7);
    }
    if (handled) return;
    writeStderr(`${describe(error)}\n\nNode.js v${NODE_VERSIONS.node}\n`);
    exit(exitCode(1));
  };

  const describe = (error: unknown): string => {
    const after = enhanceStack?.after;
    if (isCallable(after) && typeof error === "object" && error !== null) {
      try {
        return String(after(error));
      } catch {
        // Fall through to the plain stack.
      }
    }
    if (error instanceof Error) return error.stack ?? String(error);
    return `Uncaught ${typeof error === "string" ? `'${error}'` : String(error)}`;
  };

  const loop = new Loop({ host, kernel, onUncaught: (error) => onFatal(error, false), onIdle: () => onIdle() });

  const process = processObject(options, exitInfo, privateSymbols, host);
  const runtime: Runtime = {
    host,
    kernel,
    loop,
    config: { argv: options.argv, execArgv: [], execPath: options.execPath ?? DEFAULT_EXEC_PATH, env: options.env },
    privateSymbols,
    perIsolateSymbols,
    builtinIds: builtins.ids,
    compileBuiltin: (id) => builtins.compile(id),
    perContextExports,
    process,
    exitInfo,
    requireBuiltin: undefined,
    internalBinding: undefined,
    emitWarningSync: undefined,
    promiseRejectCallback: undefined,
    exit
  };

  const registry = new BindingRegistry(
    bindingSpecs(runtime, {
      onFatal,
      onStackEnhancers: (before, after) => {
        enhanceStack = { before, after };
      },
      probe: options.probe,
      startNow,
      native: options.native
    })
  );

  /** The loop ran dry: emit beforeExit, and exit if nothing ran since the last one (node::SpinEventLoop). */
  let dispatchedAtBeforeExit = -1;
  const emit = (event: string, code: number): void => {
    const emitFn = process["emit"];
    if (isCallable(emitFn)) loop.callback(() => emitFn.call(process, event, code));
  };
  function onIdle(): void {
    if (dispatchedAtBeforeExit !== loop.dispatched) {
      emit("beforeExit", exitCode(0));
      dispatchedAtBeforeExit = loop.dispatched;
      loop.start();
      return;
    }
    exitInfo[UTIL_CONSTANTS.kExiting] = 1;
    emit("exit", exitCode(0));
    exit(exitCode(0));
  }

  host.onRejection({
    unhandled: (promise, reason) => runtime.promiseRejectCallback?.(PROMISE_REJECT_EVENTS.kPromiseRejectWithNoHandler, promise, reason),
    handled: (promise) => runtime.promiseRejectCallback?.(PROMISE_REJECT_EVENTS.kPromiseHandlerAddedAfterReject, promise, undefined)
  });
  host.onEscapedError((error) => onFatal(error, false));

  const primordials: Record<string, unknown> = {};
  perContextExports["primordials"] = primordials;
  for (const id of ["internal/per_context/primordials", "internal/per_context/domexception", "internal/per_context/messageport"]) {
    builtins.compile(id)(perContextExports, primordials, privateSymbols, perIsolateSymbols);
  }
  builtins.compile("internal/bootstrap/realm")(
    process,
    () => {
      throw new Error("no linked bindings");
    },
    (name: string) => registry.get(name),
    primordials
  );
  const { requireBuiltin, internalBinding } = runtime;
  if (requireBuiltin === undefined || internalBinding === undefined) throw new Error("internal/bootstrap/realm did not hand over its loaders");
  for (const id of [
    "internal/bootstrap/node",
    "internal/bootstrap/web/exposed-wildcard",
    "internal/bootstrap/web/exposed-window-or-worker",
    "internal/bootstrap/switches/is_main_thread",
    "internal/bootstrap/switches/does_own_process_state"
  ]) {
    builtins.compile(id)(process, requireBuiltin, internalBinding, primordials);
  }
  options.onBootstrapped?.();
  loop.callback(() => builtins.compile("internal/main/run_main_module")(process, requireBuiltin, internalBinding, primordials));
  loop.start();

  return { bindingUse: () => registry.use(), compiledBuiltins: () => builtins.compiled() };
}
