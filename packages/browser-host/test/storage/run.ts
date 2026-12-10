import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryDevice } from "../../src/storage-opfs/device.ts";
import type { StorageDevice } from "../../src/storage-opfs/device.ts";
import { SLOT_HEADER, SlotDevice } from "../../src/storage-opfs/slot-device.ts";
import { StorageError, StorageStore } from "../../src/storage-opfs/storage-module.ts";
import { NodeDevice, nodeSlotDirectory } from "./node-device.ts";

const WASM = new URL("../../../../target/wasm32-unknown-unknown/release/system_storage_wasm.wasm", import.meta.url);
if (!fs.existsSync(WASM)) throw new Error(`${WASM.pathname} is missing; run pnpm build:storage-wasm`);
const wasm = await WebAssembly.compile(fs.readFileSync(WASM));

/** `settle()` runs between batches of store calls, where the worker refills the slot pool. */
type Opened = { readonly store: StorageStore; readonly settle: () => Promise<void>; readonly close: () => void };

/** A persistent backend: each `open()` mounts the same bytes afresh, as a page reload would. */
type Backend = { readonly name: string; readonly dir: string; readonly open: (packCap?: number) => Promise<Opened> };

async function mount(device: StorageDevice, release: () => void, packCap = 0, settle = async () => {}): Promise<Opened> {
  const store = await StorageStore.instantiate(wasm, device);
  store.open(packCap);
  return {
    store,
    settle,
    close: () => {
      store.close();
      release();
    }
  };
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vk-storage-"));

function backends(test: string): Backend[] {
  const memory = new MemoryDevice();
  const nodeDir = path.join(scratch, test, "node");
  const slotDir = path.join(scratch, test, "slot");
  return [
    { name: "memory", dir: "", open: (cap) => mount(memory, () => {}, cap) },
    {
      name: "node",
      dir: nodeDir,
      open: (cap) => {
        const device = new NodeDevice(nodeDir);
        return mount(device, () => device.close(), cap);
      }
    },
    {
      name: "slot",
      dir: slotDir,
      open: async (cap) => {
        const device = await SlotDevice.open(nodeSlotDirectory(slotDir));
        return mount(device, () => device.close(), cap, () => device.refill());
      }
    }
  ];
}

const text = (value: string) => new TextEncoder().encode(value);
const read = (store: StorageStore, file: string) => new TextDecoder().decode(store.get(file));

function missing(store: StorageStore, file: string): boolean {
  try {
    store.get(file);
    return false;
  } catch (error) {
    if (error instanceof StorageError && error.code === -2) return true;
    throw error;
  }
}

let passed = 0;

async function test(name: string, body: (backend: Backend) => Promise<void>, only?: string): Promise<void> {
  for (const backend of backends(name.replaceAll(/\W+/g, "-"))) {
    if (only !== undefined && backend.name !== only) continue;
    try {
      await body(backend);
    } catch (error) {
      throw new Error(`${name} [${backend.name}] failed`, { cause: error });
    }
    passed += 1;
  }
}

await test("a committed tree survives reopen with an identical manifest", async (backend) => {
  const first = await backend.open();
  const { store } = first;
  store.put("/app/package.json", "file", text('{"name":"app"}'));
  store.put("/app/src/index.ts", "file", text("export const x = 1;\n"));
  store.put("/app/src/empty.ts", "file");
  store.put("/app/dist", "dir");
  store.put("/app/node_modules/.bin/vite", "symlink", text("../vite/bin/vite.js"));
  store.put("/app/node_modules/vite/bin/vite.js", "file", new Uint8Array(300_000).map((_, i) => i * 7));
  store.put("/app/src/index.ts", "file", text("export const x = 2;\n"));
  store.put("/app/tmp.txt", "file", text("gone"));
  store.rename("/app/src/index.ts", "/app/src/main.ts");
  store.remove("/app/tmp.txt");
  store.commit();
  const before = store.manifest();
  first.close();

  const second = await backend.open();
  assert.equal(second.store.manifest(), before, "manifest after reopen");
  assert.equal(read(second.store, "/app/src/main.ts"), "export const x = 2;\n", "overwrite then rename persisted");
  assert.ok(missing(second.store, "/app/src/index.ts"), "rename source is gone");
  assert.ok(missing(second.store, "/app/tmp.txt"), "removed file stays removed");
  assert.match(before, /^l \d+ [0-9a-f]{8} \/app\/node_modules\/\.bin\/vite$/m, "symlink is in the manifest");
  assert.match(before, /^d \d+ 00000000 \/app\/dist$/m, "empty directory is in the manifest");
  second.close();
});

await test("changes after the last commit are gone after reopen, committed ones remain", async (backend) => {
  const first = await backend.open();
  first.store.put("/keep.txt", "file", text("committed"));
  first.store.put("/doomed.txt", "file", text("committed too"));
  first.store.commit();
  first.store.put("/keep.txt", "file", text("uncommitted overwrite"));
  first.store.put("/late.txt", "file", text("never committed"));
  first.store.remove("/doomed.txt");
  first.close();

  const second = await backend.open();
  assert.equal(read(second.store, "/keep.txt"), "committed");
  assert.equal(read(second.store, "/doomed.txt"), "committed too", "uncommitted remove rolled back");
  assert.ok(missing(second.store, "/late.txt"), "uncommitted create rolled back");
  second.close();
});

await test("a checkpoint followed by more commits reopens to the same tree", async (backend) => {
  const first = await backend.open();
  for (let i = 0; i < 50; i += 1) first.store.put(`/a/${i}.txt`, "file", text(`file ${i}`));
  first.store.commit();
  first.store.checkpoint();
  for (let i = 0; i < 50; i += 2) first.store.remove(`/a/${i}.txt`);
  first.store.put("/b/after-checkpoint.txt", "file", text("after"));
  first.store.commit();
  const before = first.store.manifest();
  first.close();

  const second = await backend.open();
  assert.equal(second.store.manifest(), before);
  assert.equal(read(second.store, "/b/after-checkpoint.txt"), "after");
  second.store.checkpoint();
  second.close();
  const third = await backend.open();
  assert.equal(third.store.manifest(), before, "manifest after a checkpoint with no journal tail");
  third.close();
});

await test("compaction after deleting half the files retires packs and keeps the rest readable", async (backend) => {
  const packCap = 64 * 1024;
  const body = (i: number) => new Uint8Array(4096).fill(i % 251);
  const first = await backend.open(packCap);
  for (let i = 0; i < 200; i += 1) {
    first.store.put(`/files/${i}.bin`, "file", body(i));
    await first.settle();
  }
  first.store.commit();
  for (let i = 0; i < 200; i += 2) first.store.remove(`/files/${i}.bin`);
  first.store.commit();
  const packsBefore = first.store.stats().packs;
  const retired = first.store.compact();
  assert.ok(retired > 0, `compaction retired ${retired} packs`);
  assert.ok(first.store.stats().packs < packsBefore, "fewer packs after compaction");
  const before = first.store.manifest();
  first.close();

  const second = await backend.open(packCap);
  assert.equal(second.store.manifest(), before);
  for (let i = 1; i < 200; i += 2) assert.deepEqual(second.store.get(`/files/${i}.bin`), body(i), `file ${i} after compaction`);
  second.close();
});

function slotFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((file) => file.startsWith("slot-"));
}

await test(
  "slot files freed by removes are reused instead of growing the pool",
  async (backend) => {
    const opened = await backend.open();
    opened.store.put("/x.txt", "file", text("x"));
    opened.store.commit();
    opened.store.checkpoint();
    await opened.settle();
    const settled = slotFiles(backend.dir).length;
    for (let i = 0; i < 40; i += 1) {
      opened.store.put(`/x${i}.txt`, "file", text(`x ${i}`));
      opened.store.checkpoint();
      await opened.settle();
    }
    assert.ok(slotFiles(backend.dir).length <= settled + 2, `40 checkpoints kept the pool at ${slotFiles(backend.dir).length} slot files (was ${settled})`);
    const before = opened.store.manifest();
    opened.close();
    const again = await backend.open();
    assert.equal(again.store.manifest(), before);
    again.close();
  },
  "slot"
);

await test(
  "a slot file holding garbage without a header is treated as free",
  async (backend) => {
    const first = await backend.open();
    first.store.put("/kept.txt", "file", text("kept"));
    first.store.commit();
    const before = first.store.manifest();
    first.close();

    const garbage = path.join(backend.dir, "slot-900000");
    fs.writeFileSync(garbage, new Uint8Array(4096).fill(0xab));
    const torn = path.join(backend.dir, "slot-900001");
    fs.writeFileSync(torn, Buffer.concat([Buffer.from("VKSLOT01"), Buffer.alloc(SLOT_HEADER - 30)]));

    const second = await backend.open();
    assert.equal(second.store.manifest(), before, "store opens and ignores the garbage slots");
    assert.equal(fs.statSync(garbage).size, 0, "garbage slot was reclaimed as free");
    assert.equal(fs.statSync(torn).size, 0, "slot with a torn header was reclaimed as free");
    second.store.put("/new.txt", "file", text("new"));
    second.store.commit();
    second.close();
    const third = await backend.open();
    assert.equal(read(third.store, "/new.txt"), "new");
    assert.equal(read(third.store, "/kept.txt"), "kept");
    third.close();
  },
  "slot"
);

fs.rmSync(scratch, { recursive: true, force: true });
console.log(`storage: ${passed} backend runs passed (memory, node, slot over node files)`);
