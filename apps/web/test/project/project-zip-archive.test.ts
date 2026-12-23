import assert from "node:assert/strict";

import { crc32, listZipEntries, readZipEntry, writeZipArchive } from "../../src/bundles/zip-archive.ts";
import {
  classifyImportedBytes,
  inferProjectTemplate,
  planProjectUpload,
  PROJECT_IMPORT_LIMITS,
  ProjectImportError,
  readProjectZip,
  readUploadCandidates,
  sanitizeImportPath,
  sharedTopFolder
} from "../../src/projects/_utils/project-file-import.ts";
import {
  createProjectZip,
  isExcludedFromDownload,
  projectZipFileName
} from "../../src/projects/_utils/project-zip-export.ts";

const encoder = new TextEncoder();
const text = (value: string) => encoder.encode(value);

interface RawEntry {
  readonly name: string;
  readonly bytes?: Uint8Array;
  readonly unixMode?: number;
  readonly flags?: number;
  readonly declaredBytes?: number;
}

/** Builds a stored (uncompressed) zip with full control over names and attributes. */
function rawZip(entries: readonly RawEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = entry.bytes ?? new Uint8Array();
    const size = entry.declaredBytes ?? data.byteLength;
    const local = new Uint8Array(30 + name.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(6, entry.flags ?? 0x0800, true);
    lv.setUint32(14, crc32(data), true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.byteLength, true);
    local.set(name, 30);
    const record = new Uint8Array(46 + name.byteLength);
    const cv = new DataView(record.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(8, entry.flags ?? 0x0800, true);
    cv.setUint32(16, crc32(data), true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.byteLength, true);
    cv.setUint32(38, ((entry.unixMode ?? 0o100644) << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    record.set(name, 46);
    chunks.push(local, data);
    central.push(record);
    offset += local.byteLength + data.byteLength;
  }
  const directory = central.reduce((total, item) => total + item.byteLength, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, directory, true);
  ev.setUint32(16, offset, true);
  const all = [...chunks, ...central, end];
  const output = new Uint8Array(all.reduce((total, item) => total + item.byteLength, 0));
  let cursor = 0;
  for (const item of all) {
    output.set(item, cursor);
    cursor += item.byteLength;
  }
  return output;
}

async function rejects(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof ProjectImportError && error.code === code && /[가-힣]/u.test(error.message)
  );
}

// The writer and the reader agree, with deflate and with stored entries.
{
  const big = text("const value = 1;\n".repeat(400));
  const archive = await writeZipArchive(
    [
      { path: "demo/src/main.ts", bytes: big },
      { path: "demo/empty.txt", bytes: new Uint8Array() },
      { path: "demo/한글.md", bytes: text("안녕") }
    ],
    new Date(2026, 0, 2, 3, 4, 6)
  );
  const entries = listZipEntries(archive, { maxEntries: 10 });
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ["demo/src/main.ts", "demo/empty.txt", "demo/한글.md"]
  );
  assert.equal(entries[0]?.method, 8, "repetitive text is deflated");
  assert.ok((entries[0]?.compressedBytes ?? 0) < big.byteLength);
  assert.deepEqual(await readZipEntry(archive, entries[0]!), big);
  assert.deepEqual(await readZipEntry(archive, entries[1]!), new Uint8Array());
}

// A zip wrapped in one folder imports without it, skips node_modules/.git/OS metadata, and keeps binaries.
{
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
  const archive = await writeZipArchive([
    { path: "my-app/package.json", bytes: text('{"name":"my-app"}') },
    { path: "my-app/src/App.tsx", bytes: text("export default 1;") },
    { path: "my-app/public/logo.png", bytes: png },
    { path: "my-app/node_modules/react/index.js", bytes: text("x") },
    { path: "my-app/.git/HEAD", bytes: text("ref") },
    { path: "__MACOSX/my-app/._package.json", bytes: text("x") },
    { path: "my-app/.DS_Store", bytes: png }
  ]);
  const result = await readProjectZip(archive);
  assert.equal(result.strippedFolder, "my-app");
  assert.equal(result.skippedCount, 4);
  assert.deepEqual(
    result.files.map((file) => [file.path, file.kind]),
    [
      ["package.json", "text"],
      ["public/logo.png", "binary"],
      ["src/App.tsx", "text"]
    ]
  );
}

// Files at the zip root are kept as they are.
{
  const result = await readProjectZip(
    await writeZipArchive([
      { path: "index.html", bytes: text("<p>") },
      { path: "src/main.ts", bytes: text("1") }
    ])
  );
  assert.equal(result.strippedFolder, undefined);
  assert.deepEqual(
    result.files.map((file) => file.path),
    ["index.html", "src/main.ts"]
  );
}

// Unsafe archives are refused with Korean messages.
await rejects(readProjectZip(rawZip([{ name: "../evil.js", bytes: text("x") }])), "UNSAFE_PATH");
await rejects(readProjectZip(rawZip([{ name: "a/../../evil.js", bytes: text("x") }])), "UNSAFE_PATH");
await rejects(readProjectZip(rawZip([{ name: "/etc/passwd", bytes: text("x") }])), "UNSAFE_PATH");
await rejects(readProjectZip(rawZip([{ name: "C:\\Windows\\evil.js", bytes: text("x") }])), "UNSAFE_PATH");
await rejects(
  readProjectZip(rawZip([{ name: "app/link", bytes: text("/etc/passwd"), unixMode: 0o120777 }])),
  "SYMLINK"
);
await rejects(readProjectZip(rawZip([{ name: "secret.txt", bytes: text("x"), flags: 0x0801 }])), "ARCHIVE_ENCRYPTED");
await rejects(readProjectZip(text("not a zip at all")), "ARCHIVE_INVALID");
await rejects(readProjectZip(rawZip([{ name: "node_modules/a.js", bytes: text("x") }])), "EMPTY");
await rejects(
  readProjectZip(
    rawZip([
      { name: "a.txt", bytes: text("x") },
      { name: "./a.txt", bytes: text("y") }
    ])
  ),
  "DUPLICATE_PATH"
);
await rejects(
  readProjectZip(
    rawZip([{ name: "big.bin", bytes: text("x"), declaredBytes: PROJECT_IMPORT_LIMITS.maxFileBytes + 1 }])
  ),
  "FILE_TOO_LARGE"
);
await rejects(
  readProjectZip(
    rawZip(
      Array.from({ length: PROJECT_IMPORT_LIMITS.maxFiles + 1 }, (_, index) => ({
        name: `f${index}.txt`,
        bytes: text("x")
      }))
    )
  ),
  "TOO_MANY_FILES"
);
await rejects(
  readProjectZip(
    rawZip(
      Array.from({ length: 9 }, (_, index) => ({
        name: `f${index}.bin`,
        bytes: new Uint8Array(PROJECT_IMPORT_LIMITS.maxFileBytes)
      }))
    )
  ),
  "TOTAL_TOO_LARGE"
);
await rejects(readProjectZip(new Uint8Array(PROJECT_IMPORT_LIMITS.maxArchiveBytes + 1)), "ARCHIVE_TOO_LARGE");

// A CRC mismatch is caught after inflating.
{
  const archive = rawZip([{ name: "a.txt", bytes: text("hello") }]);
  archive[30 + "a.txt".length] = "j".charCodeAt(0);
  await rejects(readProjectZip(archive), "ARCHIVE_INVALID");
}

// Path rules.
assert.equal(sanitizeImportPath("./src/a.ts"), "src/a.ts");
assert.equal(sanitizeImportPath("src\\a.ts"), "src/a.ts");
assert.equal(sanitizeImportPath("src/"), "src");
assert.equal(sanitizeImportPath("pkg/node_modules/x.js"), null);
assert.equal(sanitizeImportPath("Thumbs.db"), null);
assert.equal(sanitizeImportPath("e\u0301.txt"), "\u00e9.txt", "names are NFC");
assert.throws(() => sanitizeImportPath("a//b"), ProjectImportError);
assert.equal(sharedTopFolder(["a/x", "a/y/z"]), "a");
assert.equal(sharedTopFolder(["a/x", "b/y"]), undefined);
assert.equal(sharedTopFolder(["readme.md"]), undefined);
assert.equal(classifyImportedBytes(text("한글")), "text");
assert.equal(classifyImportedBytes(new Uint8Array([0xff, 0x00])), "binary");

// Dropped files land under the target folder; conflicts and limits are checked against the draft.
{
  const candidate = (path: string, value: string) => ({
    path,
    size: text(value).byteLength,
    read: async () => text(value)
  });
  const result = await readUploadCandidates(
    [candidate("assets/a.txt", "a"), candidate("b.txt", "b"), candidate("assets/.DS_Store", "x")],
    "src"
  );
  assert.deepEqual(
    result.files.map((file) => file.path),
    ["src/assets/a.txt", "src/b.txt"]
  );
  assert.equal(result.skippedCount, 1);
  await rejects(readUploadCandidates([candidate("../x.txt", "x")], "src"), "UNSAFE_PATH");
  await rejects(
    readUploadCandidates(
      [{ path: "huge.bin", size: PROJECT_IMPORT_LIMITS.maxFileBytes + 1, read: async () => new Uint8Array() }],
      ""
    ),
    "FILE_TOO_LARGE"
  );

  const plan = planProjectUpload(
    [
      { path: "src/b.txt", sizeBytes: 1 },
      { path: "README.md", sizeBytes: 3 }
    ],
    result.files
  );
  assert.deepEqual(plan.conflicts, ["src/b.txt"]);
  assert.deepEqual(plan.additions, ["src/assets/a.txt"]);
  assert.throws(
    () => planProjectUpload([{ path: "src/assets", sizeBytes: 1 }], result.files),
    (error: unknown) => error instanceof ProjectImportError && error.code === "DUPLICATE_PATH"
  );
  const full = Array.from({ length: PROJECT_IMPORT_LIMITS.maxFiles }, (_, index) => ({
    path: `f${index}`,
    sizeBytes: 1
  }));
  assert.throws(
    () => planProjectUpload(full, result.files),
    (error: unknown) => error instanceof ProjectImportError && error.code === "TOO_MANY_FILES"
  );
  assert.doesNotThrow(
    () => planProjectUpload(full.slice(0, -2).concat({ path: "src/b.txt", sizeBytes: 1 }), result.files),
    "an overwrite does not add a file"
  );
}

// The runtime template follows the root package.json.
assert.equal(
  inferProjectTemplate([{ path: "package.json", kind: "text", bytes: text('{"dependencies":{"next":"15"}}') }]),
  "next-app"
);
assert.equal(
  inferProjectTemplate([{ path: "package.json", kind: "text", bytes: text('{"dependencies":{"vite":"7"}}') }]),
  "vite-react"
);
assert.equal(inferProjectTemplate([{ path: "package.json", kind: "text", bytes: text("{broken") }]), "vite-react");
assert.equal(inferProjectTemplate([]), "vite-react");

// Download exclusions and the zip it builds.
{
  assert.equal(isExcludedFromDownload("node_modules/react/index.js", { excludeBuildOutputs: false }), true);
  assert.equal(isExcludedFromDownload("packages/web/.git/HEAD", { excludeBuildOutputs: false }), true);
  assert.equal(isExcludedFromDownload("dist/index.js", { excludeBuildOutputs: false }), false);
  assert.equal(isExcludedFromDownload("dist/index.js", { excludeBuildOutputs: true }), true);
  assert.equal(isExcludedFromDownload(".next/cache/x", { excludeBuildOutputs: true }), true);
  assert.equal(
    isExcludedFromDownload("src/build.ts", { excludeBuildOutputs: true }),
    false,
    "a file named like an output folder stays"
  );
  assert.equal(isExcludedFromDownload("dist", { excludeBuildOutputs: true }), false);

  const zip = await createProjectZip(
    [
      { path: "package.json", bytes: text("{}") },
      { path: "src/main.ts", bytes: text("1") },
      { path: "dist/main.js", bytes: text("1") },
      { path: "node_modules/x/index.js", bytes: text("1") }
    ],
    { excludeBuildOutputs: true, rootFolder: "my-app" }
  );
  assert.equal(zip.fileCount, 2);
  assert.equal(zip.excludedCount, 2);
  const roundTrip = await readProjectZip(zip.bytes);
  assert.equal(roundTrip.strippedFolder, "my-app", "a downloaded zip imports back as the same Project");
  assert.deepEqual(
    roundTrip.files.map((file) => file.path),
    ["package.json", "src/main.ts"]
  );
  assert.equal(projectZipFileName("my-app", "draft"), "my-app-draft.zip");
  assert.equal(projectZipFileName("my-app", "saved", 4), "my-app-v4.zip");
  assert.equal(projectZipFileName("../x", "saved"), "-x.zip");
}

console.log("project zip import and download rules hold");
