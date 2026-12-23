import type { HostPorts } from "../host.ts";
import { boxBuffers, parseBoxBuffers, PortInbox } from "./port-inbox.ts";
import type { MessageCodec, PortBoxBuffers, PortBoxes } from "./port-inbox.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { resourceFor } from "./async-wrap.ts";

/** What a port needs of its thread's runtime; it exists before the runtime does. */
export type PortContext = Pick<
  Runtime,
  "host" | "loop" | "perIsolateSymbols" | "perContextExports" | "privateSymbols"
> & {
  /** The codec for inbox messages, once Node's v8 module can be loaded; undefined before. */
  readonly codec: () => MessageCodec | undefined;
};

/**
 * Marks a message the layer sends between its own port ends; it is never dispatched to Node.
 * `close` closes the receiving end; `fin` is a thread's last message on a port, with its exit
 * code on the port it was started with; `msg` carries a message with its sequence number and the
 * inboxes of the ports it moves; `bell` says the receiver's inbox has messages.
 */
const CONTROL = "\u0000nuriteo-port";
type Control =
  | { readonly [CONTROL]: "close" }
  | { readonly [CONTROL]: "fin"; readonly code?: number }
  | { readonly [CONTROL]: "bell" }
  | {
      readonly [CONTROL]: "msg";
      readonly seq: number;
      readonly data: unknown;
      readonly boxes: readonly (PortBoxBuffers | null)[];
    };

function control(data: unknown): Control | undefined {
  return typeof data === "object" && data !== null && Object.hasOwn(data, CONTROL) ? (data as Control) : undefined;
}

/** `close` is the entangled end's close, queued behind the messages it sent first. */
type Message = {
  readonly data: unknown;
  readonly ports: readonly object[];
  readonly type: "message" | "messageerror" | "close";
};

/**
 * One end as Node sees it. `queue` is Node's incoming queue: messages the engine delivered that
 * Node has not dispatched. The engine delivers only once `engineStarted`; until then messages
 * wait in the engine and travel with the port when it is transferred.
 */
type PortState = {
  readonly kind: "port" | "broadcast";
  readonly queue: Message[];
  /** Absent for a broadcast endpoint, whose messages carry no order. */
  readonly boxes: PortBoxes | undefined;
  /** Messages that arrived ahead of an earlier one, by sequence number. */
  readonly early: Map<number, Message>;
  engineStarted: boolean;
  receiving: boolean;
  refed: boolean;
  closed: boolean;
  dispatchQueued: boolean;
};

/** Objects a message may hold and still go through an inbox; past this the engine clones it. */
const PLAIN_SCAN_LIMIT = 10_000;

/** An ArrayBuffer a transfer can detach: a copy in the inbox stands for it (see #send). */
const movableBuffer = (item: object): item is ArrayBuffer =>
  item instanceof ArrayBuffer && !item.detached && !item.resizable;

const nodeError = (Base: ErrorConstructor, code: string, message: string): Error =>
  Object.assign(new Base(message), { code });

/**
 * Node's MessagePort, MessageChannel and BroadcastChannel over the engine's (design 8.7): each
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
  /** Inboxes of channel ends this hub made and has not adopted yet. */
  readonly #pendingBoxes = new WeakMap<object, PortBoxes>();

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
        // A closed handle answers undefined; a non-port throws, which io.js's inspect relies on.
        const state = hub.#state(this);
        return state.closed ? undefined : state.refed;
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
          hub.#pull(this, state);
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
    const [first, second] = [new PortInbox(), new PortInbox()];
    this.#pendingBoxes.set(one, { inbox: first, outbox: second });
    this.#pendingBoxes.set(two, { inbox: second, outbox: first });
    return [one, two];
  }

  /** The inboxes of a channel end, to send along with it when it leaves this thread outside a message. */
  boxesOf(endpoint: object): PortBoxBuffers | null {
    const boxes = this.#states.get(endpoint)?.boxes ?? this.#pendingBoxes.get(endpoint);
    return boxes === undefined ? null : boxBuffers(boxes);
  }

  /** Gives an engine port Node's prototype and state, once; returns it. `boxes` came with a port another thread sent. */
  adopt(endpoint: object, kind: PortState["kind"] = "port", boxes?: unknown): object {
    if (this.#states.has(endpoint)) return endpoint;
    // A MessagePort is a HandleWrap: its messages and close run in the frame it was made in.
    resourceFor(endpoint);
    const state: PortState = {
      kind,
      queue: [],
      boxes: kind === "broadcast" ? undefined : (parseBoxBuffers(boxes) ?? this.#pendingBoxes.get(endpoint)),
      early: new Map(),
      engineStarted: kind === "broadcast",
      receiving: false,
      refed: true,
      closed: false,
      dispatchQueued: false
    };
    this.#states.set(endpoint, state);
    if (kind === "port") this.#open.add(endpoint);
    Object.setPrototypeOf(endpoint, this.MessagePort.prototype);
    this.#host.listen(
      endpoint,
      (data, ports) => this.#received(endpoint, state, data, ports),
      () =>
        this.#enqueue(endpoint, state, {
          data: new Error("Message could not be deserialized"),
          ports: [],
          type: "messageerror"
        })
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

  isClosed(port: object): boolean {
    return this.#states.get(port)?.closed === true;
  }

  isPort(value: unknown): boolean {
    return typeof value === "object" && value !== null && this.#states.get(value)?.kind === "port";
  }

  /** Node's `receiveMessageOnPort`: the next queued message, else `no_message_symbol`. */
  receive(port: object): unknown {
    const state = this.#state(port);
    this.#startEngine(port, state);
    this.#pull(port, state);
    const message = state.queue.shift();
    if (message?.type === "close") this.close(port, false);
    return message === undefined || message.type === "close"
      ? this.#rt.perIsolateSymbols["no_message_symbol"]
      : message.data;
  }

  stop(port: object): void {
    const state = this.#states.get(port);
    if (state !== undefined) state.receiving = false;
  }

  /** Node's `drainMessagePort`: dispatches every queued message now, receiving or not. */
  drain(port: object): void {
    const state = this.#states.get(port);
    if (state === undefined) return;
    this.#pull(port, state);
    for (let message = state.queue.shift(); message !== undefined; message = state.queue.shift())
      this.#dispatch(port, message);
  }

  close(port: object, notifyPeer: boolean): void {
    const state = this.#states.get(port);
    if (state === undefined || state.closed) return;
    const peer = this.#localPeer(port);
    const peerState = peer === undefined ? undefined : this.#states.get(peer);
    if (notifyPeer && peer !== undefined && peerState?.receiving === true)
      this.#enqueue(peer, peerState, { data: undefined, ports: [], type: "close" });
    else if (notifyPeer && peer !== undefined) this.close(peer, false);
    else if (notifyPeer && state.kind === "port") this.#host.post(port, { [CONTROL]: "close" }, []);
    // A closing handle keeps the loop alive in libuv, but the close a peer hears arrives as a
    // message on its own port: it keeps the loop alive only while ref'd, and runs only while receiving.
    const keepsAlive = notifyPeer || state.refed;
    const heard = keepsAlive || state.receiving;
    this.#host.close(port);
    this.#detach(port, state);
    const onclose = this.#rt.perIsolateSymbols["handle_onclose"];
    const emit = (): void =>
      this.#rt.loop.callback(resourceFor(port), () => {
        const handler: unknown = onclose === undefined ? undefined : Reflect.get(port, onclose);
        if (typeof handler === "function") Reflect.apply(handler, port, []);
      });
    if (keepsAlive) this.#rt.loop.post(emit);
    else if (heard) this.#rt.host.setTimer(emit, 0);
  }

  /** The ends whose entangled ports went out through `port` and are still open here. */
  peersSentThrough(port: object): object[] {
    return (this.#sentThrough.get(port) ?? [])
      .map((sent) => this.#peers.get(sent))
      .filter((peer): peer is object => peer !== undefined && this.#open.has(peer));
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
    if (state === undefined)
      throw nodeError(TypeError, "ERR_INVALID_THIS", 'Value of "this" must be of type MessagePort');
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
    state.early.clear();
    this.#open.delete(port);
    this.#finWaiters.delete(port);
    this.#rt.loop.unref(port);
  }

  #received(port: object, state: PortState, data: unknown, ports: readonly object[]): void {
    const marked = control(data);
    if (marked === undefined) {
      this.#enqueue(port, state, { data, ports: ports.map((each) => this.adopt(each)), type: "message" });
      return;
    }
    switch (marked[CONTROL]) {
      case "msg": {
        // The engine lists moved ports in transfer order, as the sender listed their inboxes.
        const adopted = ports.map((each, index) => this.adopt(each, "port", marked.boxes[index]));
        this.#arrived(port, state, marked.seq, { data: marked.data, ports: adopted, type: "message" });
        return;
      }
      case "bell":
        // Messages left in the inbox of a port nobody listens on travel with it if it moves.
        if (state.receiving || this.#finWaiters.has(port)) this.#pull(port, state);
        return;
      case "close":
        // Everything the peer sent before closing is here or in the inbox: Node delivers it first.
        this.#pull(port, state);
        if (state.receiving) this.#enqueue(port, state, { data: undefined, ports: [], type: "close" });
        else this.close(port, false);
        return;
      case "fin": {
        this.#pull(port, state);
        const waiter = this.#finWaiters.get(port);
        this.#finWaiters.delete(port);
        waiter?.(marked.code);
      }
    }
  }

  /** Takes what the inbox holds, in sequence with what the engine delivered. */
  #pull(port: object, state: PortState): void {
    const codec = this.#rt.codec();
    if (state.boxes === undefined || state.closed || codec === undefined) return;
    for (const entry of state.boxes.inbox.takeAll()) {
      let message: Message;
      try {
        message = { data: codec.decode(entry.bytes), ports: [], type: "message" };
      } catch (error) {
        message = { data: error, ports: [], type: "messageerror" };
      }
      this.#arrived(port, state, entry.seq, message);
    }
  }

  #arrived(port: object, state: PortState, seq: number, message: Message): void {
    const inbox = state.boxes?.inbox;
    if (inbox === undefined) return this.#enqueue(port, state, message);
    state.early.set(seq, message);
    for (let next = inbox.readSeq, ready = state.early.get(next); ready !== undefined; ready = state.early.get(next)) {
      state.early.delete(next);
      next += 1;
      inbox.readSeq = next;
      this.#enqueue(port, state, ready);
    }
  }

  #enqueue(port: object, state: PortState, message: Message): void {
    if (state.closed) return;
    state.queue.push(message);
    this.#schedule(port, state);
  }

  /**
   * One loop task takes what is queued, as node::MessagePort::OnMessage does: up to the larger of
   * the queue's length and 1000 messages, each its own callback, then yields to the loop.
   */
  #schedule(port: object, state: PortState): void {
    if (state.dispatchQueued || !state.receiving || state.closed || state.queue.length === 0) return;
    state.dispatchQueued = true;
    this.#rt.loop.post(() => {
      state.dispatchQueued = false;
      for (
        let budget = Math.max(state.queue.length, 1000);
        budget > 0 && state.receiving && !state.closed;
        budget -= 1
      ) {
        const message = state.queue.shift();
        if (message === undefined) break;
        this.#dispatch(port, message);
      }
      this.#schedule(port, state);
    });
  }

  #dispatch(port: object, message: Message): void {
    if (message.type === "close") return this.close(port, false);
    const emitMessage = this.#rt.perContextExports["emitMessage"];
    if (typeof emitMessage !== "function") return;
    this.#rt.loop.callback(resourceFor(port), () =>
      Reflect.apply(emitMessage, port, [message.data, message.ports, message.type])
    );
  }

  #post(port: object, args: readonly unknown[]): boolean | undefined {
    const state = this.#state(port);
    if (args.length === 0)
      throw nodeError(TypeError, "ERR_MISSING_ARGS", "Not enough arguments to MessagePort.postMessage");
    const transfer = this.#transferList(args[1]);
    if (transfer.includes(port)) throw this.#domException("Transfer list contains source port", "DataCloneError");
    for (const [index, item] of transfer.entries()) {
      if (transfer.indexOf(item) === index) continue;
      throw this.#domException(
        `Transfer list contains duplicate ${item instanceof ArrayBuffer ? "ArrayBuffer" : "MessagePort"}`,
        "DataCloneError"
      );
    }
    for (const item of transfer) {
      if (this.#states.get(item)?.closed === true)
        throw this.#domException("MessagePort in transfer list is already detached", "DataCloneError");
    }
    const untransferable = this.#rt.privateSymbols["untransferable_object_private_symbol"];
    for (const item of transfer) {
      if (
        untransferable !== undefined &&
        typeof item === "object" &&
        item !== null &&
        Reflect.get(item, untransferable) === true
      ) {
        throw this.#domException("An ArrayBuffer is marked as untransferable", "DataCloneError");
      }
    }
    if (state.closed) return undefined;
    const sent = transfer.filter((item) => this.#states.get(item)?.kind === "port");
    const peer = this.#localPeer(port);
    try {
      if (peer === undefined) {
        for (const moving of sent) this.#forwardQueued(moving);
        this.#send(port, state, args[0], transfer, sent);
      } else {
        // Both ends live here: the message skips the engine, so receiveMessageOnPort sees it at once, as in Node.
        const [data, ...moved] = this.#host.clone([args[0], ...sent], transfer) as [unknown, ...object[]];
        for (const moving of sent) this.#forwardQueued(moving);
        const peerState = this.#states.get(peer);
        const ports = moved.map((each, index) =>
          this.adopt(each, "port", sent[index] === undefined ? null : this.boxesOf(sent[index]))
        );
        if (peerState !== undefined) this.#enqueue(peer, peerState, { data, ports, type: "message" });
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

  /**
   * To another thread: through the peer's inbox when the message is plain data, so a peer blocked
   * in Atomics.wait can take it; through the engine, in sequence, when it moves a port or anything
   * else the bytes cannot carry. Moved ArrayBuffers go through the inbox too: the bytes copy them
   * and the sender's buffers are detached, which is all a transfer shows either side. Piscina's
   * workers wait in Atomics.wait for tasks, and Angular's build moves each file's bytes to them.
   */
  #send(port: object, state: PortState, data: unknown, transfer: readonly object[], sent: readonly object[]): void {
    const outbox = state.boxes?.outbox;
    if (outbox === undefined) return this.#host.post(port, data, transfer);
    const buffers = transfer.every(movableBuffer) ? (transfer as readonly ArrayBuffer[]) : undefined;
    const bytes = buffers !== undefined && this.#plainData(data) ? this.#rt.codec()?.encode(data) : undefined;
    const seq = outbox.claim();
    if (bytes !== undefined && outbox.push(seq, bytes)) {
      for (const buffer of buffers ?? []) buffer.transfer();
      if (outbox.ring()) this.#host.post(port, { [CONTROL]: "bell" }, []);
      return;
    }
    this.#host.post(port, { [CONTROL]: "msg", seq, data, boxes: sent.map((each) => this.boxesOf(each)) }, transfer);
  }

  /**
   * Whether bytes can carry `value` as the engine's clone would: nothing shared (a SharedArrayBuffer
   * or a view of one), no WebAssembly object, no port. Those go through the engine, which shares or
   * refuses them as Node does. A very large graph goes through the engine too.
   */
  #plainData(value: unknown): boolean {
    const pending: unknown[] = [value];
    const seen = new Set<object>();
    for (let item = pending.pop(); pending.length > 0 || item !== undefined; item = pending.pop()) {
      if (typeof item !== "object" || item === null || seen.has(item)) continue;
      if (seen.size > PLAIN_SCAN_LIMIT) return false;
      seen.add(item);
      if (item instanceof SharedArrayBuffer || this.#states.has(item) || this.#host.isPort(item)) return false;
      if (ArrayBuffer.isView(item)) {
        if (item.buffer instanceof SharedArrayBuffer) return false;
        continue;
      }
      if (
        item instanceof WebAssembly.Module ||
        item instanceof WebAssembly.Memory ||
        item instanceof WebAssembly.Instance ||
        item instanceof WebAssembly.Table ||
        item instanceof WebAssembly.Global
      )
        return false;
      if (item instanceof Map) for (const [key, entry] of item) pending.push(key, entry);
      else if (item instanceof Set) for (const entry of item) pending.push(entry);
      else for (const key of Object.keys(item)) pending.push((item as Record<string, unknown>)[key]);
    }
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

  /** node_messaging.cc's reading of postMessage's second argument: an iterable, or options with `transfer`. */
  #transferList(value: unknown): object[] {
    if (value === undefined || value === null) return [];
    if (typeof value !== "object")
      throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", "Optional transferList argument must be an iterable");
    if (Symbol.iterator in value) return this.#iterate(value, "Optional transferList argument must be an iterable");
    const list: unknown = (value as { transfer?: unknown }).transfer;
    if (list === undefined) return [];
    return this.#iterate(list, "Optional options.transfer argument must be an iterable");
  }

  #iterate(list: unknown, message: string): object[] {
    const invalid = (): Error => nodeError(TypeError, "ERR_INVALID_ARG_TYPE", message);
    if (typeof list !== "object" || list === null) throw invalid();
    const iterate: unknown = Reflect.get(list, Symbol.iterator);
    if (typeof iterate !== "function") throw invalid();
    const iterator: unknown = Reflect.apply(iterate, list, []);
    const next: unknown = typeof iterator === "object" && iterator !== null ? Reflect.get(iterator, "next") : undefined;
    if (typeof next !== "function") throw invalid();
    const items: object[] = [];
    for (;;) {
      const step: unknown = Reflect.apply(next, iterator, []);
      if (typeof step !== "object" || step === null) throw invalid();
      if (Reflect.get(step, "done") === true) return items;
      items.push(Reflect.get(step, "value") as object);
    }
  }

  #domException(message: string, name: string): Error {
    const GuestDOMException = this.#rt.perContextExports["DOMException"] as new (
      message: string,
      name: string
    ) => Error;
    return new GuestDOMException(message, name);
  }

  /** The engine's DOMException becomes the guest realm's, with the same name and message. */
  #guestError(error: unknown): unknown {
    if (
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      "message" in error &&
      Object.prototype.toString.call(error) === "[object DOMException]"
    ) {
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
      Object.defineProperty(target, "DOMException", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: domException()
      });
    }
  };
  Object.defineProperty(binding, "DOMException", { get: domException, enumerable: true });
  // Node 26 CreatePerContextProperties: the per-context scripts' QuotaExceededError, a DOMException subclass.
  Object.defineProperty(binding, "QuotaExceededError", {
    get: () => Reflect.get(rt.perContextExports, "QuotaExceededError"),
    enumerable: true
  });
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
      if (new.target === undefined)
        throw nodeError(
          TypeError,
          "ERR_CONSTRUCT_CALL_REQUIRED",
          "Class constructor MessageChannel cannot be invoked without 'new'"
        );
      void rest;
      const [one, two] = hub.channel();
      this.port1 = hub.adopt(one);
      this.port2 = hub.adopt(two);
    },
    broadcastChannel: (name: string) => hub.broadcast(`${scope}:${name}`),
    stopMessagePort: (port: object) => hub.stop(port),
    checkMessagePort: (value: unknown) => hub.isPort(value),
    drainMessagePort: (port: object) => hub.drain(port),
    moveMessagePortToContext: (port: object) => {
      if (hub.isClosed(port))
        throw nodeError(Error, "ERR_CLOSED_MESSAGE_PORT", "Cannot send data on closed MessagePort");
      throw nodeError(
        Error,
        "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED",
        "moveMessagePortToContext needs a second realm, which a worker cannot create (design 8.5)"
      );
    },
    receiveMessageOnPort: (port: object) => {
      if (!hub.isPort(port))
        throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", 'The "port" argument must be a MessagePort instance');
      return hub.receive(port);
    }
  });
}
