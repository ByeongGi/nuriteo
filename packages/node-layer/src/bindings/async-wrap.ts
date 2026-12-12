// Node's AsyncWrap for the async context: a resource records the AsyncLocalStorage frame current
// when it is made (or reset, as a pooled HTTP parser is), and its callbacks run in that frame
// (src/async_wrap.cc, src/api/callback.cc InternalCallbackScope). Bindings call into guest code
// only through Loop.callback, which takes the resource, so the frame comes from one place.
import { asyncContextFrame } from "../async-context.ts";

export class AsyncWrap {
  #frame: unknown = asyncContextFrame.get();

  /**
   * AsyncWrap::AsyncReset, which lib/ also calls (`handle.asyncReset(resource)` for a keep-alive
   * socket an agent hands to a new request): a resource taken back into use takes the frame current now.
   */
  asyncReset(_resource?: unknown): void {
    this.#frame = asyncContextFrame.get();
  }

  /** The provider lib/ passes back into asyncReset; the layer runs no async_hooks providers, so NONE. */
  getProviderType(): number {
    return 0;
  }

  /** For a resource libuv makes outside any callback (an accepted connection): no frame. */
  protected detachFrame(): void {
    this.#frame = undefined;
  }

  static frameOf(wrap: AsyncWrap): unknown {
    return wrap.#frame;
  }
}

/** A resource made for one request lib/ did not hand over as an object (an fs call that returns a promise). */
export function requestWrap(): AsyncWrap {
  return new AsyncWrap();
}

/** `value` as the resource its callbacks belong to, when a binding made it; null otherwise. */
export function asResource(value: unknown): AsyncWrap | null {
  return value instanceof AsyncWrap ? value : null;
}

const adopted = new WeakMap<object, AsyncWrap>();

/**
 * The resource of an object a binding does not construct itself (an engine MessagePort it adopts):
 * made, with the frame current now, the first time it is asked for, which should be when the object
 * comes into the binding's hands.
 */
export function resourceFor(object: object): AsyncWrap {
  let wrap = adopted.get(object);
  if (wrap === undefined) adopted.set(object, (wrap = new AsyncWrap()));
  return wrap;
}
