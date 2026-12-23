/**
 * Builds git for the kernel: zlib and git from pinned release archives, with the WALI toolchain
 * of tooling/wali. `pnpm build:wali-git` builds it; tests call `requireGit`.
 *
 * What is left out is what the kernel or the sysroot does not have: curl, OpenSSL and expat
 * (no remote helpers), and `daemonize`, whose child goes on without exec.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BUILTINS, SJLJ, sysroot, TARGET, wasiSdk } from "../../../tooling/wali/toolchain.ts";

export const GIT_VERSION = "2.47.1";
const ARCHIVES = [
  {
    name: `git-${GIT_VERSION}`,
    file: `git-${GIT_VERSION}.tar.xz`,
    url: `https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz`,
    // As kernel.org's sha256sums.asc lists it.
    sha256: "f3d8f9bb23ae392374e91cd9d395970dabc5b9c5ee72f39884613cd84a6ed310"
  },
  {
    name: "zlib-1.3.1",
    file: "zlib-1.3.1.tar.gz",
    url: "https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz",
    sha256: "9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23"
  }
] as const;
const ZLIB_SOURCES = [
  "adler32",
  "crc32",
  "deflate",
  "infback",
  "inffast",
  "inflate",
  "inftrees",
  "trees",
  "zutil",
  "compress",
  "uncompr",
  "gzclose",
  "gzlib",
  "gzread",
  "gzwrite"
];

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WORK = path.join(ROOT, "target/wali-git");
const GIT = path.join(ROOT, `target/wali-fixtures/git-${GIT_VERSION}.wasm`);
const SELF = fileURLToPath(import.meta.url);

function run(command: string, args: readonly string[], cwd?: string): void {
  const ran = spawnSync(command, [...args], { stdio: ["ignore", "inherit", "inherit"], cwd });
  if (ran.status !== 0) throw new Error(`${command} ${args.slice(0, 4).join(" ")} exited with ${ran.status}`);
}

/** Downloads, checks and unpacks one archive; returns its source directory. */
function fetchSource(archive: (typeof ARCHIVES)[number]): string {
  const source = path.join(WORK, archive.name);
  fs.rmSync(source, { recursive: true, force: true });
  const tarball = path.join(WORK, archive.file);
  run("curl", ["-fsSL", "-o", tarball, archive.url]);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(tarball)).digest("hex");
  if (digest !== archive.sha256) {
    fs.rmSync(tarball);
    throw new Error(`${archive.file} has SHA-256 ${digest}, expected ${archive.sha256}`);
  }
  run("tar", ["-xf", tarball, "-C", WORK]);
  fs.rmSync(tarball);
  return source;
}

/** The built git, or undefined when it is missing or older than this script. */
export function findGit(): string | undefined {
  return fs.existsSync(GIT) && fs.statSync(GIT).mtimeMs >= fs.statSync(SELF).mtimeMs ? GIT : undefined;
}

export function buildGit(): string {
  const built = findGit();
  if (built !== undefined) return built;
  const sdk = wasiSdk();
  const root = sysroot();
  fs.mkdirSync(WORK, { recursive: true });
  fs.mkdirSync(path.dirname(GIT), { recursive: true });
  const clang = path.join(sdk, "bin/clang");
  const ar = path.join(sdk, "bin/llvm-ar");
  const flags = [`--target=${TARGET}`, `--sysroot=${root}`, "-O2", "-matomics", "-mbulk-memory", ...SJLJ];

  // zlib is fifteen files; compiling them here needs neither its configure nor its Makefile.
  const zlib = fetchSource(ARCHIVES[1]);
  const objects = ZLIB_SOURCES.map((name) => {
    const object = path.join(zlib, `${name}.o`);
    run(clang, [...flags, "-DHAVE_UNISTD_H", "-DHAVE_STDARG_H", "-c", path.join(zlib, `${name}.c`), "-o", object]);
    return object;
  });
  run(ar, ["rcs", path.join(zlib, "libz.a"), ...objects]);

  const git = fetchSource(ARCHIVES[0]);
  fs.writeFileSync(
    path.join(git, "config.mak"),
    [
      `CC = ${clang}`,
      `AR = ${ar}`,
      `CFLAGS = ${flags.join(" ")} -I${zlib}`,
      // The driver finds neither this sysroot's crt1.o nor the SDK's builtins by itself.
      `LDFLAGS = -nostdlib ${path.join(root, "lib/crt1.o")} -L${path.join(root, "lib")} -L${zlib}` +
        " -Wl,--shared-memory -Wl,--max-memory=2147483648 -Wl,--export-table -Wl,-z,stack-size=1048576" +
        // Imported, so that a thread's instance gets the same memory.
        " -Xlinker --import-memory=wali,memory",
      `EXTLIBS += -lc ${BUILTINS(sdk)}`,
      ...["CURL", "OPENSSL", "EXPAT", "GETTEXT", "PERL", "PYTHON", "TCLTK", "ICONV"].map((name) => `NO_${name} = 1`),
      // pthreads are in libc.
      "PTHREAD_LIBS =",
      "PTHREAD_CFLAGS =",
      // Reads files instead of mapping them: a mapping here is a copy anyway.
      "NO_MMAP = 1",
      // musl's regexec has no REG_STARTEND.
      "NO_REGEX = 1",
      // daemonize() forks a child that goes on without exec; with this it reports ENOSYS and
      // maintenance runs in the foreground.
      "NO_POSIX_GOODIES = 1",
      "NO_INSTALL_HARDLINKS = 1",
      "SKIP_DASHED_BUILT_INS = 1",
      "HAVE_CLOCK_GETTIME = 1",
      "HAVE_CLOCK_MONOTONIC = 1",
      "prefix = /usr",
      ""
    ].join("\n")
  );
  // The Makefile asks uname what to build for; this is a cross build for a Linux-shaped system.
  const made = spawnSync(
    "make",
    [`-j${os.availableParallelism()}`, "uname_S=Linux", "uname_M=wasm32", "uname_O=GNU/Linux", "uname_R=6.0", "git"],
    { cwd: git, encoding: "utf8", maxBuffer: 1 << 28 }
  );
  if (made.status !== 0) {
    const log = path.join(WORK, "git-build.log");
    fs.writeFileSync(log, `${made.stdout}\n${made.stderr}`);
    const errors = made.stderr.split("\n").filter((line) => /error|\*\*\*/.test(line));
    throw new Error(`building git failed (${log})\n${made.error?.message ?? errors.slice(0, 20).join("\n")}`);
  }
  fs.copyFileSync(path.join(git, "git"), GIT);
  return GIT;
}

/** The built git; a missing or stale one fails with the command that builds it. */
export function requireGit(): string {
  const found = findGit();
  if (found === undefined) throw new Error(`${GIT} is missing or older than its build script; run pnpm build:wali-git`);
  return found;
}

if (process.argv[1] === SELF) console.log(buildGit());
