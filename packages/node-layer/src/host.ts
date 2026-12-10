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

export type RejectionHooks = {
  readonly unhandled: (promise: Promise<unknown>, reason: unknown) => void;
  readonly handled: (promise: Promise<unknown>) => void;
};

/** The parts that differ between a browser worker and a Node `worker_threads` worker. */
export type HostAdapter = {
  /** Routes the engine's unhandled-rejection reports to the layer. */
  readonly onRejection: (hooks: RejectionHooks) => void;
  /** Routes exceptions that escaped every layer entry point (a bug if it fires). */
  readonly onEscapedError: (handler: (error: unknown) => void) => void;
  /** Ends the worker with `code`; nothing after it runs. */
  readonly exit: (code: number) => never;
};

export type Host = HostAdapter & {
  readonly clock: HostClock;
  readonly setTimer: (callback: () => void, ms: number) => HostTimer;
  /** Runs `callback` as its own macrotask, after the microtask queue has drained. */
  readonly macrotask: (callback: () => void) => void;
  /** Releases the macrotask channel so a Node worker can end. */
  readonly closeMacrotasks: () => void;
  readonly queueMicrotask: (callback: () => void) => void;
  readonly structuredClone: <T>(value: T, options?: StructuredSerializeOptions) => T;
  readonly encoder: TextEncoder;
  readonly URL: typeof URL;
  readonly atob: (data: string) => string;
  readonly btoa: (data: string) => string;
  readonly writeDebug: (text: string) => void;
};

/** Captures the web APIs both kinds of worker share; call before the guest bootstrap runs. */
export function captureHost(adapter: HostAdapter, writeDebug: (text: string) => void): Host {
  const { performance, setTimeout, clearTimeout, MessageChannel, TextEncoder, URL, atob, btoa, queueMicrotask, structuredClone } = globalThis;
  const clock: HostClock = { now: () => performance.now(), timeOrigin: performance.timeOrigin };
  const channel = new MessageChannel();
  const pending: (() => void)[] = [];
  channel.port1.onmessage = () => {
    const next = pending.shift();
    if (next !== undefined) next();
  };
  return {
    ...adapter,
    clock,
    setTimer(callback, ms) {
      const id = setTimeout(callback, ms);
      return { cancel: () => clearTimeout(id) };
    },
    macrotask(callback) {
      pending.push(callback);
      channel.port2.postMessage(null);
    },
    closeMacrotasks() {
      channel.port1.close();
      channel.port2.close();
    },
    queueMicrotask: (callback) => queueMicrotask(callback),
    structuredClone: (value, options) => structuredClone(value, options),
    encoder: new TextEncoder(),
    URL,
    atob: (data) => atob(data),
    btoa: (data) => btoa(data),
    writeDebug
  };
}
