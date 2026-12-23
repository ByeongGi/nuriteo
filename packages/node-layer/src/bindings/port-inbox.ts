/** Header words of an inbox, each an Int32. */
const WORD = { lock: 0, nextSeq: 1, readSeq: 2, start: 3, end: 4, bell: 5 } as const;
const HEADER = 32;
const INITIAL = 4096;
const MAX = 64 << 20;

/** One serialized message and its place in the sequence its sender gives every message. */
export type InboxEntry = { readonly seq: number; readonly bytes: Uint8Array };

/**
 * The messages one port end receives in shared memory, so a thread blocked in `Atomics.wait`
 * can take them with `receiveMessageOnPort`, which the engine's own delivery never allows: an
 * engine message reaches a worker only when it returns to its event loop. Senders append under a
 * lock; every message on the port, engine-delivered or here, takes the next `nextSeq`, and the
 * reader hands them to Node in that order. It travels with the port when the port is transferred.
 */
export class PortInbox {
  readonly buffer: SharedArrayBuffer;
  readonly #words: Int32Array;

  constructor(buffer: SharedArrayBuffer = new SharedArrayBuffer(HEADER + INITIAL, { maxByteLength: MAX })) {
    this.buffer = buffer;
    this.#words = new Int32Array(buffer, 0, HEADER / 4);
    if (Atomics.load(this.#words, WORD.start) === 0) {
      Atomics.store(this.#words, WORD.start, HEADER);
      Atomics.store(this.#words, WORD.end, HEADER);
    }
  }

  /** The sender's next sequence number. */
  claim(): number {
    return Atomics.add(this.#words, WORD.nextSeq, 1);
  }

  get readSeq(): number {
    return Atomics.load(this.#words, WORD.readSeq);
  }

  set readSeq(seq: number) {
    Atomics.store(this.#words, WORD.readSeq, seq);
  }

  /** Appends a message; false when it does not fit, and the sender uses the engine instead. */
  push(seq: number, bytes: Uint8Array): boolean {
    const need = 8 + ((bytes.byteLength + 3) & ~3);
    this.#lock();
    try {
      let end = Atomics.load(this.#words, WORD.end);
      if (Atomics.load(this.#words, WORD.start) === end) {
        Atomics.store(this.#words, WORD.start, HEADER);
        end = HEADER;
      }
      if (end + need > this.buffer.byteLength) {
        if (end + need > MAX) return false;
        this.buffer.grow(Math.min(MAX, Math.max(this.buffer.byteLength * 2, end + need)));
      }
      const view = new DataView(this.buffer);
      view.setUint32(end, seq, true);
      view.setUint32(end + 4, bytes.byteLength, true);
      new Uint8Array(this.buffer, end + 8, bytes.byteLength).set(bytes);
      Atomics.store(this.#words, WORD.end, end + need);
      return true;
    } finally {
      this.#unlock();
    }
  }

  /** Raises the bell; true when it was down, so the sender owes the reader one engine message to wake it. */
  ring(): boolean {
    return Atomics.exchange(this.#words, WORD.bell, 1) === 0;
  }

  /** Every waiting message, copied out of shared memory (the codecs refuse shared views). */
  takeAll(): InboxEntry[] {
    Atomics.store(this.#words, WORD.bell, 0);
    this.#lock();
    try {
      const view = new DataView(this.buffer);
      const entries: InboxEntry[] = [];
      const end = Atomics.load(this.#words, WORD.end);
      for (let at = Atomics.load(this.#words, WORD.start); at < end;) {
        const length = view.getUint32(at + 4, true);
        entries.push({ seq: view.getUint32(at, true), bytes: new Uint8Array(this.buffer, at + 8, length).slice() });
        at += 8 + ((length + 3) & ~3);
      }
      Atomics.store(this.#words, WORD.start, HEADER);
      Atomics.store(this.#words, WORD.end, HEADER);
      return entries;
    } finally {
      this.#unlock();
    }
  }

  #lock(): void {
    while (Atomics.compareExchange(this.#words, WORD.lock, 0, 1) !== 0) Atomics.wait(this.#words, WORD.lock, 1, 1);
  }

  #unlock(): void {
    Atomics.store(this.#words, WORD.lock, 0);
    Atomics.notify(this.#words, WORD.lock, 1);
  }
}

/** A port end's two inboxes: its own, and its peer's, which it writes. */
export type PortBoxes = { readonly inbox: PortInbox; readonly outbox: PortInbox };

/** As it crosses threads: the inbox's memory, then the outbox's. */
export type PortBoxBuffers = readonly [SharedArrayBuffer, SharedArrayBuffer];

export const boxBuffers = (boxes: PortBoxes): PortBoxBuffers => [boxes.inbox.buffer, boxes.outbox.buffer];

export function parseBoxBuffers(value: unknown): PortBoxes | undefined {
  if (!Array.isArray(value) || !(value[0] instanceof SharedArrayBuffer) || !(value[1] instanceof SharedArrayBuffer))
    return undefined;
  return { inbox: new PortInbox(value[0]), outbox: new PortInbox(value[1]) };
}

/** How a message becomes inbox bytes and back: V8's serializer, as Node's own ports use. */
export type MessageCodec = {
  /** Undefined when the value holds what bytes cannot carry (a SharedArrayBuffer, say). */
  readonly encode: (value: unknown) => Uint8Array | undefined;
  readonly decode: (bytes: Uint8Array) => unknown;
};
