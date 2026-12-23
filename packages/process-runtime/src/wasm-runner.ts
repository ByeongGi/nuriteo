import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import { Killed } from "./runner.ts";
import type { Program, ProgramContext } from "./runner.ts";
import { clocksOf, IMPORTS, translate, Wasi, WasiFault } from "./wasi/preview1.ts";
import type { Kind, WasiHost } from "./wasi/preview1.ts";
import { Wali, waliImport } from "./wali/host.ts";

const { at: AT, open: O, dirent: DT, signal: SIG } = SYSCALL_FLAGS;

/** The import module of WASI preview 1, and its name before the snapshot. */
const WASI_MODULES: ReadonlySet<string> = new Set(["wasi_snapshot_preview1", "wasi_unstable"]);
/** The status a shell reports for a file it found but could not run. */
const CANNOT_RUN = 126;
/** One `read` moves at most the sync slot's data area. */
const READ_CHUNK = 1 << 20;

const encoder = new TextEncoder();

function readProgram(sys: Sys, path: string): Uint8Array {
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (let chunk = sys.read(fd, READ_CHUNK); chunk.byteLength > 0; chunk = sys.read(fd, READ_CHUNK)) {
      // The slot is reused by the next call, so each chunk is copied out of it.
      chunks.push(chunk.slice());
      length += chunk.byteLength;
    }
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return bytes;
  } finally {
    sys.close(fd);
  }
}

function readable(sys: Sys, directory: string): boolean {
  try {
    sys.close(sys.openat(AT.AT_FDCWD, directory, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0));
    return true;
  } catch (error) {
    if (error instanceof SyscallError && error.errno === ERRNO.EACCES) return false;
    throw error;
  }
}

/**
 * The directories a program may open, as `(name, real path)` pairs. WASI preview 1 has no working
 * directory: wasi-libc strips the leading `/` and `./` of every path and picks the preopen with the
 * longest matching name. So each directory of `/` is preopened under its own name, which serves
 * absolute paths, and the working directory as `.`, which serves the rest. A relative path whose
 * first component names a directory of `/` (`tmp/x` run in `/workspace`) therefore opens under `/`.
 */
function preopens(sys: Sys): string[] {
  const pairs: string[] = [];
  const root = sys.openat(AT.AT_FDCWD, "/", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  try {
    for (let batch = sys.getdents64(root, 32_768); batch.length > 0; batch = sys.getdents64(root, 32_768)) {
      for (const entry of batch) {
        if (entry.d_type !== DT.DT_DIR || entry.d_name === "." || entry.d_name === "..") continue;
        const path = `/${entry.d_name}`;
        // A directory the user may not read, such as /root, is left out, as it is closed to any program.
        if (readable(sys, path)) pairs.push(path, path);
      }
    }
  } finally {
    sys.close(root);
  }
  pairs.push(".", sys.getcwd(4096));
  return pairs;
}

/** Wasm hands an i32 over as a signed number and an i64 as a BigInt. */
function argument(kind: Kind, value: unknown): number | bigint {
  if (kind === "u32") return Number(value) >>> 0;
  const wide = BigInt(value as bigint);
  return kind === "u64" ? BigInt.asUintN(64, wide) : BigInt.asIntN(64, wide);
}

type WasiImport = (...args: unknown[]) => number | undefined;

function wasiImports(state: Wasi): Record<string, WasiImport> {
  const imports: Record<string, WasiImport> = {};
  for (const [name, { sig, run }] of Object.entries(IMPORTS)) {
    imports[name] = (...args) => {
      try {
        return run(state, ...sig.map((kind, index) => argument(kind, args[index])));
      } catch (error) {
        if (error instanceof WasiFault) return error.errno;
        if (error instanceof SyscallError) return translate(error.errno);
        throw error;
      }
    };
  }
  return imports;
}

/** The first import the runner cannot provide, as `module.name`. */
function missingImport(module: WebAssembly.Module): string | undefined {
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    if (!WASI_MODULES.has(from) || kind !== "function" || !(name in IMPORTS)) return `${from}.${name}`;
  }
  return undefined;
}

/** The import module of the WebAssembly Linux Interface, which wali-musl links against. */
const WALI_MODULE = "wali";

/** Whether the module is a WALI program: it imports from `wali` and from nothing else. */
function isWali(module: WebAssembly.Module): boolean {
  const imports = WebAssembly.Module.imports(module);
  return imports.length > 0 && imports.every(({ module: from }) => from === WALI_MODULE);
}

/**
 * Runs a module linked against wali-musl: its `_start`, which asks the host for the arguments
 * and the environment and ends with `__proc_exit`.
 */
async function runWali(
  context: ProgramContext,
  module: WebAssembly.Module,
  refuse: (reason: string) => number
): Promise<number> {
  const { sys, image } = context;
  const name = image.argv[0] ?? image.path;
  const host = new Wali({
    sys,
    signals: context.signals,
    argv: image.argv,
    envp: image.envp,
    exit: context.exit,
    report: (message) => sys.write(2, encoder.encode(`${name}: ${message}\n`))
  });
  const imports: Record<string, WebAssembly.ImportValue> = {};
  for (const { name: wanted, kind } of WebAssembly.Module.imports(module)) {
    const provided = kind === "function" ? waliImport(host, wanted) : undefined;
    if (provided === undefined)
      return refuse(`needs the import ${WALI_MODULE}.${wanted}, which this WALI host does not have`);
    imports[wanted] = provided;
  }
  const instance = await WebAssembly.instantiate(module, { [WALI_MODULE]: imports });
  const { memory, _start: start, __indirect_function_table: table } = instance.exports;
  if (!(memory instanceof WebAssembly.Memory)) return refuse("exports no memory");
  if (typeof start !== "function") return refuse("exports no _start");
  host.attach(memory, table instanceof WebAssembly.Table ? table : undefined);
  start();
  return 0;
}

/**
 * Runs the WebAssembly module at `image.path`. A module that imports only from `wali` runs
 * against the Linux syscall interface (./wali/host.ts); any other runs as a WASI preview 1
 * command, with the process's arguments, environment and descriptors 0 to 2. Either way the
 * entry is `_start`, and a trap ends the process as `abort` does.
 */
export const wasmProgram: Program = async (context: ProgramContext): Promise<number> => {
  const { sys, image } = context;
  const refuse = (reason: string): number => {
    sys.write(2, encoder.encode(`${image.argv[0] ?? image.path}: ${reason}\n`));
    return CANNOT_RUN;
  };
  let module: WebAssembly.Module;
  try {
    module = await WebAssembly.compile(readProgram(sys, image.path) as Uint8Array<ArrayBuffer>);
  } catch (error) {
    if (!(error instanceof WebAssembly.CompileError)) throw error;
    return refuse(`not a valid WebAssembly module: ${error.message}`);
  }
  if (isWali(module)) {
    try {
      return await runWali(context, module, refuse);
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) throw error;
      sys.write(2, encoder.encode(`${image.argv[0] ?? image.path}: ${error.message}\n`));
      throw new Killed(SIG.SIGABRT);
    }
  }
  const missing = missingImport(module);
  if (missing !== undefined) return refuse(`needs the import ${missing}, which is not WASI preview 1 or WALI`);

  const host: WasiHost = { sys, now: () => performance.now(), exit: context.exit };
  const state = new Wasi(host, clocksOf(host), image.argv, image.envp, preopens(sys), [0, 1, 2]);
  const imports = wasiImports(state);
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: imports, wasi_unstable: imports });
  const { memory, _start: start } = instance.exports;
  if (!(memory instanceof WebAssembly.Memory)) return refuse("exports no memory");
  if (typeof start !== "function") return refuse("exports no _start; it is not a WASI command");
  state.memory = memory;
  try {
    start();
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    sys.write(2, encoder.encode(`${image.argv[0] ?? image.path}: ${error.message}\n`));
    throw new Killed(SIG.SIGABRT);
  }
  return 0;
};
