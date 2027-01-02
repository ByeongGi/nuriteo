/**
 * Programs of Debian 13 for riscv64, as Debian built them, at `/`: they are linked against the
 * GNU C library, where the other tests' are linked against musl. Its loader, its threads, its
 * name service switch and its locales make their own system calls at their own moments.
 *
 * Needs `pnpm build:elf-fixtures`, and the `xz` program to unpack the packages.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { debianRoot } from "../../../tooling/elf/debian.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();

const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/user", "TMPDIR=/tmp", "LANG=C.UTF-8"];

/** Manual pages and the like, which no program here reads. */
const LEFT_OUT = /^usr\/share\/(man|doc|info|lintian|common-licenses)(\/|$)/u;

/** Modules written in C that Python loads with `dlopen`, threads, a child, and a library opened by name. */
const PYTHON = `import sys, json, hashlib, threading, subprocess, sqlite3, zlib, ctypes, os, socket, decimal, lzma, bz2
print(sys.implementation.name, sys.version_info[:2], os.confstr("CS_GNU_LIBC_VERSION"))
print(hashlib.sha256(b"abc").hexdigest()[:16], zlib.crc32(b"abc"), len(lzma.compress(b"a" * 1000)) < 200, len(bz2.compress(b"a" * 1000)) < 100)
totals = []
def work(n):
    totals.append(sum(range(n)))
threads = [threading.Thread(target=work, args=(100000 * i,)) for i in range(1, 5)]
[thread.start() for thread in threads]
[thread.join() for thread in threads]
print("threads", sorted(totals)[-1])
print(subprocess.run(["sh", "-c", "echo a child counts $((2+3))"], capture_output=True, text=True).stdout.strip())
db = sqlite3.connect("glibc.db")
db.execute("create table t(x)")
db.executemany("insert into t values (?)", [(i,) for i in range(10)])
db.commit()
print("sqlite", db.execute("select sum(x) from t").fetchone()[0])
libc = ctypes.CDLL("libc.so.6")
print("the library opened by name has this process:", libc.getpid() == os.getpid())
a, b = socket.socketpair()
a.send(b"ping")
print(b.recv(4).decode(), decimal.Decimal(1) / decimal.Decimal(7), json.dumps({"ok": True}))
`;

const SCRIPT = `set -e
echo "bash \${BASH_VERSION%%.*}, $(getconf GNU_LIBC_VERSION), $(uname -m)"
echo "--- linked statically"
busybox echo from busybox
busybox sh -c 'echo $((1+2)) | busybox cat'
echo "--- the loader"
ldd /usr/bin/bash | sed 's/ (0x.*//; s/^[[:space:]]*//' | sort
ln -s /usr/bin/env called && LD_SHOW_AUXV=1 ./called true | grep EXECFN | tr -s ' ' | head -1; rm called
echo "--- the name service switch"
getent passwd user | cut -d: -f1,3
getent group user | cut -d: -f1
getent hosts localhost | tr -s ' '
id -un
echo "--- locales"
locale -a | tr '\\n' ' '; echo
printf '%s\\n' 한글 | wc -m
printf '%s\\n' 한글 | LC_ALL=C wc -m
printf 'héllo' | iconv -f UTF-8 -t ISO-8859-1 | od -An -tx1 | tr -s ' '
echo "--- python"
python3 program.py
echo "--- perl"
perl -e 'use POSIX; my %h = (a => 1, b => 2); print join(",", map {"$_=$h{$_}"} sort keys %h), " ", POSIX::floor(3.7), "\\n"; my $pid = fork(); if (!$pid) { exit 3 } waitpid($pid, 0); print "a child left ", $? >> 8, "\\n"'
echo "--- tools"
printf 'b 2\\na 1\\nc 3\\n' | sort -k2 -n | gawk '{ sum += $2; names = names $1 } END { print names, sum }'
find /usr/lib/riscv64-linux-gnu -maxdepth 1 -name 'libc.so*'
echo hello | sed 's/l/L/g' | grep -c L
seq 1 100 | sha256sum | cut -c1-16
date -u -d @86400 +%F
(sleep 0.1; echo late) & wait; echo after the job
`;

const OUTPUT = `bash 5, glibc 2.41, riscv64
--- linked statically
from busybox
3
--- the loader
/lib/ld-linux-riscv64-lp64d.so.1
libc.so.6 => /lib/riscv64-linux-gnu/libc.so.6
libtinfo.so.6 => /lib/riscv64-linux-gnu/libtinfo.so.6
AT_EXECFN: ./called
--- the name service switch
user:1000
user
::1 localhost ip6-localhost ip6-loopback
user
--- locales
C C.utf8 POSIX 
3
7
 68 e9 6c 6c 6f
--- python
cpython (3, 13) glibc 2.41
ba7816bf8f01cfea 891568578 True True
threads 79999800000
a child counts 5
sqlite 45
the library opened by name has this process: True
ping 0.1428571428571428571428571429 {"ok": true}
--- perl
a=1,b=2 3
a child left 3
--- tools
abc 6
/usr/lib/riscv64-linux-gnu/libc.so.6
1
93d4e5c77838e0aa
1970-01-02
late
after the job
`;

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs `argv` and returns what it printed; it must exit 0. */
async function run(as: Machine, argv: readonly string[], path: string): Promise<string> {
  const child = await spawn(as, argv, { path, env: ENV });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, `${argv.join(" ")}\n${output}`);
  return output;
}

try {
  const root = await asRoot(machine);
  const entries = debianRoot().filter((entry) => !LEFT_OUT.test(entry.path));
  let started = performance.now();
  await installRoot(root.shell, entries);
  const size = entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.bytes.byteLength : 0), 0);
  console.log(
    `  ok root unpacked ${entries.length} entries of Debian packages at / (${Math.round(size / 1e6)} MB, ${Math.round(performance.now() - started)} ms)`
  );
  const { shell } = machine;
  await shell.chdir("/workspace");
  const fd = await shell.openat(AT.AT_FDCWD, "program.py", O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  await shell.write(fd, encoder.encode(PYTHON));
  await shell.close(fd);

  started = performance.now();
  assert.equal(await run(machine, ["bash", "-c", SCRIPT], "/usr/bin/bash"), OUTPUT);
  console.log(
    `  ok glibc: bash, a static busybox, the loader, the name service switch, locales, Python, Perl, the GNU tools (${Math.round(performance.now() - started)} ms)`
  );
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("programs of Debian as packaged, linked against the GNU C library");
