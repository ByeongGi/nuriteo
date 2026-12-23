// Every binding Node's lib/ asks for, as implemented or as a stub naming the unit that fills it.
import { Native } from "../native.ts";
import type { BindingObject, BindingSpec } from "../registry.ts";
import { requireBuiltin } from "../runtime.ts";
import type { Runtime } from "../runtime.ts";
import { blobBinding } from "./blob.ts";
import { bufferBinding, encodingBinding, stringDecoderBinding } from "./buffer.ts";
import { caresBinding } from "./cares.ts";
import type { NetworkMode } from "./cares.ts";
import {
  asyncContextFrameBinding,
  asyncWrapBinding,
  builtinsBinding,
  configBinding,
  credentialsBinding,
  diagnosticsChannelBinding,
  errorsBinding,
  inspectorBinding,
  mksnapshotBinding,
  optionsBinding,
  performanceBinding,
  permissionBinding,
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
import { fsEventBinding } from "./fs-event.ts";
import { httpParserBinding } from "./http-parser.ts";
import { jsStreamBinding } from "./js-stream.ts";
import { http2Binding } from "./http2.ts";
import { messagingBinding } from "./messaging.ts";
import { contextifyBinding, moduleWrapBinding, modulesBinding } from "./modules.ts";
import type { ResourceProbe } from "./process.ts";
import {
  constantsBinding,
  heapStatisticsMembers,
  osBinding,
  processMethodsBinding,
  reportBinding,
  signalWrapBinding,
  uvBinding
} from "./process.ts";
import { ipcSerdesBinding, serdesBinding } from "./serdes.ts";
import { streamBindings } from "./stream.ts";
import { streamPipeBinding } from "./stream-pipe.ts";
import { tcpBinding } from "./tcp.ts";
import { tlsWrapBinding } from "./tls-wrap.ts";
import { udpBinding } from "./udp.ts";
import { urlBinding } from "./url.ts";
import { wasiBinding } from "./wasi.ts";
import { workerBinding } from "./worker.ts";
import { zlibBinding } from "./zlib.ts";

export type BindingHooks = {
  readonly onFatal: (error: unknown, fromPromise: boolean) => void;
  readonly onStackEnhancers: (before: unknown, after: unknown) => void;
  readonly probe: ResourceProbe;
  readonly startNow: number;
  /** native/node-native.wasm, compiled; the runtime's bindings share one instance, made when the first needs it. */
  readonly native: WebAssembly.Module;
  /** Whether the host relays outbound connections; see cares.ts. */
  readonly network: NetworkMode;
};

const LATER = {
  net: "the net unit gives Node TCP, Unix sockets, UDP, HTTP/1, and offline DNS; this binding is not part of it yet",
  quic: "QUIC needs UDP sockets with TLS 1.3 in the layer; HTTP/2 is internalBinding('http2')",
  crypto:
    "engines cannot load in the layer's OpenSSL (no dynamic loading in wasm), and a few members are still missing (design 8.5)",
  worker: "worker_threads needs a kernel task and channel per thread (design 8.7)",
  engine: "this needs V8 APIs that a worker cannot reach",
  esm: "the ES module loader is another unit (design 8.5)",
  watch: "file watching needs inotify in the kernel",
  inspector: "there is no inspector in a worker",
  unsupported: "not part of the Node layer yet"
} as const;

const stub = (reason: string, members?: () => BindingObject): BindingSpec =>
  members === undefined ? { kind: "stub", reason } : { kind: "stub", reason, members };

export function bindingSpecs(rt: Runtime, hooks: BindingHooks): ReadonlyMap<string, BindingSpec> {
  const implemented = (create: () => BindingObject): BindingSpec => ({ kind: "implemented", create });
  let streams: ReturnType<typeof streamBindings> | undefined;
  const stream = (): ReturnType<typeof streamBindings> => (streams ??= streamBindings(rt));
  let child: ReturnType<typeof childBindings> | undefined;
  const children = (): ReturnType<typeof childBindings> => (child ??= childBindings(rt));
  let instance: Native | undefined;
  const native = (): Native =>
    (instance ??= new Native(hooks.native, {}, (into) => {
      for (let at = 0; at < into.byteLength;) {
        const bytes = rt.kernel.sys.getrandom(into.byteLength - at, 0);
        into.set(bytes, at);
        at += bytes.byteLength;
      }
    }));
  const errors = errorsBinding(hooks.onFatal);
  errors["setEnhanceStackForFatalException"] = hooks.onStackEnhancers;

  return new Map<string, BindingSpec>([
    ["builtins", implemented(() => builtinsBinding(rt))],
    ["errors", implemented(() => errors)],
    ["symbols", implemented(() => symbolsBinding(rt))],
    ["types", implemented(typesBinding)],
    ["util", implemented(() => utilBinding(rt))],
    ["async_wrap", implemented(() => asyncWrapBinding(rt))],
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
    ["permission", implemented(permissionBinding)],
    ["wasm_web_api", implemented(() => ({ setImplementation() {} }))],
    ["report", implemented(() => reportBinding(rt))],
    ["inspector", { kind: "implemented", create: inspectorBinding, gaps: LATER.inspector }],
    ["fs_event_wrap", implemented(() => fsEventBinding(rt))],
    ["process_wrap", implemented(() => children().process_wrap)],
    ["spawn_sync", implemented(() => children().spawn_sync)],
    ["tcp_wrap", implemented(() => tcpBinding(rt))],
    ["udp_wrap", implemented(() => udpBinding(rt))],
    ["cares_wrap", implemented(() => caresBinding(rt, hooks.network))],
    ["http_parser", implemented(() => httpParserBinding(rt, native()))],
    ["js_stream", implemented(() => jsStreamBinding(rt))],
    ["js_udp_wrap", stub(LATER.net)],
    ["stream_pipe", implemented(() => streamPipeBinding(rt))],
    ["block_list", stub(LATER.net, () => ({ AF_INET: 2, AF_INET6: 10 }))],
    ["tls_wrap", implemented(() => tlsWrapBinding(rt, native))],
    ["crypto", { kind: "implemented", create: () => cryptoBinding(rt, native()), gaps: LATER.crypto }],
    ["zlib", implemented(() => zlibBinding(rt, native()))],
    // undici, which npm bundles, loads node:http2 whether or not it speaks HTTP/2: the binding makes node-native.wasm only for a session.
    ["http2", implemented(() => http2Binding(rt, native))],
    ["quic", stub(LATER.quic)],
    ["serdes", implemented(() => serdesBinding((id) => requireBuiltin(rt, id)))],
    [
      "ipc_serdes",
      implemented(() =>
        ipcSerdesBinding(
          serdesBinding((id) => requireBuiltin(rt, id)),
          (id) => requireBuiltin(rt, id)
        )
      )
    ],
    ["heap_utils", stub(LATER.engine)],
    [
      "v8",
      stub(LATER.engine, () => ({
        cachedDataVersionTag: () => 0,
        setFlagsFromString() {},
        setHeapSnapshotNearHeapLimit() {},
        ...heapStatisticsMembers(hooks.probe),
        // node_v8.cc's v8::HeapProfiler::SamplingFlags, which Node 26's heap profile options use.
        kSamplingNoFlags: 0,
        kSamplingForceGC: 1,
        kSamplingIncludeObjectsCollectedByMajorGC: 2,
        kSamplingIncludeObjectsCollectedByMinorGC: 4
      }))
    ],
    ["internal_only_v8", stub(LATER.engine)],
    ["profiler", stub(LATER.inspector)],
    ["watchdog", stub(LATER.engine)],
    ["cjs_lexer", stub(LATER.esm)],
    ["blob", implemented(() => blobBinding(rt))],
    [
      "locks",
      stub(LATER.worker, () => ({
        LOCK_MODE_SHARED: "shared",
        LOCK_MODE_EXCLUSIVE: "exclusive",
        LOCK_STOLEN_ERROR: "LOCK_STOLEN"
      }))
    ],
    ["url_pattern", stub(LATER.unsupported)],
    ["icu", stub(LATER.unsupported)],
    // Not a single executable: Node 26's VFS probes answer false, and mainCodePath is left unset.
    [
      "sea",
      stub(LATER.unsupported, () => ({
        isSea: () => false,
        isExperimentalSeaWarningNeeded: () => false,
        isVfsEnabled: () => false,
        isVfsArchiveEnabled: () => false
      }))
    ],
    ["webstorage", stub(LATER.unsupported)],
    ["wasi", implemented(() => wasiBinding(rt))],
    ["sqlite", stub(LATER.unsupported)]
  ]);
}
