// process_methods, os, uv, constants, and signal_wrap: the process's identity and resources,
// read from the kernel (uname, sysinfo, /proc, /etc/passwd) rather than from the host.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";

import { isCallable } from "../builtins.ts";
import { readWholeFile } from "../kernel.ts";
import {
  DLOPEN_CONSTANTS,
  ERRNO_CONSTANTS,
  FS_CONSTANTS,
  INTERNAL_CONSTANTS,
  OS_CONSTANTS,
  PRIORITY_CONSTANTS,
  SIGNAL_CONSTANTS,
  TRACE_CONSTANTS,
  UV_ERRORS,
  ZLIB_CONSTANTS
} from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { AsyncWrap } from "./async-wrap.ts";

const { clock: CLOCK } = SYSCALL_FLAGS;
const PATH_MAX = 4096;
const text = new TextDecoder();

const nullProto = <T extends object>(value: T): T => Object.assign(Object.create(null) as T, value);

/**
 * DefineCryptoConstants with OpenSSL: node_constants.cc's values from the OpenSSL headers, which
 * generate-node-data.ts does not read, as host Node v26.15.1 reports them (constants.test.ts checks
 * them against it and against the generated CRYPTO_CONSTANTS they include).
 */
export const OPENSSL_CRYPTO_CONSTANTS: Readonly<Record<string, number | string>> = {
  OPENSSL_VERSION_NUMBER: 810549408,
  SSL_OP_ALL: 2147485776,
  SSL_OP_ALLOW_NO_DHE_KEX: 1024,
  SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION: 262144,
  SSL_OP_CIPHER_SERVER_PREFERENCE: 4194304,
  SSL_OP_CISCO_ANYCONNECT: 32768,
  SSL_OP_COOKIE_EXCHANGE: 8192,
  SSL_OP_CRYPTOPRO_TLSEXT_BUG: 2147483648,
  SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS: 2048,
  SSL_OP_LEGACY_SERVER_CONNECT: 4,
  SSL_OP_NO_COMPRESSION: 131072,
  SSL_OP_NO_ENCRYPT_THEN_MAC: 524288,
  SSL_OP_NO_QUERY_MTU: 4096,
  SSL_OP_NO_RENEGOTIATION: 1073741824,
  SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 65536,
  SSL_OP_NO_SSLv2: 0,
  SSL_OP_NO_SSLv3: 33554432,
  SSL_OP_NO_TICKET: 16384,
  SSL_OP_NO_TLSv1: 67108864,
  SSL_OP_NO_TLSv1_1: 268435456,
  SSL_OP_NO_TLSv1_2: 134217728,
  SSL_OP_NO_TLSv1_3: 536870912,
  SSL_OP_PRIORITIZE_CHACHA: 2097152,
  SSL_OP_TLS_ROLLBACK_BUG: 8388608,
  ENGINE_METHOD_RSA: 1,
  ENGINE_METHOD_DSA: 2,
  ENGINE_METHOD_DH: 4,
  ENGINE_METHOD_RAND: 8,
  ENGINE_METHOD_EC: 2048,
  ENGINE_METHOD_CIPHERS: 64,
  ENGINE_METHOD_DIGESTS: 128,
  ENGINE_METHOD_PKEY_METHS: 512,
  ENGINE_METHOD_PKEY_ASN1_METHS: 1024,
  ENGINE_METHOD_ALL: 65535,
  ENGINE_METHOD_NONE: 0,
  DH_CHECK_P_NOT_SAFE_PRIME: 2,
  DH_CHECK_P_NOT_PRIME: 1,
  DH_UNABLE_TO_CHECK_GENERATOR: 4,
  DH_NOT_SUITABLE_GENERATOR: 8,
  RSA_PKCS1_PADDING: 1,
  RSA_SSLV23_PADDING: 2,
  RSA_NO_PADDING: 3,
  RSA_PKCS1_OAEP_PADDING: 4,
  RSA_X931_PADDING: 5,
  RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1,
  RSA_PSS_SALTLEN_MAX_SIGN: -2,
  RSA_PSS_SALTLEN_AUTO: -2,
  defaultCoreCipherList:
    "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA",
  TLS1_VERSION: 769,
  TLS1_1_VERSION: 770,
  TLS1_2_VERSION: 771,
  TLS1_3_VERSION: 772,
  POINT_CONVERSION_COMPRESSED: 2,
  POINT_CONVERSION_UNCOMPRESSED: 4,
  POINT_CONVERSION_HYBRID: 6
};

/** NODE_DEFINE_CONSTANT: each value read-only and undeletable on a null-prototype object. */
const constants = (
  values: Readonly<Record<string, number | string>>,
  groups: Readonly<Record<string, object>> = {}
): Record<string, unknown> => {
  const target = nullProto({ ...groups });
  for (const [name, value] of Object.entries(values))
    Object.defineProperty(target, name, { value, enumerable: true, writable: false, configurable: false });
  return target;
};

export function constantsBinding(): BindingObject {
  return nullProto({
    os: constants(OS_CONSTANTS, {
      dlopen: constants(DLOPEN_CONSTANTS),
      errno: constants(ERRNO_CONSTANTS),
      signals: constants(SIGNAL_CONSTANTS),
      priority: constants(PRIORITY_CONSTANTS)
    }),
    fs: constants(FS_CONSTANTS),
    crypto: constants(OPENSSL_CRYPTO_CONSTANTS),
    zlib: constants(ZLIB_CONSTANTS),
    trace: constants(TRACE_CONSTANTS),
    internal: constants(INTERNAL_CONSTANTS)
  });
}

export function uvBinding(): BindingObject {
  const byCode = new Map(UV_ERRORS.map(([name, code, message]) => [code, [name, message] as const]));
  return {
    ...Object.fromEntries(UV_ERRORS.map(([name, code]) => [`UV_${name}`, code])),
    // lib/internal/errors.js fills this lazily with `??=`; it must exist and start out undefined.
    errmap: undefined,
    errname: (code: number) => byCode.get(code)?.[0] ?? `Unknown system error ${code}`,
    getErrorMap: () => new Map([...byCode].map(([code, entry]) => [code, [...entry]])),
    getErrorMessage: (code: number) => byCode.get(code)?.[1] ?? `Unknown system error ${code}`
  };
}

/** A user record from the kernel's /etc/passwd. */
type Passwd = {
  readonly username: string;
  readonly uid: number;
  readonly gid: number;
  readonly homedir: string;
  readonly shell: string;
};

export function readText(rt: Runtime, path: string): string | undefined {
  try {
    return text.decode(readWholeFile(rt.kernel.sys, path));
  } catch (error) {
    if (error instanceof SyscallError) return undefined;
    throw error;
  }
}

function passwdEntry(rt: Runtime, uid: number): Passwd | undefined {
  for (const line of (readText(rt, "/etc/passwd") ?? "").split("\n")) {
    const [username = "", , id = "", gid = "", , homedir = "", shell = ""] = line.split(":");
    if (Number(id) === uid && username !== "") return { username, uid, gid: Number(gid), homedir, shell };
  }
  return undefined;
}

export function osBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  const cpuCount = (): number => {
    const mask = sys.sched_getaffinity(0, 128);
    let count = 0;
    for (const byte of mask) for (let bit = byte; bit !== 0; bit &= bit - 1) count += 1;
    return Math.max(count, 1);
  };
  return {
    isBigEndian: false,
    getHostname: () => sys.uname().nodename,
    getOSInformation() {
      const uts = sys.uname();
      return [uts.sysname, uts.version, uts.release, uts.machine];
    },
    getHomeDirectory: () => rt.config.env["HOME"] ?? passwdEntry(rt, sys.getuid())?.homedir ?? "/",
    getTotalMem: () => {
      const info = sys.sysinfo();
      return Number(info.totalram) * info.mem_unit;
    },
    getFreeMem: () => {
      const info = sys.sysinfo();
      return Number(info.freeram) * info.mem_unit;
    },
    getUptime: () => sys.sysinfo().uptime,
    getLoadAvg(into: Float64Array) {
      const { loads } = sys.sysinfo();
      loads.forEach((load, index) => (into[index] = Number(load) / 65536));
    },
    getAvailableParallelism: cpuCount,
    getCPUs(): (string | number)[] {
      const info = readText(rt, "/proc/cpuinfo") ?? "";
      const model = /^(?:model name|Model)\s*:\s*(.*)$/m.exec(info)?.[1] ?? "unknown";
      const mhz = Number(/^cpu MHz\s*:\s*([\d.]+)$/m.exec(info)?.[1] ?? 0);
      return Array.from({ length: cpuCount() }, () => [model, Math.floor(mhz), 0, 0, 0, 0, 0]).flat();
    },
    // The kernel has no AF_NETLINK for libuv to list interfaces with; its one interface is `lo`.
    getInterfaceAddresses: () => [
      ...["lo", "127.0.0.1", "255.0.0.0", "IPv4", "00:00:00:00:00:00", true, -1],
      ...["lo", "::1", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "IPv6", "00:00:00:00:00:00", true, 0]
    ],
    getUserInfo(_options: unknown, context: Record<string, unknown>): object | undefined {
      const uid = sys.getuid();
      const entry = passwdEntry(rt, uid);
      if (entry === undefined) {
        Object.assign(context, { errno: -2, code: "ENOENT", syscall: "uv_os_get_passwd" });
        return undefined;
      }
      return { uid: entry.uid, gid: entry.gid, username: entry.username, homedir: entry.homedir, shell: entry.shell };
    },
    getPriority: () => 0,
    setPriority: () => 0
  };
}

/** A best-effort memory and CPU report; the host supplies what the worker can see. */
export type ResourceProbe = {
  readonly memoryUsage: () => {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  };
  /** The engine's heap limit in bytes, as `v8.getHeapStatistics().heap_size_limit` reports it. */
  readonly heapSizeLimit: () => number;
};

/** node_v8.cc's HEAP_STATISTICS_PROPERTIES, in buffer order. */
const HEAP_STATISTICS = [
  "kTotalHeapSizeIndex",
  "kTotalHeapSizeExecutableIndex",
  "kTotalPhysicalSizeIndex",
  "kTotalAvailableSize",
  "kUsedHeapSizeIndex",
  "kHeapSizeLimitIndex",
  "kMallocedMemoryIndex",
  "kPeakMallocedMemoryIndex",
  "kDoesZapGarbageIndex",
  "kNumberOfNativeContextsIndex",
  "kNumberOfDetachedContextsIndex",
  "kTotalGlobalHandlesSizeIndex",
  "kUsedGlobalHandlesSizeIndex",
  "kExternalMemoryIndex"
] as const;

/**
 * `v8.getHeapStatistics()` from what a worker can see of its heap: used and total from the
 * probe, the limit from the engine. npm sizes its packument cache from `heap_size_limit`.
 */
export function heapStatisticsMembers(probe: ResourceProbe): BindingObject {
  const buffer = new Float64Array(HEAP_STATISTICS.length);
  const at = Object.fromEntries(HEAP_STATISTICS.map((name, index) => [name, index])) as Record<
    (typeof HEAP_STATISTICS)[number],
    number
  >;
  return {
    ...at,
    heapStatisticsBuffer: buffer,
    updateHeapStatisticsBuffer(): void {
      const usage = probe.memoryUsage();
      const limit = probe.heapSizeLimit();
      buffer.fill(0);
      buffer[at.kTotalHeapSizeIndex] = usage.heapTotal;
      buffer[at.kTotalPhysicalSizeIndex] = usage.heapTotal;
      buffer[at.kUsedHeapSizeIndex] = usage.heapUsed;
      buffer[at.kHeapSizeLimitIndex] = limit;
      buffer[at.kTotalAvailableSize] = Math.max(0, limit - usage.heapUsed);
      buffer[at.kExternalMemoryIndex] = usage.external;
      buffer[at.kNumberOfNativeContextsIndex] = 1;
    }
  };
}

export function processMethodsBinding(rt: Runtime, probe: ResourceProbe, startNow: number): BindingObject {
  const { sys } = rt.kernel;
  const { clock } = rt.host;
  const hrtimeBuffer = new Uint32Array(3);
  const hrtimeBig = new BigUint64Array(hrtimeBuffer.buffer, 0, 1);
  // libuv's uv_hrtime is CLOCK_MONOTONIC; take the kernel's once and advance it with the worker's clock.
  const monotonic = sys.clock_gettime(CLOCK.CLOCK_MONOTONIC);
  const originNs =
    BigInt(monotonic.tv_sec) * 1_000_000_000n + BigInt(monotonic.tv_nsec) - BigInt(Math.round(clock.now() * 1e6));
  const nowNs = (): bigint => originNs + BigInt(Math.round(clock.now() * 1e6));
  let title = "node";

  const uvException = (errno: number, syscall: string, path: string, dest?: string): Error => {
    const UVException: unknown = Reflect.get(Object(requireBuiltin(rt, "internal/errors")), "UVException");
    const made: unknown = isCallable(UVException)
      ? Reflect.construct(UVException, [{ errno: -errno, syscall, path, dest }])
      : undefined;
    return made instanceof Error ? made : new Error(`${syscall} failed`);
  };

  return {
    hrtimeBuffer,
    hrtime() {
      const ns = nowNs();
      const seconds = ns / 1_000_000_000n;
      hrtimeBuffer[0] = Number(seconds >> 32n);
      hrtimeBuffer[1] = Number(seconds & 0xffffffffn);
      hrtimeBuffer[2] = Number(ns % 1_000_000_000n);
    },
    hrtimeBigInt() {
      hrtimeBig[0] = nowNs();
    },
    cwd: () => sys.getcwd(PATH_MAX),
    chdir(directory: string) {
      try {
        sys.chdir(directory);
      } catch (error) {
        if (error instanceof SyscallError) throw uvException(error.errno, "chdir", sys.getcwd(PATH_MAX), directory);
        throw error;
      }
    },
    umask(mask?: number): number {
      if (mask === undefined) {
        const old = sys.umask(0);
        sys.umask(old);
        return old;
      }
      return sys.umask(mask);
    },
    uptime: () => (clock.now() - startNow) / 1000,
    _rawDebug: (message: string) => rt.writeStderr(`${message}\n`),
    memoryUsage(into: Float64Array) {
      const usage = probe.memoryUsage();
      into.set([usage.rss, usage.heapTotal, usage.heapUsed, usage.external, usage.arrayBuffers]);
    },
    rss: () => probe.memoryUsage().rss,
    // The kernel cannot see the worker's CPU time; elapsed time stands in for user time.
    cpuUsage(into: Float64Array) {
      into[0] = Math.round((clock.now() - startNow) * 1000);
      into[1] = 0;
    },
    threadCpuUsage(into: Float64Array) {
      into[0] = Math.round((clock.now() - startNow) * 1000);
      into[1] = 0;
    },
    resourceUsage(into: Float64Array) {
      into.fill(0);
      into[0] = Math.round((clock.now() - startNow) * 1000);
      into[2] = Math.round(probe.memoryUsage().rss / 1024);
    },
    availableMemory: () => {
      const info = sys.sysinfo();
      return Number(info.freeram) * info.mem_unit;
    },
    constrainedMemory: () => 0,
    _getActiveHandles: () => [],
    _getActiveRequests: () => [],
    getActiveResourcesInfo: () => [],
    _kill: (pid: number, signal: number) => negativeErrno(() => sys.kill(pid, signal)),
    reallyExit: (code: number) => rt.exit(code),
    setEmitWarningSync(emit: (message: string, type?: string) => void) {
      rt.emitWarningSync = emit;
    },
    patchProcessObject(process: object) {
      Object.defineProperty(process, "title", {
        get: () => title,
        set: (value: unknown) => {
          title = String(value);
        },
        enumerable: true,
        configurable: true
      });
      Object.assign(process, {
        argv: [...rt.config.argv],
        execArgv: [...rt.config.execArgv],
        pid: sys.getpid(),
        ppid: sys.getppid(),
        execPath: rt.config.execPath,
        debugPort: 9229
      });
    }
  };
}

/** Runs a syscall and answers as a libuv call does: 0, or a negative errno. */
export function negativeErrno(call: () => unknown): number {
  try {
    call();
    return 0;
  } catch (error) {
    if (error instanceof SyscallError) return -error.errno;
    throw error;
  }
}

/** uv_signal_t over the kernel's signals: `onsignal` runs as a loop callback per delivery. */
export function signalWrapBinding(rt: Runtime): BindingObject {
  class Signal extends AsyncWrap {
    onsignal: unknown = undefined;
    #signal = 0;
    #ref = true;
    #closed = false;
    readonly #listener = (signal: number): void => {
      const onsignal = this.onsignal;
      if (isCallable(onsignal)) rt.loop.callback(this, () => onsignal.call(this, signal));
    };

    start(signal: number): number {
      if (this.#signal === signal) return 0;
      this.stop();
      const result = negativeErrno(() => rt.signals.listen(signal, this.#listener));
      if (result === 0) {
        this.#signal = signal;
        this.#updateRef();
      }
      return result;
    }

    stop(): number {
      if (this.#signal !== 0) rt.signals.unlisten(this.#signal, this.#listener);
      this.#signal = 0;
      this.#updateRef();
      return 0;
    }

    close(callback?: () => void): void {
      if (this.#closed) return;
      this.#closed = true;
      this.stop();
      if (callback !== undefined) rt.loop.post(() => rt.loop.callback(this, callback));
    }

    ref(): void {
      this.#ref = true;
      this.#updateRef();
    }

    unref(): void {
      this.#ref = false;
      this.#updateRef();
    }

    hasRef(): boolean {
      return this.#ref;
    }

    getAsyncId(): number {
      return -1;
    }

    /** An active, referenced signal handle keeps the loop alive, as uv_signal_start does. */
    #updateRef(): void {
      if (this.#signal !== 0 && this.#ref && !this.#closed) rt.loop.ref(this);
      else rt.loop.unref(this);
    }
  }
  return { Signal };
}

/**
 * process.report as far as a worker can answer: settings are kept, and `getReport` gives the
 * header with no `glibcVersionRuntime` and no shared objects, since the guest links no libc.
 * npm reads exactly that to decide the libc family, so it installs no `-gnu` or `-musl` binary.
 */
export function reportBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  const settings = {
    directory: "",
    filename: "",
    compact: false,
    excludeNetwork: false,
    excludeEnv: false,
    signal: "SIGUSR2",
    onFatalError: false,
    onSignal: false,
    onUncaught: false
  };
  const header = (): Record<string, unknown> => {
    const uts = sys.uname();
    const versions = Reflect.get(rt.process, "versions") as Record<string, string> | undefined;
    return {
      reportVersion: 5,
      event: "JavaScript API",
      trigger: "GetReport",
      filename: null,
      dumpEventTime: new Date().toISOString(),
      processId: sys.getpid(),
      threadId: 0,
      cwd: sys.getcwd(4096),
      commandLine: [...rt.config.argv],
      nodejsVersion: `v${versions?.["node"] ?? ""}`,
      wordSize: 32,
      arch: Reflect.get(rt.process, "arch"),
      platform: "linux",
      componentVersions: { ...versions },
      release: { name: "node" },
      osName: uts.sysname,
      osRelease: uts.release,
      osVersion: uts.version,
      osMachine: uts.machine,
      host: uts.nodename
    };
  };
  return {
    getReport: (): string =>
      JSON.stringify({ header: header(), javascriptStack: { message: "", stack: [] }, libuv: [], sharedObjects: [] }),
    writeReport: (): string => "",
    getDirectory: () => settings.directory,
    setDirectory: (value: string) => void (settings.directory = value),
    getFilename: () => settings.filename,
    setFilename: (value: string) => void (settings.filename = value),
    getCompact: () => settings.compact,
    setCompact: (value: boolean) => void (settings.compact = value),
    getExcludeNetwork: () => settings.excludeNetwork,
    setExcludeNetwork: (value: boolean) => void (settings.excludeNetwork = value),
    getExcludeEnv: () => settings.excludeEnv,
    setExcludeEnv: (value: boolean) => void (settings.excludeEnv = value),
    getSignal: () => settings.signal,
    setSignal: (value: string) => void (settings.signal = value),
    shouldReportOnFatalError: () => settings.onFatalError,
    setReportOnFatalError: (value: boolean) => void (settings.onFatalError = value),
    shouldReportOnSignal: () => settings.onSignal,
    setReportOnSignal: (value: boolean) => void (settings.onSignal = value),
    shouldReportOnUncaughtException: () => settings.onUncaught,
    setReportOnUncaughtException: (value: boolean) => void (settings.onUncaught = value)
  };
}
