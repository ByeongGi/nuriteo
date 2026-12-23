import assert from "node:assert/strict";

import { createWorkspaceFsFacade } from "../../src/package-managers/cli-fs.ts";
import { MemoryPackageManagerWorkspace } from "../../src/package-managers/workspace.ts";

// Every byte value through each way a CLI writes a file: what is read back must be what was written.
const ALL = Uint8Array.from({ length: 256 }, (_, index) => index);
const workspace = new MemoryPackageManagerWorkspace([]);
const fs = createWorkspaceFsFacade(workspace, workspace);
const readBack = (path: string): number[] => [...workspace.readBytes(path)];

fs.writeFileSync("/workspace/write-file.bin", ALL);
assert.deepEqual(readBack("/workspace/write-file.bin"), [...ALL], "writeFileSync");

fs.writeFileSync("/workspace/append.bin", ALL.subarray(0, 128));
fs.appendFileSync("/workspace/append.bin", ALL.subarray(128));
assert.deepEqual(readBack("/workspace/append.bin"), [...ALL], "appendFileSync onto a binary file");

await new Promise<void>((resolve, reject) =>
  fs.appendFile("/workspace/append-new.bin", ALL, (error?: Error | null) => (error ? reject(error) : resolve()))
);
assert.deepEqual(readBack("/workspace/append-new.bin"), [...ALL], "appendFile to a new file");

workspace.writeBytes("/workspace/source.bin", ALL);
fs.copyFileSync("/workspace/source.bin", "/workspace/copy.bin");
assert.deepEqual(readBack("/workspace/copy.bin"), [...ALL], "copyFileSync");

const stream = fs.createWriteStream("/workspace/stream.bin");
await new Promise<void>((resolve, reject) => {
  stream.on("finish", resolve);
  stream.on("error", reject);
  stream.write(ALL.subarray(0, 100));
  stream.end(ALL.subarray(100));
});
assert.deepEqual(readBack("/workspace/stream.bin"), [...ALL], "createWriteStream");

const appending = fs.createWriteStream("/workspace/append.bin", { flags: "a" });
await new Promise<void>((resolve, reject) => {
  appending.on("finish", resolve);
  appending.on("error", reject);
  appending.end(ALL);
});
assert.deepEqual(
  readBack("/workspace/append.bin"),
  [...ALL, ...ALL],
  "createWriteStream with flags 'a' onto a binary file"
);

const fd = fs.openSync("/workspace/open.bin", "w");
fs.writeSync(fd, ALL);
fs.closeSync(fd);
assert.deepEqual(readBack("/workspace/open.bin"), [...ALL], "writeSync through an open file");

fs.writeFileSync("/workspace/text.txt", "héllo ✓");
fs.appendFileSync("/workspace/text.txt", " 끝");
assert.equal(
  new TextDecoder().decode(workspace.readBytes("/workspace/text.txt")),
  "héllo ✓ 끝",
  "strings are written as UTF-8"
);

console.log(
  "cli-fs bytes: writeFileSync, appendFileSync, appendFile, copyFileSync, createWriteStream and writeSync keep bytes 0x00-0xff"
);
