/**
 * The tree every conformance case starts in, copied fresh into its working directory on both
 * sides: the Debian container (from a host directory this module materializes) and the kernel.
 */
export type Entry =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly data: string | Uint8Array;
      readonly mode?: number;
      readonly mtime?: number;
    }
  | { readonly kind: "dir"; readonly path: string; readonly mode?: number; readonly mtime?: number }
  | { readonly kind: "symlink"; readonly path: string; readonly target: string };

/** 2024-01-02T03:04:05Z: the mtime of everything that does not name its own. */
export const MTIME = Date.UTC(2024, 0, 2, 3, 4, 5) / 1000;
const OLD = Date.UTC(2023, 5, 1, 12, 0, 0) / 1000;
const NEW = Date.UTC(2025, 2, 3, 4, 5, 6) / 1000;

const numbered = Array.from({ length: 20 }, (_, index) => `line ${index + 1}\n`).join("");
const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index);

export const TREE: readonly Entry[] = [
  { kind: "file", path: "a.txt", data: "alpha\nbeta\ngamma\n" },
  { kind: "file", path: "b.txt", data: "one two three\nfour five\n  indented line\n" },
  { kind: "file", path: "lines.txt", data: numbered },
  { kind: "file", path: "words.txt", data: "pear\napple\nfig\napple\nBanana\ncherry\nfig\nfig\n10\n9\n-3\n" },
  { kind: "file", path: "csv.txt", data: "name,age,city\nann,31,Oslo\nbob,27,Lima\ncy,45,Pune\n" },
  { kind: "file", path: "tabs.txt", data: "a\tb\tc\n1\t2\t3\nx\t\tz\n" },
  { kind: "file", path: "empty", data: "" },
  { kind: "file", path: "noeol.txt", data: "first\nno newline at end" },
  { kind: "file", path: "crlf.txt", data: "dos\r\nline\r\n" },
  { kind: "file", path: "utf8.txt", data: "café\nnaïve ☃\n" },
  { kind: "file", path: "bin.dat", data: allBytes },
  { kind: "file", path: ".hidden", data: "secret\n" },
  { kind: "file", path: "space name.txt", data: "spaced\n" },
  { kind: "file", path: "script.sh", data: '#!/bin/sh\necho "script:$#:$*"\n', mode: 0o755 },
  { kind: "file", path: "old.txt", data: "old\n", mtime: OLD },
  { kind: "file", path: "new.txt", data: "new\n", mtime: NEW },
  { kind: "dir", path: "dir" },
  { kind: "file", path: "dir/x.js", data: "console.log('x');\n" },
  { kind: "file", path: "dir/y.json", data: '{ "y": 1 }\n' },
  { kind: "file", path: "dir/.dot", data: "dot\n" },
  { kind: "dir", path: "dir/sub" },
  { kind: "file", path: "dir/sub/deep.txt", data: "deep alpha\ndeep beta\n" },
  { kind: "file", path: "dir/sub/z.js", data: "export const z = 1;\n" },
  { kind: "dir", path: "dir/empty" },
  { kind: "dir", path: "ro", mode: 0o555 },
  { kind: "file", path: "ro/locked.txt", data: "locked\n", mode: 0o444 },
  { kind: "symlink", path: "link", target: "a.txt" },
  { kind: "symlink", path: "dirlink", target: "dir" },
  { kind: "symlink", path: "broken", target: "nowhere" }
];

/** Where cases run, the same absolute path on both sides so outputs that print paths agree. */
export const CASE_ROOT = "/tmp/t";
export const HOME = "/tmp/home";
export const ENV: Readonly<Record<string, string>> = { PATH: "/usr/bin:/bin", HOME, LC_ALL: "C", TZ: "UTC" };
