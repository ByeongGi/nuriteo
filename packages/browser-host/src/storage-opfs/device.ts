export type StorageDevice = {
  readonly list: () => readonly string[];
  readonly len: (name: string) => number;
  readonly read: (name: string, off: number, into: Uint8Array) => number;
  readonly write: (name: string, off: number, data: Uint8Array) => void;
  readonly truncate: (name: string, len: number) => void;
  readonly flush: (name: string) => void;
  readonly remove: (name: string) => void;
};

export class DeviceError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "DeviceError";
    this.code = code;
  }
}

export const DEVICE_ERRNO = Object.freeze({ ENOENT: -2, EIO: -5, ENOSPC: -28 });

export const CHUNK = 1 << 20;

const DEVICE_OPS = ["list", "len", "read", "write", "truncate", "flush", "remove"] as const;
export type DeviceOp = (typeof DEVICE_OPS)[number];

/** Calls, bytes moved, and milliseconds spent per device operation. */
export type DeviceTimings = Record<DeviceOp, { calls: number; bytes: number; ms: number }>;

/** Wraps `device` so every call is counted and timed into the returned `timings`. */
export function timedDevice(device: StorageDevice): {
  readonly device: StorageDevice;
  readonly timings: DeviceTimings;
} {
  const timings = Object.fromEntries(DEVICE_OPS.map((op) => [op, { calls: 0, bytes: 0, ms: 0 }])) as DeviceTimings;
  const timed = <A extends unknown[], R>(
    op: DeviceOp,
    call: (...args: A) => R,
    bytes: (args: A) => number = () => 0
  ) => {
    return (...args: A): R => {
      const started = performance.now();
      try {
        return call(...args);
      } finally {
        const entry = timings[op];
        entry.calls += 1;
        entry.bytes += bytes(args);
        entry.ms += performance.now() - started;
      }
    };
  };
  return {
    timings,
    device: {
      list: timed("list", device.list),
      len: timed("len", device.len),
      read: timed("read", device.read, ([, , into]) => into.length),
      write: timed("write", device.write, ([, , data]) => data.length),
      truncate: timed("truncate", device.truncate),
      flush: timed("flush", device.flush),
      remove: timed("remove", device.remove)
    }
  };
}

export class MemoryDevice implements StorageDevice {
  private readonly files = new Map<string, { bytes: Uint8Array; len: number }>();

  list = (): readonly string[] => [...this.files.keys()];

  len = (name: string): number => this.files.get(name)?.len ?? -1;

  read = (name: string, off: number, into: Uint8Array): number => {
    const file = this.files.get(name);
    if (file === undefined) throw new DeviceError(DEVICE_ERRNO.ENOENT, `${name} does not exist`);
    const bytes = file.bytes.subarray(Math.min(off, file.len), Math.min(off + into.length, file.len));
    into.set(bytes);
    return bytes.length;
  };

  write = (name: string, off: number, data: Uint8Array): void => {
    const file = this.sized(name, Math.max(this.len(name), off + data.length));
    file.bytes.set(data, off);
  };

  truncate = (name: string, len: number): void => {
    this.sized(name, len);
  };

  flush = (): void => {};

  remove = (name: string): void => {
    this.files.delete(name);
  };

  private sized(name: string, len: number) {
    const file = this.files.get(name) ?? { bytes: new Uint8Array(0), len: 0 };
    if (len > file.bytes.length) {
      const grown = new Uint8Array(Math.max(len, file.bytes.length * 2));
      grown.set(file.bytes.subarray(0, file.len));
      file.bytes = grown;
    } else if (len < file.len) {
      file.bytes.fill(0, len, file.len);
    }
    file.len = len;
    this.files.set(name, file);
    return file;
  }
}
