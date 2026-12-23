// Bindings that glue Node's bootstrap to the engine: builtins, errors, symbols, types, util,
// async_wrap, task_queue, timers, and the small configuration bindings.
import { asyncContextFrame } from "../async-context.ts";
import { parseNodeOptionsEnvVar } from "../cli.ts";
import { isCallable } from "../builtins.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { readIntOption } from "../../../protocol/src/sys/index.ts";

import {
  ASYNC_PROVIDERS,
  CLI_ALIASES,
  CLI_OPTIONS,
  EXIT_CODES,
  PERFORMANCE_ENTRY_TYPES,
  PERFORMANCE_MILESTONES
} from "../generated/node-data.ts";
import type { CliOptionValue } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { codedError } from "./errors.ts";
import { histogramClasses } from "./histogram.ts";

/** src/node_util.h `PropertyFilter` bits and promise states, src/node_errors.h, src/env.h. */
export const UTIL_CONSTANTS = {
  kPending: 0,
  kFulfilled: 1,
  kRejected: 2,
  kExiting: 0,
  kExitCode: 1,
  kHasExitCode: 2,
  ALL_PROPERTIES: 0,
  ONLY_WRITABLE: 1,
  ONLY_ENUMERABLE: 2,
  ONLY_CONFIGURABLE: 4,
  SKIP_STRINGS: 8,
  SKIP_SYMBOLS: 16,
  kDisallowCloneAndTransfer: 0,
  kTransferable: 1,
  kCloneable: 2
} as const;

/** A `config.gypi` for a build without OpenSSL, ICU, inspector, or Amaro, on wasm32. */
const CONFIG_GYPI = JSON.stringify({
  target_defaults: { cflags: [], default_configuration: "Release", defines: [], include_dirs: [], libraries: [] },
  variables: {
    asan: 0,
    host_arch: "wasm32",
    target_arch: "wasm32",
    napi_build_version: "10",
    node_builtin_shareable_builtins: [],
    node_module_version: 137,
    node_prefix: "/usr",
    node_shared_openssl: false,
    node_use_amaro: false,
    node_use_openssl: false,
    node_use_quic: false,
    node_use_node_code_cache: false,
    node_use_node_snapshot: false,
    v8_enable_i18n_support: 0
  }
});

export function builtinsBinding(rt: Runtime): BindingObject {
  return {
    builtinIds: [...rt.builtinIds],
    compileFunction: (id: string) => rt.compileBuiltin(id),
    setInternalLoaders(internalBinding: (name: string) => unknown, require: (id: string) => unknown) {
      rt.internalBinding = internalBinding;
      rt.requireBuiltin = require;
    },
    hasCachedBuiltins: () => false,
    natives: {},
    config: CONFIG_GYPI
  };
}

export function errorsBinding(onFatal: (error: unknown, fromPromise: boolean) => void): BindingObject {
  return {
    exitCodes: EXIT_CODES,
    setPrepareStackTraceCallback() {},
    setGetSourceMapErrorSource() {},
    setSourceMapsEnabled() {},
    setMaybeCacheGeneratedSourceMap() {},
    setEnhanceStackForFatalException() {},
    noSideEffectsToString(value: unknown): string {
      try {
        return String(value);
      } catch {
        return Object.prototype.toString.call(value);
      }
    },
    triggerUncaughtException(error: unknown, fromPromise: boolean) {
      onFatal(error, fromPromise);
    },
    getErrorSourcePositions: () => undefined
  };
}

export function symbolsBinding(rt: Runtime): BindingObject {
  return { ...rt.perIsolateSymbols };
}

/** Taken when the worker loads, before guest code can replace it. */
const promiseThen = Promise.prototype.then;
const ignore = (): void => {};

const tag = (value: unknown): string => Object.prototype.toString.call(value);

/** True when `getter` accepts `value` as its receiver: the engine's own brand check. */
function branded(getter: ((this: never, ...args: never[]) => unknown) | undefined): (value: unknown) => boolean {
  return (value) => {
    if (getter === undefined || typeof value !== "object" || value === null) return false;
    try {
      Reflect.apply(getter, value, []);
      return true;
    } catch {
      return false;
    }
  };
}

const getterOf = (prototype: object, name: string): ((this: never) => unknown) | undefined =>
  Object.getOwnPropertyDescriptor(prototype, name)?.get;

export function typesBinding(): BindingObject {
  const isArrayBuffer = branded(getterOf(ArrayBuffer.prototype, "byteLength"));
  const isSharedArrayBuffer = branded(getterOf(SharedArrayBuffer.prototype, "byteLength"));
  const isNumberObject = branded(Number.prototype.valueOf);
  const isStringObject = branded(String.prototype.valueOf);
  const isBooleanObject = branded(Boolean.prototype.valueOf);
  const isBigIntObject = branded(BigInt.prototype.valueOf);
  const isSymbolObject = branded(Symbol.prototype.valueOf);
  return {
    isExternal: () => false,
    isDate: branded(Date.prototype.getTime),
    isArgumentsObject: (value: unknown) => tag(value) === "[object Arguments]",
    isBigIntObject,
    isBooleanObject,
    isNumberObject,
    isStringObject,
    isSymbolObject,
    isBoxedPrimitive: (value: unknown) =>
      isNumberObject(value) ||
      isStringObject(value) ||
      isBooleanObject(value) ||
      isBigIntObject(value) ||
      isSymbolObject(value),
    isNativeError: (value: unknown) => value instanceof Error || tag(value) === "[object Error]",
    isRegExp: branded(getterOf(RegExp.prototype, "source")),
    isAsyncFunction: (value: unknown) => typeof value === "function" && /^\[object Async/.test(tag(value)),
    isGeneratorFunction: (value: unknown) => typeof value === "function" && /GeneratorFunction\]$/.test(tag(value)),
    isGeneratorObject: (value: unknown) =>
      tag(value) === "[object Generator]" || tag(value) === "[object AsyncGenerator]",
    // Plain JS has no brand check for promises; `then` would mark a rejection handled.
    isPromise: (value: unknown) => value instanceof Promise,
    isMap: branded(getterOf(Map.prototype, "size")),
    isSet: branded(getterOf(Set.prototype, "size")),
    isMapIterator: (value: unknown) => tag(value) === "[object Map Iterator]",
    isSetIterator: (value: unknown) => tag(value) === "[object Set Iterator]",
    isWeakMap: branded(WeakMap.prototype.has),
    isWeakSet: branded(WeakSet.prototype.has),
    isArrayBuffer,
    isSharedArrayBuffer,
    isAnyArrayBuffer: (value: unknown) => isArrayBuffer(value) || isSharedArrayBuffer(value),
    isDataView: branded(getterOf(DataView.prototype, "byteLength")),
    // Proxies are undetectable from JS by design.
    isProxy: () => false,
    isModuleNamespaceObject: (value: unknown) => tag(value) === "[object Module]"
  };
}

const INDEX = /^(?:0|[1-9]\d*)$/;

export function utilBinding(rt: Runtime): BindingObject {
  const shouldAbortOnUncaughtToggle = new Uint32Array(1);
  return {
    privateSymbols: rt.privateSymbols,
    constants: UTIL_CONSTANTS,
    shouldAbortOnUncaughtToggle,
    isInsideNodeModules(): boolean {
      const frames = (new Error().stack ?? "").split("\n").slice(1);
      const user = frames.find((frame) => !frame.includes("node:") && !frame.includes("node-layer/src/"));
      return user !== undefined && user.includes("/node_modules/");
    },
    getCallerLocation: () => undefined,
    getCallSites: () => [],
    /**
     * `source` is a module id whose named export `key` each property is, or (Node 26) a map from
     * each key to a module id whose whole exports object the property is.
     */
    defineLazyProperties(
      target: object,
      source: string | Readonly<Record<string, string>>,
      keys: readonly string[],
      enumerable = true
    ) {
      for (const key of keys) {
        let value: unknown;
        let loaded = false;
        const wholeModule = typeof source !== "string";
        const id = wholeModule ? String(source[key]) : source;
        Object.defineProperty(target, key, {
          enumerable,
          configurable: true,
          get() {
            if (!loaded) {
              const exports = requireBuiltin(rt, id);
              value = wholeModule ? exports : Reflect.get(Object(exports), key);
              loaded = true;
            }
            return value;
          },
          set(next: unknown) {
            value = next;
            loaded = true;
          }
        });
      }
    },
    getOwnNonIndexProperties(object: object, filter: number): (string | symbol)[] {
      const keys = Reflect.ownKeys(object).filter(
        (key) => typeof key === "symbol" || !INDEX.test(key) || Number(key) >= 2 ** 32 - 1
      );
      return keys.filter((key) => {
        if (typeof key === "string" && filter & UTIL_CONSTANTS.SKIP_STRINGS) return false;
        if (typeof key === "symbol" && filter & UTIL_CONSTANTS.SKIP_SYMBOLS) return false;
        const descriptor = Object.getOwnPropertyDescriptor(object, key);
        if (filter & UTIL_CONSTANTS.ONLY_ENUMERABLE && descriptor?.enumerable !== true) return false;
        if (filter & UTIL_CONSTANTS.ONLY_WRITABLE && descriptor?.writable !== true) return false;
        if (filter & UTIL_CONSTANTS.ONLY_CONFIGURABLE && descriptor?.configurable !== true) return false;
        return true;
      });
    },
    getConstructorName(object: object): string {
      for (let current: object | null = object; current !== null; current = Object.getPrototypeOf(current)) {
        const ctor: unknown = Object.getOwnPropertyDescriptor(current, "constructor")?.value;
        if (typeof ctor === "function" && ctor.name !== "") return ctor.name;
      }
      return "";
    },
    // Promise state, proxy targets, and iterator contents live inside the engine.
    getPromiseDetails: () => [UTIL_CONSTANTS.kPending],
    getProxyDetails: () => undefined,
    // Node 26: the engine's own SharedArrayBuffer.prototype.growable getter, which lib/ calls on a buffer.
    getSharedArrayBufferGrowable: Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "growable")?.get,
    /**
     * Node 26 MarkPromiseAsHandled: the promise counts as handled, so its rejection is never
     * reported. JS marks a promise handled by giving it a reaction; for one already reported, the
     * engine's rejectionHandled reaches promiseRejectCallback as kPromiseHandlerAddedAfterReject,
     * which Node calls by hand.
     */
    markPromiseAsHandled(promise: unknown) {
      if (!(promise instanceof Promise)) throw new TypeError("markPromiseAsHandled: not a Promise");
      Reflect.apply(promiseThen, promise, [undefined, ignore]);
    },
    previewEntries: (_object: unknown, isIterator?: boolean) => (isIterator === true ? [[], false] : []),
    getExternalValue: () => 0n,
    sleep(ms: number) {
      rt.kernel.sys.nanosleep({ tv_sec: Math.floor(ms / 1000), tv_nsec: (ms % 1000) * 1e6 });
    },
    isConstructor(fn: unknown): boolean {
      if (typeof fn !== "function") return false;
      try {
        Reflect.construct(String, [], fn);
        return true;
      } catch {
        return false;
      }
    },
    guessHandleType: (fd: number) => guessHandleType(rt, fd),
    toUSVString: (value: string) => value.toWellFormed(),
    arrayBufferViewHasBuffer: () => true,
    constructSharedArrayBuffer: (length: number) => new SharedArrayBuffer(length)
  };
}

/** lib/internal/util.js `handleTypes`: the binding answers with an index into it. */
const HANDLE_TYPE = { TCP: 0, TTY: 1, UDP: 2, FILE: 3, PIPE: 4, UNKNOWN: 5 } as const;

/** libuv's uv_guess_handle: a terminal first (isatty), then by `fstat`'s file type, a socket by its type and family. */
export function guessHandleType(rt: Runtime, fd: number): number {
  try {
    rt.kernel.sys.ioctl(fd, "TCGETS");
    return HANDLE_TYPE.TTY;
  } catch {
    // Not a terminal; fall through to the file type.
  }
  let mode: number;
  try {
    mode = rt.kernel.sys.fstat(fd).st_mode & 0o170000;
  } catch {
    return HANDLE_TYPE.UNKNOWN;
  }
  if (mode === 0o100000 || mode === 0o020000) return HANDLE_TYPE.FILE;
  if (mode === 0o010000) return HANDLE_TYPE.PIPE;
  if (mode === 0o140000) return socketHandleType(rt, fd);
  return HANDLE_TYPE.UNKNOWN;
}

function socketHandleType(rt: Runtime, fd: number): number {
  const SO = SYSCALL_FLAGS.socket;
  try {
    const type = readIntOption(rt.kernel.sys.getsockopt(fd, SO.SOL_SOCKET, SO.SO_TYPE, 4));
    const family = rt.kernel.sys.getsockname(fd).family;
    if (family === "unix") return type === SO.SOCK_STREAM ? HANDLE_TYPE.PIPE : HANDLE_TYPE.UNKNOWN;
    if (type === SO.SOCK_DGRAM) return HANDLE_TYPE.UDP;
    return type === SO.SOCK_STREAM ? HANDLE_TYPE.TCP : HANDLE_TYPE.UNKNOWN;
  } catch {
    return HANDLE_TYPE.UNKNOWN;
  }
}

const ASYNC_CONSTANTS = {
  kInit: 0,
  kBefore: 1,
  kAfter: 2,
  kDestroy: 3,
  kPromiseResolve: 4,
  kTotals: 5,
  kCheck: 6,
  kStackLength: 7,
  kUsesExecutionAsyncResource: 8,
  // Node 26: how many native callback scopes skipped the id stack (lazily pushed); never any here.
  kLazyScopes: 9,
  kExecutionAsyncId: 0,
  kTriggerAsyncId: 1,
  kAsyncIdCounter: 2,
  kDefaultTriggerAsyncId: 3
} as const;

/** async_wrap over src/async_wrap.cc's field layout; the stack grows here when JS overflows it. */
export function asyncWrapBinding(rt: Runtime): BindingObject {
  const hookFields = new Uint32Array(10);
  /** lib/'s `nativeHooks`; `destroy` is emitDestroyNative. */
  let nativeHooks: { readonly destroy?: (asyncId: number) => void } = {};
  /**
   * Env::destroy_async_id_list: ids lib/ queued for its destroy hooks (a timer that fired or was
   * cleared, a tick or immediate that ran, `AsyncResource#emitDestroy`). An async_hooks user such as
   * React's development server deletes what it tracks per resource only when destroy comes.
   */
  let destroyIds: number[] = [];
  const destroyQueued = (): void => {
    // AsyncWrap::DestroyAsyncIdsCallback: ids queued by these destroy hooks run in the same pass.
    while (destroyIds.length > 0) {
      const ids = destroyIds;
      destroyIds = [];
      for (const id of ids) nativeHooks.destroy?.(id);
    }
  };
  let stack = new Float64Array(32);
  const idFields = new Float64Array(4);
  idFields[ASYNC_CONSTANTS.kAsyncIdCounter] = 1;
  idFields[ASYNC_CONSTANTS.kDefaultTriggerAsyncId] = -1;
  const resources: unknown[] = [];
  const binding: BindingObject = {
    async_hook_fields: hookFields,
    async_id_fields: idFields,
    async_ids_stack: stack,
    execution_async_resources: resources,
    constants: ASYNC_CONSTANTS,
    Providers: Object.fromEntries(ASYNC_PROVIDERS.map((name, index) => [name, index])),
    setupHooks(hooks: { readonly destroy?: (asyncId: number) => void }) {
      nativeHooks = hooks;
    },
    setCallbackTrampoline() {},
    // V8 reports promise lifecycle events to these; a worker's engine reports them to no one, so
    // they are accepted and never called. React's development server build enables a promise hook
    // for its async debug info, which then records no promises (design 8.5).
    setPromiseHooks() {},
    pushAsyncContext(asyncId: number, triggerAsyncId: number) {
      const offset = hookFields[ASYNC_CONSTANTS.kStackLength] ?? 0;
      if (offset * 2 >= stack.length) {
        const grown = new Float64Array(stack.length * 2);
        grown.set(stack);
        stack = grown;
        // lib/internal/async_hooks.js rereads the property after an overflow.
        binding["async_ids_stack"] = grown;
      }
      stack[offset * 2] = idFields[ASYNC_CONSTANTS.kExecutionAsyncId] ?? 0;
      stack[offset * 2 + 1] = idFields[ASYNC_CONSTANTS.kTriggerAsyncId] ?? 0;
      hookFields[ASYNC_CONSTANTS.kStackLength] = offset + 1;
      idFields[ASYNC_CONSTANTS.kExecutionAsyncId] = asyncId;
      idFields[ASYNC_CONSTANTS.kTriggerAsyncId] = triggerAsyncId;
    },
    popAsyncContext(): boolean {
      const offset = (hookFields[ASYNC_CONSTANTS.kStackLength] ?? 0) - 1;
      if (offset < 0) return false;
      idFields[ASYNC_CONSTANTS.kExecutionAsyncId] = stack[offset * 2] ?? 0;
      idFields[ASYNC_CONSTANTS.kTriggerAsyncId] = stack[offset * 2 + 1] ?? 0;
      hookFields[ASYNC_CONSTANTS.kStackLength] = offset;
      resources.length = Math.min(resources.length, offset);
      return offset > 0;
    },
    executionAsyncResource: (index: number) => resources[index],
    // Node 26 LazyExecutionAsyncResource: the innermost scope that skipped the stack at that depth.
    // Every callback scope here pushes its ids, so kLazyScopes stays 0 and there is none.
    lazyExecutionAsyncResource: () => undefined,
    clearAsyncIdStack() {
      hookFields[ASYNC_CONSTANTS.kStackLength] = 0;
      idFields[ASYNC_CONSTANTS.kExecutionAsyncId] = 0;
      idFields[ASYNC_CONSTANTS.kTriggerAsyncId] = 0;
      resources.length = 0;
    },
    // AsyncWrap::EmitDestroy: the first id queued schedules the pass, which Node runs as an immediate.
    queueDestroyAsyncId(asyncId: number) {
      if (hookFields[ASYNC_CONSTANTS.kDestroy] === 0) return;
      if (destroyIds.length === 0) rt.loop.post(() => rt.loop.callback(null, destroyQueued));
      destroyIds.push(asyncId);
    },
    // V8's PromiseHook API has no JS equivalent.
    getPromiseHooks: () => [undefined, undefined, undefined, undefined],
    registerDestroyHook() {}
  };
  return binding;
}

/** src/node_task_queue.cc `PromiseRejectEvent`. */
export const PROMISE_REJECT_EVENTS = {
  kPromiseRejectWithNoHandler: 0,
  kPromiseHandlerAddedAfterReject: 1
} as const;

export function taskQueueBinding(rt: Runtime): BindingObject {
  return {
    tickInfo: rt.loop.tickInfo,
    promiseRejectEvents: PROMISE_REJECT_EVENTS,
    enqueueMicrotask: (callback: () => void) => rt.host.queueMicrotask(callback),
    setTickCallback(callback: () => void) {
      rt.loop.callbacks.tick = callback;
    },
    runMicrotasks: () => rt.loop.microtaskCheckpoint(),
    setPromiseRejectCallback(callback: (type: number, promise: Promise<unknown>, reason: unknown) => unknown) {
      rt.promiseRejectCallback = callback;
    }
  };
}

export function timersBinding(rt: Runtime): BindingObject {
  const { loop } = rt;
  return {
    immediateInfo: loop.immediateInfo,
    timeoutInfo: loop.timeoutInfo,
    setupTimers(processImmediate: () => void, processTimers: (now: number) => number) {
      loop.callbacks.processImmediate = processImmediate;
      loop.callbacks.processTimers = processTimers;
    },
    // Environment::GetNowUint64 calls uv_update_time first.
    getLibuvNow: () => loop.updateTime(),
    scheduleTimer: (ms: number) => loop.scheduleTimer(ms),
    toggleTimerRef: (ref: boolean) => loop.toggleTimerRef(ref),
    toggleImmediateRef: (ref: boolean) => loop.toggleImmediateRef(ref)
  };
}

export function traceEventsBinding(): BindingObject {
  return {
    trace() {},
    isTraceCategoryEnabled: () => false,
    setTraceCategoryStateUpdateHandler() {},
    getCategoryEnabledBuffer: () => new Uint8Array(1),
    getEnabledCategories: () => "",
    setLevel() {},
    // No tracing agent: a build without one (config.hasTracing is false). Node 26's usePerfetto is
    // whether V8 traces through Perfetto, false in Node's own builds.
    hasAgent: () => false,
    usePerfetto: false
  };
}

export function configBinding(): BindingObject {
  return {
    hasIntl: false,
    hasSmallICU: false,
    hasInspector: true,
    hasOpenSSL: true,
    openSSLIsBoringSSL: false,
    fipsMode: false,
    hasTracing: false,
    hasNodeOptions: true,
    noBrowserGlobals: false,
    isDebugBuild: false,
    bits: 32,
    // node_i18n's ICU default locale, which is also Intl's default; here the engine's. navigator.language reads it on every access.
    getDefaultLocale: (): string => new Intl.DateTimeFormat().resolvedOptions().locale
  };
}

const OPTION_TYPES = {
  kNoOp: 0,
  kV8Option: 1,
  kBoolean: 2,
  kInteger: 3,
  kUInteger: 4,
  kString: 5,
  kHostPort: 6,
  kStringList: 7
} as const;
const TYPE_CODE: Record<string, number> = {
  noop: OPTION_TYPES.kNoOp,
  v8: OPTION_TYPES.kV8Option,
  boolean: OPTION_TYPES.kBoolean,
  integer: OPTION_TYPES.kInteger,
  uinteger: OPTION_TYPES.kUInteger,
  string: OPTION_TYPES.kString,
  hostPort: OPTION_TYPES.kHostPort,
  stringList: OPTION_TYPES.kStringList
};

/** Values as GetCLIOptionsValues serializes them: booleans also get their `--no-` form. */
/**
 * node_options.h's tls_cipher_list default, DEFAULT_CIPHER_LIST_CORE (src/node_constants.h), which
 * the option table generator cannot evaluate. Value from host Node v26.15.1.
 */
const TLS_CIPHER_LIST_DEFAULT =
  "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA";

function optionValues(overrides: ReadonlyMap<string, CliOptionValue>): Record<string, unknown> {
  const values = Object.create(null) as Record<string, unknown>;
  const copy = (value: CliOptionValue): unknown =>
    Array.isArray(value)
      ? [...value]
      : typeof value === "object" && value !== null
        ? { __proto__: null, ...value }
        : value;
  for (const option of CLI_OPTIONS) {
    values[option.name] = option.name === "--abort-on-uncaught-exception" ? false : copy(option.value);
    if (option.type === "boolean") values[`--no${option.name.slice(1)}`] = option.value !== true;
  }
  values["--tls-cipher-list"] = TLS_CIPHER_LIST_DEFAULT;
  for (const [name, value] of overrides) {
    values[name] = copy(value);
    if (typeof value === "boolean") values[`--no${name.slice(1)}`] = !value;
  }
  return values;
}

export function optionsBinding(rt: Runtime): BindingObject {
  return {
    envSettings: { kAllowedInEnvvar: 0, kDisallowedInEnvvar: 1 },
    /** Node 26 ParseNodeOptionsEnvVarBinding: the words, or the first error thrown as a plain Error. */
    parseNodeOptionsEnvVar(value: unknown): string[] {
      const { words, error } = parseNodeOptionsEnvVar(String(value));
      if (error !== undefined) throw new Error(error);
      return words;
    },
    types: OPTION_TYPES,
    getCLIOptionsValues: () => optionValues(rt.config.options),
    getCLIOptionsInfo: () => ({
      options: new Map(
        CLI_OPTIONS.map((option) => [
          option.name,
          {
            helpText: option.helpText,
            envVarSettings: option.envVarSettings,
            type: TYPE_CODE[option.type] ?? 0,
            defaultIsTrue: option.defaultIsTrue
          }
        ])
      ),
      aliases: new Map(CLI_ALIASES.map(([name, expansion]) => [name, [...expansion]]))
    }),
    getOptionsAsFlags: () => [],
    getEmbedderOptions: () => ({
      shouldNotRegisterESMLoader: false,
      noGlobalSearchPaths: false,
      noBrowserGlobals: false,
      hasEmbedderPreload: false
    }),
    getEnvOptionsInputType: () => new Map(),
    getNamespaceOptionsInputType: () => new Map()
  };
}

export function mksnapshotBinding(): BindingObject {
  return {
    anonymousMainPath: "__node_anonymous_main",
    isBuildingSnapshotBuffer: new Uint8Array(1),
    setSerializeCallback() {},
    setDeserializeCallback() {},
    setDeserializeMainFunction() {}
  };
}

/** What a binding needs to report a PerformanceEntry (node_perf.h PerformanceEntry::Notify). */
export type PerformanceEntries = {
  /** Whether an observer of `type` (a PERFORMANCE_ENTRY_TYPES name) exists. */
  readonly observed: (type: (typeof PERFORMANCE_ENTRY_TYPES)[number]) => boolean;
  /** Calls lib/'s observerCallback; `start` is a host clock time in milliseconds. */
  readonly notify: (
    name: string,
    type: string,
    start: number,
    duration: number,
    details: Record<string, unknown>
  ) => void;
};

const performanceEntriesOf = new WeakMap<Runtime, PerformanceEntries>();

/** The runtime's PerformanceEntry reporter, once lib/ has loaded internalBinding('performance'). */
export function performanceEntries(rt: Runtime): PerformanceEntries | undefined {
  return performanceEntriesOf.get(rt);
}

export function performanceBinding(rt: Runtime, startNow: number): BindingObject {
  const { clock } = rt.host;
  const milestones = new Float64Array(PERFORMANCE_MILESTONES.length).fill(-1);
  const index = (name: (typeof PERFORMANCE_MILESTONES)[number]): number => PERFORMANCE_MILESTONES.indexOf(name);
  const hrtimeNs = (now: number): number => (clock.timeOrigin + now) * 1e6;
  milestones[index("TIME_ORIGIN")] = hrtimeNs(startNow);
  milestones[index("TIME_ORIGIN_TIMESTAMP")] = (clock.timeOrigin + startNow) * 1e3;
  milestones[index("ENVIRONMENT")] = hrtimeNs(startNow);
  milestones[index("NODE_START")] = hrtimeNs(startNow);
  milestones[index("V8_START")] = hrtimeNs(startNow);
  const constants: Record<string, number> = {
    NODE_PERFORMANCE_GC_MAJOR: 4,
    NODE_PERFORMANCE_GC_MINOR: 1,
    NODE_PERFORMANCE_GC_MINOR_MARK_SWEEP: 2,
    NODE_PERFORMANCE_GC_INCREMENTAL: 8,
    NODE_PERFORMANCE_GC_WEAKCB: 16,
    NODE_PERFORMANCE_GC_FLAGS_NO: 0,
    NODE_PERFORMANCE_GC_FLAGS_CONSTRUCT_RETAINED: 2,
    NODE_PERFORMANCE_GC_FLAGS_FORCED: 4,
    NODE_PERFORMANCE_GC_FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING: 8,
    NODE_PERFORMANCE_GC_FLAGS_ALL_AVAILABLE_GARBAGE: 16,
    NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY: 32,
    NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE: 64
  };
  PERFORMANCE_MILESTONES.forEach((name, i) => (constants[`NODE_PERFORMANCE_MILESTONE_${name}`] = i));
  PERFORMANCE_ENTRY_TYPES.forEach((name, i) => (constants[`NODE_PERFORMANCE_ENTRY_TYPE_${name}`] = i));
  const observerCounts = new Uint32Array(PERFORMANCE_ENTRY_TYPES.length);
  const uvMetricsBuffer = new Float64Array(3);
  const uvMetricsBigIntBuffer = new BigUint64Array(3);
  let observerCallback: unknown;
  performanceEntriesOf.set(rt, {
    observed: (type) => (observerCounts[PERFORMANCE_ENTRY_TYPES.indexOf(type)] ?? 0) > 0,
    notify: (name, type, start, duration, details) => {
      const callback = observerCallback;
      // MakeSyncCallback on the global object, with no resource of its own.
      if (isCallable(callback))
        rt.loop.callback(null, () =>
          Reflect.apply(callback, undefined, [name, type, start - startNow, duration, details])
        );
    }
  });
  return {
    milestones,
    observerCounts,
    constants,
    now: () => clock.now() - startNow,
    markBootstrapComplete() {
      milestones[index("BOOTSTRAP_COMPLETE")] = hrtimeNs(clock.now());
    },
    markLoopStart() {
      milestones[index("LOOP_START")] = hrtimeNs(clock.now());
    },
    setupObservers(callback: unknown) {
      observerCallback = callback;
    },
    // Node 26 reconciles GC tracking with the observer counts in one call; the engine reports no GC here.
    updateGarbageCollectionTracking() {},
    notify() {},
    loopIdleTime: () => 0,
    // Node 26 UvMetricsInfo fills these with loop_count, events, events_waiting; the layer's loop keeps none.
    uvMetricsBuffer,
    uvMetricsBigIntBuffer,
    uvMetricsInfo() {
      uvMetricsBuffer.fill(0);
      uvMetricsBigIntBuffer.fill(0n);
    },
    ...histogramClasses(() => BigInt(Math.round(hrtimeNs(clock.now()))))
  };
}

/**
 * A Node built with the inspector that no debugger has attached to: `url()` is undefined and
 * nothing is enabled. Opening one or connecting a session needs a V8 inspector, which a worker
 * cannot reach, so those members stay absent and throw when called.
 */
export function inspectorBinding(): BindingObject {
  return {
    isEnabled: () => false,
    url: () => undefined,
    waitForDebugger: () => false,
    console: {},
    consoleCall: (_inspectorMethod: unknown, nodeMethod: (...args: unknown[]) => unknown, ...args: unknown[]) =>
      nodeMethod(...args),
    setConsoleExtensionInstaller() {},
    registerAsyncHook() {},
    setupNetworkTracking() {},
    emitProtocolEvent() {}
  };
}

export function asyncContextFrameBinding(): BindingObject {
  return {
    getContinuationPreservedEmbedderData: asyncContextFrame.get,
    setContinuationPreservedEmbedderData: asyncContextFrame.set
  };
}

/**
 * src/node_diagnostics_channel.cc. No native module here links a channel, so linkNativeChannel never
 * calls back, no channel gets an index, and the status notifications have no callback to reach.
 */
export function diagnosticsChannelBinding(): BindingObject {
  return {
    subscribers: new Uint32Array(1024),
    linkNativeChannel() {},
    notifyChannelActive() {},
    notifyChannelInactive() {}
  };
}

/**
 * src/permission/permission.cc without --permission, which the layer does not run: every scope is
 * granted, and Node 26's drop() has no permission node to narrow. An empty reference is still refused.
 */
export function permissionBinding(): BindingObject {
  return {
    has: () => true,
    drop(_scope: unknown, reference?: unknown) {
      if (reference === undefined || reference === null) return;
      const length =
        typeof reference === "string"
          ? new TextEncoder().encode(reference).byteLength
          : ArrayBuffer.isView(reference)
            ? reference.byteLength
            : String(reference).length;
      if (length === 0)
        throw codedError(TypeError, "ERR_INVALID_ARG_VALUE", 'The "reference" argument must not be empty');
    }
  };
}

export function credentialsBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  return {
    safeGetenv: (key: string) => rt.config.env[key],
    getTempDir: () => rt.config.env["TMPDIR"] ?? "/tmp",
    implementsPosixCredentials: true,
    getuid: () => sys.getuid(),
    geteuid: () => sys.geteuid(),
    getgid: () => sys.getgid(),
    getegid: () => sys.getegid(),
    getgroups: () => [sys.getgid()]
  };
}
