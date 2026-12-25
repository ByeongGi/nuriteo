/**
 * Language runtimes of Alpine Linux for riscv64, as Alpine built them, at `/`: Lua, Perl and
 * Python run programs that use their standard libraries, the modules those load from shared
 * objects, files, child processes and threads.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, RUNTIME_ROOT } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/user", "TMPDIR=/tmp", "LANG=C.UTF-8"];

/** Manual pages and the like, which no program here reads. */
const LEFT_OUT = /^usr\/share\/(man|doc|info|licenses)(\/|$)/u;

const LUA = `local words = {}
for word in ("the quick brown fox jumps over the lazy dog"):gmatch("%a+") do words[#words + 1] = word end
table.sort(words, function(a, b) if #a ~= #b then return #a > #b end return a < b end)
print(table.concat(words, " ", 1, 4))
print(string.format("%.6f %d %s", math.pi, 7 // 2, ("x"):rep(3)))
local file = assert(io.open("lua.txt", "w"))
file:write("one\\ntwo\\n")
file:close()
local count = 0
for _ in io.lines("lua.txt") do count = count + 1 end
print(count, os.remove("lua.txt"))
local producer = coroutine.wrap(function() for i = 1, 3 do coroutine.yield(i * i) end end)
print(producer(), producer(), producer())
local pipe = assert(io.popen("echo from a child", "r"))
print(pipe:read("l"), pipe:close())
print(select(2, pcall(error, {code = 2})).code, select("#", table.unpack({1, 2, 3})), 1 << 40, 2^53 == 2^53 + 1)
`;

const LUA_OUTPUT = `brown jumps quick lazy
3.141593 3 xxx
2	true
1	4	9
from a child	true	exit	0
2	3	1099511627776	true
`;

const PERL = `use strict;
use warnings;
use List::Util qw(sum max);
use Digest::MD5 qw(md5_hex);
use POSIX qw(floor strftime);
use File::Temp qw(tempfile);
use Time::HiRes qw(time);
my %count;
$count{lc $_}++ for "The quick brown fox jumps over the lazy dog the end" =~ /\\w+/g;
print join(" ", map { "$_=$count{$_}" } grep { $count{$_} > 1 } sort keys %count), "\\n";
print sum(1 .. 100), " ", max(3, 9, 4), " ", floor(7.9), " ", md5_hex("nuriteo"), "\\n";
print strftime("%Y-%m-%d", gmtime(86400 * 365)), " ", sprintf("%.3e", 1234.5678), "\\n";
my ($fh, $name) = tempfile(DIR => ".", UNLINK => 1);
print $fh "line $_\\n" for 1 .. 3;
close $fh;
open(my $in, "<", $name) or die $!;
my @lines = <$in>;
close $in;
print scalar(@lines), " lines, the last: $lines[-1]";
open(my $child, "-|", "echo", "from a child") or die $!;
print scalar(<$child>);
close $child;
my $pid = fork();
if ($pid == 0) { exit 7 }
waitpid($pid, 0);
print "the child exited ", $? >> 8, "\\n";
my $start = time;
select(undef, undef, undef, 0.05);
print time - $start >= 0.04 ? "slept\\n" : "did not sleep\\n";
print "sorted: @{[sort { $a <=> $b } (10, 9, 100, 1)]}\\n";
`;

const PERL_OUTPUT = `the=3
5050 9 7 dd8975a6bcfdca9dda234c7d2e59016c
1971-01-01 1.235e+03
3 lines, the last: line 3
from a child
the child exited 7
slept
sorted: 1 9 10 100
`;

const PYTHON = `import bz2, decimal, hashlib, json, lzma, os, re, sqlite3, struct, subprocess, sys, tempfile, threading, zlib
from concurrent.futures import ThreadPoolExecutor
print(sys.version_info[:2], sys.platform, os.uname().machine)
words = re.findall(r"\\w+", "the quick brown fox jumps over the lazy dog")
print(json.dumps({"longest": max(words, key=len), "count": len(words)}, sort_keys=True))
print(hashlib.sha256(b"nuriteo").hexdigest()[:16], hashlib.md5(b"nuriteo").hexdigest()[:8])
data = b"abc" * 1000
print(len(zlib.compress(data)) < 100, bz2.decompress(bz2.compress(data)) == data, lzma.decompress(lzma.compress(data)) == data)
decimal.getcontext().prec = 30
print(decimal.Decimal(1) / decimal.Decimal(7), struct.pack("<IH", 1, 2).hex())
db = sqlite3.connect("py.db")
db.execute("create table t (n integer, s text)")
db.executemany("insert into t values (?, ?)", [(n, str(n) * 2) for n in range(100)])
db.commit()
print(db.execute("select count(*), sum(n), max(s) from t where n % 7 = 0").fetchone())
db.close()
os.remove("py.db")
done = subprocess.run(["sh", "-c", "echo from a child; exit 3"], capture_output=True, text=True)
print(done.stdout.strip(), done.returncode)
with ThreadPoolExecutor(4) as pool:
    print(sum(pool.map(lambda n: sum(range(n)), range(200))), threading.active_count() >= 1)
with tempfile.TemporaryDirectory() as folder:
    path = os.path.join(folder, "note.txt")
    with open(path, "w") as file:
        file.write("kept\\n" * 3)
    print(os.listdir(folder), os.stat(path).st_size, open(path).read().count("kept"))
print(f"{2 ** 100} {1 / 3:.10f} {'é'.encode()}")
`;

const PYTHON_OUTPUT = `(3, 12) linux riscv64
{"count": 9, "longest": "quick"}
b417cb3eaf79e4f4 dd8975a6
True True True
0.142857142857142857142857142857 010000000200
(15, 735, '9898')
from a child 3
1313400 True
['note.txt'] 15 3
1267650600228229401496703205376 0.3333333333 b'\\xc3\\xa9'
`;

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs `argv` with the root's PATH and returns what it printed; it must exit 0. */
async function run(as: Machine, argv: readonly string[], path: string): Promise<string> {
  const child = await spawn(as, argv, { path, env: ENV });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, `${argv.join(" ")}\n${output}`);
  return output;
}

try {
  const root = await asRoot(machine);
  const entries = alpineRoot(RUNTIME_ROOT).filter((entry) => !LEFT_OUT.test(entry.path));
  let started = performance.now();
  await installRoot(root.shell, entries);
  const size = entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.bytes.byteLength : 0), 0);
  console.log(
    `  ok root unpacked ${entries.length} entries of ${RUNTIME_ROOT.length} Alpine packages at / (${Math.round(size / 1e6)} MB, ${Math.round(performance.now() - started)} ms)`
  );
  await run(root, ["/bin/busybox", "--install", "-s"], "/bin/busybox");
  const { shell } = machine;
  await shell.chdir("/workspace");
  for (const [name, content] of [
    ["program.lua", LUA],
    ["program.pl", PERL],
    ["program.py", PYTHON]
  ] as const) {
    const fd = await shell.openat(AT.AT_FDCWD, name, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
    await shell.write(fd, encoder.encode(content));
    await shell.close(fd);
  }

  started = performance.now();
  const lua = await run(machine, ["lua5.4", "program.lua"], "/usr/bin/lua5.4");
  assert.equal(lua, LUA_OUTPUT);
  console.log(
    `  ok Lua: strings, tables, files, coroutines, a child through popen (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["perl", "program.pl"], "/usr/bin/perl"), PERL_OUTPUT);
  console.log(
    `  ok Perl: its modules, one loaded from a shared object, files, a pipe from a child, fork (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["python3", "program.py"], "/usr/bin/python3"), PYTHON_OUTPUT);
  console.log(
    `  ok Python: json, hashlib, zlib, bz2, lzma, decimal, sqlite3, subprocess, threads (${Math.round(performance.now() - started)} ms)`
  );
} finally {
  await shutdown(machine);
}
console.log("language runtimes of Alpine Linux as packaged: Lua, Perl, Python");
