// Every binding Node's lib/ asks for, as implemented or as a stub naming the unit that fills it.
import type { BindingObject, BindingSpec } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { bufferBinding, encodingBinding, stringDecoderBinding } from "./buffer.ts";
import {
  asyncContextFrameBinding,
  asyncWrapBinding,
  builtinsBinding,
  configBinding,
  credentialsBinding,
  diagnosticsChannelBinding,
  errorsBinding,
  mksnapshotBinding,
  optionsBinding,
  performanceBinding,
  symbolsBinding,
  taskQueueBinding,
  timersBinding,
  traceEventsBinding,
  typesBinding,
  utilBinding
} from "./core.ts";
import { childBindings } from "./child.ts";
import { cryptoBinding } from "./crypto.ts";
import { fsBinding, fsDirBinding } from "./fs.ts";
import { messagingBinding } from "./messaging.ts";
import { contextifyBinding, moduleWrapBinding, modulesBinding } from "./modules.ts";
import type { ResourceProbe } from "./process.ts";
import { constantsBinding, osBinding, processMethodsBinding, signalWrapBinding, uvBinding } from "./process.ts";
import { streamBindings } from "./stream.ts";
import { urlBinding } from "./url.ts";
import { wasiBinding } from "./wasi.ts";
import { workerBinding } from "./worker.ts";
import { zlibBinding } from "./zlib.ts";

export type BindingHooks = {
  readonly onFatal: (error: unknown, fromPromise: boolean) => void;
  readonly onStackEnhancers: (before: unknown, after: unknown) => void;
  readonly probe: ResourceProbe;
  readonly startNow: number;
  /** native/node-native.wasm, compiled; each binding that needs it instantiates its own copy. */
  readonly native: WebAssembly.Module;
};

const LATER = {
  net: "sockets arrive with the kernel's socket syscalls (design 9.1)",
  crypto: "ciphers, signatures, key objects, KDFs, X.509, and WebCrypto are the next crypto unit (design 8.5)",
  tls: "TLS needs a TLS stack bridged to the kernel's sockets (design 8.5)",
  worker: "worker_threads needs a kernel task and channel per thread (design 7.1)",
  engine: "this needs V8 APIs that a worker cannot reach",
  esm: "the ES module loader is another unit (design 8.5)",
  watch: "file watching needs inotify in the kernel",
  inspector: "there is no inspector in a worker",
  unsupported: "not part of the Node layer yet"
} as const;

const stub = (reason: string, members?: () => BindingObject): BindingSpec =>
  members === undefined ? { kind: "stub", reason } : { kind: "stub", reason, members };

/** HTTP methods as llhttp lists them; _http_common reads these at load. */
const HTTP_METHODS = [
  "DELETE", "GET", "HEAD", "POST", "PUT", "CONNECT", "OPTIONS", "TRACE", "COPY", "LOCK", "MKCOL", "MOVE", "PROPFIND", "PROPPATCH",
  "SEARCH", "UNLOCK", "BIND", "REBIND", "UNBIND", "ACL", "REPORT", "MKACTIVITY", "CHECKOUT", "MERGE", "M-SEARCH", "NOTIFY",
  "SUBSCRIBE", "UNSUBSCRIBE", "PATCH", "PURGE", "MKCALENDAR", "LINK", "UNLINK", "SOURCE", "QUERY"
];

export function bindingSpecs(rt: Runtime, hooks: BindingHooks): ReadonlyMap<string, BindingSpec> {
  const implemented = (create: () => BindingObject): BindingSpec => ({ kind: "implemented", create });
  let streams: ReturnType<typeof streamBindings> | undefined;
  const stream = (): ReturnType<typeof streamBindings> => (streams ??= streamBindings(rt));
  let child: ReturnType<typeof childBindings> | undefined;
  const children = (): ReturnType<typeof childBindings> => (child ??= childBindings(rt));
  const errors = errorsBinding(hooks.onFatal);
  errors["setEnhanceStackForFatalException"] = hooks.onStackEnhancers;

  return new Map<string, BindingSpec>([
    ["builtins", implemented(() => builtinsBinding(rt))],
    ["errors", implemented(() => errors)],
    ["symbols", implemented(() => symbolsBinding(rt))],
    ["types", implemented(typesBinding)],
    ["util", implemented(() => utilBinding(rt))],
    ["async_wrap", implemented(asyncWrapBinding)],
    ["task_queue", implemented(() => taskQueueBinding(rt))],
    ["timers", implemented(() => timersBinding(rt))],
    ["trace_events", implemented(traceEventsBinding)],
    ["config", implemented(configBinding)],
    ["options", implemented(() => optionsBinding(rt))],
    ["mksnapshot", implemented(mksnapshotBinding)],
    ["performance", implemented(() => performanceBinding(rt, hooks.startNow))],
    ["worker", implemented(() => workerBinding(rt))],
    ["async_context_frame", implemented(asyncContextFrameBinding)],
    ["diagnostics_channel", implemented(diagnosticsChannelBinding)],
    ["messaging", implemented(() => messagingBinding(rt))],
    ["credentials", implemented(() => credentialsBinding(rt))],
    ["process_methods", implemented(() => processMethodsBinding(rt, hooks.probe, hooks.startNow))],
    ["os", implemented(() => osBinding(rt))],
    ["uv", implemented(uvBinding)],
    ["constants", implemented(constantsBinding)],
    ["buffer", implemented(() => bufferBinding(rt))],
    ["string_decoder", implemented(stringDecoderBinding)],
    ["encoding_binding", implemented(() => encodingBinding(rt))],
    ["url", implemented(() => urlBinding(rt))],
    ["fs", implemented(() => fsBinding(rt))],
    ["fs_dir", implemented(() => fsDirBinding(rt))],
    ["modules", implemented(() => modulesBinding(rt))],
    ["contextify", implemented(() => contextifyBinding(rt))],
    ["module_wrap", implemented(() => moduleWrapBinding(rt))],
    ["stream_wrap", implemented(() => stream().stream_wrap)],
    ["pipe_wrap", implemented(() => stream().pipe_wrap)],
    ["tty_wrap", implemented(() => stream().tty_wrap)],
    ["signal_wrap", implemented(() => signalWrapBinding(rt))],
    ["permission", implemented(() => ({ has: () => true }))],
    ["wasm_web_api", implemented(() => ({ setImplementation() {} }))],
    ["report", implemented(() => ({ shouldReportOnUncaughtException: () => false }))],
    ["inspector", implemented(() => ({ isEnabled: () => false, consoleCall: (_inspectorMethod: unknown, nodeMethod: (...args: unknown[]) => unknown, ...args: unknown[]) => nodeMethod(...args) }))],
    [
      "fs_event_wrap",
      implemented(() => ({
        // fs.watch turns a negative start() result into a UVException: ENOSYS until inotify exists.
        FSEvent: class FSEvent {
          initialized = false;
          owner_symbol: unknown = undefined;
          start(): number {
            return -38;
          }
          close(): void {}
          ref(): void {}
          unref(): void {}
          getAsyncId(): number {
            return -1;
          }
        }
      }))
    ],
    ["process_wrap", implemented(() => children().process_wrap)],
    ["spawn_sync", implemented(() => children().spawn_sync)],
    ["tcp_wrap", stub(LATER.net, () => ({ constants: { SOCKET: 0, SERVER: 1, UV_TCP_IPV6ONLY: 1, UV_TCP_REUSEPORT: 2 } }))],
    ["udp_wrap", stub(LATER.net, () => ({ constants: { UV_UDP_IPV6ONLY: 1, UV_UDP_REUSEADDR: 4, UV_UDP_REUSEPORT: 64 } }))],
    ["cares_wrap", stub(LATER.net, () => ({ AF_INET: 2, AF_INET6: 10, AF_UNSPEC: 0, AI_ADDRCONFIG: 0x20, AI_ALL: 0x10, AI_V4MAPPED: 0x8, DNS_ORDER_VERBATIM: 0, DNS_ORDER_IPV4_FIRST: 1, DNS_ORDER_IPV6_FIRST: 2 }))],
    ["http_parser", stub(LATER.net, () => ({ methods: [...HTTP_METHODS], allMethods: [...HTTP_METHODS] }))],
    ["js_stream", stub(LATER.net)],
    ["js_udp_wrap", stub(LATER.net)],
    ["stream_pipe", stub(LATER.net)],
    ["block_list", stub(LATER.net, () => ({ AF_INET: 2, AF_INET6: 10 }))],
    ["tls_wrap", stub(LATER.tls)],
    ["crypto", { kind: "implemented", create: () => cryptoBinding(rt, hooks.native), gaps: LATER.crypto }],
    ["zlib", implemented(() => zlibBinding(rt, hooks.native))],
    ["http2", stub(LATER.net)],
    ["quic", stub(LATER.net)],
    // node:test builds a DefaultSerializer at load and takes the V8 header from it (version 15:
    // 0xFF 0x0F); every other method is a stub.
    ["serdes", stub(LATER.engine, () => ({
        Serializer: class Serializer {
          #bytes: number[] = [];
          _setTreatArrayBufferViewsAsHostObjects(): void {}
          writeHeader(): void {
            this.#bytes.push(0xff, 0x0f);
          }
          releaseBuffer(): Uint8Array {
            const out = Uint8Array.from(this.#bytes);
            this.#bytes = [];
            return out;
          }
        },
        Deserializer: class Deserializer {}
      }))],
    ["heap_utils", stub(LATER.engine)],
    ["v8", stub(LATER.engine, () => ({ cachedDataVersionTag: () => 0, setFlagsFromString() {}, setHeapSnapshotNearHeapLimit() {} }))],
    ["internal_only_v8", stub(LATER.engine)],
    ["profiler", stub(LATER.inspector)],
    ["watchdog", stub(LATER.engine)],
    ["cjs_lexer", stub(LATER.esm)],
    ["blob", stub(LATER.unsupported)],
    ["locks", stub(LATER.worker, () => ({ LOCK_MODE_SHARED: "shared", LOCK_MODE_EXCLUSIVE: "exclusive", LOCK_STOLEN_ERROR: "LOCK_STOLEN" }))],
    ["url_pattern", stub(LATER.unsupported)],
    ["icu", stub(LATER.unsupported)],
    ["sea", stub(LATER.unsupported, () => ({ isSea: () => false, isExperimentalSeaWarningNeeded: () => false }))],
    ["webstorage", stub(LATER.unsupported)],
    ["wasi", implemented(() => wasiBinding(rt))],
    ["sqlite", stub(LATER.unsupported)]
  ]);
}
