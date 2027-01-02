/**
 * The WebAssembly modules the processes of a machine translated their programs to, held so that
 * the engine keeps what it compiled them to. An engine that has compiled some bytes and still has
 * the module gives the same code to whoever compiles the same bytes, in any worker (V8 does); a
 * module no worker has any more is dropped, and a process that ran `ls` is gone before the next
 * one runs `ls`.
 *
 * Nothing takes a module from here. A process translates the bytes of its own memory and has
 * the engine compile what came out, so it never runs what another process made, and what is
 * held here, or not held, changes only how long that takes (docs/design/virtual-kernel-g4.md).
 */

/** Posted by a runner for a module to hold, with a `name` its bytes have and how many `bytes`. */
export const RUNNER_KEEP = "nuriteo-runner-keep";

/**
 * The bytes of WebAssembly held. With what was compiled from them they take 7 to 20 times as many;
 * Python, GCC and Perl come to 7 MB together.
 */
const MAX_BYTES = 8 << 20;

export class CodeKeeper {
  readonly #kept = new Map<string, { readonly module: WebAssembly.Module; readonly bytes: number }>();
  readonly #maxBytes: number;
  #bytes = 0;

  constructor(maxBytes = MAX_BYTES) {
    this.#maxBytes = maxBytes;
  }

  get size(): number {
    return this.#kept.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  /** From the one used longest ago to the last. */
  get names(): readonly string[] {
    return [...this.#kept.keys()];
  }

  /** Takes a runner's message; false when it is no module to hold. */
  handle(data: unknown): boolean {
    if (typeof data !== "object" || data === null) return false;
    const { kind, name, module, bytes } = data as Readonly<Record<string, unknown>>;
    if (kind !== RUNNER_KEEP) return false;
    if (typeof name !== "string" || !(module instanceof WebAssembly.Module) || typeof bytes !== "number") return true;
    if (bytes >= 0 && bytes <= this.#maxBytes) this.#keep(name, module, bytes);
    return true;
  }

  /** Holds `module` as the one used last, in the place of one of that name, and lets go of those used longest ago. */
  #keep(name: string, module: WebAssembly.Module, bytes: number): void {
    this.#bytes += bytes - (this.#kept.get(name)?.bytes ?? 0);
    this.#kept.delete(name);
    this.#kept.set(name, { module, bytes });
    for (const [oldest, { bytes: size }] of this.#kept) {
      if (this.#bytes <= this.#maxBytes) break;
      this.#kept.delete(oldest);
      this.#bytes -= size;
    }
  }
}
