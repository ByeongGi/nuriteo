// Calls wasi_snapshot_preview1 imports directly over a WebAssembly.Memory and prints one line per
// call: what it returned and what it wrote. Run under the guest and under host Node, the lines must
// match. Only platform-neutral results are printed (no inode numbers, times, or host O_* bits).
// Usage: node wasi-probe.cjs <empty scratch directory>
"use strict";
const fs = require("fs");
const path = require("path");
const { WASI } = require("wasi");

const root = process.argv[2];
const sandbox = path.join(root, "sandbox");
fs.mkdirSync(path.join(sandbox, "d"), { recursive: true });
fs.writeFileSync(path.join(sandbox, "a.txt"), "hello world");
fs.writeFileSync(path.join(root, "outside.txt"), "outside");
fs.symlinkSync("../a.txt", path.join(sandbox, "d", "link"));
fs.symlinkSync("../outside.txt", path.join(sandbox, "esc"));
fs.symlinkSync("l2", path.join(sandbox, "l1"));
fs.symlinkSync("l1", path.join(sandbox, "l2"));

const memory = new WebAssembly.Memory({ initial: 2 });
const u8 = () => new Uint8Array(memory.buffer);
const dv = () => new DataView(memory.buffer);
const make = (options) => {
  const wasi = new WASI({ version: "preview1", returnOnExit: true, ...options });
  wasi.finalizeBindings({ exports: {} }, { memory });
  return wasi.wasiImport;
};
const w = make({ args: ["x", "yy"], env: { A: "1" }, preopens: { "/sb": sandbox } });
const bare = make({});

const SCRATCH = 1024;
const PATH = 4096;
const OUT = 8192;
const putPath = (text) => {
  const bytes = Buffer.from(text, "latin1");
  u8().set(bytes, PATH);
  return [PATH, bytes.length];
};
const text = (at, length) => Buffer.from(u8().slice(at, at + length)).toString("latin1");
const u32 = (at) => dv().getUint32(at, true);
const u64 = (at) => dv().getBigUint64(at, true);
const line = (name, ...values) =>
  console.log(
    [name, ...values.map((value) => (typeof value === "bigint" ? `${value}n` : JSON.stringify(value)))].join(" ")
  );

const RIGHTS_READ = 2n;
w.fd_fdstat_get(3, OUT);
// Everything the sandbox lets a descriptor under it hold.
const RIGHTS_ALL = u64(OUT + 16);
line("fdstat preopen", u8()[OUT], u64(OUT + 8), RIGHTS_ALL);
const open = (dirflags, name, oflags = 0, base = RIGHTS_ALL, inheriting = RIGHTS_ALL, fdflags = 0) => {
  const [ptr, length] = putPath(name);
  const errno = w.path_open(3, dirflags, ptr, length, oflags, base, inheriting, fdflags, OUT);
  return { errno, fd: errno === 0 ? u32(OUT) : undefined };
};
const READDIR = 1n << 14n;
const close = (fd) => fd !== undefined && w.fd_close(fd);

line("args_sizes_get", w.args_sizes_get(OUT, OUT + 4), u32(OUT), u32(OUT + 4));
line("args_get", w.args_get(OUT, OUT + 64), u32(OUT) - OUT - 64, u32(OUT + 4) - OUT - 64, text(OUT + 64, 5));
line("environ_sizes_get", w.environ_sizes_get(OUT, OUT + 4), u32(OUT), u32(OUT + 4));
line("environ_get", w.environ_get(OUT, OUT + 64), text(OUT + 64, 4));
line("environ_get empty", bare.environ_get(OUT, OUT + 64));
line("args_get empty", bare.args_get(OUT, OUT + 64));
line("args_get out of bounds", w.args_get(OUT, memory.buffer.byteLength - 2));

line("fd_prestat_get 3", w.fd_prestat_get(3, OUT), u8()[OUT], u32(OUT + 4));
line("fd_prestat_dir_name", w.fd_prestat_dir_name(3, OUT, 3), text(OUT, 3));
line("fd_prestat_dir_name short", w.fd_prestat_dir_name(3, OUT, 2));
line("fd_prestat_get stdin", w.fd_prestat_get(0, OUT));
line("fd_prestat_dir_name stdin", w.fd_prestat_dir_name(0, OUT, 10));
line("fd_prestat_get 99", w.fd_prestat_get(99, OUT));

for (const [dirflags, name] of [
  [0, "a.txt"],
  [0, ""],
  [0, "/a.txt"],
  [0, "../outside.txt"],
  [0, "d/../a.txt"],
  [0, "d/../../outside.txt"],
  [0, "./d/./link"],
  [1, "d/link"],
  [0, "d/link"],
  [1, "esc"],
  [0, "esc"],
  [1, "l1"],
  [0, "l1"],
  [0, "a.txt/"],
  [0, "missing"],
  [0, "a\0.txt"],
  [0, "a.txt\0"],
  [0, "d"],
  [0, "d/"],
  [0, "."],
  [0, "d/.."],
  [0, "d/../.."]
]) {
  const { errno, fd } = open(dirflags, name);
  let type;
  if (fd !== undefined) {
    w.fd_fdstat_get(fd, SCRATCH);
    type = u8()[SCRATCH];
  }
  line("path_open", dirflags, name, errno, type);
  close(fd);
}
line("path_open creat excl existing", open(0, "a.txt", 1 | 4).errno);
line("path_open directory on file", open(0, "a.txt", 2).errno);
line("path_open bad dirfd", w.path_open(99, 0, ...putPath("a.txt"), 0, RIGHTS_ALL, RIGHTS_ALL, 0, OUT));
line(
  "path_open on file fd",
  (() => {
    const { fd } = open(0, "a.txt");
    const errno = w.path_open(fd, 0, ...putPath("x"), 0, RIGHTS_ALL, RIGHTS_ALL, 0, OUT);
    close(fd);
    return errno;
  })()
);

{
  const { fd } = open(0, "a.txt", 0, RIGHTS_READ, 0n);
  w.fd_fdstat_get(fd, SCRATCH);
  line("fdstat read-only", u8()[SCRATCH], u64(SCRATCH + 8), u64(SCRATCH + 16));
  dv().setUint32(SCRATCH, OUT, true);
  dv().setUint32(SCRATCH + 4, 4, true);
  dv().setUint32(SCRATCH + 8, OUT + 100, true);
  dv().setUint32(SCRATCH + 12, 3, true);
  line(
    "fd_read two iovecs",
    w.fd_read(fd, SCRATCH, 2, SCRATCH + 64),
    u32(SCRATCH + 64),
    text(OUT, 4),
    text(OUT + 100, 3)
  );
  line("fd_write without the right", w.fd_write(fd, SCRATCH, 1, SCRATCH + 64));
  line("fd_seek without the right", w.fd_seek(fd, 0n, 0, SCRATCH + 64));
  line("fd_tell without the right", w.fd_tell(fd, SCRATCH + 64));
  line("fd_fdstat_set_rights widen", w.fd_fdstat_set_rights(fd, RIGHTS_ALL, 0n));
  line("fd_fdstat_set_rights narrow", w.fd_fdstat_set_rights(fd, 0n, 0n));
  line("fd_read after narrowing", w.fd_read(fd, SCRATCH, 1, SCRATCH + 64));
  close(fd);
}
{
  const { fd } = open(0, "a.txt");
  w.fd_fdstat_get(fd, SCRATCH);
  line("fdstat full", u8()[SCRATCH], u64(SCRATCH + 8), u64(SCRATCH + 16));
  line("fd_seek end", w.fd_seek(fd, -5n, 2, SCRATCH + 64), u64(SCRATCH + 64));
  line("fd_seek bad whence", w.fd_seek(fd, 0n, 7, SCRATCH + 64));
  line("fd_tell", w.fd_tell(fd, SCRATCH + 64), u64(SCRATCH + 64));
  dv().setUint32(SCRATCH, OUT, true);
  dv().setUint32(SCRATCH + 4, 5, true);
  line("fd_pread", w.fd_pread(fd, SCRATCH, 1, 6n, SCRATCH + 64), u32(SCRATCH + 64), text(OUT, 5));
  line("fd_pread offset past int64", w.fd_pread(fd, SCRATCH, 1, 1n << 63n, SCRATCH + 64));
  line("fd_read no iovecs", w.fd_read(fd, SCRATCH, 0, SCRATCH + 64), u32(SCRATCH + 64));
  dv().setUint32(SCRATCH, memory.buffer.byteLength - 2, true);
  line("fd_read iovec out of bounds", w.fd_read(fd, SCRATCH, 1, SCRATCH + 64));
  line("fd_read iovecs out of bounds", w.fd_read(fd, memory.buffer.byteLength - 4, 1, SCRATCH + 64));
  line("fd_filestat_get", w.fd_filestat_get(fd, SCRATCH), u8()[SCRATCH + 16], u64(SCRATCH + 24), u64(SCRATCH + 32));
  line("fd_filestat_set_size", w.fd_filestat_set_size(fd, 5n), w.fd_filestat_get(fd, SCRATCH), u64(SCRATCH + 32));
  line(
    "fd_filestat_set_times",
    w.fd_filestat_set_times(fd, 4_500_000_000n, 9_000_000_000n, 1 | 4),
    w.fd_filestat_get(fd, SCRATCH),
    u64(SCRATCH + 40),
    u64(SCRATCH + 48)
  );
  line("fd_filestat_set_times both now and set", w.fd_filestat_set_times(fd, 0n, 0n, 1 | 2));
  line("fd_advise", w.fd_advise(fd, 0n, 0n, 0), w.fd_advise(fd, 0n, 0n, 9));
  line("fd_allocate", w.fd_allocate(fd, 0n, 20n), w.fd_filestat_get(fd, SCRATCH), u64(SCRATCH + 32));
  line("fd_sync fd_datasync", w.fd_sync(fd), w.fd_datasync(fd));
  line("fd_readdir on a file", w.fd_readdir(fd, OUT, 256, 0n, SCRATCH + 64));
  line("fd_close", w.fd_close(fd), w.fd_close(fd));
}

{
  const { fd } = open(0, "d", 2, READDIR);
  line(
    "fd_readdir on d",
    w.fd_readdir(fd, OUT, 256, 0n, SCRATCH),
    u32(SCRATCH),
    u64(OUT),
    u32(OUT + 16),
    u8()[OUT + 20],
    text(OUT + 24, 4)
  );
  close(fd);
}
{
  const entries = [];
  for (let cookie = 0n; ;) {
    w.fd_readdir(3, OUT, 512, cookie, SCRATCH);
    const used = u32(SCRATCH);
    let at = 0;
    while (at + 24 <= used) {
      const length = u32(OUT + at + 16);
      entries.push(`${text(OUT + at + 24, length)}:${u8()[OUT + at + 20]}`);
      cookie = u64(OUT + at);
      at += 24 + length;
    }
    if (used < 512) break;
  }
  line("fd_readdir sandbox", entries.sort().join(","));
  w.fd_readdir(3, OUT, 512, 0n, SCRATCH);
  const all = u32(SCRATCH);
  w.fd_readdir(3, OUT, 512, 1n, SCRATCH);
  line("fd_readdir cookie 1 drops one entry", all - u32(SCRATCH) > 24);
  line("fd_readdir buffer of 30", w.fd_readdir(3, OUT, 30, 0n, SCRATCH), u32(SCRATCH));
  line("fd_readdir buffer of 10", w.fd_readdir(3, OUT, 10, 0n, SCRATCH), u32(SCRATCH));
  line("fd_readdir past the end", w.fd_readdir(3, OUT, 512, 100n, SCRATCH), u32(SCRATCH));
}

for (const [flags, name] of [
  [0, "a.txt"],
  [0, "d"],
  [0, "d/link"],
  [1, "d/link"],
  [0, "missing"],
  [1, "esc"],
  [0, "esc"],
  [1, "l1"]
]) {
  const errno = w.path_filestat_get(3, flags, ...putPath(name), SCRATCH);
  line("path_filestat_get", flags, name, errno, errno === 0 ? u8()[SCRATCH + 16] : undefined);
}
line("path_readlink", w.path_readlink(3, ...putPath("d/link"), OUT, 64, SCRATCH), u32(SCRATCH), text(OUT, 9));
line("path_readlink exact buffer", w.path_readlink(3, ...putPath("d/link"), OUT, 8, SCRATCH));
line("path_readlink on a file", w.path_readlink(3, ...putPath("a.txt"), OUT, 64, SCRATCH));
const twoPaths = (first, second) => {
  const a = Buffer.from(first, "latin1");
  const b = Buffer.from(second, "latin1");
  u8().set(a, PATH);
  u8().set(b, PATH + 512);
  return [PATH, a.length, PATH + 512, b.length];
};
{
  const [a, al, b, bl] = twoPaths("/etc/passwd", "s1");
  line("path_symlink absolute target", w.path_symlink(a, al, 3, b, bl));
}
{
  const [a, al, b, bl] = twoPaths("../outside.txt", "s2");
  line("path_symlink escaping target", w.path_symlink(a, al, 3, b, bl));
}
{
  const [a, al, b, bl] = twoPaths("a.txt", "s3");
  line("path_symlink", w.path_symlink(a, al, 3, b, bl), fs.readlinkSync(path.join(sandbox, "s3")));
}
line("path_create_directory", w.path_create_directory(3, ...putPath("n")), w.path_create_directory(3, ...putPath("n")));
{
  const [a, al, b, bl] = twoPaths("a.txt", "n/b.txt");
  line("path_link", w.path_link(3, 0, a, al, 3, b, bl), fs.statSync(path.join(sandbox, "n", "b.txt")).size);
}
{
  const [a, al, b, bl] = twoPaths("n/b.txt", "n/c.txt");
  line("path_rename", w.path_rename(3, a, al, 3, b, bl), fs.existsSync(path.join(sandbox, "n", "c.txt")));
}
line("path_remove_directory not empty", w.path_remove_directory(3, ...putPath("n")));
line("path_unlink_file", w.path_unlink_file(3, ...putPath("n/c.txt")), w.path_unlink_file(3, ...putPath("n/c.txt")));
line("path_remove_directory", w.path_remove_directory(3, ...putPath("n")));
line(
  "path_filestat_set_times",
  w.path_filestat_set_times(3, 0, ...putPath("a.txt"), 7_000_000_000n, 0n, 1),
  w.path_filestat_get(3, 0, ...putPath("a.txt"), SCRATCH),
  u64(SCRATCH + 40)
);

{
  const first = open(0, "a.txt").fd;
  const second = open(0, "d", 2, READDIR).fd;
  line(
    "fd_renumber",
    first,
    second,
    w.fd_renumber(second, first),
    w.fd_fdstat_get(first, SCRATCH),
    u8()[SCRATCH],
    w.fd_fdstat_get(second, SCRATCH)
  );
  line("fd_renumber same bad fd", w.fd_renumber(77, 77), w.fd_renumber(77, 78));
  close(first);
}

line("clock_res_get", w.clock_res_get(0, OUT), u64(OUT), w.clock_res_get(1, OUT), u64(OUT), w.clock_res_get(9, OUT));
line(
  "clock_time_get",
  w.clock_time_get(0, 0n, OUT),
  u64(OUT) > 1_600_000_000_000_000_000n,
  w.clock_time_get(1, 0n, OUT),
  w.clock_time_get(9, 0n, OUT)
);
line("random_get", w.random_get(OUT, 64), w.random_get(memory.buffer.byteLength - 8, 64));
line("sched_yield", w.sched_yield());
line("proc_raise unknown", w.proc_raise(27));

line("poll_oneoff none", w.poll_oneoff(SCRATCH, OUT, 0, OUT + 512));
{
  dv().setBigUint64(SCRATCH, 42n, true);
  u8()[SCRATCH + 8] = 0;
  dv().setUint32(SCRATCH + 16, 1, true);
  dv().setBigUint64(SCRATCH + 24, 5_000_000n, true);
  dv().setUint16(SCRATCH + 40, 0, true);
  line(
    "poll_oneoff clock",
    w.poll_oneoff(SCRATCH, OUT, 1, OUT + 512),
    u32(OUT + 512),
    u64(OUT),
    dv().getUint16(OUT + 8, true),
    u8()[OUT + 10]
  );
  dv().setBigUint64(SCRATCH + 48, 7n, true);
  u8()[SCRATCH + 56] = 1;
  dv().setUint32(SCRATCH + 64, 55, true);
  line(
    "poll_oneoff bad fd with clock",
    w.poll_oneoff(SCRATCH, OUT, 2, OUT + 512),
    u32(OUT + 512),
    u64(OUT),
    u8()[OUT + 10]
  );
  u8()[SCRATCH + 8] = 9;
  line("poll_oneoff bad type", w.poll_oneoff(SCRATCH, OUT, 1, OUT + 512));
}

line("sock_accept", w.sock_accept(10, 0, OUT), w.sock_accept(3, 4, OUT), w.sock_accept(3, 0, OUT));
line(
  "sock_recv",
  w.sock_recv(10, SCRATCH, 1, 1, OUT, OUT + 4),
  w.sock_recv(10, SCRATCH, 1, 0, OUT, OUT + 4),
  w.sock_recv(10, SCRATCH, 0, 0, OUT, OUT + 4)
);
line("sock_send", w.sock_send(10, SCRATCH, 1, 1, OUT), w.sock_send(10, SCRATCH, 1, 0, OUT));
line("sock_shutdown", w.sock_shutdown(10, 1), w.sock_shutdown(10, 2), w.sock_shutdown(3, 2));

line("arguments: too few", w.fd_close(), w.fd_seek(3, 0n, 0));
line("arguments: wrong types", w.fd_close("3"), w.fd_seek(3, 0, 0, OUT), w.fd_close(1.5));
line("fd_close preopen", w.fd_close(3), w.fd_prestat_get(3, OUT));
