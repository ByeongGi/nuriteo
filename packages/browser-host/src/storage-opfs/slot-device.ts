import { CHUNK, DEVICE_ERRNO, DeviceError } from "./device.ts";
import type { StorageDevice } from "./device.ts";

/** The subset of `FileSystemSyncAccessHandle` the slot device uses. */
export type SyncHandle = {
  readonly read: (into: Uint8Array, options: { at: number }) => number;
  readonly write: (data: Uint8Array, options: { at: number }) => number;
  readonly truncate: (size: number) => void;
  readonly flush: () => void;
  readonly getSize: () => number;
  readonly close: () => void;
};

/** A directory whose files open asynchronously into synchronous handles. */
export type SlotDirectory = {
  readonly list: () => Promise<readonly string[]>;
  /** Opens a file, creating it empty if missing. */
  readonly open: (file: string) => Promise<SyncHandle>;
};

/**
 * Slot file layout: a 64-byte header, then the logical file's bytes. A zero-length slot is free.
 * Header: "VKSLOT01", the UTF-8 name's length as one byte, the name, zero padding.
 */
export const SLOT_HEADER = 64;
const MAGIC = new TextEncoder().encode("VKSLOT01");
const MAX_NAME = SLOT_HEADER - MAGIC.length - 1;
const SLOT_FILE = /^slot-(\d+)$/;
export const SPARE_SLOTS = 8;

type Slot = { readonly file: string; readonly handle: SyncHandle; name: string | undefined };

function encodeHeader(name: string): Uint8Array {
  const encoded = new TextEncoder().encode(name);
  if (encoded.length > MAX_NAME) throw new DeviceError(-36, `device file name ${name} is longer than ${MAX_NAME} bytes`);
  const header = new Uint8Array(SLOT_HEADER);
  header.set(MAGIC);
  header[MAGIC.length] = encoded.length;
  header.set(encoded, MAGIC.length + 1);
  return header;
}

function decodeHeader(header: Uint8Array): string | undefined {
  if (header.length < SLOT_HEADER || !MAGIC.every((byte, i) => header[i] === byte)) return undefined;
  const len = header[MAGIC.length] ?? 0;
  if (len === 0 || len > MAX_NAME) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(header.subarray(MAGIC.length + 1, MAGIC.length + 1 + len));
  } catch {
    return undefined;
  }
}

function readAll(handle: SyncHandle, at: number, into: Uint8Array): number {
  let done = 0;
  while (done < into.length) {
    const n = handle.read(into.subarray(done, Math.min(into.length, done + CHUNK)), { at: at + done });
    if (n === 0) break;
    done += n;
  }
  return done;
}

/**
 * A `StorageDevice` over a pool of slot files kept open for the device's life, so creating a
 * logical file is synchronous: it claims a free slot and writes the header, which becomes
 * durable with the file's next flush. Call `refill()` between batches of store calls.
 */
export class SlotDevice implements StorageDevice {
  private readonly byName = new Map<string, Slot>();
  private readonly free: Slot[] = [];
  private nextIndex = 0;
  private readonly dir: SlotDirectory;

  private constructor(dir: SlotDirectory) {
    this.dir = dir;
  }

  static async open(dir: SlotDirectory): Promise<SlotDevice> {
    const device = new SlotDevice(dir);
    const header = new Uint8Array(SLOT_HEADER);
    const files = (await dir.list()).filter((file) => SLOT_FILE.test(file)).sort();
    for (const file of files) {
      device.nextIndex = Math.max(device.nextIndex, Number(SLOT_FILE.exec(file)?.[1]) + 1);
      const handle = await dir.open(file);
      const size = handle.getSize();
      header.fill(0);
      const name = size >= SLOT_HEADER && readAll(handle, 0, header) === SLOT_HEADER ? decodeHeader(header) : undefined;
      const slot: Slot = { file, handle, name };
      if (name === undefined) {
        if (size > 0) {
          handle.truncate(0);
          handle.flush();
        }
        device.free.push(slot);
      } else if (device.byName.has(name)) {
        device.close();
        handle.close();
        throw new DeviceError(DEVICE_ERRNO.EIO, `slot files ${device.byName.get(name)?.file} and ${file} both hold ${name}`);
      } else {
        device.byName.set(name, slot);
      }
    }
    await device.refill();
    return device;
  }

  /** Free slots on hand; a create fails once this reaches zero. */
  get spare(): number {
    return this.free.length;
  }

  /** Slot files in use and free, for reporting. */
  get slots(): number {
    return this.byName.size + this.free.length;
  }

  /** Opens new empty slot files until at least `SPARE_SLOTS` are free. */
  async refill(): Promise<void> {
    while (this.free.length < SPARE_SLOTS) {
      const file = `slot-${String(this.nextIndex++).padStart(6, "0")}`;
      const handle = await this.dir.open(file);
      if (handle.getSize() !== 0) handle.truncate(0);
      this.free.push({ file, handle, name: undefined });
    }
  }

  close(): void {
    for (const slot of [...this.byName.values(), ...this.free]) slot.handle.close();
    this.byName.clear();
    this.free.length = 0;
  }

  list = (): readonly string[] => [...this.byName.keys()];

  len = (name: string): number => {
    const slot = this.byName.get(name);
    return slot === undefined ? -1 : slot.handle.getSize() - SLOT_HEADER;
  };

  read = (name: string, off: number, into: Uint8Array): number => {
    const slot = this.byName.get(name);
    if (slot === undefined) throw new DeviceError(DEVICE_ERRNO.ENOENT, `${name} does not exist`);
    return readAll(slot.handle, SLOT_HEADER + off, into);
  };

  write = (name: string, off: number, data: Uint8Array): void => {
    const { handle } = this.claim(name);
    for (let done = 0; done < data.length; ) {
      const piece = data.subarray(done, Math.min(data.length, done + CHUNK));
      const n = handle.write(piece, { at: SLOT_HEADER + off + done });
      if (n <= 0) throw new DeviceError(DEVICE_ERRNO.EIO, `short write to ${name}`);
      done += n;
    }
  };

  truncate = (name: string, len: number): void => {
    this.claim(name).handle.truncate(SLOT_HEADER + len);
  };

  flush = (name: string): void => {
    this.byName.get(name)?.handle.flush();
  };

  remove = (name: string): void => {
    const slot = this.byName.get(name);
    if (slot === undefined) return;
    slot.handle.truncate(0);
    slot.handle.flush();
    slot.name = undefined;
    this.byName.delete(name);
    this.free.push(slot);
  };

  private claim(name: string): Slot {
    const existing = this.byName.get(name);
    if (existing !== undefined) return existing;
    const header = encodeHeader(name);
    const slot = this.free.pop();
    if (slot === undefined) throw new DeviceError(DEVICE_ERRNO.ENOSPC, `no free slot file for ${name}; refill() was not called in time`);
    slot.handle.write(header, { at: 0 });
    slot.name = name;
    this.byName.set(name, slot);
    return slot;
  }
}
