// internalBinding('wasi'): Node's src/node_wasi.cc (argument conversion and its errors) in front of
// the uvwasi port the wasm runner shares, packages/process-runtime/src/wasi/preview1.ts.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import {
  clocksOf,
  E,
  IMPORTS,
  translate,
  Wasi,
  WASI_ERRNO,
  WasiFault
} from "../../../process-runtime/src/wasi/preview1.ts";
import type { Clocks, Kind, WasiHost } from "../../../process-runtime/src/wasi/preview1.ts";

import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";

/** node_wasi.cc's slow-path ConvertType: a u32 is a number (wasm's i32 arrives signed, read as unsigned, as the fast path does), a u64/s64 is a BigInt. */
function convert(kind: Kind, value: unknown): number | bigint | undefined {
  if (kind === "u32")
    return typeof value === "number" && Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff
      ? value >>> 0
      : undefined;
  if (typeof value !== "bigint") return undefined;
  return kind === "u64" ? BigInt.asUintN(64, value) : BigInt.asIntN(64, value);
}

/** node_errors.h's THROW_ERR_*: the plain constructor's error with a `code`; these codes are not in lib's internal/errors. */
const nativeError = (Make: ErrorConstructor, code: string, message: string): Error =>
  Object.assign(new Make(message), { code });

export function wasiBinding(rt: Runtime): BindingObject {
  const STATE = Symbol("wasi");
  const host: WasiHost = { sys: rt.kernel.sys, now: () => rt.host.clock.now(), exit: (code) => rt.exit(code) };
  let clocks: Clocks | undefined;
  class WASI {
    constructor(args: string[], env: string[], preopens: string[], stdio: number[]) {
      let state: Wasi;
      try {
        state = new Wasi(host, (clocks ??= clocksOf(host)), args, env, preopens, stdio);
      } catch (error) {
        const errno =
          error instanceof WasiFault ? error.errno : error instanceof SyscallError ? translate(error.errno) : undefined;
        if (errno === undefined) throw error;
        // WASIException: "<code>, uvwasi_init" with errno, code and syscall.
        const code = `UVWASI_${WASI_ERRNO[errno] ?? "UNKNOWN_ERROR"}`;
        throw Object.assign(new Error(`${code}, uvwasi_init`), { errno, code, syscall: "uvwasi_init" });
      }
      Object.defineProperty(this, STATE, { value: state });
      // An instance method in node_wasi.cc, so an own enumerable property that lib/wasi.js can delete.
      Object.defineProperty(this, "_setMemory", {
        enumerable: true,
        configurable: true,
        writable: true,
        value: function _setMemory(memory: unknown): void {
          if (!(memory instanceof WebAssembly.Memory)) {
            throw nativeError(
              TypeError,
              "ERR_INVALID_ARG_TYPE",
              '"instance.exports.memory" property must be a WebAssembly.Memory object'
            );
          }
          state.memory = memory;
        }
      });
    }
  }

  for (const [name, { sig, run }] of Object.entries(IMPORTS)) {
    const method = function (this: unknown, ...args: unknown[]): number | undefined {
      if (args.length !== sig.length) return E.EINVAL;
      const values: (number | bigint)[] = [];
      for (let i = 0; i < sig.length; i += 1) {
        const value = convert(sig[i] as Kind, args[i]);
        if (value === undefined) return E.EINVAL;
        values.push(value);
      }
      const state: unknown = Reflect.get(Object(this), STATE);
      if (!(state instanceof Wasi)) return undefined;
      if (state.memory === undefined)
        throw nativeError(Error, "ERR_WASI_NOT_STARTED", "wasi.start() has not been called");
      try {
        return run(state, ...values);
      } catch (error) {
        if (error instanceof WasiFault) return error.errno;
        if (error instanceof SyscallError) return translate(error.errno);
        throw error;
      }
    };
    Object.defineProperty(method, "name", { value: name });
    Object.defineProperty(method, "length", { value: sig.length });
    // C++ prototype methods are enumerable; lib/wasi.js binds every enumerable member of the instance.
    Object.defineProperty(WASI.prototype, name, {
      value: method,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return { WASI };
}
