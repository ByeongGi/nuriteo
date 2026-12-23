import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { installAsyncContext, rejectionFrame, runInFrame } from "./async-context.ts";
import type { ProgramContext } from "../../process-runtime/src/runner.ts";

import { bindingSpecs } from "./bindings/index.ts";
import type { NetworkMode } from "./bindings/cares.ts";
import type { ResourceProbe } from "./bindings/process.ts";
import { Builtins, isCallable } from "./builtins.ts";
import type { BuiltinSources } from "./builtins.ts";
import { NodeCliError, nodeMain, parseNodeCommand } from "./cli.ts";
import { nextBundler, turbopackBindingReady } from "./next-bundler.ts";
import { installTurbopackLoaderBridge, usesTurbopackWasi } from "./turbopack-loader-bridge.ts";
import { NODE_RELEASE, NODE_VERSIONS, PRIVATE_SYMBOLS, PER_ISOLATE_SYMBOLS } from "./generated/node-data.ts";
import { hideHostWebStorage, hideWorkerScope } from "./host.ts";
import type { Host } from "./host.ts";
import type { Kernel } from "./kernel.ts";
import { Loop } from "./loop.ts";
import { PROMISE_REJECT_EVENTS, UTIL_CONSTANTS } from "./bindings/core.ts";
import { installEsm } from "./esm.ts";
import { defaultSubstitutionTable } from "../../module-loader/src/resolver/resolver.ts";
import { substitutionEnvironment } from "../../module-loader/src/substitution/table.ts";
import { BindingRegistry } from "./registry.ts";
import { SignalRouter } from "./signal-router.ts";
import { PortHub } from "./bindings/messaging.ts";
import type { MessageCodec } from "./bindings/port-inbox.ts";
import { LocalEnv, ProcessEnv, SharedEnv } from "./env.ts";
import { mainThreadShared, parseThreadPayload, ThreadClient } from "./threads.ts";
import type { ThreadRole, Threads } from "./threads.ts";
import type { BindingUse } from "./registry.ts";
import { requireBuiltin as requireBuiltinOf } from "./runtime.ts";
import type { Runtime, SymbolTable } from "./runtime.ts";

/**
 * Variables every Node process here starts with unless its own environment sets them, for tools
 * that pick a native path by default and have a wasm-capable one behind a switch, or size
 * themselves for native threads. Next.js's bundler default is next-bundler.ts's.
 *
 * TURBO_TASKS_AVAILABLE_PARALLELISM: Turbopack built for WASI runs its task threads in one shared
 * WebAssembly memory, and with the C library's single-lock allocator more threads wait on each
 * other instead of working. Its loader sets the variable to the CPU count capped at 8 when it is
 * unset. On the Next fixture with 12 CPUs, 2 threads instead of 8 took the first page from 6.6 s
 * to 3.5 s, `next build` from 14.1 s to 6.8 s and the tab's peak memory from 3.1 to 2.6 GiB. Programs
 * that size pools from the CPU count are left alone: independent guest threads scale like host
 * threads, and webpack, Vite and npm ran no faster with fewer CPUs reported.
 */
const PLATFORM_ENVIRONMENT: Readonly<Record<string, string>> = { TURBO_TASKS_AVAILABLE_PARALLELISM: "2" };

const SIG = SYSCALL_FLAGS.signal;
const ALL_SIGNALS = (1n << 64n) - 1n;
const encoder = new TextEncoder();

export type RunNodeOptions = {
  /** The kernel process Node runs as: its argv, environment, descriptors, and signals. */
  readonly process: ProgramContext;
  readonly lib: BuiltinSources;
  /** native/node-native.wasm, compiled once by the host and shared by its processes. */
  readonly native: WebAssembly.Module;
  readonly host: Host;
  readonly probe: ResourceProbe;
  /** Called once bootstrap finishes and before user code runs, for boot-time measurements. */
  readonly onBootstrapped?: () => void;
  /** Called with the exit status just before `exit_group`. */
  readonly onExit?: (code: number, usage: LayerUsage) => void;
};

/** What the guest used of the layer, for tests and gap reports. */
export type LayerUsage = {
  /** Every binding member the guest read, and those it read but this layer lacks. */
  readonly bindingUse: () => BindingUse;
  readonly compiledBuiltins: () => readonly string[];
};

/** The process whose loop a pending WebAssembly compile keeps alive; exec can replace it in the same worker. */
let wasmLoop: Loop | undefined;

/**
 * node::SpinEventLoop drains the platform's tasks before it lets the loop end, so a pending
 * `WebAssembly.compile` or `instantiate` keeps the process alive. Each pending one holds a ref.
 */
function holdLoopForWasm(loop: Loop): void {
  const installed = wasmLoop !== undefined;
  wasmLoop = loop;
  if (installed) return;
  const wasm = WebAssembly as unknown as Record<string, unknown>;
  for (const name of ["compile", "instantiate", "compileStreaming", "instantiateStreaming"]) {
    const original = wasm[name];
    if (typeof original !== "function") continue;
    const held = function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const token = {};
      const owner = wasmLoop;
      owner?.ref(token);
      return Promise.resolve(Reflect.apply(original, this, args)).finally(() => owner?.unref(token));
    };
    Object.defineProperty(held, "name", { value: name });
    Object.defineProperty(held, "length", { value: original.length });
    Object.defineProperty(wasm, name, { value: held, writable: true, configurable: true, enumerable: false });
  }
}

/**
 * Inbox messages go through the serdes binding's Serializer, which is `v8.Serializer`: the plain
 * one, which writes typed arrays as the engine's clone does, so a Buffer arrives as a Uint8Array.
 * Taken from the binding rather than through `require('v8')`, which would load the v8 module and
 * the heap and profiler modules it pulls in, in every thread that posts a message; Node's C++
 * messaging loads none of them. A value it cannot write throws either way (without lib/v8.js's
 * `_getDataCloneError` a TypeError), and the message goes through the engine.
 */
const codecs = new WeakMap<Runtime, MessageCodec>();
function messageCodec(runtime: Runtime): MessageCodec | undefined {
  const cached = codecs.get(runtime);
  if (cached !== undefined || runtime.internalBinding === undefined) return cached;
  type Serializer = { writeHeader(): void; writeValue(value: unknown): boolean; releaseBuffer(): Uint8Array };
  type Deserializer = { readHeader(): void; readValue(): unknown };
  const v8 = runtime.internalBinding("serdes") as {
    Serializer: new () => Serializer;
    Deserializer: new (bytes: Uint8Array) => Deserializer;
  };
  const codec: MessageCodec = {
    encode(value) {
      try {
        const serializer = new v8.Serializer();
        serializer.writeHeader();
        // V8 reports a value it skipped (a WebAssembly.Module without a transfer id) as false.
        return serializer.writeValue(value) === true ? serializer.releaseBuffer() : undefined;
      } catch {
        return undefined;
      }
    },
    decode(bytes) {
      const deserializer = new v8.Deserializer(bytes);
      deserializer.readHeader();
      return deserializer.readValue();
    }
  };
  codecs.set(runtime, codec);
  return codec;
}

function symbolTable(entries: readonly (readonly [string, string])[], key: "name" | "description"): SymbolTable {
  return Object.fromEntries(
    entries.map(([name, description]) => [key === "name" ? name : description, Symbol(description)])
  );
}

/** The object CreateProcessObject builds in C++: its prototype is the one Node rebases onto EventEmitter. */
function processObject(
  config: Runtime["config"],
  env: Record<string, string>,
  exitInfo: Int32Array,
  privateSymbols: SymbolTable,
  writeStderr: (text: string) => void
): Record<PropertyKey, unknown> {
  const constructor = function process(): void {};
  const process: Record<PropertyKey, unknown> = Object.create(
    Object.create(Object.prototype, { constructor: { value: constructor, writable: true, configurable: true } })
  );
  Object.assign(process, {
    version: `v${NODE_VERSIONS.node}`,
    versions: { ...NODE_VERSIONS },
    arch: "wasm32",
    platform: "linux",
    release: { ...NODE_RELEASE },
    _rawDebug: (...args: unknown[]) => writeStderr(`${args.map(String).join(" ")}\n`),
    env,
    argv: [...config.argv],
    execArgv: [...config.execArgv]
  });
  const exitSymbol = privateSymbols["exit_info_private_symbol"];
  if (exitSymbol !== undefined) Object.defineProperty(process, exitSymbol, { value: exitInfo, enumerable: false });
  return process;
}

/**
 * Boots Node's lib/ as the kernel process `options.process` and runs its command line. Never
 * settles: the process ends with `exit_group`.
 */
/** A host that relays outbound connections says so in its runners' shared data as `{ network: "bridge" }`. */
function networkMode(shared: unknown): NetworkMode {
  return typeof shared === "object" && shared !== null && Reflect.get(shared, "network") === "bridge"
    ? "bridge"
    : "offline";
}

export function runNode(options: RunNodeOptions): void {
  const { host, process: context } = options;
  const startNow = host.clock.now();
  const kernel: Kernel = { sys: context.sys, park: context.park };
  const { sys } = kernel;

  const writeStderr = (message: string): void => {
    try {
      const bytes = encoder.encode(message);
      for (let done = 0; done < bytes.byteLength;) done += sys.write(2, bytes.subarray(done));
    } catch {
      // A process without a usable fd 2 says nothing, as Node's own stderr writes would.
    }
  };

  const role: ThreadRole =
    context.thread === undefined ? { kind: "main" } : { kind: "worker", payload: parseThreadPayload(context.thread) };
  const worker = role.kind === "worker" ? role.payload : undefined;
  const stdinIsTTY = (): boolean => {
    try {
      sys.ioctl(0, "TCGETS");
      return true;
    } catch {
      return false;
    }
  };
  let command;
  let main: ReturnType<typeof nodeMain> | "worker_thread";
  try {
    // A worker thread runs what its parent's Worker sends it; its command line is only the options.
    command =
      worker === undefined
        ? parseNodeCommand(context.argv, context.env["NODE_OPTIONS"])
        : parseNodeCommand(
            [context.argv[0] ?? "node", ...worker.execArgv, "-e", ""],
            worker.env instanceof SharedArrayBuffer ? undefined : worker.env["NODE_OPTIONS"]
          );
    main = worker === undefined ? nodeMain(command, stdinIsTTY) : "worker_thread";
  } catch (error) {
    if (!(error instanceof NodeCliError)) throw error;
    writeStderr(`${error.message}\n`);
    return context.exit(error.exitCode);
  }
  if (main === "version") {
    const line = encoder.encode(`v${NODE_VERSIONS.node}\n`);
    for (let done = 0; done < line.byteLength;) done += sys.write(1, line.subarray(done));
    return context.exit(0);
  }

  const builtins = new Builtins(options.lib);
  const privateSymbols = symbolTable(PRIVATE_SYMBOLS, "name");
  const perIsolateSymbols = symbolTable(PER_ISOLATE_SYMBOLS, "description");
  const exitInfo = new Int32Array(3);
  const perContextExports: Record<string, unknown> = {};
  const onExitHooks: (() => void)[] = [];
  let enhanceStack: { before: unknown; after: unknown } | undefined;
  let exiting = false;

  const exit = (code: number): never => {
    if (!exiting) {
      exiting = true;
      loop.stop();
      for (const hook of onExitHooks) hook();
      options.onExit?.(code, { bindingUse: () => registry.use(), compiledBuiltins: () => builtins.compiled() });
      threads.ports?.finAll(worker?.envPort, code);
    }
    return context.exit(code);
  };

  const exitCode = (fallback: number): number =>
    exitInfo[UTIL_CONSTANTS.kHasExitCode] === 1 ? (exitInfo[UTIL_CONSTANTS.kExitCode] ?? fallback) : fallback;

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
  holdLoopForWasm(loop);
  if (host.ports !== undefined) hideWorkerScope();
  else hideHostWebStorage();
  const signals = new SignalRouter(context.signals, loop);
  if (worker === undefined) {
    signals.resetAll();
    sys.rt_sigprocmask(SIG.SIG_SETMASK, 0n);
  } else {
    // Worker threads take no signals (is_not_main_thread.js); handlers are process-wide and stay the main thread's.
    sys.rt_sigprocmask(SIG.SIG_SETMASK, ALL_SIGNALS);
  }

  // The substitution table's and the platform's variables are defaults the process's own environment overrides.
  const bundler =
    worker === undefined
      ? nextBundler(command.argv, {
          ...substitutionEnvironment(defaultSubstitutionTable()),
          ...PLATFORM_ENVIRONMENT,
          ...context.env
        })
      : undefined;
  const config: Runtime["config"] = {
    argv: worker === undefined ? command.argv : [command.argv[0] ?? "node"],
    execArgv: worker?.execArgv ?? command.execArgv,
    execPath: context.image.path,
    env:
      bundler !== undefined ? { ...bundler.env } : worker?.env instanceof SharedArrayBuffer ? {} : (worker?.env ?? {}),
    options: command.options
  };
  const env = new ProcessEnv(
    worker?.env instanceof SharedArrayBuffer ? new SharedEnv(worker.env) : new LocalEnv(config.env)
  );
  const process = processObject(config, env.proxy, exitInfo, privateSymbols, writeStderr);
  const threads: Threads = {
    role,
    shared: worker?.shared ?? mainThreadShared(sys.getpid(), Math.random().toString(36).slice(2)),
    ports:
      host.ports === undefined
        ? undefined
        : new PortHub(
            { host, loop, perIsolateSymbols, perContextExports, privateSymbols, codec: () => messageCodec(runtime) },
            host.ports
          ),
    client: new ThreadClient(context.host),
    shareEnv: () => env.share()
  };
  const runtime: Runtime = {
    host,
    kernel,
    signals,
    loop,
    config,
    threads,
    privateSymbols,
    perIsolateSymbols,
    builtinIds: builtins.ids,
    compileBuiltin: (id) => builtins.compile(id),
    patchBuiltin: (id, patch) => {
      if (builtins.compiled().includes(id)) patch(Object(requireBuiltinOf(runtime, id)) as Record<string, unknown>);
      else builtins.afterLoad(id, patch);
    },
    perContextExports,
    process,
    exitInfo,
    requireBuiltin: undefined,
    internalBinding: undefined,
    emitWarningSync: undefined,
    promiseRejectCallback: undefined,
    esm: undefined,
    writeStderr,
    onExit: (hook) => onExitHooks.push(hook),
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
      native: options.native,
      network: networkMode(options.process.shared)
    })
  );

  /** The loop ran dry: emit beforeExit, and exit if nothing ran since the last one (node::SpinEventLoop). */
  let dispatchedAtBeforeExit = -1;
  const emit = (event: string, code: number): void => {
    const emitFn = process["emit"];
    if (isCallable(emitFn)) loop.callback(null, () => emitFn.call(process, event, code));
  };
  function onIdle(): void {
    if (dispatchedAtBeforeExit !== loop.dispatched) {
      emit("beforeExit", exitCode(0));
      dispatchedAtBeforeExit = loop.dispatched;
      loop.start();
      return;
    }
    const unsettled = runtime.esm?.unsettledEntry();
    // node.cc: an entry point still waiting on top-level await when the loop runs dry.
    if (unsettled !== undefined) writeStderr(`Warning: Detected unsettled top-level await at ${unsettled}\n`);
    const code = exitCode(unsettled === undefined ? 0 : 13);
    exitInfo[UTIL_CONSTANTS.kExiting] = 1;
    emit("exit", code);
    exit(code);
  }

  context.trapFaults({
    error: (error) => onFatal(error, false),
    // Node's callback records the current frame for the 'unhandledRejection' handler: put back the one the rejection happened in.
    unhandledRejection: (promise, reason) =>
      runInFrame(rejectionFrame(reason), () =>
        runtime.promiseRejectCallback?.(PROMISE_REJECT_EVENTS.kPromiseRejectWithNoHandler, promise, reason)
      ),
    rejectionHandled: (promise) =>
      runtime.promiseRejectCallback?.(PROMISE_REJECT_EVENTS.kPromiseHandlerAddedAfterReject, promise, undefined)
  });

  installAsyncContext();
  const primordials: Record<string, unknown> = {};
  perContextExports["primordials"] = primordials;
  for (const id of [
    "internal/per_context/primordials",
    "internal/per_context/domexception",
    "internal/per_context/messageport"
  ]) {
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
  if (requireBuiltin === undefined || internalBinding === undefined)
    throw new Error("internal/bootstrap/realm did not hand over its loaders");
  for (const id of [
    "internal/bootstrap/node",
    "internal/bootstrap/web/exposed-wildcard",
    "internal/bootstrap/web/exposed-window-or-worker",
    worker === undefined
      ? "internal/bootstrap/switches/is_main_thread"
      : "internal/bootstrap/switches/is_not_main_thread",
    worker === undefined
      ? "internal/bootstrap/switches/does_own_process_state"
      : "internal/bootstrap/switches/does_not_own_process_state"
  ]) {
    builtins.compile(id)(process, requireBuiltin, internalBinding, primordials);
  }
  options.onBootstrapped?.();
  loop.callback(null, () => {
    runtime.esm = installEsm(runtime);
    const turbopackCli = bundler?.turbopackCli;
    if (turbopackCli !== undefined && !turbopackBindingReady(turbopackCli, requireBuiltin, writeStderr)) return exit(1);
    if (bundler !== undefined && usesTurbopackWasi(bundler.env)) installTurbopackLoaderBridge(requireBuiltin);
    builtins.compile(`internal/main/${main}`)(process, requireBuiltin, internalBinding, primordials);
  });
  loop.start();
}
