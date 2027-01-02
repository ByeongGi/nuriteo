/**
 * What builds and supplies riscv64 Linux programs for the ELF runner's tests: zig, whose `cc`
 * cross-compiles C against a musl it carries, and packages of Alpine Linux as examples of
 * binaries nobody here built: two single files, and a root file system with gcc in it.
 * Everything lands in target/elf-toolchain. `NURITEO_ZIG` names a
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
/** zig's name for RV64GC with all that crates/rv64-emu has past it: RVA23 but its vectors, with Zbc, Zbkb and Zfh. */
export const EXTENDED_CPU =
  "baseline_rv64+zicbom+zicbop+zicboz+zicond+zihintntl+zihintpause+zimop+zawrs+zfa+zfh+zcb+zcmop+zba+zbb+zbc+zbkb+zbs";

function run(command: string, args: readonly string[], env?: NodeJS.ProcessEnv): void {
  const ran = spawnSync(command, [...args], { stdio: ["ignore", "inherit", "inherit"], env: env ?? process.env });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${ran.status}`);
}

/** Downloads `url` to `file` and checks it; a file that does not match is removed. */
export function fetchChecked(url: string, file: string, sha256: string): void {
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
  /** Another target than `TARGET`, such as one with the GNU C library. */
  readonly target?: string;
  /** More for the compiler, after the flags every program gets. */
  readonly flags?: readonly string[];
};

/** Compiles C sources into a riscv64 Linux program at `out`. */
export function compileRiscv(sources: readonly string[], out: string, options: CompileOptions = {}): void {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const cache = path.join(TOOLCHAIN, "zig-cache");
  run(
    zig(),
    [
      "cc",
      "-target",
      options.target ?? TARGET,
      "-O1",
      options.dynamic === true ? "-dynamic" : "-static",
      ...(options.flags ?? []),
      ...sources,
      "-lm",
      "-o",
      out
    ],
    { ...process.env, ZIG_GLOBAL_CACHE_DIR: cache, ZIG_LOCAL_CACHE_DIR: cache }
  );
}

/** An object file of eBPF programs, as libbpf loads them. */
export function compileBpf(source: string, out: string): void {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const cache = path.join(TOOLCHAIN, "zig-cache");
  run(zig(), ["cc", "-target", "bpfel-freestanding", "-O2", "-g", "-c", source, "-o", out], {
    ...process.env,
    ZIG_GLOBAL_CACHE_DIR: cache,
    ZIG_LOCAL_CACHE_DIR: cache
  });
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

/** One entry of a package's files: what to make at `path`, which starts at the root without a slash. */
export type RootEntry =
  | { readonly kind: "dir"; readonly path: string; readonly mode: number }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly mode: number;
      readonly bytes: Uint8Array;
      /** Its attribute `security.capability`. */
      readonly capability?: Uint8Array;
    }
  | { readonly kind: "symlink"; readonly path: string; readonly target: string }
  /** A hard link to `target`, another path of the same package. */
  | { readonly kind: "link"; readonly path: string; readonly target: string };

const text = new TextDecoder();
const field = (header: Uint8Array, at: number, length: number): string =>
  text.decode(header.subarray(at, at + length)).replace(/\0.*$/su, "");

/** The name a pax header has the capabilities of a file under. */
const CAPABILITY = "SCHILY.xattr.security.capability";

interface Pax extends Map<string, string | Uint8Array> {
  get(key: typeof CAPABILITY): Uint8Array | undefined;
  get(key: string): string | undefined;
}

/** The records of a pax extended header: `length key=value\n`, one after another. */
function paxRecords(bytes: Uint8Array): Pax {
  const records: Pax = new Map();
  for (let at = 0; at < bytes.byteLength;) {
    const space = bytes.indexOf(0x20, at);
    const length = Number(text.decode(bytes.subarray(at, space)));
    if (space < 0 || !Number.isInteger(length) || length <= 0) break;
    const record = text.decode(bytes.subarray(space + 1, at + length - 1));
    const equals = record.indexOf("=");
    const key = record.slice(0, equals);
    // The value of an attribute is bytes, and no text.
    if (key === CAPABILITY) records.set(key, bytes.slice(space + 1 + key.length + 1, at + length - 1));
    else records.set(key, record.slice(equals + 1));
    at += length;
  }
  return records;
}

/**
 * The files of an apk in the order the package has them, directories before what is in them.
 * An apk is gzip streams one after another, each a tar: the signature, the package's
 * description, and the files. What the first two hold has a name that starts with a dot.
 */
export function apkEntries(apk: Uint8Array): RootEntry[] {
  return tarEntries(zlib.gunzipSync(apk));
}

/** A name as a tar has it, from the root: some archives start each with `./`. */
const fromRoot = (name: string): string => name.replace(/^(\.\/)+/u, "").replace(/\/+$/u, "");

/**
 * The files of a tar in its order. A name that starts with a dot is left out: an apk has its
 * own records there. Long names are read as pax records or as GNU's entries before the file.
 */
export function tarEntries(tar: Uint8Array): RootEntry[] {
  const entries: RootEntry[] = [];
  let pax: Pax = new Map();
  for (let at = 0; at + 512 <= tar.byteLength;) {
    const header = tar.subarray(at, at + 512);
    at += 512;
    if (header.every((byte) => byte === 0)) continue;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    const body = tar.subarray(at, at + size);
    at += Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header[156] ?? 0);
    if (type === "x") {
      pax = paxRecords(body);
      continue;
    }
    // GNU tar: the name, or the link's target, of the entry that follows.
    if (type === "L" || type === "K") {
      pax.set(type === "L" ? "path" : "linkpath", text.decode(body).replace(/\0.*$/su, ""));
      continue;
    }
    const prefix = field(header, 345, 155);
    const named = pax.get("path") ?? (prefix === "" ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`);
    const target = pax.get("linkpath") ?? field(header, 157, 100);
    const capability = pax.get(CAPABILITY);
    pax = new Map();
    const path_ = fromRoot(named);
    if (path_ === "" || path_.startsWith(".")) continue;
    const mode = Number.parseInt(field(header, 100, 8).trim() || "0", 8) & 0o7777;
    if (type === "5") entries.push({ kind: "dir", path: path_, mode });
    else if (type === "2") entries.push({ kind: "symlink", path: path_, target });
    else if (type === "1") entries.push({ kind: "link", path: path_, target: fromRoot(target) });
    else if (type === "0" || type === "\0")
      entries.push({ kind: "file", path: path_, mode, bytes: body, ...(capability && { capability }) });
    else throw new Error(`${path_} is a tar entry of type ${JSON.stringify(type)}`);
  }
  return entries;
}

/**
 * Packages of Alpine 3.20 for riscv64 that make a root file system with a C compiler in it:
 * the shell and tools, the C library and its headers, make, and gcc with what it loads.
 */
const ROOT_PACKAGES = {
  busybox: {
    file: "busybox-1.36.1-r31.apk",
    sha256: "5d9a7221428193078892fd32d47bb38ad4cd45f5dacd731fe2a9def3fa48c532"
  },
  "busybox-openrc": {
    file: "busybox-openrc-1.36.1-r31.apk",
    sha256: "492407f1a3292a2b61016dd5aa4e03029cd00c54f116a1a82b7a086468687163"
  },
  "busybox-binsh": {
    file: "busybox-binsh-1.36.1-r31.apk",
    sha256: "df9004c3a65d3fd2264f9596db53cccfbe1cd99960069f66a9ff02e1d17b0353"
  },
  musl: { file: "musl-1.2.5-r4.apk", sha256: "7c823cb32eaa4c586965296a65920827fa340c467ac535055eaf2340e98f8bf9" },
  "musl-dev": {
    file: "musl-dev-1.2.5-r4.apk",
    sha256: "b02165965a06463e7417e6f37180743f33cfe6945057979f01f310ca563d75da"
  },
  make: { file: "make-4.4.1-r2.apk", sha256: "3a1f94c4f5cc0c4bdcec3c0713b24475fcbb59897e22c92da35693e95ca5c7ba" },
  binutils: {
    file: "binutils-2.42-r1.apk",
    sha256: "7cf5b642a50c5e08468a465b0385d43bbba901a21f1f5d82e050d1d673dc1e7e"
  },
  gcc: {
    file: "gcc-13.2.1_git20240309-r1.apk",
    sha256: "57f66cff5ec853d7c7b6e51d571ad1f6e63d9f040fcfda7a98d7bd4ed6506217"
  },
  libgcc: {
    file: "libgcc-13.2.1_git20240309-r1.apk",
    sha256: "047e2bb311c1315d3ba0613a1e4e8e9e8127ddcbe53cb6608528ab0b67b0972f"
  },
  libgomp: {
    file: "libgomp-13.2.1_git20240309-r1.apk",
    sha256: "a8d7c0d2134987e2076c69ba534bffee8716652b32b902ed140dc14e63d78ec3"
  },
  libatomic: {
    file: "libatomic-13.2.1_git20240309-r1.apk",
    sha256: "49c6ea7ef26ea04afa631b419c5ebff79ba9f0f70235b9aa6796e71466a1e8c3"
  },
  gmp: { file: "gmp-6.3.0-r1.apk", sha256: "03344ffce7d0dc758d38adb2f90d9def53f433e83efc133c719d7b136214b0e2" },
  mpfr4: { file: "mpfr4-4.2.1-r0.apk", sha256: "521c3c9b2a0dbd4119c8accb008795836aff9a24e5a9022914188ab1c48b9960" },
  mpc1: { file: "mpc1-1.3.1-r1.apk", sha256: "65d4d855abc6764ccd739199f34899ad9ca8fe5ae97b01f3dad11679e75f9a30" },
  isl26: { file: "isl26-0.26-r1.apk", sha256: "c643e1bca9965987fae7f3a689beafed79c2476c06cb631e734470cc8ba0d317" },
  zlib: { file: "zlib-1.3.2-r0.apk", sha256: "e4608e41261aeb56de359cebec151015da3d7e1ca0227627fcc23b07c8fcca7f" },
  "zstd-libs": {
    file: "zstd-libs-1.5.6-r0.apk",
    sha256: "035264d6ca884247b81fd12de3dbb2e4c54068e3926c4d71c3a2097d067e8bf7"
  },
  jansson: { file: "jansson-2.14-r4.apk", sha256: "9aad3564cbefc5ab7db94f31bf74cfd6d5be515852db1e1136738e692fc81696" },
  pcre2: { file: "pcre2-10.43-r0.apk", sha256: "8ea9e995511404a039785d669ab9a05f7b77f30f9a51a932e386f33ba837b014" },
  git: { file: "git-2.45.4-r0.apk", sha256: "f96de562b55accf4e4c0e159ab654f91c81ae78ca9844d7b34968c5a95ca90d2" },
  "ncurses-terminfo-base": {
    file: "ncurses-terminfo-base-6.4_p20240420-r2.apk",
    sha256: "4aaf6cd5ff2119fa0d7f50d398cc9f1da79844745663ae04d784bf910bda7e98"
  },
  libncursesw: {
    file: "libncursesw-6.4_p20240420-r2.apk",
    sha256: "6f3301380905cf1dbd29387ef9c8a45b2f4bebcdd4f08691e6aaa5505d9618b1"
  },
  "vim-common": {
    file: "vim-common-9.1.0707-r0.apk",
    sha256: "22bbe12f51e9a2115a6360a79bca13c13f36c7ab955aa8e86c649851e48d4fc3"
  },
  vim: { file: "vim-9.1.0707-r0.apk", sha256: "cb4e0e4ab4a4d9cdfe6a97fe8bd7ddc2631e146b69b8e5c782f75aba5926c8b4" },
  libbz2: {
    file: "libbz2-1.0.8-r6.apk",
    sha256: "c77bf50aca276387df614923dd9ea03bd20137ab4f0c1542c92181e75dfe3082"
  },
  perl: {
    file: "perl-5.38.5-r0.apk",
    sha256: "83b5d521973f372119785806c00cf048a76c6340f4f32fd447e954df162aec6b"
  },
  libuuid: {
    file: "libuuid-2.40.1-r1.apk",
    sha256: "77be720d12ee330d56ac1643b14456f93e1bd121efc3854a1764cfd96cf25563"
  },
  libeconf: {
    file: "libeconf-0.6.3-r0.apk",
    sha256: "52ac7f5ce0f41c38820fd0dc73d18cfa41f15ba030bdfe53427596e302f13f67"
  },
  libblkid: {
    file: "libblkid-2.40.1-r1.apk",
    sha256: "0e67ec550e03cf00316d1b20d6abb39d2f459d5594626ebd610745cff10fd212"
  },
  libcom_err: {
    file: "libcom_err-1.47.0-r5.apk",
    sha256: "6f579f400efc34a75aef2c9f6a7649d334c3e4b18ec829d24389d2ed574cd332"
  },
  "e2fsprogs-libs": {
    file: "e2fsprogs-libs-1.47.0-r5.apk",
    sha256: "ccca2c1d15a878a3537ae8454a1978cd25cd9200dc6d818b85ed1a5468b59d15"
  },
  e2fsprogs: {
    file: "e2fsprogs-1.47.0-r5.apk",
    sha256: "7ddf6aa6fda168eacc26b4d3f40ced8ce834298e26700448f0fb42e6c980fdcb"
  },
  libattr: {
    file: "libattr-2.5.2-r0.apk",
    sha256: "1515c0c49429ae02ba53cf33ef408ff7929b64450fecbb599acc415c38bbe1fd"
  },
  attr: { file: "attr-2.5.2-r0.apk", sha256: "11cae15cc9e2f7835165a34ecf44362d0e118ef7f1658acee57b2cb3d9635fe5" },
  libacl: {
    file: "libacl-2.3.2-r0.apk",
    sha256: "8aa7187f5b1b726792e69555c106d3049bf046cd21489c5bff590095216d391a"
  },
  coreutils: {
    file: "coreutils-9.5-r2.apk",
    sha256: "11c46c96c6ac58e4f8cc79d8674e1c58044407307f79a611a65fd351fa8c5bcc"
  },
  tar: { file: "tar-1.35-r2.apk", sha256: "4ef0d89178147014da4273e9f2e2bb12b513217e31dc051331b2fb6ccbbef5e9" },
  "squashfs-tools": {
    file: "squashfs-tools-4.6.1-r1.apk",
    sha256: "00dd1432a651d89f5729f5de21d948bba02fdd943a3bb7ed43f84e0648b38f5c"
  },
  /** The programs for keys: `keyctl`, and `request-key`, which the kernel starts. */
  keyutils: {
    file: "keyutils-1.6.3-r3.apk",
    sha256: "43f7d3ec07390a320b99e537a79cf240c2ea1ef1d13a0fe9a3deeaa4ac1f1cb3"
  },
  "keyutils-libs": {
    file: "keyutils-libs-1.6.3-r3.apk",
    sha256: "793488addf99c7f5186e34c56b825bb0e7937d2c09c1dd5cd33103e177b7f45b"
  },
  /** What counts and samples with `perf_event_open`, and what it loads. */
  perf: {
    file: "perf-6.6.31-r0.apk",
    sha256: "436c3d828874e231d47bc710eb51a252a38e7556966b4fc39e54515d6f9ccc89",
    community: true
  },
  libtraceevent: {
    file: "libtraceevent-1.8.2-r0.apk",
    sha256: "474f1c6f7749912254fae55abe963a51d033d995302cf4537512dd61fcf3a56d",
    community: true
  },
  numactl: {
    file: "numactl-2.0.18-r0.apk",
    sha256: "25aa90b1653b5e595fa4275cdc3cf1357435f2658c3bf1902366f19ec7e8d75c"
  },
  slang: {
    file: "slang-2.3.3-r3.apk",
    sha256: "fcdd4fb9bd41079b4fe23245bcc062526d16f76cd23d5f06adff9227098ef786"
  },
  /** What loads and shows BPF programs and maps. */
  bpftool: {
    file: "bpftool-6.6.31-r0.apk",
    sha256: "8f5594ad11d8a51be71ba78ae29f902ffa5d2443c2247bd9e5fa5581510fa762",
    community: true
  },
  /** A container runtime, and what it loads beside `libcap2`. */
  crun: {
    file: "crun-1.17-r0.apk",
    sha256: "60bb57b6c6a0d572e2c67b2d9d33ec17e3121c31b07c48fe530a1194f6e10889",
    community: true
  },
  libseccomp: {
    file: "libseccomp-2.5.5-r1.apk",
    sha256: "d4ebcc6a3fb0699cc189b2bc3a2ca81aca6b6c96e5421e85e0779029e22b6d86"
  },
  yajl: {
    file: "yajl-2.1.0-r9.apk",
    sha256: "0c792582066a551d20e0159bff6788de18e05b67077dd407bc440830fc6b08c2"
  },
  lzo: {
    file: "lzo-2.10-r5.apk",
    sha256: "59f746908a1abb533d72057f313e076331b8b87215b8817a559cb32135757033"
  },
  libcap2: {
    file: "libcap2-2.78-r0.apk",
    sha256: "b175c50936412b90ee9029912922544e1e5adcd8495b8d746f3815ef1a161162"
  },
  openrc: {
    file: "openrc-0.54-r1.apk",
    sha256: "5759ec2e636a4c23aa20c93143943a8eb86a27cb9a833bc7fcd48055b69f27af"
  },
  "linux-headers": {
    file: "linux-headers-6.6-r0.apk",
    sha256: "86884cb4b7ed685fefc57b05a032197c79e122b1fe9d78d2c2d766aa5e687c1d"
  },
  liburing: {
    file: "liburing-2.6-r0.apk",
    sha256: "7ad0bee33e3e6b000726575a4972f9c9e9a5d3b407b5174cabc79c154c827a11"
  },
  "liburing-dev": {
    file: "liburing-dev-2.6-r0.apk",
    sha256: "4763060c57f698dc362a94a1b3727c93493b15a7fad8ab54dd6d2cb39480dc52"
  },
  libelf: {
    file: "libelf-0.191-r0.apk",
    sha256: "8d802ac1b3571b6331ca2c636e03da720dc820b8f30fe0f67c296838a3ec792f"
  },
  "musl-fts": {
    file: "musl-fts-1.2.7-r6.apk",
    sha256: "ba5988cf2b9bdea8d52be2d8433b493c210a5a967e191bca04e694a461ae9b0e"
  },
  libdw: {
    file: "libdw-0.191-r0.apk",
    sha256: "da79d431867b116cff2e0ad3d2b716b08f487ce86554ebba9a42ccfb76883dfc"
  },
  strace: {
    file: "strace-6.9-r0.apk",
    sha256: "1af8c4d5264c26fa5fb79f45adac5b4379c58e6a3e2fe8b4948b22ea253f75d0"
  },
  libmnl: {
    file: "libmnl-1.0.5-r2.apk",
    sha256: "aae41d9a814aac096f5937cb1c48a4d6b739605c0abcc5843b079120b60775af"
  },
  "iproute2-minimal": {
    file: "iproute2-minimal-6.9.0-r0.apk",
    sha256: "911fc0346a46b4db3093cbd2586ae68ebdd73dcce2a6e6dca0b019cdaa16d626"
  },
  libnftnl: {
    file: "libnftnl-1.2.6-r0.apk",
    sha256: "cb3e99bbfedde434ae938db63cd848e177d41906c99cc4809532e52db6435fcc"
  },
  nftables: {
    file: "nftables-1.0.9-r2.apk",
    sha256: "601daad6b080b8c36c82bfe2f2c387aeee023b6da46fa4e76b033846cb4360aa"
  },
  "iputils-ping": {
    file: "iputils-ping-20240117-r0.apk",
    sha256: "278fa15b1191314925fcde81589cec413317e392c9fe6f928cc7994c4b266d23"
  },
  libslirp: {
    file: "libslirp-4.8.0-r0.apk",
    sha256: "1cd7b67932c93d5e1a1dc6b4314dee4a97259d884f5cddcc923eea8370f115b9",
    community: true
  },
  libxtables: {
    file: "libxtables-1.8.10-r3.apk",
    sha256: "aba0f0b1eae2677c73890a27101626e427a939db2f794ec8c6823582aef3e856"
  },
  iptables: {
    file: "iptables-1.8.10-r3.apk",
    sha256: "11e15c970b189f30b05fc9bb1b78c70bba8222406fddd808a36e9be36d7dd299"
  },
  passt: {
    file: "passt-2024.11.21-r0.apk",
    sha256: "59ef05c9bb30fbb503bd1c7ae92140336e29af05c19a53079e530a16c8795473",
    community: true
  },
  "aardvark-dns": {
    file: "aardvark-dns-1.12.2-r0.apk",
    sha256: "2ffef655eeb2c0108f2f6dc312790f414fe0b643fea793e58bc3b2e0bfd4d7f3",
    community: true
  },
  libpcap: {
    file: "libpcap-1.10.4-r1.apk",
    sha256: "ab01a54774e38a30fcc25d54da6849567a941da64e53bb3e3b388a1e925c9c77"
  },
  tcpdump: {
    file: "tcpdump-4.99.4-r1.apk",
    sha256: "c7752d294eee9416d263a31653a84d01376eacae4cc6ddf6c78952b77f48a47c"
  },
  "iputils-arping": {
    file: "iputils-arping-20240117-r0.apk",
    sha256: "19710098d1e11a49e1400650e7a10e2666899a56655df68c33412e926aba83ff"
  },
  "net-tools": {
    file: "net-tools-2.10-r3.apk",
    sha256: "52bdfdf8498247f3bebaaf5c78a0def8e85b456c303d65ac65f71210078ced04"
  },
  buildah: {
    community: true,
    file: "buildah-1.37.5-r0.apk",
    sha256: "6272bf2de6521224e01986627f84bea94e768be3d1cc6a5ffa9063e391a8de30"
  },
  containerd: {
    community: true,
    file: "containerd-1.7.17-r2.apk",
    sha256: "221ae1e7f92fceba937e23f6ca95da86a67957d2bfff733119b9666ee7712c3e"
  },
  "tini-static": {
    community: true,
    file: "tini-static-0.19.0-r3.apk",
    sha256: "fffbca9dcdba6ca678b0257dcc2ee0b69d4a7a9a4641385c444c76ee13b560f3"
  },
  "docker-engine": {
    community: true,
    file: "docker-engine-26.1.5-r0.apk",
    sha256: "e08ade10fa004bcad9ace75bafecc4b6852c411b2d5e86c0fc3ddd063ed76784"
  },
  "docker-cli": {
    community: true,
    file: "docker-cli-26.1.5-r0.apk",
    sha256: "7de9f3b4b166f414223400dac6caa658cf753f6e3ca0ff2f099979e43e910ad0"
  },
  "docker-cli-buildx": {
    community: true,
    file: "docker-cli-buildx-0.14.0-r3.apk",
    sha256: "47ea0c297dcc83e7380b13d768bca73e7ee5c45c3c0b8d44141c08ddb422bc81"
  },
  "docker-cli-compose": {
    community: true,
    file: "docker-cli-compose-2.27.0-r3.apk",
    sha256: "b1fb5bc1a24be7a964d0fda1e25cdb4051faf947f4d4fe166ced93a4cf65eb6a"
  },
  slirp4netns: {
    file: "slirp4netns-1.2.3-r0.apk",
    sha256: "e8c8444f14c7b205a5bfd9b85a6976394f853dc6a2aa0cd43b082620687fc5f5",
    community: true
  },
  "util-linux-misc": {
    file: "util-linux-misc-2.40.1-r1.apk",
    sha256: "5fee069ee8f7c4235a5984a1590b5a333fe97a2701b8527a287c5721c5d0dee8"
  },
  mount: {
    file: "mount-2.40.1-r1.apk",
    sha256: "61e7ecad6e3f7deb39cda3a2f9948e02f7202c6d48c2df4785de0bfd5d29206d"
  },
  umount: {
    file: "umount-2.40.1-r1.apk",
    sha256: "101281083b9c115b6cef44822831fd8c5bd3d5fcb58b6941995f9ebacf1696fe"
  },
  findmnt: {
    file: "findmnt-2.40.1-r1.apk",
    sha256: "67651b3b47142fc33dabef1151f2e42cf41f75cd7fb946ff91e411fbeec57e67"
  },
  libmount: {
    file: "libmount-2.40.1-r1.apk",
    sha256: "a445248738d4c4f8fa9a8cca00bea8e4c37eb18ff7b5bc4605f094b8c6539cc6"
  },
  libsmartcols: {
    file: "libsmartcols-2.40.1-r1.apk",
    sha256: "7ea606fd60cccc7f4333aeda6edba27b3fb7e99af9e50974ce460cdec8d053c8"
  },
  losetup: {
    file: "losetup-2.40.1-r1.apk",
    sha256: "8868ac910e9b482863fe2496554136dae88535262e5897b37927406c92426b94"
  },
  lsblk: {
    file: "lsblk-2.40.1-r1.apk",
    sha256: "a84344939f6976585403c4e479a6cd3b70c1997fd503002ace56dfa62323bdd7"
  },
  blkid: {
    file: "blkid-2.40.1-r1.apk",
    sha256: "77e2c5379e1402891cb9dee35d414d21df92d774f014f2180f454a8b5c6641c9"
  },
  "e2fsprogs-extra": {
    file: "e2fsprogs-extra-1.47.0-r5.apk",
    sha256: "312608ea662ded7496bb6b8e380c3781eff34e10203daa5ac7b9ea63b2367c13"
  },
  bubblewrap: {
    file: "bubblewrap-0.10.0-r0.apk",
    sha256: "b3b5efceb4db560ecf334478dab59183026f12ab034a4725a069a03a30fae16a"
  },
  gdb: {
    file: "gdb-14.2-r1.apk",
    sha256: "75de7113fcca8d216281b7682013ff75abdfa60a6fabf6b78705d0feb3f21d31"
  },
  "lua5.4-libs": {
    file: "lua5.4-libs-5.4.6-r1.apk",
    sha256: "5d614e92d026973db637122140f2400d88b0ebc9ddc8a25698a78cde0cee7eef"
  },
  "lua5.4": {
    file: "lua5.4-5.4.6-r1.apk",
    sha256: "d58297cdd96205d96da1a140f3462d946df2b0825afa1ec5fb737c75160f769a"
  },
  libcrypto3: {
    file: "libcrypto3-3.3.7-r0.apk",
    sha256: "3b612a9b1015218fd7767f9d1f028b4838a67c70409c5b11373dccd344c32407"
  },
  libssl3: {
    file: "libssl3-3.3.7-r0.apk",
    sha256: "bc9628ea58aa7e2e76c9e78f6c525cfa06866de2145fd9e2203efa89ab68ef2b"
  },
  libexpat: {
    file: "libexpat-2.8.1-r0.apk",
    sha256: "0c5b520b37cb3b9d2a72b296854ec6da8c7cd05aaa8176c36610f4959029afc1"
  },
  libffi: {
    file: "libffi-3.4.6-r0.apk",
    sha256: "2d42ba0e00d72abf0b40b02b27040c4528955e981c6d0e625d4014eead275789"
  },
  gdbm: {
    file: "gdbm-1.23-r1.apk",
    sha256: "a3979d511a11a1943610e4c6e9dbf99de19c35e594823d06d46d0907f8d7f3d0"
  },
  "xz-libs": {
    file: "xz-libs-5.8.3-r0.apk",
    sha256: "103ab4805041999b40f8c5b504abeaf8b8078d60c3389c40666f57363ef93de1"
  },
  mpdecimal: {
    file: "mpdecimal-4.0.0-r0.apk",
    sha256: "9da7c9edb581106bf2c62b88333c06d674c010b475a943b4a00a69e370c59293"
  },
  "libstdc++": {
    file: "libstdc++-13.2.1_git20240309-r1.apk",
    sha256: "a93d1146bb090cb1eb252616f4a50217039ea6a00170f5b585d1777beb505241"
  },
  libpanelw: {
    file: "libpanelw-6.4_p20240420-r2.apk",
    sha256: "6d7e4f6456488bf03a794f648e9e65ef17d42d234f513f1b320a473f0b5b6466"
  },
  readline: {
    file: "readline-8.2.10-r0.apk",
    sha256: "ed73196a31945110889400d1e8aadd51c3ef92b3bab955c80e50d47af5f69b64"
  },
  "sqlite-libs": {
    file: "sqlite-libs-3.45.3-r3.apk",
    sha256: "6f9aaa00718e16654953687ac45bfe8291dbffce7748c14dd51687fedc1623bd"
  },
  python3: {
    file: "python3-3.12.13-r0.apk",
    sha256: "0b86a52ad2a4f45517878e6b8dcc710b1a362aa0ca9986e3fd1327d4126aae8e"
  },
  yaml: { file: "yaml-0.2.5-r2.apk", sha256: "3f921f00b3acb2c855668c2b0b3fc63b26ae48f0faa4a8d53b68b1f82c5e4539" },
  libucontext: {
    file: "libucontext-1.2-r3.apk",
    sha256: "84b76b16d53df4fd73d4fca88068456a18cb771346e312b7b703a2bad8363ac2"
  },
  "ruby-libs": {
    file: "ruby-libs-3.3.10-r0.apk",
    sha256: "0fdfd3a8b90da2840e8fca93ba3fa0c9177c40f3de443c5ea037905e723c15cb"
  },
  ruby: { file: "ruby-3.3.10-r0.apk", sha256: "4c702b78418ea6f1e911c3ae581f8f8676571500699c40f3b5a84ca37e71f34c" },
  libxml2: {
    file: "libxml2-2.12.10-r0.apk",
    sha256: "e79942af8ffea6ef6902d2adf02b45e9a270ec03756f9fdd0f0d834537db2c9d"
  },
  libedit: {
    file: "libedit-20240517.3.1-r0.apk",
    sha256: "b1a603e0e10cd5fc52e76527832739b92973e9f0ec3e94f7a98b721ff768caa4"
  },
  "argon2-libs": {
    file: "argon2-libs-20190702-r5.apk",
    sha256: "3e33f573638fe4d7e6f15873dbeb96624cfdce64e7e5033e7fe4108f80aed9c8"
  },
  "php83-common": {
    file: "php83-common-8.3.36-r0.apk",
    sha256: "f1a2e2e6269649e5950c5c80cbb04f52272230e01112d7c260b26e3d3e3cbf2b",
    community: true
  },
  php83: {
    file: "php83-8.3.36-r0.apk",
    sha256: "cfdb6797403ce5b6b01c02a2da2abfee17ddc57cb244c3cc46c19805cb051939",
    community: true
  },
  pcre: { file: "pcre-8.45-r3.apk", sha256: "1ac55e6e04dd34383ed44206768ab18f9b6bd61844ed260d264fe8cce98edcd0" },
  nginx: { file: "nginx-1.26.3-r0.apk", sha256: "8d2b8a7f3be658837b18bc4222e3ee75d78d8d4fbed6e7302188239e33e55928" },
  redis: {
    file: "redis-7.2.9-r0.apk",
    sha256: "29fc806bdd573bb73f3aee3b4d149d36c12dd07da1cd71dedb5e1032c44ddd49",
    community: true
  },
  "ada-libs": {
    file: "ada-libs-2.7.8-r0.apk",
    sha256: "ee1a727b16e16fadd5a7c2dc21ad67bd7dee5bf74428608c62b61e254907b754"
  },
  libbase64: {
    file: "libbase64-0.5.2-r0.apk",
    sha256: "42580d0e1d4ef16260b39c8e03449c79895ed405baece36901eca4c8cfc2631b"
  },
  "brotli-libs": {
    file: "brotli-libs-1.1.0-r2.apk",
    sha256: "4a0239cf68110cc66bf8dd9a504ea8c4578143eeeaddc92333f57a937a12c028"
  },
  "c-ares": {
    file: "c-ares-1.33.1-r0.apk",
    sha256: "be8d60902b6336b2d28d6c472ac3d2326a928ccc93ce11fd56ad637bdf847d1f"
  },
  "icu-data-en": {
    file: "icu-data-en-74.2-r1.apk",
    sha256: "8379704f436d9239599f28db4a982e405134f9cbd55a74c67a35326d10f7f026"
  },
  "icu-libs": {
    file: "icu-libs-74.2-r1.apk",
    sha256: "4c30f0eaa8c33ee3d24239ea2b0d31e154ed919eb8f93ee45c119d5bc2597045"
  },
  "nghttp2-libs": {
    file: "nghttp2-libs-1.62.1-r0.apk",
    sha256: "4a12cd7a6c7313e5e9ae9c266735f321ea4b5b704b64aed4e24a6b8f49a88ce8"
  },
  nodejs: {
    file: "nodejs-20.15.1-r0.apk",
    sha256: "38c141b0af11ee086a0847e8a9aecd6c408f9fe0cb1959cdc4015d7f5f6c551d"
  },
  tzdata: { file: "tzdata-2026b-r0.apk", sha256: "85b5f5cde6d119d7d4438949a04a48ad8b2990abec54b5a1147a399a7a3c6732" },
  "lz4-libs": {
    file: "lz4-libs-1.9.4-r5.apk",
    sha256: "7bdf3d24195744d5ba8f578bac6e997a4a01f7ea7d7d53156cd804529419039f"
  },
  libsasl: {
    file: "libsasl-2.1.28-r6.apk",
    sha256: "0917fdfcc10b5341addc115483b03a97354fb77b78001a00a0eba5c50acae2ab"
  },
  libldap: {
    file: "libldap-2.6.8-r0.apk",
    sha256: "921704aa238fb5bdfcce8dd718c7b925f70f14e908bcb7dad2dc2d3fee200f60"
  },
  libpq: { file: "libpq-16.14-r0.apk", sha256: "ef5ab60334c657fb041acb808431ceb47f57aa8b27467d3f30efb212a9a25f03" },
  "postgresql-common": {
    file: "postgresql-common-1.2-r1.apk",
    sha256: "582b97529e37cd20504bebfddbe94a909440e41155070bc460af1f2dba68b7ec"
  },
  "postgresql16-client": {
    file: "postgresql16-client-16.14-r0.apk",
    sha256: "11d7ed1b20038875fc17fac7d731cf259777086549880ddd39cbdbbecb2f2b2d"
  },
  postgresql16: {
    file: "postgresql16-16.14-r0.apk",
    sha256: "621be45e98f1b6a0ec27b07695372ec275c2bbeec747065cd1548473690b2dd0"
  },
  skalibs: {
    file: "skalibs-2.14.1.1-r0.apk",
    sha256: "2860c5f479ce43842a2d4f8939197710bd5918cbb3694f73a0a61f73cc729b43"
  },
  "utmps-libs": {
    file: "utmps-libs-0.1.2.2-r1.apk",
    sha256: "76413a8c568f94cb4d5c774ab938737b69c01537facbedfa68f55d7285ce24df"
  },
  "openssh-keygen": {
    file: "openssh-keygen-9.7_p1-r6.apk",
    sha256: "7f2e4d8909fe2264824dbfd0880716086da78d7584e565098a14b0ae1203bef9"
  },
  "openssh-client-common": {
    file: "openssh-client-common-9.7_p1-r6.apk",
    sha256: "d2df786bf29e3ec24625376f5124354d2a55ef24fd9cbf04b06dfd0334914baa"
  },
  "openssh-client-default": {
    file: "openssh-client-default-9.7_p1-r6.apk",
    sha256: "bdf981cff5c92797f81f7f46c7bc8db27bd0705e08232515f35d21e439558e73"
  },
  "openssh-sftp-server": {
    file: "openssh-sftp-server-9.7_p1-r6.apk",
    sha256: "c73222e1a183543488f61999a9f79cd4487fe24fad2cdde60a96ca346ba6c6e7"
  },
  "openssh-server-common": {
    file: "openssh-server-common-9.7_p1-r6.apk",
    sha256: "fde35cc12762fa5c3fcdbb474b926e668069be2f700824f3270f5f7523a8da89"
  },
  "openssh-server": {
    file: "openssh-server-9.7_p1-r6.apk",
    sha256: "7f8f9e0053d6fd778a4ca980520f5caa660714815a5deb965a53b043992a0e24"
  },
  libaio: {
    file: "libaio-0.3.113-r2.apk",
    sha256: "d4795dd852c80d2473e655934f49bf6c63f3eab984547b2bfe6bd596daf883fc"
  },
  "mariadb-common": {
    file: "mariadb-common-10.11.18-r0.apk",
    sha256: "7ec58148ff2cd7bd8efc4cfe40842e9939f08b193dd709a7f86218241c1de857"
  },
  "mariadb-client": {
    file: "mariadb-client-10.11.18-r0.apk",
    sha256: "7cfde3e392c154d93c64f2f931b29338e4eb5f65aaa88d364a55df80c57c02d5"
  },
  mariadb: {
    file: "mariadb-10.11.18-r0.apk",
    sha256: "053852ca1f68491100792bad66305cf81c6f8dba022e8a0f61fd49209ef49f94"
  },
  quickjs: {
    file: "quickjs-0.20240113-r0.apk",
    sha256: "abca1703b888864278fa5704e47643bdc3ecb13dc56596c57497a0518b2532c9",
    community: true
  },
  openblas: {
    file: "openblas-0.3.28-r0.apk",
    sha256: "13eb4db9b46137f7babd076c3475928f1862e478fbda9b5438f4cb639db1cb9c",
    community: true
  },
  "py3-numpy": {
    file: "py3-numpy-1.25.2-r1.apk",
    sha256: "0e81d84cc24268144614ece937e7dfe01a1d8164e6ddc7164b379cc2444d2064",
    community: true
  },
  "openjdk21-jre-headless": {
    file: "openjdk21-jre-headless-21.0.8_p9-r0.apk",
    sha256: "3312763189edcd18921bd193a177fed8d3ae7ddb20b317caced6a9ba7e8e7d89",
    community: true
  },
  "tcc-libs": {
    file: "tcc-libs-0.9.27_git20250106-r0.apk",
    sha256: "06fc8d0897235846c904ea7075659d4c7223f8bf84e0d1215f0e3639bf1c8256",
    community: true,
    release: "v3.22"
  },
  "tcc-dev": {
    file: "tcc-dev-0.9.27_git20250106-r0.apk",
    sha256: "719ea40099c62918dd126d1bd67fe66065feb509ddd45df442fee7a21cb1f812",
    community: true,
    release: "v3.22"
  },
  "tcc-libs-static": {
    file: "tcc-libs-static-0.9.27_git20250106-r0.apk",
    sha256: "0b7fb25e856b6ea82c4a991f139418599e74ce5ddf3a0a9ea8349aed43543fd2",
    community: true,
    release: "v3.22"
  },
  tcc: {
    file: "tcc-0.9.27_git20250106-r0.apk",
    sha256: "8b983fd7269d652dae2f1996ac4085bfd4e08509fa2391520522592fcaf5bdd7",
    community: true,
    release: "v3.22"
  },
  go: {
    file: "go-1.22.10-r0.apk",
    sha256: "0cca7f3c40b9adb15053a3372d73f4e6076705a67fc8397eb71b0c44beb6f2d6",
    community: true
  },
  "ca-certificates-bundle": {
    file: "ca-certificates-bundle-20261020-r0.apk",
    sha256: "cdd7253e595b6e2d6a42317a5e50123636f7f80dee0bef34fdd6cbfd2479fcea"
  },
  libunistring: {
    file: "libunistring-1.2-r0.apk",
    sha256: "31059699024ed3e07223374859607cf4499e5905879bc8bc1ec9bf1ac14f655d"
  },
  libidn2: {
    file: "libidn2-2.3.7-r0.apk",
    sha256: "08dc787ad4b877b7fa399d0c56d6b2532263ace9d2c4b719630012e4faf1e27c"
  },
  libpsl: {
    file: "libpsl-0.21.5-r1.apk",
    sha256: "f0a88fa8cc90e04dead990a159f33669c4ad84311e344af020f736b91ffac64d"
  },
  libcurl: {
    file: "libcurl-8.14.1-r2.apk",
    sha256: "28a22315b90983dc25e98722b2dfe0436c6213830b1bce5efe1e3f70c795275f"
  },
  curl: {
    file: "curl-8.14.1-r2.apk",
    sha256: "64720908163d7d13334dde05386de5fd9e2c90b6b0dbb20b65206ac7e9e9ee5a"
  },
  "py3-parsing": {
    file: "py3-parsing-3.1.2-r1.apk",
    sha256: "509a19b7f2e611a3c4dace6c66063a5ebd64cad1f9ec73a83ccb43b41c661160"
  },
  "py3-packaging": {
    file: "py3-packaging-24.0-r1.apk",
    sha256: "c7848a3c7f832d64a0bb8bcfcf9a8ca6e2ba09f99c38c4f60fe08ea5f43fe1f8"
  },
  "py3-setuptools": {
    file: "py3-setuptools-70.3.0-r0.apk",
    sha256: "08086211e2f269a2c4e3673a7ee435a37cd20b75c828fac035f94d3109dd13d8"
  },
  "py3-pip": {
    file: "py3-pip-24.0-r2.apk",
    sha256: "711cde030665b3ab84c462d8ea4a3c16915062bdba39dd9ab61fe9d36b4c6431",
    community: true
  },
  "alpine-keys": {
    file: "alpine-keys-2.4-r1.apk",
    sha256: "d174c84afe8e073d66708f255356582944c8f9f52817e872e16187f2ff75052c"
  },
  "apk-tools": {
    file: "apk-tools-2.14.15-r0.apk",
    sha256: "619244b6ae6265a41a348fef4e4080de41a723a06040121fa882c82c9af50f26"
  },
  libevent: {
    file: "libevent-2.1.12-r7.apk",
    sha256: "4ee9c3461fdaced2e4ed60b686594a3897876216d860bb30403c0544bed3a114"
  },
  tmux: {
    file: "tmux-3.4-r1.apk",
    sha256: "0c34617da5e1dcc27b66f10492437b325c535795365b5e28788222b77d9e3406"
  },
  htop: {
    file: "htop-3.3.0-r0.apk",
    sha256: "15fe5a8e9a63787efb6968b05afa2c3a581927d9f90d2438dd35f2532cdf8996"
  },
  nano: {
    file: "nano-8.0-r0.apk",
    sha256: "376fc7fc6516d470577e858fe28ce7498cdb75d98f2567218dd81d0331267169"
  },
  bash: {
    file: "bash-5.2.26-r0.apk",
    sha256: "c412ae30f330ee4213b5a625aee4857e06bfe5a51ed377b1f1b4eadb2ff9bc96"
  },
  libutempter: {
    file: "libutempter-1.2.1-r9.apk",
    sha256: "472a248544f2d0bedefc9cd8811a0b03bd18842aefbbed26d632a66f2941de9b"
  },
  screen: {
    file: "screen-4.9.1_git20250512-r0.apk",
    sha256: "5a2813076e0311c79c1e032384c37253456145f1df94ba3dba92da5148ff39e6"
  },
  libintl: {
    file: "libintl-0.22.5-r0.apk",
    sha256: "8c5fdccb7da8696f8a98900ac4879df1a19662d93b0cf93fe037aed6f59c3edb"
  },
  glib: {
    file: "glib-2.80.5-r0.apk",
    sha256: "e8839b9a9078f4d84d3d9524bc6e8436aaf4c6d614666a67cce15b3ad586655e"
  },
  conmon: {
    file: "conmon-2.1.12-r0.apk",
    sha256: "a5c2c80359a5bb885a5051ba28d2f48e1663dc9e7171177d2bd9ff600e0168d6",
    community: true
  },
  libmd: {
    file: "libmd-1.1.0-r0.apk",
    sha256: "379937a8dd189a801f0e08c4e7e0cd362ce707c31c08af9e5ec969311654fc59"
  },
  libbsd: {
    file: "libbsd-0.12.2-r0.apk",
    sha256: "91b787a3f644b1cf6d25486585bfd051719527e1ce1011cd55cdb8cb459a7fcf"
  },
  "linux-pam": {
    file: "linux-pam-1.6.0-r0.apk",
    sha256: "b77eafab6342903f07981b15e20421d574585ca81f7df1c4439cb76a24792e0b"
  },
  "shadow-libs": {
    file: "shadow-libs-4.15.1-r0.apk",
    sha256: "a4727c0873109f9dfeba7ae052d86ca8af0acee1826e7f0f25874edff0514a53",
    community: true
  },
  "shadow-subids": {
    file: "shadow-subids-4.15.1-r0.apk",
    sha256: "73127e8be810d1f0b36793b65405aa86b40034a298414ea20992e92ef0c2e9f3",
    community: true
  },
  "containers-common": {
    file: "containers-common-0.60.4-r0.apk",
    sha256: "1493abf9e37ef6ea58a0e9796369e871a4b74fcd0ea159c9983ecae09f0b9356",
    community: true
  },
  netavark: {
    file: "netavark-1.12.2-r0.apk",
    sha256: "8aed603b62ce8aafce5fba7214397248343c259925c217c17016012a311cbcf8",
    community: true
  },
  "libgpg-error": {
    file: "libgpg-error-1.49-r0.apk",
    sha256: "c69b6a415b6b2f1b81ba0ffa64b5f3a436e357c3eb46a2c349d6b52719693a82"
  },
  libassuan: {
    file: "libassuan-2.5.7-r0.apk",
    sha256: "e763920f6c8b2efcbee1fd409dfe2af8b1d8d2eda545d616b71642df7759d898"
  },
  gpgme: {
    file: "gpgme-1.23.2-r1.apk",
    sha256: "7a398cf4bf1f2e6f25c6119b648a7299d2cfa6eea0ce01b48a7f04800a8f1ef3",
    community: true
  },
  podman: {
    file: "podman-5.2.5-r0.apk",
    sha256: "9b564e633db297537654968b61288a3d5b5ae923378abb501811fec4ced95a30",
    community: true
  },
  "libcap-ng": {
    file: "libcap-ng-0.8.5-r0.apk",
    sha256: "8bef0ad631d3b42d64b5526928d7785a3d894e684d39fb475521438fcbd1b057"
  },
  setpriv: {
    file: "setpriv-2.40.1-r1.apk",
    sha256: "9ba0e187f38088a95ca820b4132e6dad0556b7b5f2a468812c14ba1946f027b0"
  },
  runc: {
    file: "runc-1.1.14-r0.apk",
    sha256: "d3a592615d3b61be98aa1866e441b89052a234ef5b29e82eddcbc3d6046beea2",
    community: true
  },
  less: {
    file: "less-643-r2.apk",
    sha256: "76b694230ab55226cc7107e8b1db19f362283ac57b6f217354eab92a53699673"
  },
  tree: {
    file: "tree-2.1.1-r0.apk",
    sha256: "c3db04c8f4d375594c49eaafd8300d4f945f0319890210d6bd474a103c330031"
  },
  "inotify-tools-libs": {
    file: "inotify-tools-libs-4.23.9.0-r0.apk",
    sha256: "44ecb7b92047f036220dce724de490e2520c233ac0c3d6a9a51b4c262cfa89ab"
  },
  "inotify-tools": {
    file: "inotify-tools-4.23.9.0-r0.apk",
    sha256: "a657c82bcc9b10b0bdc4f22975454fb72307b7865a7ba04a6d57a7de8835aa5e"
  },
  entr: {
    file: "entr-5.5-r0.apk",
    sha256: "727be17a8be30dad86f7f5a088fef85b87e810e623beb5e3309f24d6095990e6",
    community: true
  },
  fio: {
    file: "fio-3.36-r0.apk",
    sha256: "cb4c832261b956ef3220d5bc2609fb33efcfa007ea51c635c6d90e7da5bb6568",
    community: true
  },
  /** `fusermount3` and the library servers of files are written with, its second version, and servers. */
  "fuse-common": {
    file: "fuse-common-3.16.2-r0.apk",
    sha256: "a4bb31a3cacb1010ef3467498bcef4b6b59aa198e4dca69c74c540f726902d4f"
  },
  "fuse3-libs": {
    file: "fuse3-libs-3.16.2-r0.apk",
    sha256: "b509e06636e291eeb76917b983deb495f34249f01b98b9fec104b9879264c2a1"
  },
  fuse3: {
    file: "fuse3-3.16.2-r0.apk",
    sha256: "30f20c7ddaa5d135e4b0fe4af88eb240231c9d3daa3cf07c95471b7fe6ebd30c"
  },
  fuse: {
    file: "fuse-2.9.9-r5.apk",
    sha256: "353b975e28eed5a17de278f2d21079de5467732f0976b0a3d0eb9819e365ee7d"
  },
  fuse2fs: {
    file: "fuse2fs-1.47.0-r5.apk",
    sha256: "f012d860b6ff6cb2660a4a9a1bfda378a13c3e6423f3b55529e2f03046b85487"
  },
  sshfs: {
    file: "sshfs-3.7.6-r0.apk",
    sha256: "58929781d697871e23c76f45a5487b750fd6a7f6c6723e5c27a5a8bc2bc85991"
  },
  "fuse-overlayfs": {
    file: "fuse-overlayfs-1.14-r0.apk",
    sha256: "3eec41c0fcb545d0d2f210a229079618621b8e6ee0b0cee0f05c4fa015053f8f",
    community: true
  },
  squashfuse: {
    file: "squashfuse-0.5.2-r0.apk",
    sha256: "4d520fc91baa6772c3ec955779e6e92608064c1f1768712d3e0904b50d991f28",
    community: true
  }
} as const;

export type RootPackage = keyof typeof ROOT_PACKAGES;

/**
 * A package file and its digest; `community` when it is in that repository and not in `main`.
 * `release` names a later Alpine than the others are of, whose files may still be replaced:
 * only for what no check of every change needs.
 */
type PinnedPackage = {
  readonly file: string;
  readonly sha256: string;
  readonly community?: boolean;
  readonly release?: string;
};

/** The root file system the tests unpack, in an order that puts what a package needs before it. */
export const GCC_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  "zlib",
  "zstd-libs",
  "jansson",
  "gmp",
  "mpfr4",
  "mpc1",
  "isl26",
  "libgcc",
  "libgomp",
  "libatomic",
  "binutils",
  "musl-dev",
  "gcc",
  "make"
];

/** git and what it loads to work on a repository on this machine; its network helpers need more. */
export const GIT_PACKAGES: readonly RootPackage[] = ["pcre2", "git"];

/** mke2fs and debugfs of e2fsprogs, which make and read ext2, ext3 and ext4 images. */
export const E2FS_PACKAGES: readonly RootPackage[] = [
  "libuuid",
  "libeconf",
  "libblkid",
  "libcom_err",
  "e2fsprogs-libs",
  "e2fsprogs"
];

/** mksquashfs and unsquashfs, which also need `xz-libs` of `TRACE_PACKAGES`. */
export const SQUASHFS_PACKAGES: readonly RootPackage[] = ["lz4-libs", "lzo", "squashfs-tools"];

/** GNU's coreutils and tar, and the tools of extended attributes. */
export const GNU_PACKAGES: readonly RootPackage[] = [
  "libattr",
  "libacl",
  "attr",
  "libcrypto3",
  "skalibs",
  "utmps-libs",
  "coreutils",
  "tar"
];

/** crun, which runs a container as an OCI bundle describes it. It also needs `libcap2` of `OPENRC_PACKAGES`. */
export const CONTAINER_PACKAGES: readonly RootPackage[] = ["libseccomp", "yajl", "crun"];

/** `keyctl`, and `request-key`, which makes the keys programs ask for. */
export const KEY_PACKAGES: readonly RootPackage[] = ["keyutils-libs", "keyutils"];

/** A root with crun and runc, and `setfattr`, which an overlay of image layers needs. */
export const RUNTIMES_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  "libcap2",
  "libseccomp",
  "yajl",
  "crun",
  "runc",
  "libattr",
  "attr"
];

/**
 * podman on top of `RUNTIMES_ROOT`, with what it loads and calls. It does not start without
 * netavark, which makes networks, whether or not a container has one; the rest of what Alpine
 * lists for networks and signatures is left out.
 */
export const PODMAN_PACKAGES: readonly RootPackage[] = [
  "libffi",
  "libintl",
  "libeconf",
  "libblkid",
  "libmount",
  "pcre2",
  "zlib",
  "glib",
  "conmon",
  "libmd",
  "libbsd",
  "skalibs",
  "utmps-libs",
  "linux-pam",
  "shadow-libs",
  "shadow-subids",
  "containers-common",
  "libgcc",
  "netavark",
  "libgpg-error",
  "libassuan",
  "gpgme",
  "sqlite-libs",
  "podman",
  "libcap-ng",
  "setpriv"
];

/** OpenRC, the service manager Alpine boots with: `openrc`, `rc-service`, `rc-update`, `rc-status`. */
export const OPENRC_PACKAGES: readonly RootPackage[] = ["libcap2", "openrc", "busybox-openrc"];

/** liburing with its headers, and the kernel's headers they include: what a program that uses io_uring is built against. */
export const URING_PACKAGES: readonly RootPackage[] = ["linux-headers", "liburing", "liburing-dev"];

/** fio, which reads and writes files through io_uring or through Linux AIO, and what it loads. */
export const FIO_PACKAGES: readonly RootPackage[] = ["libaio", "numactl", "fio"];

/** What watches files: `inotifywait` and `fsnotifywait` of inotify-tools, and entr, which runs a command when one changes. */
export const WATCH_PACKAGES: readonly RootPackage[] = ["inotify-tools-libs", "inotify-tools", "entr"];

/**
 * perf and bpftool. They also need `libcrypto3` of `COREUTILS_PACKAGES`, libelf and libdw of
 * `TRACE_PACKAGES`, and Python of `DEBUG_PACKAGES`.
 */
export const PERF_PACKAGES: readonly RootPackage[] = ["libtraceevent", "numactl", "slang", "perf", "bpftool"];

/** strace, which shows the system calls of a program as it makes them, and what it loads. */
export const TRACE_PACKAGES: readonly RootPackage[] = ["libbz2", "xz-libs", "libelf", "musl-fts", "libdw", "strace"];

/**
 * What makes and enters namespaces: `unshare` and `nsenter` of util-linux with its `mount`,
 * `umount` and `findmnt`, `ip` of iproute2, and bubblewrap. They also need `libcap2` of `OPENRC_PACKAGES` and `libelf` of `TRACE_PACKAGES`.
 */
export const NAMESPACE_PACKAGES: readonly RootPackage[] = [
  "libmnl",
  "iproute2-minimal",
  "util-linux-misc",
  "libmount",
  "libsmartcols",
  "mount",
  "umount",
  "findmnt",
  "bubblewrap"
];

/** `nft`, which makes the rules of a firewall, and `ip`, with what they load. */
export const NFT_PACKAGES: readonly RootPackage[] = [
  "libcap2",
  "libmnl",
  "libelf",
  "musl-fts",
  "iproute2-minimal",
  "gmp",
  "jansson",
  "libncursesw",
  "readline",
  "libnftnl",
  "nftables"
];

/** What podman has for its networks when nobody chose: `iptables`, which makes rules of nftables, and aardvark-dns, which knows containers by name. */
export const DEFAULT_NETWORK_PACKAGES: readonly RootPackage[] = ["libxtables", "iptables", "aardvark-dns"];

/** buildah on top of `PODMAN_PACKAGES`, whose libraries, settings and networks it has. */
export const BUILDAH_PACKAGES: readonly RootPackage[] = ["buildah"];

/** Docker on top of `RUNTIMES_ROOT`: the daemon with containerd, the client with its builder and compose. It also needs iptables. */
export const DOCKER_PACKAGES: readonly RootPackage[] = [
  "containerd",
  "tini-static",
  "docker-engine",
  "docker-cli",
  "docker-cli-buildx",
  "docker-cli-compose"
];

/** What looks at a link, and `iptables`, which makes rules of nftables. They also need `libmnl` and `libnftnl` of `NFT_PACKAGES`. */
export const LINK_PACKAGES: readonly RootPackage[] = ["libpcap", "tcpdump", "libxtables", "iptables"];

/** pasta and slirp4netns, which give a user's network namespace a way out through a tunnel, and glib, which the latter loads with libseccomp and pcre2. */
export const TUNNEL_PACKAGES: readonly RootPackage[] = ["passt", "libintl", "glib", "libslirp", "slirp4netns"];

/**
 * gdb with what it loads, Python's library among it: gdb runs its own scripts at its start. The
 * root has the rest from the other lists.
 */
export const DEBUG_PACKAGES: readonly RootPackage[] = [
  "libexpat",
  "libstdc++",
  "readline",
  "libffi",
  "mpdecimal",
  "python3",
  "gdb"
];

/** vim with its runtime files, and the terminal descriptions it draws by. */
export const VIM_PACKAGES: readonly RootPackage[] = ["ncurses-terminfo-base", "libncursesw", "vim-common", "vim"];

/** What draws whole screens besides vim: tmux, screen, htop, nano, less, and bash with readline. They also need `VIM_PACKAGES`. */
export const SCREEN_PACKAGES: readonly RootPackage[] = [
  "libevent",
  "tmux",
  "htop",
  "nano",
  "less",
  "readline",
  "bash",
  "skalibs",
  "utmps-libs",
  "libutempter",
  "screen"
];

/**
 * Language runtimes on the shell and the C library: Lua 5.4, Perl 5.38 and Python 3.12 with the
 * libraries their modules load.
 */
export const RUNTIME_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  "zlib",
  "libbz2",
  "lua5.4-libs",
  "lua5.4",
  "perl",
  "libgcc",
  "libstdc++",
  "libcrypto3",
  "libssl3",
  "libexpat",
  "libffi",
  "gdbm",
  "xz-libs",
  "mpdecimal",
  "ncurses-terminfo-base",
  "libncursesw",
  "libpanelw",
  "readline",
  "sqlite-libs",
  "python3",
  "gmp",
  "yaml",
  "libucontext",
  "ruby-libs",
  "ruby",
  "pcre2",
  "libxml2",
  "libedit",
  "argon2-libs",
  "php83-common",
  "php83",
  "ada-libs",
  "libbase64",
  "brotli-libs",
  "c-ares",
  "icu-data-en",
  "icu-libs",
  "nghttp2-libs",
  "nodejs",
  "quickjs",
  "openblas",
  "py3-numpy",
  "openjdk21-jre-headless"
];

/** The Tiny C Compiler, which runs what it compiled in its own memory, beside the C library's headers. */
export const TCC_PACKAGES: readonly RootPackage[] = ["musl-dev", "tcc-libs", "tcc-libs-static", "tcc-dev", "tcc"];

/**
 * Servers on the shell and the C library, with the libraries they load: nginx, Redis,
 * PostgreSQL with its client, the OpenSSH server with its clients, and MariaDB with its client.
 */
export const SERVER_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  "zlib",
  "pcre",
  "libcrypto3",
  "libssl3",
  "nginx",
  "redis",
  "zstd-libs",
  "lz4-libs",
  "xz-libs",
  "libgcc",
  "libstdc++",
  "ncurses-terminfo-base",
  "libncursesw",
  "readline",
  "gdbm",
  "libsasl",
  "libldap",
  "libxml2",
  "icu-data-en",
  "icu-libs",
  "tzdata",
  "libpq",
  "postgresql-common",
  "postgresql16-client",
  "postgresql16",
  "libedit",
  "skalibs",
  "utmps-libs",
  "openssh-keygen",
  "openssh-client-common",
  "openssh-client-default",
  "openssh-sftp-server",
  "openssh-server-common",
  "openssh-server",
  "pcre2",
  "libaio",
  "mariadb-common",
  "mariadb-client",
  "mariadb"
];

/** Servers of files with `/dev/fuse`, and what each needs: the OpenSSH server for sshfs, and what makes images. */
export const FUSE_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  "zlib",
  "zstd-libs",
  "lz4-libs",
  "xz-libs",
  "lzo",
  ...E2FS_PACKAGES,
  "fuse-common",
  "fuse3-libs",
  "fuse3",
  "fuse",
  "squashfs-tools",
  "squashfuse",
  "fuse2fs",
  "fuse-overlayfs",
  "libattr",
  "attr",
  "pcre2",
  "libffi",
  "libintl",
  "libmount",
  "glib",
  "libcrypto3",
  "libssl3",
  "libedit",
  "skalibs",
  "utmps-libs",
  "ncurses-terminfo-base",
  "libncursesw",
  "openssh-keygen",
  "openssh-client-common",
  "openssh-client-default",
  "openssh-sftp-server",
  "openssh-server-common",
  "openssh-server",
  "sshfs"
];

/** A root that makes, mounts, writes and checks ext4 images on loop devices, as `elf-ext.test.ts` does. */
export const EXT_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  ...E2FS_PACKAGES,
  "e2fsprogs-extra",
  "libattr",
  "attr",
  "libmount",
  "libsmartcols",
  "ncurses-terminfo-base",
  "libncursesw",
  "mount",
  "umount",
  "losetup",
  "lsblk",
  "blkid"
];

/** curl, git with its network helpers, and pip with Python: programs that talk to servers elsewhere. */
export const NETWORK_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  "zlib",
  "zstd-libs",
  "libcrypto3",
  "libssl3",
  "ca-certificates-bundle",
  "brotli-libs",
  "c-ares",
  "nghttp2-libs",
  "libunistring",
  "libidn2",
  "libpsl",
  "libcurl",
  "curl",
  "libexpat",
  "pcre2",
  "git",
  "libbz2",
  "libffi",
  "gdbm",
  "xz-libs",
  "mpdecimal",
  "libgcc",
  "libstdc++",
  "ncurses-terminfo-base",
  "libncursesw",
  "libpanelw",
  "readline",
  "sqlite-libs",
  "python3",
  "py3-parsing",
  "py3-packaging",
  "py3-setuptools",
  "py3-pip"
];

/** Alpine's package manager with the keys it trusts, and the shell. */
export const APK_ROOT: readonly RootPackage[] = [
  "musl",
  "busybox",
  "busybox-binsh",
  "zlib",
  "libcrypto3",
  "libssl3",
  "ca-certificates-bundle",
  "alpine-keys",
  "apk-tools"
];

/** The Go toolchain on the shell and the C library; it needs no C compiler to build Go alone. */
export const GO_ROOT: readonly RootPackage[] = ["musl", "busybox", "busybox-binsh", "go"];

/** The apk of each package, fetched and checked first when it is not there (about 65 MB for the compiler's root, 160 MB for the servers'). */
export function fetchAlpineRoot(packages: readonly RootPackage[] = GCC_ROOT): string[] {
  return packages.map((name) => {
    const { file, sha256, community, release = "v3.20" }: PinnedPackage = ROOT_PACKAGES[name];
    const apk = path.join(TOOLCHAIN, "alpine-root", file);
    const repository = ALPINE.replace("v3.20", release).replace(
      "/main/",
      community === true ? "/community/" : "/main/"
    );
    if (!fs.existsSync(apk)) fetchChecked(`${repository}/${file}`, apk, sha256);
    return apk;
  });
}

/** The files of Alpine packages, in the order given. */
export function alpineRoot(packages: readonly RootPackage[] = GCC_ROOT): RootEntry[] {
  return fetchAlpineRoot(packages).flatMap((apk) => apkEntries(fs.readFileSync(apk)));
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
