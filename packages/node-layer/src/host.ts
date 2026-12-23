import { GLOBAL_INTERFACES } from "./generated/node-data.ts";

/**
 * What the worker gives the layer, captured before Node's bootstrap replaces the globals it
 * shares names with (`setTimeout`, `TextDecoder`, `MessageChannel`, `URL`, `process`).
 */
export type HostClock = {
  /** Monotonic milliseconds, as `performance.now()`. */
  readonly now: () => number;
  /** Wall-clock milliseconds at `now() === 0`, as `performance.timeOrigin`. */
  readonly timeOrigin: number;
};

export type HostTimer = { readonly cancel: () => void };

/**
 * The engine's message ports, which the layer hands to Node as its own: a port the engine created
 * keeps working when Node's prototype replaces the engine's, and it still transfers.
 */
export type HostPorts = {
  /** Two entangled ports. */
  readonly channel: () => readonly [object, object];
  /** An endpoint of the engine's broadcast channel `name`, reaching every thread of the origin that joined it. */
  readonly broadcast: (name: string) => object;
  readonly isPort: (value: unknown) => boolean;
  /** @throws the engine's `DOMException` when `data` cannot be cloned or `transfer` holds what cannot move. */
  readonly post: (endpoint: object, data: unknown, transfer: readonly object[]) => void;
  /** Starts delivery; messages wait in the engine until then and travel with a transferred port. */
  readonly start: (endpoint: object) => void;
  readonly close: (endpoint: object) => void;
  readonly listen: (
    endpoint: object,
    onMessage: (data: unknown, ports: readonly object[]) => void,
    onError: () => void
  ) => void;
  /** The engine's structured clone with transfer, for a message between two ends in this thread. */
  readonly clone: (value: unknown, transfer: readonly object[]) => unknown;
};

export type Host = {
  readonly clock: HostClock;
  /** Undefined in a Node worker, whose ports are Node's own and not the engine's. */
  readonly ports: HostPorts | undefined;
  readonly setTimer: (callback: () => void, ms: number) => HostTimer;
  /** Runs `callback` as its own macrotask, after the microtask queue has drained. */
  readonly macrotask: (callback: () => void) => void;
  readonly queueMicrotask: (callback: () => void) => void;
  readonly structuredClone: <T>(value: T, options?: StructuredSerializeOptions) => T;
  readonly encoder: TextEncoder;
  readonly URL: typeof URL;
  readonly atob: (data: string) => string;
  readonly btoa: (data: string) => string;
  /**
   * The engine's own SubtleCrypto (a browser worker's or a Node worker's), which Node's bootstrap
   * replaces on the global with its lib/ one; undefined where the engine has none (an insecure context).
   */
  readonly subtle: HostSubtle | undefined;
};

/** The SubtleCrypto calls the layer makes in the engine, with their `this` bound. */
export type HostSubtle = Pick<SubtleCrypto, "importKey" | "encrypt" | "decrypt">;

/** Captures the web APIs both kinds of worker share; call before the guest bootstrap runs. */
export function captureHost(): Host {
  const {
    performance,
    setTimeout,
    clearTimeout,
    MessageChannel,
    TextEncoder,
    URL,
    atob,
    btoa,
    queueMicrotask,
    structuredClone
  } = globalThis;
  const clock: HostClock = { now: () => performance.now(), timeOrigin: performance.timeOrigin };
  const engineSubtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  const channel = new MessageChannel();
  const pending: (() => void)[] = [];
  channel.port1.onmessage = () => {
    const next = pending.shift();
    if (next !== undefined) next();
  };
  return {
    clock,
    ports: typeof process === "object" && typeof process.versions?.node === "string" ? undefined : enginePorts(),
    setTimer(callback, ms) {
      const id = setTimeout(callback, ms);
      return { cancel: () => clearTimeout(id) };
    },
    macrotask(callback) {
      pending.push(callback);
      channel.port2.postMessage(null);
    },
    queueMicrotask: (callback) => queueMicrotask(callback),
    structuredClone: (value, options) => structuredClone(value, options),
    encoder: new TextEncoder(),
    URL,
    atob: (data) => atob(data),
    btoa: (data) => btoa(data),
    subtle:
      engineSubtle === undefined
        ? undefined
        : {
            importKey: engineSubtle.importKey.bind(engineSubtle) as SubtleCrypto["importKey"],
            encrypt: engineSubtle.encrypt.bind(engineSubtle),
            decrypt: engineSubtle.decrypt.bind(engineSubtle)
          }
  };
}

/** The browser's ports, called through methods taken before any guest code can replace them. */
function enginePorts(): HostPorts {
  const { MessageChannel, MessagePort, BroadcastChannel, EventTarget } = globalThis;
  const portPost = MessagePort.prototype.postMessage;
  const portStart = MessagePort.prototype.start;
  const portClose = MessagePort.prototype.close;
  const broadcastPost = BroadcastChannel.prototype.postMessage;
  const broadcastClose = BroadcastChannel.prototype.close;
  const addListener = EventTarget.prototype.addEventListener;
  const { structuredClone } = globalThis;
  // A brand check: the layer replaces a port's prototype, so its tag no longer says what it is.
  const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage")?.get;
  const isPort = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null || onmessage === undefined) return false;
    try {
      Reflect.apply(onmessage, value, []);
      return true;
    } catch {
      return false;
    }
  };
  return {
    channel() {
      const { port1, port2 } = new MessageChannel();
      return [port1, port2];
    },
    broadcast: (name) => new BroadcastChannel(name),
    isPort,
    post(endpoint, data, transfer) {
      if (isPort(endpoint)) Reflect.apply(portPost, endpoint, [data, transfer]);
      else Reflect.apply(broadcastPost, endpoint, [data]);
    },
    start(endpoint) {
      if (isPort(endpoint)) Reflect.apply(portStart, endpoint, []);
    },
    close(endpoint) {
      Reflect.apply(isPort(endpoint) ? portClose : broadcastClose, endpoint, []);
    },
    listen(endpoint, onMessage, onError) {
      Reflect.apply(addListener, endpoint, ["message", (event: MessageEvent) => onMessage(event.data, event.ports)]);
      Reflect.apply(addListener, endpoint, ["messageerror", () => onError()]);
    },
    clone: (value, transfer) => structuredClone(value, { transfer: transfer as Transferable[] })
  };
}

/**
 * A worker global's own members are the browser's API (WebIDL puts a global interface's members
 * on the object itself); the enumerable ones are its attributes and operations, which Node's
 * global does not have and guest code sniffs or writes: `Object.assign(globalThis, { self })`
 * throws on the read-only `self`, a guest `onmessage` would take the host's messages, and Node's
 * own tests count every unknown enumerable global as a leak. `postMessage` and `close` are the
 * non-enumerable exceptions. Of the interface objects (constructors) only those Node has stay: a
 * library that finds `WorkerGlobalScope` goes on to read `self`, and one that finds
 * `XMLHttpRequest` sends its requests past the kernel's network.
 */
const WORKER_SCOPE_EXTRA = ["postMessage", "close", "importScripts"] as const;
const NODE_INTERFACES = new Set(GLOBAL_INTERFACES);
/** An interface object of the browser's that Node has no counterpart of; the layer's own globals start in lower case. */
const browserOnly = (name: string): boolean => /^[A-Z]/u.test(name) && !NODE_INTERFACES.has(name);

/**
 * Removes the worker scope's own API from the global; call after the runner captured what it posts
 * with. Down to EventTarget.prototype members are deleted (`self` lives on WorkerGlobalScope's
 * prototype). EventTarget's and Object's are shared with every engine object the layer still
 * drives, so there they only stop being enumerable, which is what `for...in` over the global sees.
 */
export function hideWorkerScope(): void {
  let shared = false;
  for (let owner: object | null = globalThis; owner !== null; owner = Object.getPrototypeOf(owner)) {
    shared ||= owner === EventTarget.prototype || owner === Object.prototype;
    for (const name of Reflect.ownKeys(owner)) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name);
      if (descriptor?.configurable !== true) continue;
      const extra =
        typeof name === "string" &&
        ((WORKER_SCOPE_EXTRA as readonly string[]).includes(name) || (owner === globalThis && browserOnly(name)));
      if (!shared && (descriptor.enumerable === true || extra)) Reflect.deleteProperty(owner, name);
      else if (shared && descriptor.enumerable === true) Object.defineProperty(owner, name, { enumerable: false });
    }
  }
}

/**
 * Under a host Node, the guest shares the host worker's global, where the host's own
 * pre_execution.js setupWebStorage defined Storage, localStorage and sessionStorage (Node 26 turns
 * --experimental-webstorage on by default). The layer is a Node 26 built without SQLite, whose
 * option is off and whose global has none of them, so they go before the guest bootstraps.
 */
export function hideHostWebStorage(): void {
  for (const name of ["Storage", "localStorage", "sessionStorage"]) {
    if (Object.getOwnPropertyDescriptor(globalThis, name)?.configurable === true)
      Reflect.deleteProperty(globalThis, name);
  }
}
