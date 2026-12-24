/**
 * What builds and supplies riscv64 Linux programs for the ELF runner's tests: zig, whose `cc`
 * cross-compiles C against a musl it carries, and two packages of Alpine Linux as examples of
 * binaries nobody here built. Everything lands in target/elf-toolchain. `NURITEO_ZIG` names a
 * zig binary to use instead of fetching one (about 50 MB).
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ZIG = "0.16.0";
const ARCHIVES: Readonly<Record<string, { readonly name: string; readonly sha256: string }>> = {
  "darwin-arm64": { name: "aarch64-macos", sha256: "b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489" },
  "darwin-x64": { name: "x86_64-macos", sha256: "0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7" },
  "linux-arm64": { name: "aarch64-linux", sha256: "ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17" },
  "linux-x64": { name: "x86_64-linux", sha256: "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00" }
};

/**
 * Alpine 3.20 is past its end of life, so its package files no longer change. Each is the
 * distribution's own build for riscv64, used as it comes.
 */
const ALPINE = "https://dl-cdn.alpinelinux.org/alpine/v3.20/main/riscv64";
const PACKAGES = {
  /** A statically linked busybox: `bin/busybox.static`. */
  busybox: {
    file: "busybox-static-1.36.1-r31.apk",
    sha256: "53b1ca9a43d1af9f956faa32740ed50fd1eb972ca9c1ee9911c3e7ec5714bb2d",
    member: "bin/busybox.static"
  },
  /** musl's shared libc, which is also the dynamic linker: `lib/ld-musl-riscv64.so.1`. */
  musl: {
    file: "musl-1.2.5-r4.apk",
    sha256: "7c823cb32eaa4c586965296a65920827fa340c467ac535055eaf2340e98f8bf9",
    member: "lib/ld-musl-riscv64.so.1"
  }
} as const;

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOOLCHAIN = path.join(ROOT, "target/elf-toolchain");
/** zig's name for riscv64 Linux with musl, the baseline RV64GC. */
export const TARGET = "riscv64-linux-musl";

function run(command: string, args: readonly string[], env?: NodeJS.ProcessEnv): void {
  const ran = spawnSync(command, [...args], { stdio: ["ignore", "inherit", "inherit"], env: env ?? process.env });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${ran.status}`);
}

/** Downloads `url` to `file` and checks it; a file that does not match is removed. */
function fetchChecked(url: string, file: string, sha256: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  run("curl", ["-fsSL", "-o", file, url]);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (digest !== sha256) {
    fs.rmSync(file);
    throw new Error(`${path.basename(file)} has SHA-256 ${digest}, expected ${sha256}`);
  }
}

/** The zig binary, fetched and checked first when it is not there. */
export function zig(): string {
  const given = process.env["NURITEO_ZIG"];
  if (given !== undefined) return given;
  const archive = ARCHIVES[`${process.platform}-${process.arch}`];
  if (archive === undefined) throw new Error(`no zig ${ZIG} for ${process.platform}-${process.arch}`);
  const name = `zig-${archive.name}-${ZIG}`;
  const binary = path.join(TOOLCHAIN, name, "zig");
  if (fs.existsSync(binary)) return binary;
  const tarball = path.join(TOOLCHAIN, `${name}.tar.xz`);
  fetchChecked(`https://ziglang.org/download/${ZIG}/${name}.tar.xz`, tarball, archive.sha256);
  run("tar", ["-xJf", tarball, "-C", TOOLCHAIN]);
  fs.rmSync(tarball);
  return binary;
}

export type CompileOptions = {
  /** Links against the shared libc, to be loaded by the dynamic linker; the default is a static program. */
  readonly dynamic?: boolean;
};

/** Compiles C sources into a riscv64 Linux program at `out`. */
export function compileRiscv(sources: readonly string[], out: string, options: CompileOptions = {}): void {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const cache = path.join(TOOLCHAIN, "zig-cache");
  run(
    zig(),
    ["cc", "-target", TARGET, "-O1", options.dynamic === true ? "-dynamic" : "-static", ...sources, "-lm", "-o", out],
    { ...process.env, ZIG_GLOBAL_CACHE_DIR: cache, ZIG_LOCAL_CACHE_DIR: cache }
  );
}

/** The bytes of `member` in an apk: gzip streams one after another, each a tar without a common end. */
function apkMember(apk: Uint8Array, member: string): Uint8Array {
  const tar = zlib.gunzipSync(apk);
  const text = new TextDecoder();
  for (let at = 0; at + 512 <= tar.byteLength;) {
    const header = tar.subarray(at, at + 512);
    const name = text.decode(header.subarray(0, 100)).replace(/\0.*$/su, "");
    const size = Number.parseInt(text.decode(header.subarray(124, 136)).replace(/\0.*$/su, "").trim() || "0", 8);
    at += 512;
    if (name === member) return tar.subarray(at, at + size);
    at += Math.ceil(size / 512) * 512;
  }
  throw new Error(`the package has no ${member}`);
}

/** One file of an Alpine package, fetched and checked first when it is not there; returns its path. */
export function alpineFile(which: keyof typeof PACKAGES): string {
  const { file, sha256, member } = PACKAGES[which];
  const out = path.join(TOOLCHAIN, "alpine", path.basename(member));
  if (fs.existsSync(out)) return out;
  const apk = path.join(TOOLCHAIN, "alpine", file);
  fetchChecked(`${ALPINE}/${file}`, apk, sha256);
  fs.writeFileSync(out, apkMember(fs.readFileSync(apk), member), { mode: 0o755 });
  fs.rmSync(apk);
  return out;
}
