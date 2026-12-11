import fs from "node:fs";
import path from "node:path";

/**
 * Store devices on Node's filesystem, for Node hosts and tests. Node only: import it
 * dynamically so browser bundles never load `node:fs`.
 */

import { DEVICE_ERRNO, DeviceError } from "./device.ts";
import type { StorageDevice } from "./device.ts";
import type { SlotDirectory, SyncHandle } from "./slot-device.ts";

/** One host file per store file in `dir`; `flush` is `fsync`. */
export class NodeDevice implements StorageDevice {
  private readonly fds = new Map<string, number>();
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  close(): void {
    for (const fd of this.fds.values()) fs.closeSync(fd);
    this.fds.clear();
  }

  list = (): readonly string[] => fs.readdirSync(this.dir);

  len = (name: string): number => {
    const fd = this.fds.get(name);
    if (fd !== undefined) return fs.fstatSync(fd).size;
    return fs.existsSync(this.file(name)) ? fs.statSync(this.file(name)).size : -1;
  };

  read = (name: string, off: number, into: Uint8Array): number => {
    if (this.len(name) < 0) throw new DeviceError(DEVICE_ERRNO.ENOENT, `${name} does not exist`);
    const fd = this.fd(name);
    let done = 0;
    while (done < into.length) {
      const n = fs.readSync(fd, into, done, into.length - done, off + done);
      if (n === 0) break;
      done += n;
    }
    return done;
  };

  write = (name: string, off: number, data: Uint8Array): void => {
    const fd = this.fd(name);
    for (let done = 0; done < data.length; ) done += fs.writeSync(fd, data, done, data.length - done, off + done);
  };

  truncate = (name: string, len: number): void => {
    fs.ftruncateSync(this.fd(name), len);
  };

  flush = (name: string): void => {
    const fd = this.fds.get(name);
    if (fd !== undefined) fs.fsyncSync(fd);
  };

  remove = (name: string): void => {
    const fd = this.fds.get(name);
    if (fd !== undefined) fs.closeSync(fd);
    this.fds.delete(name);
    fs.rmSync(this.file(name), { force: true });
  };

  private file(name: string): string {
    return path.join(this.dir, name);
  }

  private fd(name: string): number {
    let fd = this.fds.get(name);
    if (fd === undefined) {
      fd = fs.openSync(this.file(name), fs.existsSync(this.file(name)) ? "r+" : "w+");
      this.fds.set(name, fd);
    }
    return fd;
  }
}

/** A slot directory on Node's filesystem, as OPFS would hold one. */
export function nodeSlotDirectory(dir: string): SlotDirectory {
  fs.mkdirSync(dir, { recursive: true });
  return {
    list: async () => fs.readdirSync(dir),
    open: async (file) => nodeSyncHandle(path.join(dir, file))
  };
}

function nodeSyncHandle(file: string): SyncHandle {
  const fd = fs.openSync(file, fs.existsSync(file) ? "r+" : "w+");
  return {
    read: (into, { at }) => fs.readSync(fd, into, 0, into.length, at),
    write: (data, { at }) => fs.writeSync(fd, data, 0, data.length, at),
    truncate: (size) => fs.ftruncateSync(fd, size),
    flush: () => fs.fsyncSync(fd),
    getSize: () => fs.fstatSync(fd).size,
    close: () => fs.closeSync(fd)
  };
}
