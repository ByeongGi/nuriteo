// The npm CLI a guest runs: the npm that Node v26.15.1's distribution ships, unmodified, installed
// in the user's prefix (processes run as `user`, who cannot write /usr). Its builtin config file,
// the documented place for a distribution's defaults, sets that prefix and turns off the two
// requests a browser cannot make or does not need: the audit POST and the update check.
// scripts/build-npm-image.ts packs the tree into dist/npm-image.bin; installNpm unpacks it.
import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { AsyncSys } from "../../protocol/src/sys/index.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/** npm 11.21.3 as Node v26.15.1 bundles it (deps/npm), Artistic-2.0; the digest covers every path, mode, and byte. */
export const NPM_RELEASE = {
  version: "11.21.3",
  license: "Artistic-2.0",
  treeSha256: "f99efdeafedcc83b1120aa2ecfad9fad8edad36bf93620f559670a98e6a4e6d6"
} as const;

export const NPM_PREFIX = "/home/user/.local";
export const NPM_ROOT = `${NPM_PREFIX}/lib/node_modules/npm`;
/** On PATH, ahead of the system's directories, as `npm install -g` with this prefix expects. */
export const NPM_BIN_DIR = `${NPM_PREFIX}/bin`;

/** `<npm>/npmrc`: npm reads it after the project's, the user's, and the global config, so each of those overrides it. */
export const NPM_BUILTIN_CONFIG = [`prefix=${NPM_PREFIX}`, "audit=false", "update-notifier=false", ""].join("\n");

/** The image's links: the commands, as npm's own bin entries name them. */
export const NPM_LINKS: readonly { readonly path: string; readonly target: string }[] = [
  { path: `${NPM_BIN_DIR}/npm`, target: "../lib/node_modules/npm/bin/npm-cli.js" },
  { path: `${NPM_BIN_DIR}/npx`, target: "../lib/node_modules/npm/bin/npx-cli.js" }
];

export type ImageEntry =
  | { readonly kind: "dir"; readonly path: string }
  | { readonly kind: "file"; readonly path: string; readonly mode: number; readonly size: number }
  | { readonly kind: "link"; readonly path: string; readonly target: string };

/** An image: a u32 manifest length, the JSON list of entries, then every file's bytes in entry order. */
export function readImage(image: Uint8Array): {
  readonly entries: readonly ImageEntry[];
  readonly bytes: (index: number) => Uint8Array;
} {
  const length = new DataView(image.buffer, image.byteOffset, image.byteLength).getUint32(0, true);
  const entries = JSON.parse(new TextDecoder().decode(image.subarray(4, 4 + length))) as ImageEntry[];
  const offsets: number[] = [];
  let at = 4 + length;
  for (const entry of entries) {
    offsets.push(at);
    if (entry.kind === "file") at += entry.size;
  }
  if (at !== image.byteLength)
    throw new Error(`npm image is ${image.byteLength} bytes but its manifest describes ${at}`);
  return {
    entries,
    bytes: (index) => {
      const entry = entries[index];
      const start = offsets[index] ?? 0;
      return entry?.kind === "file" ? image.subarray(start, start + entry.size) : new Uint8Array(0);
    }
  };
}

async function ignoreExists(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof SyscallError && error.errno === ERRNO.EEXIST)) throw error;
  }
}

/**
 * Writes the image into the kernel as the calling process (`user`). Idempotent: files are
 * rewritten, existing directories and links are kept. Parents of the prefix must exist.
 */
export async function installNpm(
  sys: AsyncSys,
  image: Uint8Array
): Promise<{ readonly files: number; readonly bytes: number }> {
  const { entries, bytes } = readImage(image);
  for (const dir of [NPM_PREFIX, `${NPM_PREFIX}/lib`, `${NPM_PREFIX}/lib/node_modules`, NPM_ROOT, NPM_BIN_DIR])
    await ignoreExists(sys.mkdirat(AT.AT_FDCWD, dir, 0o755));
  let files = 0;
  let total = 0;
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "dir") await ignoreExists(sys.mkdirat(AT.AT_FDCWD, entry.path, 0o755));
    else if (entry.kind === "link") await ignoreExists(sys.symlinkat(entry.target, AT.AT_FDCWD, entry.path));
    else {
      const data = bytes(index);
      const fd = await sys.openat(
        AT.AT_FDCWD,
        entry.path,
        O.O_CREAT | O.O_WRONLY | O.O_TRUNC | O.O_CLOEXEC,
        entry.mode
      );
      try {
        await sys.fchmod(fd, entry.mode);
        for (let done = 0; done < data.byteLength;) done += await sys.write(fd, data.subarray(done));
      } finally {
        await sys.close(fd);
      }
      files += 1;
      total += data.byteLength;
    }
  }
  return { files, bytes: total };
}
