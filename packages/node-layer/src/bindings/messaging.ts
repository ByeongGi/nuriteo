import type { HostPorts } from "../host.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";

/** What a port needs of its thread's runtime; it exists before the runtime does. */
export type PortContext = Pick<Runtime, "host" | "loop" | "perIsolateSymbols" | "perContextExports" | "privateSymbols">;

/**
 * Marks a message the layer sends between its own port ends; it is never dispatched to Node.
 * `close` closes the receiving end; `fin` is a thread's last message on a port, with its exit
 * code on the port it was started with.
 */
const CONTROL = "\u0000nuriteo-port";
type Control = { readonly [CONTROL]: "close" } | { readonly [CONTROL]: "fin"; readonly code?: number };

function control(data: unknown): Control | undefined {
  return typeof data === "object" && data !== null && Object.hasOwn(data, CONTROL) ? (data as Control) : undefined;
}

type Message = { readonly data: unknown; readonly ports: readonly object[]; readonly type: "message" | "messageerror" };

/**
 * One end as Node sees it. `queue` is Node's incoming queue: messages the engine delivered that
 * Node has not dispatched. The engine delivers only once `engineStarted`; until then messages
 * wait in the engine and travel with the port when it is transferred.
 */
type PortState = {
  readonly kind: "port" | "broadcast";
  readonly queue: Message[];
  engineStarted: boolean;
  receiving: boolean;
  refed: boolean;
  closed: boolean;
  dispatchQueued: boolean;
};

const nodeError = (Base: ErrorConstructor, code: string, message: string): Error => Object.assign(new Base(message), { code });

/**
 * Node's MessagePort, MessageChannel and BroadcastChannel over the engine's (design 7.1): each
 * Node port is an engine port with Node's prototype, so the engine clones and transfers it, and
 * SharedArrayBuffers, WebAssembly memories and modules cross threads as they do in Node.
 */
export class PortHub {
  /** The binding's `MessagePort`; lib/internal/worker/io.js rebases its prototype onto NodeEventTarget. */
  readonly MessagePort: { prototype: object };
  readonly #rt: PortContext;
  readonly #host: HostPorts;
  readonly #states = new WeakMap<object, PortState>();
  /** Open ports of this thread, each sent a `fin` when the thread exits. */
  readonly #open = new Set<object>();
  readonly #peers = new WeakMap<object, object>();
  /** Ports sent through a port, whose entangled ends may stay here: a parent awaits their `fin`. */
  readonly #sentThrough = new WeakMap<object, object[]>();
  readonly #finWaiters = new Map<object, (code: number | undefined) => void>();

  constructor(rt: PortContext, host: HostPorts) {
    this.#rt = rt;
    this.#host = host;
    const hub = this;
    const MessagePort = function MessagePort(): never {
      throw nodeError(TypeError, "ERR_CONSTRUCT_CALL_INVALID", "Constructor cannot be called");
    };
    // HandleWrap's methods sit one level up, where io.js finds them after it rebases the prototype.
    const handleWrap = {
      close(this: object): void {
        hub.close(this, true);
      },
      ref(this: object): void {
        hub.#ref(this, true);
      },
      unref(this: object): void {
        hub.#ref(this, false);
      },
      hasRef(this: object): boolean | undefined {
        const state = hub.#states.get(this);
        return state === undefined || state.closed ? undefined : state.refed;
      },
      getAsyncId: () => -1
    };
    MessagePort.prototype = Object.create(handleWrap, {
      constructor: { value: MessagePort, writable: true, configurable: true },
      postMessage: {
        value: function postMessage(this: object, ...args: unknown[]): boolean | undefined {
          return hub.#post(this, args);
        },
        writable: true,
        enumerable: true,
        configurable: true
      },
      start: {
        value: function start(this: object): void {
          const state = hub.#state(this);
          state.receiving = true;
          hub.#startEngine(this, state);
          hub.#schedule(this, state);
        },
        writable: true,
        enumerable: true,
        configurable: true
      }
    }) as object;
    this.MessagePort = MessagePort as unknown as { prototype: object };
  }

  channel(): readonly [object, object] {
    const [one, two] = this.#host.channel();
    this.#peers.set(one, two);
    this.#peers.set(two, one);
    return [one, two];
  }

  /** Gives an engine port Node's prototype and state, once; returns it. */
  adopt(endpoint: object, kind: PortState["kind"] = "port"): object {
    if (this.#states.has(endpoint)) return endpoint;
    const state: PortState = { kind, queue: [], engineStarted: kind === "broadcast", receiving: false, refed: true, closed: false, dispatchQueued: false };
    this.#states.set(endpoint, state);
    if (kind === "port") this.#open.add(endpoint);
    Object.setPrototypeOf(endpoint, this.MessagePort.prototype);
    this.#host.listen(
      endpoint,
      (data, ports) => this.#received(endpoint, state, data, ports),
      () => this.#enqueue(endpoint, state, { data: new Error("Message could not be deserialized"), ports: [], type: "messageerror" })
    );
    this.#rt.loop.ref(endpoint);
    const oninit = this.#rt.perIsolateSymbols["oninit"];
    const init: unknown = oninit === undefined ? undefined : Reflect.get(endpoint, oninit);
    if (typeof init === "function") Reflect.apply(init, endpoint, []);
    return endpoint;
  }

  broadcast(name: string): object {
    return this.adopt(this.#host.broadcast(name), "broadcast");
  }

  isPort(value: unknown): boolean {
    return typeof value === "object" && value !== null && this.#states.get(value)?.kind === "port";
  }

  /** Node's `receiveMessageOnPort`: the next queued message, else `no_message_symbol`. */
  receive(port: object): unknown {
    const state = this.#state(port);
    this.#startEngine(port, state);
    const message = state.queue.shift();
    return message === undefined ? this.#rt.perIsolateSymbols["no_message_symbol"] : message.data;
  }

  stop(port: object): void {
    const state = this.#states.get(port);
    if (state !== undefined) state.receiving = false;
  }

  /** Node's `drainMessagePort`: dispatches every queued message now, receiving or not. */
  drain(port: object): void {
    const state = this.#states.get(port);
    if (state === undefined) return;
    for (let message = state.queue.shift(); message !== undefined; message = state.queue.shift()) this.#dispatch(port, message);
  }

  close(port: object, notifyPeer: boolean): void {
    const state = this.#states.get(port);
    if (state === undefined || state.closed) return;
    const peer = this.#localPeer(port);
    if (notifyPeer && peer !== undefined) this.close(peer, false);
    else if (notifyPeer && state.kind === "port") this.#host.post(port, { [CONTROL]: "close" }, []);
    // A closing handle keeps the loop alive in libuv, but the close a peer hears arrives as a
    // message on its own port: it keeps the loop alive only while ref'd, and runs only while receiving.
    const keepsAlive = notifyPeer || state.refed;
    const heard = keepsAlive || state.receiving;
    this.#host.close(port);
    this.#detach(port, state);
    const onclose = this.#rt.perIsolateSymbols["handle_onclose"];
    const emit = (): void =>
      this.#rt.loop.callback(() => {
        const handler: unknown = onclose === undefined ? undefined : Reflect.get(port, onclose);
        if (typeof handler === "function") Reflect.apply(handler, port, []);
      });
    if (keepsAlive) this.#rt.loop.post(emit);
    else if (heard) this.#rt.host.setTimer(emit, 0);
  }

  /** The ends whose entangled ports went out through `port` and are still open here. */
  peersSentThrough(port: object): object[] {
    return (this.#sentThrough.get(port) ?? []).map((sent) => this.#peers.get(sent)).filter((peer): peer is object => peer !== undefined && this.#open.has(peer));
  }

  /** Calls `onFin` with the code once `port` receives its peer thread's last message. */
  awaitFin(port: object, onFin: (code: number | undefined) => void): void {
    this.#finWaiters.set(port, onFin);
    this.#startEngine(port, this.#state(port));
  }

  /** A thread's goodbye: the exit code on `home`, a bare `fin` on every other open port, so a parent sees every earlier message first. */
  finAll(home: object | undefined, code: number): void {
    for (const port of this.#open) {
      try {
        this.#host.post(port, port === home ? { [CONTROL]: "fin", code } : { [CONTROL]: "fin" }, []);
      } catch {
        // A port the engine already closed has no one to tell.
      }
    }
  }

  #state(port: object): PortState {
    const state = this.#states.get(port);
    if (state === undefined) throw nodeError(TypeError, "ERR_INVALID_THIS", 'Value of "this" must be of type MessagePort');
    return state;
  }

  #ref(port: object, refed: boolean): void {
    const state = this.#states.get(port);
    if (state === undefined) return;
    state.refed = refed;
    if (refed && !state.closed) this.#rt.loop.ref(port);
    else this.#rt.loop.unref(port);
  }

  #startEngine(port: object, state: PortState): void {
    if (state.engineStarted || state.closed) return;
    state.engineStarted = true;
    this.#host.start(port);
  }

  /** Closed here or moved to another thread: no events, no liveness, nothing queued. */
  #detach(port: object, state: PortState): void {
    state.closed = true;
    state.queue.length = 0;
    this.#open.delete(port);
    this.#finWaiters.delete(port);
    this.#rt.loop.unref(port);
  }

  #received(port: object, state: PortState, data: unknown, ports: readonly object[]): void {
    const adopted = ports.map((each) => this.adopt(each));
    const marked = control(data);
    if (marked === undefined) {
      this.#enqueue(port, state, { data, ports: adopted, type: "message" });
      return;
    }
    if (marked[CONTROL] === "close") {
      this.close(port, false);
      return;
    }
    const waiter = this.#finWaiters.get(port);
    this.#finWaiters.delete(port);
    waiter?.("code" in marked ? marked.code : undefined);
  }

  #enqueue(port: object, state: PortState, message: Message): void {
    if (state.closed) return;
    state.queue.push(message);
    this.#schedule(port, state);
  }

  /** One loop task per message, as node::MessagePort::OnMessage makes one callback per message. */
  #schedule(port: object, state: PortState): void {
    if (state.dispatchQueued || !state.receiving || state.closed || state.queue.length === 0) return;
    state.dispatchQueued = true;
    this.#rt.loop.post(() => {
      state.dispatchQueued = false;
      if (!state.receiving || state.closed) return;
      const message = state.queue.shift();
      if (message !== undefined) this.#dispatch(port, message);
      this.#schedule(port, state);
    });
  }

  #dispatch(port: object, message: Message): void {
    const emitMessage = this.#rt.perContextExports["emitMessage"];
    if (typeof emitMessage !== "function") return;
    this.#rt.loop.callback(() => Reflect.apply(emitMessage, port, [message.data, message.ports, message.type]));
  }

  #post(port: object, args: readonly unknown[]): boolean | undefined {
    const state = this.#state(port);
    if (args.length === 0) throw nodeError(TypeError, "ERR_MISSING_ARGS", "Not enough arguments to MessagePort.postMessage");
    const transfer = this.#transferList(args[1]);
    if (transfer.includes(port)) throw this.#domException("Transfer list contains source port", "DataCloneError");
    const untransferable = this.#rt.privateSymbols["untransferable_object_private_symbol"];
    for (const item of transfer) {
      if (untransferable !== undefined && typeof item === "object" && item !== null && Reflect.get(item, untransferable) === true) {
        throw this.#domException("An ArrayBuffer is marked as untransferable", "DataCloneError");
      }
    }
    if (state.closed) return undefined;
    const sent = transfer.filter((item) => this.#states.get(item)?.kind === "port");
    const peer = this.#localPeer(port);
    try {
      if (peer === undefined) {
        for (const moving of sent) this.#forwardQueued(moving);
        this.#host.post(port, args[0], transfer);
      } else {
        // Both ends live here: the message skips the engine, so receiveMessageOnPort sees it at once, as in Node.
        const [data, ...moved] = this.#host.clone([args[0], ...sent], transfer) as [unknown, ...object[]];
        for (const moving of sent) this.#forwardQueued(moving);
        const peerState = this.#states.get(peer);
        if (peerState !== undefined) this.#enqueue(peer, peerState, { data, ports: moved.map((each) => this.adopt(each)), type: "message" });
      }
    } catch (error) {
      throw this.#guestError(error);
    }
    for (const moved of sent) {
      const movedState = this.#states.get(moved);
      if (movedState !== undefined) this.#detach(moved, movedState);
    }
    if (sent.length > 0) this.#sentThrough.set(port, [...(this.#sentThrough.get(port) ?? []), ...sent]);
    return true;
  }

  /** The entangled end of `port` when it is open in this thread. */
  #localPeer(port: object): object | undefined {
    const peer = this.#peers.get(port);
    return peer !== undefined && this.#open.has(peer) && this.#open.has(port) ? peer : undefined;
  }

  /**
   * A port leaving this thread takes its undispatched messages along: they go back into the
   * engine from its peer, ahead of anything the peer sends later. Without a peer here they are lost.
   */
  #forwardQueued(port: object): void {
    const state = this.#states.get(port);
    const peer = this.#peers.get(port);
    if (state === undefined || peer === undefined || !this.#open.has(peer)) return;
    for (const message of state.queue.splice(0)) {
      this.#host.post(peer, message.data, message.ports);
      for (const moved of message.ports) {
        const movedState = this.#states.get(moved);
        if (movedState !== undefined) this.#detach(moved, movedState);
      }
    }
  }

  #transferList(value: unknown): object[] {
    if (value === undefined || value === null) return [];
    const list: unknown = typeof value === "object" && !(Symbol.iterator in value) && "transfer" in value ? (value as { transfer: unknown }).transfer : value;
    if (list === undefined) return [];
    if (typeof list !== "object" || list === null || !(Symbol.iterator in list)) {
      throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", "Optional transferList argument must be an iterable");
    }
    return [...(list as Iterable<object>)];
  }

  #domException(message: string, name: string): Error {
    const GuestDOMException = this.#rt.perContextExports["DOMException"] as new (message: string, name: string) => Error;
    return new GuestDOMException(message, name);
  }

  /** The engine's DOMException becomes the guest realm's, with the same name and message. */
  #guestError(error: unknown): unknown {
    if (typeof error === "object" && error !== null && "name" in error && "message" in error && Object.prototype.toString.call(error) === "[object DOMException]") {
      return this.#domException(String(error.message), String(error.name));
    }
    return error;
  }
}

export function messagingBinding(rt: Runtime): BindingObject {
  const domException = (): unknown => Reflect.get(rt.perContextExports, "DOMException");
  const hub = rt.threads.ports;
  const binding: BindingObject = {
    JSTransferable: class JSTransferable {},
    setDeserializerCreateObjectFunction() {},
    structuredClone: (value: unknown, options?: StructuredSerializeOptions) => rt.host.structuredClone(value, options),
    exposeLazyDOMExceptionProperty(target: object) {
      Object.defineProperty(target, "DOMException", { configurable: true, writable: true, enumerable: false, value: domException() });
    }
  };
  Object.defineProperty(binding, "DOMException", { get: domException, enumerable: true });
  if (hub === undefined) {
    // A Node worker's own ports are not the engine's; MessagePort stays a class with nothing behind it.
    return Object.assign(binding, {
      MessagePort: class MessagePort {},
      stopMessagePort() {},
      checkMessagePort: () => false,
      drainMessagePort() {},
      moveMessagePortToContext() {},
      receiveMessageOnPort() {}
    });
  }
  const scope = rt.threads.shared.broadcastScope;
  return Object.assign(binding, {
    MessagePort: hub.MessagePort,
    MessageChannel: function MessageChannel(this: { port1: object; port2: object }, ...rest: unknown[]) {
      if (new.target === undefined) throw nodeError(TypeError, "ERR_CONSTRUCT_CALL_REQUIRED", "Class constructor MessageChannel cannot be invoked without 'new'");
      void rest;
      const [one, two] = hub.channel();
      this.port1 = hub.adopt(one);
      this.port2 = hub.adopt(two);
    },
    broadcastChannel: (name: string) => hub.broadcast(`${scope}:${name}`),
    stopMessagePort: (port: object) => hub.stop(port),
    checkMessagePort: (value: unknown) => hub.isPort(value),
    drainMessagePort: (port: object) => hub.drain(port),
    receiveMessageOnPort: (port: object) => {
      if (!hub.isPort(port)) throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", 'The "port" argument must be a MessagePort instance');
      return hub.receive(port);
    }
  });
}
