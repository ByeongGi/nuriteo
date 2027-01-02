/**
 * Language runtimes of Alpine Linux for riscv64, as Alpine built them, at `/`: Lua, Perl,
 * Python, Ruby, PHP, Node.js, QuickJS and the Java virtual machine run programs that use their
 * standard libraries, the modules those load from shared objects, files, child processes and
 * threads.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, RUNTIME_ROOT } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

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

/** Ruby: its library, extensions loaded from shared objects, fibers, threads, children. */
const RUBY = `require 'json'
require 'digest'
require 'zlib'
require 'tempfile'
require 'socket'
puts "#{RUBY_VERSION[0, 3]} #{RUBY_PLATFORM}"
puts %w[pear apple fig].sort_by { |word| [word.size, word] }.join(",")
puts JSON.generate({ "n" => [1, 2.5, nil], "s" => "é" })
puts JSON.parse('{"a":{"b":[1,2,3]}}')["a"]["b"].sum
puts Digest::SHA256.hexdigest("nuriteo")[0, 16]
puts Digest::MD5.hexdigest("nuriteo")
packed = Zlib::Deflate.deflate("a" * 1000)
puts "#{packed.size < 50} #{Zlib::Inflate.inflate(packed).size}"
puts 2**100
puts (1..10).each_slice(3).map(&:sum).inspect
fiber = Fiber.new { |given| Fiber.yield(given * 2) + 1 }
puts "#{fiber.resume(5)} #{fiber.resume(10)}"
queue = Queue.new
4.times.map { |i| Thread.new { queue << i * i } }.each(&:join)
puts 4.times.map { queue.pop }.sort.inspect
Tempfile.create("t") do |file|
  file.write("line1\\nline2\\n")
  file.flush
  puts File.readlines(file.path).size
end
puts IO.popen(["echo", "from a child"], &:read)
Process.wait(fork { exit 3 })
puts $?.exitstatus
reader, writer = IO.pipe
writer.puts "through a pipe"
writer.close
puts reader.read
here, there = UNIXSocket.pair
here.send("ping", 0)
puts there.recv(4)
puts format("%.3f %05d %x", Math.sqrt(2), 42, 255)
puts "done"
`;

const RUBY_OUTPUT = `3.3 riscv64-linux-musl
fig,pear,apple
{"n":[1,2.5,null],"s":"é"}
6
b417cb3eaf79e4f4
dd8975a6bcfdca9dda234c7d2e59016c
true 1000
1267650600228229401496703205376
[6, 15, 24, 10]
10 11
[0, 1, 4, 9]
2
from a child
3
through a pipe
ping
1.414 00042 ff
done
`;

/** PHP: its built-in functions, PCRE, Argon2 from a library, files, children through pipes. */
const PHP = `<?php
echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION, " ", PHP_OS, " ", php_uname("m"), "\\n";
$words = ["pear", "apple", "fig"];
usort($words, fn($a, $b) => [strlen($a), $a] <=> [strlen($b), $b]);
echo implode(",", $words), "\\n";
echo json_encode(["n" => [1, 2.5, null], "s" => "é"], JSON_UNESCAPED_UNICODE), "\\n";
echo array_sum(json_decode('{"a":{"b":[1,2,3]}}', true)["a"]["b"]), "\\n";
echo substr(hash("sha256", "nuriteo"), 0, 16), "\\n";
echo md5("nuriteo"), "\\n";
echo preg_replace('/(\\\\w+)@(\\\\w+)/', '$2 at $1', "user@host"), "\\n";
echo sprintf("%.3f %05d %x", sqrt(2), 42, 255), "\\n";
$file = tempnam(sys_get_temp_dir(), "t");
file_put_contents($file, "line1\\nline2\\n");
echo count(file($file)), "\\n";
unlink($file);
echo trim(shell_exec("echo from a child")), "\\n";
$child = proc_open(["cat"], [0 => ["pipe", "r"], 1 => ["pipe", "w"]], $pipes);
fwrite($pipes[0], "through a pipe\\n");
fclose($pipes[0]);
echo stream_get_contents($pipes[1]);
fclose($pipes[1]);
echo proc_close($child), "\\n";
echo password_verify("secret", password_hash("secret", PASSWORD_ARGON2ID)) ? "argon2 ok" : "argon2 failed", "\\n";
echo intdiv(PHP_INT_MAX, 2), "\\n";
echo date("Y-m-d", 86400 * 365), "\\n";
echo implode(",", array_map(fn($x) => $x ** 2, range(1, 5))), "\\n";
echo "done\\n";
`;

const PHP_OUTPUT = `8.3 Linux riscv64
fig,pear,apple
{"n":[1,2.5,null],"s":"é"}
6
b417cb3eaf79e4f4
dd8975a6bcfdca9dda234c7d2e59016c
host at user
1.414 00042 ff
2
from a child
through a pipe
0
argon2 ok
4611686018427387903
1971-01-01
1,4,9,16,25
done
`;

/**
 * Node.js: V8 compiling as it runs, hashes and compression from libraries, files, children, a
 * worker thread, an HTTP server and its clients over loopback, streams, a watched directory.
 */
const NODE = `const http = require("node:http");
const fsp = require("node:fs/promises");
const { pipeline } = require("node:stream/promises");
const { createReadStream, createWriteStream } = require("node:fs");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { execFileSync, spawn } = require("node:child_process");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
if (!isMainThread) {
  let sum = 0;
  for (let i = 1; i <= workerData; i++) sum += i;
  parentPort.postMessage(sum);
} else {
  (async () => {
    console.log(process.version.split(".")[0], process.platform, process.arch, os.endianness());
    const words = "the quick brown fox jumps over the lazy dog".split(" ");
    console.log(words.sort((a, b) => b.length - a.length || a.localeCompare(b)).slice(0, 4).join(" "));
    console.log(crypto.createHash("sha256").update("nuriteo").digest("hex").slice(0, 16));
    const packed = zlib.gzipSync(Buffer.from("abc".repeat(1000)));
    console.log(packed.length < 100, zlib.gunzipSync(packed).length);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-"));
    fs.writeFileSync(path.join(dir, "a.txt"), "one\\ntwo\\n");
    console.log(fs.readFileSync(path.join(dir, "a.txt"), "utf8").split("\\n").length - 1, fs.readdirSync(dir));
    fs.rmSync(dir, { recursive: true });
    console.log(execFileSync("sh", ["-c", "echo from a child; exit 0"]).toString().trim());
    const code = await new Promise((resolve) => spawn("sh", ["-c", "exit 3"]).on("exit", resolve));
    console.log("a child exits", code);
    const sum = await new Promise((resolve, reject) => {
      const worker = new Worker(__filename, { workerData: 100000 });
      worker.on("message", resolve).on("error", reject);
    });
    console.log("a worker thread", sum);
    const started = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log("a timer", Date.now() - started >= 19);
    console.log(new Intl.NumberFormat("en-US").format(1234567.891), JSON.stringify({ a: [1, { b: null }] }));
    console.log(BigInt(2) ** BigInt(100), [1, 2, 3].map((x) => x ** 2).reduce((a, b) => a + b));
    let fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2));
    console.log("fib", fib(27));
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk)).on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ method: request.method, url: request.url, length: body.length }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const answer = await fetch(\`http://127.0.0.1:\${port}/echo?x=1\`, { method: "POST", body: "hello server" });
    console.log(answer.status, await answer.text());
    const many = await Promise.all([1, 2, 3].map((n) => fetch(\`http://127.0.0.1:\${port}/\${n}\`).then((r) => r.json())));
    console.log(many.map((one) => one.url).join(" "));
    server.close();
    await fsp.writeFile("big.txt", "line\\n".repeat(20000));
    await pipeline(createReadStream("big.txt"), zlib.createGzip(), createWriteStream("big.gz"));
    const [plain, zipped] = [await fsp.stat("big.txt"), await fsp.stat("big.gz")];
    console.log(plain.size, zipped.size < 1000);
    await fsp.rm("big.txt"); await fsp.rm("big.gz");
    const watched = await new Promise((resolve) => {
      const watcher = require("node:fs").watch(".", (event, name) => { watcher.close(); resolve(\`\${event} \${name}\`); });
      fsp.writeFile("seen.txt", "x");
    });
    console.log(watched);
    await fsp.rm("seen.txt");
    await new Promise((resolve) => {
      const late = setTimeout(resolve, 10_000);
      process.on("SIGUSR1", () => { console.log("a signal"); clearTimeout(late); resolve(); });
      process.kill(process.pid, "SIGUSR1");
    });
  })();
}
`;

const NODE_OUTPUT = `v20 linux riscv64 LE
brown jumps quick lazy
b417cb3eaf79e4f4
true 3000
2 [ 'a.txt' ]
from a child
a child exits 3
a worker thread 5000050000
a timer true
1,234,567.891 {"a":[1,{"b":null}]}
1267650600228229401496703205376n 14
fib 196418
200 {"method":"POST","url":"/echo?x=1","length":12}
/1 /2 /3
100000 true
rename seen.txt
a signal
`;

const QUICKJS = `import * as std from "std";
import * as os from "os";
const words = "the quick brown fox jumps over the lazy dog".split(" ");
console.log(words.map((word) => word.length).reduce((a, b) => a + b), [...new Set(words)].length);
console.log(2n ** 100n, JSON.stringify({ a: [1, 2, { b: null }] }));
const file = std.open("quickjs.txt", "w");
file.puts("from quickjs\\n");
file.close();
console.log(std.loadFile("quickjs.txt").trim(), os.remove("quickjs.txt"));
class Counter { #count = 3; get count() { return this.#count; } }
function* squares() { for (let i = 1; i <= 3; i++) yield i * i; }
console.log(new Counter().count, [...squares()].join(), /(?<year>\\d{4})/.exec("in 2026").groups.year);
Promise.resolve(41).then((value) => console.log("a promise", value + 1));
`;

const QUICKJS_OUTPUT = `35 8
1267650600228229401496703205376 {"a":[1,2,{"b":null}]}
from quickjs 0
3 1,4,9 2026
a promise 42
`;

/** numpy, whose arrays are a C extension over OpenBLAS, which starts threads of its own. */
const NUMPY = `import numpy as np
a = np.arange(12, dtype=np.float64).reshape(3, 4)
print(a.sum(), a.mean(axis=0).tolist(), (a @ a.T).trace())
print(np.linalg.det(np.array([[2.0, 1.0], [1.0, 3.0]])).round(6), np.linalg.inv(np.array([[2.0, 0.0], [0.0, 4.0]])).tolist())
print(np.sort(np.array([3, 1, 2])).tolist(), np.fft.fft(np.ones(4)).real.tolist(), np.__version__)
big = np.random.default_rng(7).random((200, 200))
print(np.allclose(big @ np.linalg.inv(big), np.eye(200)), int(np.linalg.matrix_rank(big)))
`;

const NUMPY_OUTPUT = `66.0 [4.0, 5.0, 6.0, 7.0] 506.0
5.0 [[0.5, 0.0], [0.0, 0.25]]
[1, 2, 3] [4.0, 0.0, 0.0, 0.0] 1.25.2
True 200
`;

/**
 * A program the Java virtual machine compiles from source and runs: HotSpot makes machine code
 * as it goes, takes faults of its own making in its signal handlers, and stops its threads for
 * a collection by taking away a page they poll, which the last line is about.
 */
const JAVA = `import java.util.*;
import java.util.concurrent.*;
import java.util.stream.*;

public class Program {
  record Point(int x, int y) {}
  static volatile boolean stop;

  static long spin() {
    long n = 0;
    for (long i = 0; !stop && i < 40_000_000_000L; i++) n += i ^ (n >>> 3);
    return n;
  }

  public static void main(String[] args) throws Exception {
    System.out.println("java " + Runtime.version().feature());
    var words = List.of("the", "quick", "brown", "fox", "jumps", "over", "the", "lazy", "dog");
    System.out.println(words.stream().collect(Collectors.groupingBy(String::length, () -> new TreeMap<Integer, Long>(), Collectors.counting())));
    var pool = Executors.newFixedThreadPool(4);
    var sums = new ArrayList<Future<Long>>();
    for (int task = 1; task <= 8; task++) {
      final int n = task;
      sums.add(pool.submit(() -> LongStream.rangeClosed(1, 100000L * n).sum()));
    }
    long total = 0;
    for (var sum : sums) total += sum.get();
    pool.shutdown();
    System.out.println("threads summed " + total);
    System.out.println(new Point(3, 4) + " " + java.math.BigInteger.TWO.pow(100));
    var path = java.nio.file.Path.of("java.txt");
    java.nio.file.Files.writeString(path, "written by java\\n");
    System.out.print(java.nio.file.Files.readString(path));
    java.nio.file.Files.delete(path);
    try {
      Object nothing = null;
      nothing.hashCode();
    } catch (NullPointerException caught) {
      System.out.println("a null pointer was caught");
    }
    byte[][] kept = new byte[64][];
    for (int i = 0; i < 400; i++) kept[i % 64] = new byte[1 << 20];
    for (int warm = 0; warm < 3; warm++) {
      stop = false;
      Thread warming = new Thread(Program::spin);
      warming.start();
      Thread.sleep(300);
      stop = true;
      warming.join();
    }
    stop = false;
    Thread spinner = new Thread(Program::spin);
    spinner.start();
    Thread.sleep(500);
    long before = System.nanoTime();
    System.gc();
    long millis = (System.nanoTime() - before) / 1_000_000;
    stop = true;
    spinner.join();
    System.out.println("a collection stopped a thread in compiled code: " + (millis < 10_000) + ", megabyte arrays kept: " + kept.length);
  }
}
`;

const JAVA_OUTPUT = `java 21
{3=4, 4=2, 5=3}
threads summed 1020001800000
Point[x=3, y=4] 1267650600228229401496703205376
written by java
a null pointer was caught
a collection stopped a thread in compiled code: true, megabyte arrays kept: 64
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
    ["program.py", PYTHON],
    ["program.rb", RUBY],
    ["program.php", PHP],
    ["program.js", NODE],
    ["quick.js", QUICKJS],
    ["arrays.py", NUMPY],
    ["Program.java", JAVA]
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

  started = performance.now();
  assert.equal(await run(machine, ["ruby", "program.rb"], "/usr/bin/ruby"), RUBY_OUTPUT);
  console.log(
    `  ok Ruby: json, digest, zlib, a fiber, threads, a temporary file, popen, fork, a socket pair (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["php83", "program.php"], "/usr/bin/php83"), PHP_OUTPUT);
  console.log(
    `  ok PHP: json, hashes, PCRE, Argon2, files, a child through a shell and through pipes (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["node", "program.js"], "/usr/bin/node"), NODE_OUTPUT);
  console.log(
    `  ok Node.js: V8, hashes, gzip, files, children, a worker thread, HTTP over loopback, streams, a watched directory (${Math.round(performance.now() - started)} ms)`
  );

  // A build tool's watch mode, by the watcher of Node's own: it runs the program again when the
  // file changes.
  started = performance.now();
  const WATCHED = `said() { n=0; until grep -q "$1" watched.out || [ $n = 600 ]; do sleep 0.1; n=$((n+1)); done; }
echo 'console.log("made first")' > watched.js
node --watch watched.js > watched.out 2>&1 & said 'made first'; said Completed
echo 'console.log("made second")' > watched.js; said 'made second'
kill $!; grep '^made' watched.out
`;
  assert.equal(await run(machine, ["sh", "-c", WATCHED], "/bin/sh"), "made first\nmade second\n");
  console.log(
    `  ok node --watch runs a program again when its file changes (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["qjs", "quick.js"], "/usr/bin/qjs"), QUICKJS_OUTPUT);
  console.log(
    `  ok QuickJS: big integers, JSON, files, private fields, a generator, a promise (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["python3", "arrays.py"], "/usr/bin/python3"), NUMPY_OUTPUT);
  console.log(
    `  ok numpy: arrays, linear algebra over OpenBLAS and its threads, a transform (${Math.round(performance.now() - started)} ms)`
  );

  // The virtual machine reserves more than 1 GiB of address space.
  started = performance.now();
  const java = ["env", "/usr/lib/jvm/java-21-openjdk/bin/java", "Program.java"];
  assert.equal(await run(machine, java, "/usr/bin/env"), JAVA_OUTPUT);
  console.log(
    `  ok Java: javac and HotSpot's compiled code, threads, files, a caught null pointer, a collection at a safepoint (${Math.round(performance.now() - started)} ms)`
  );
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log(
  "language runtimes of Alpine Linux as packaged: Lua, Perl, Python, Ruby, PHP, Node.js, QuickJS, numpy, Java"
);
