/**
 * The kernel frame: the document on a project's runtime origin that runs the project's kernel,
 * its process workers, module service and OPFS store, away from the app's origin and site. It
 * answers the app page that embeds it over one MessagePort (kernel-frame-protocol.ts) and nothing
 * else. Bundled to kernel-runtime/<revision>/kernel-frame.js by tooling/build-kernel-runtime-assets.ts.
 */
import { KernelWorkbench, WorkbenchError } from "@nuriteo/browser-host/kernel";
import type { KernelTerminal, WorkbenchAssets, WorkbenchFailure } from "@nuriteo/browser-host/kernel";

import {
  FRAME_PROTOCOL_VERSION,
  FRAME_READY,
  isConnect,
  ownedBytes,
  parseRequest,
  ProtocolError
} from "#src/runtime/kernel/kernel-frame-protocol.ts";
import type { FrameEvent, FrameRequest } from "#src/runtime/kernel/kernel-frame-protocol.ts";
import {
  KERNEL_RUNTIME_FILES,
  KERNEL_RUNTIME_MANIFEST,
  KERNEL_RUNTIME_ROOT,
  parseKernelRuntimeManifest
} from "#src/runtime/kernel/kernel-runtime-assets.ts";
import { isKernelOnlyName } from "#src/runtime/kernel/workspace-sync.ts";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asFailure(error: unknown): WorkbenchFailure {
  return error instanceof WorkbenchError ? error.failure : { kind: "crashed", message: describe(error).slice(0, 4000) };
}

async function loadAssets(project: string): Promise<WorkbenchAssets> {
  const response = await fetch(KERNEL_RUNTIME_MANIFEST, { cache: "no-store" });
  const manifest = response.ok ? parseKernelRuntimeManifest(await response.json()) : null;
  if (manifest === null)
    throw new WorkbenchError({ kind: "assets", message: "the kernel runtime manifest is missing" });
  const base = new URL(`${KERNEL_RUNTIME_ROOT}/${manifest.revision}/`, location.origin);
  const url = (file: string) => new URL(file, base).href;
  const processWorker = new URL(KERNEL_RUNTIME_FILES.processWorker, base);
  // The module service worker's scope is this URL; the query keeps one project's guests off another's files.
  processWorker.searchParams.set("project", project);
  return {
    kernelWorker: url(KERNEL_RUNTIME_FILES.kernelWorker),
    kernelWasm: url(KERNEL_RUNTIME_FILES.kernelWasm),
    cpuEmulator: url(KERNEL_RUNTIME_FILES.cpuEmulator),
    processWorker: processWorker.href,
    nodeLib: url(KERNEL_RUNTIME_FILES.nodeLib),
    nodeNative: url(KERNEL_RUNTIME_FILES.nodeNative),
    moduleHelper: url(KERNEL_RUNTIME_FILES.moduleHelper),
    moduleServiceWorker: url(KERNEL_RUNTIME_FILES.moduleServiceWorker),
    npmImage: url(KERNEL_RUNTIME_FILES.npmImage),
    installTool: url(KERNEL_RUNTIME_FILES.installTool),
    programs: manifest.programs
  };
}

/** One app connection: the kernel it booted, its terminals and watches. */
class Session {
  readonly #port: MessagePort;
  readonly #terminals = new Map<number, KernelTerminal>();
  readonly #watches = new Map<number, () => Promise<void>>();
  #workbench: KernelWorkbench | undefined;
  #next = 1;

  constructor(port: MessagePort) {
    this.#port = port;
    port.addEventListener("message", (message) => this.#receive(message.data, message.ports));
    port.start();
  }

  /** A port travels in `transfer`, never in the event. */
  #post(event: FrameEvent, transfer: Transferable[] = []): void {
    this.#port.postMessage(event, transfer);
  }

  #receive(data: unknown, ports: readonly MessagePort[]): void {
    let request: FrameRequest;
    try {
      request = parseRequest(data, ports);
    } catch (error) {
      if (error instanceof ProtocolError) return;
      throw error;
    }
    if (!("id" in request)) {
      this.#fireAndForget(request);
      return;
    }
    this.#answer(request).then(
      ({ value, transfer }) => this.#post({ kind: "reply", id: request.id, ok: true, value }, transfer),
      (error: unknown) => this.#post({ kind: "reply", id: request.id, ok: false, failure: asFailure(error) })
    );
  }

  #running(): KernelWorkbench {
    if (this.#workbench === undefined) throw new Error("the kernel is not booted");
    return this.#workbench;
  }

  #fireAndForget(request: Exclude<FrameRequest, { id: number }>): void {
    switch (request.op) {
      case "invalidate":
        this.#workbench?.invalidateModules(request.change);
        return;
      case "terminal-input":
        this.#terminals.get(request.terminal)?.input(request.data);
        return;
      case "terminal-resize":
        this.#terminals.get(request.terminal)?.resize({ cols: request.cols, rows: request.rows });
        return;
      case "panic":
        this.#workbench?.injectPanic();
        return;
      default: {
        const exhaustive: never = request;
        throw new Error(`unhandled request ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  async #answer(
    request: Extract<FrameRequest, { id: number }>
  ): Promise<{ readonly value: unknown; readonly transfer: Transferable[] }> {
    const none = { value: null, transfer: [] };
    switch (request.op) {
      case "boot": {
        if (this.#workbench !== undefined) throw new Error("the kernel is already booted");
        const assets = await loadAssets(request.project);
        const workbench = await KernelWorkbench.open({
          assets,
          storage: request.storage === "persistent" ? { kind: "opfs", project: request.project } : { kind: "memory" },
          ...(request.packageCache === undefined ? {} : { packageCache: request.packageCache }),
          ...(request.gateway === undefined ? {} : { gateway: request.gateway })
        });
        this.#workbench = workbench;
        void workbench.died.then((message) => this.#post({ kind: "died", message: message.slice(0, 4000) }));
        workbench.onPortEvent((event) => this.#post({ kind: "port", event }));
        return none;
      }
      case "read": {
        const bytes = await this.#running().readFile(request.path);
        if (bytes === null) return none;
        const owned = ownedBytes(bytes);
        return { value: owned, transfer: [owned.buffer] };
      }
      case "write":
        await this.#running().writeFile(request.path, request.bytes, request.mode);
        return none;
      case "mkdir":
        await this.#running().makeDirectory(request.path);
        return none;
      case "remove":
        await this.#running().remove(request.path);
        return none;
      case "symlink":
        await this.#running().symlink(request.target, request.path);
        return none;
      case "list":
        return { value: await this.#running().listTree(request.root, isKernelOnlyName), transfer: [] };
      case "watch-tree":
      case "watch-entries": {
        const watch = this.#next++;
        const stop =
          request.op === "watch-tree"
            ? await this.#running().watchTree(request.root, isKernelOnlyName, (path) =>
                this.#post({ kind: "changed", watch, path })
              )
            : await this.#running().watchEntries(request.path, () => this.#post({ kind: "changed", watch }));
        this.#watches.set(watch, stop);
        return { value: watch, transfer: [] };
      }
      case "unwatch": {
        const stop = this.#watches.get(request.watch);
        this.#watches.delete(request.watch);
        await stop?.();
        return none;
      }
      case "terminal-open": {
        const terminal = await this.#running().openTerminal({
          cols: request.cols,
          rows: request.rows,
          cwd: request.cwd,
          env: request.env
        });
        const id = this.#next++;
        this.#terminals.set(id, terminal);
        terminal.onOutput((bytes) => {
          const owned = ownedBytes(bytes);
          this.#post({ kind: "output", terminal: id, bytes: owned }, [owned.buffer]);
        });
        void terminal.exited.then(
          (status) => this.#post({ kind: "exit", terminal: id, status }),
          () => undefined
        );
        return { value: id, transfer: [] };
      }
      case "terminal-close": {
        const terminal = this.#terminals.get(request.terminal);
        this.#terminals.delete(request.terminal);
        await terminal?.close();
        return none;
      }
      case "net": {
        const port = await this.#running().netPort(request.port);
        return { value: null, transfer: [port] };
      }
      case "signal":
        await this.#running().signal(request.pid, request.signal);
        return none;
      case "sync":
        await this.#running().sync();
        return none;
      case "stats": {
        const workbench = this.#running();
        const [heapBytes, counts] = await Promise.all([workbench.kernelHeapBytes(), workbench.processCount()]);
        return { value: { heapBytes, processes: counts.processes, runners: counts.runners }, transfer: [] };
      }
      case "close": {
        const workbench = this.#workbench;
        this.#workbench = undefined;
        for (const stop of this.#watches.values()) await stop().catch(() => undefined);
        this.#watches.clear();
        this.#terminals.clear();
        await workbench?.close();
        return none;
      }
      default: {
        const exhaustive: never = request;
        throw new Error(`unhandled request ${JSON.stringify(exhaustive)}`);
      }
    }
  }
}

/**
 * The app's origin, as the server named it in the frame's URL. The browser enforces it too: the
 * frame's CSP `frame-ancestors` admits only that origin, and `ancestorOrigins` must agree.
 */
function appOrigin(): string | undefined {
  if (window.parent === window) return undefined;
  const named = new URL(location.href).searchParams.get("app");
  if (named === null || !URL.canParse(named) || new URL(named).origin !== named) return undefined;
  const ancestors = location.ancestorOrigins;
  if (ancestors !== undefined && ancestors[0] !== named) return undefined;
  return named;
}

const app = appOrigin();
if (app !== undefined) {
  let connected = false;
  addEventListener("message", (event: MessageEvent) => {
    const port = event.ports[0];
    if (
      connected ||
      event.source !== window.parent ||
      event.origin !== app ||
      !isConnect(event.data) ||
      port === undefined
    )
      return;
    connected = true;
    new Session(port);
  });
  window.parent.postMessage({ kind: FRAME_READY, version: FRAME_PROTOCOL_VERSION }, app);
}
