/**
 * The host side of `system-storage`'s `Device` trait: a flat directory of named byte files.
 * Bytes are durable only after `flush(name)`; `write` creates the file and zero-fills gaps;
 * `truncate` creates a missing file; `remove` of a missing file is fine.
 */
export type StorageDevice = {
  readonly list: () => readonly string[];
  /** The length, or -1 when the file does not exist. */
  readonly len: (name: string) => number;
  /** Fills `into` from `off`; returns the count, short only at end of file. */
  readonly read: (name: string, off: number, into: Uint8Array) => number;
  readonly write: (name: string, off: number, data: Uint8Array) => void;
  readonly truncate: (name: string, len: number) => void;
  readonly flush: (name: string) => void;
  readonly remove: (name: string) => void;
};

/** A device failure carrying the negative code the wasm store receives. */
export class DeviceError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "DeviceError";
    this.code = code;
  }
}

export const DEVICE_ERRNO = Object.freeze({ ENOENT: -2, EIO: -5, ENOSPC: -28 });

/** The most bytes one handle call moves. */
export const CHUNK = 1 << 20;

/** Every write is durable at once. Files keep spare capacity so appends do not copy. */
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
