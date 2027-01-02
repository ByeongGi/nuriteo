/**
 * riscv64 Linux programs on the kernel, through the CPU emulator (src/elf-runner.ts).
 *
 * - tests/fixtures/wali-libc/probe.c built for riscv64 Linux, statically and against a shared
 *   libc, compared with the same source built by this machine's compiler: output and how it ended.
 * - tests/fixtures/elf/threads.c the same way: how a process with threads ends and forks.
 * - Alpine Linux's own static busybox running a shell script: fork, exec, pipes, signals, files.
 *   Its last command but one is a program built into the runner, which the emulated shell
 *   starts like any other: it reports the runner's own machine.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { INTERPRETER, requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, Lines, shutdown, spawn, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const fixtures = requireElfFixtures();
const HOME = "/workspace";
const BIN = "/home/user/bin";
const PROBE = "/home/user/libc-probe";
const DYNAMIC_PROBE = "/home/user/libc-probe-dynamic";
const NOTES = "notes for the probe\nsecond line\n";
const ENV = { GREETING: "hi there", EMPTY: "" };

/** `SELF` among the arguments stands for the program's own path, the kernel's or the host's. */
const SELF = "SELF";
type Case = { readonly args: readonly string[]; readonly input?: string; readonly label: string };
const CASES: readonly Case[] = [
  { args: ["args", "one", "two words", "한글"], label: "argv" },
  { args: ["env", "GREETING", "EMPTY", "MISSING"], label: "getenv" },
  { args: ["upper"], input: "piped in\nto stdin\n", label: "stdin to end of file" },
  { args: ["cat", "notes.txt"], label: "fopen and fread" },
  { args: ["cat", "missing"], label: "strerror of a failed fopen, exit 1" },
  { args: ["files"], label: "mkdir, stat, rename, symlink, truncate, readdir, unlink" },
  { args: ["mem"], label: "malloc, realloc and calloc over 80 MB" },
  { args: ["signal"], label: "sigaction, siginfo, masks, SIG_IGN, death by SIGTERM" },
  { args: ["pipe"], label: "pipe, poll, O_NONBLOCK, fdopen" },
  { args: ["socket"], label: "socketpair, a Unix and a TCP listener with a client, options, shutdown" },
  { args: ["spawn", SELF], label: "posix_spawn: file actions, attributes, PATH, exit and signal statuses" },
  { args: ["shell"], label: "system and popen through /bin/sh" },
  { args: ["jump"], label: "setjmp and longjmp, out of deep calls and out of a signal handler" },
  { args: ["fork", SELF], label: "fork and exec: redirection, a failed exec, _exit, signals, vfork" },
  { args: ["lock", SELF], label: "fcntl record locks: conflicts, F_GETLK, F_SETLKW, release on exit and on close" },
  { args: ["threads"], label: "threads: a mutex, thread-local storage, a condition variable, blocking I/O" },
  { args: ["time"], label: "nanosleep, time, gmtime" },
  { args: ["format"], label: "printf, libm, strtod, getcwd, stderr" },
  { args: ["exit", "9"], label: "exit code" },
  { args: ["atexit"], label: "main returns: stdio is flushed and atexit runs" },
  { args: ["abort"], label: "abort is SIGABRT" },
  { args: ["nonsense"], label: "usage, exit 2" }
];
/** tests/fixtures/elf/threads.c: what a WALI program cannot do, so the probe does not try. */
const THREADS = "/home/user/threads";
const THREAD_CASES: readonly Case[] = [
  { args: ["main-exits"], label: "the first thread leaves and another runs on" },
  { args: ["thread-exits"], label: "a thread other than the first exits the process, exit 3" },
  { args: ["fork"], label: "a process with two threads forks a child with one" },
  { args: ["many"], label: "48 threads created and joined in rounds" }
];
/** The cases run again with the program linked against the shared libc. */
const DYNAMIC: ReadonlySet<string> = new Set([
  "argv",
  "fopen and fread",
  "threads: a mutex, thread-local storage, a condition variable, blocking I/O",
  "printf, libm, strtod, getcwd, stderr",
  "abort is SIGABRT"
]);

/** Applets the script calls by name; each is a link to busybox, as in a busybox system. */
const APPLETS = [
  "awk",
  "cat",
  "find",
  "grep",
  "gunzip",
  "gzip",
  "head",
  "md5sum",
  "seq",
  "sh",
  "sleep",
  "sort",
  "tar",
  "tr",
  "uname",
  "wc"
];
const SCRIPT = `set -e
mkdir -p d/sub
echo one > d/a.txt
printf 'two\\nthree\\n' > d/sub/b.txt
find d -type f | sort
cat d/a.txt d/sub/b.txt | grep -n t
awk 'BEGIN { for (i = 1; i <= 3; i++) s += i * 1.5; printf "%.2f\\n", s }'
trap 'echo got TERM' TERM
kill -TERM $$
echo after the trap
(sleep 0.1; echo background done) &
wait
echo "captured $(echo inner | tr a-z A-Z)"
cat <<EOF | wc -c
heredoc $((1 + 1))
EOF
seq 1 20000 | md5sum
head -c 300000 /dev/zero | gzip | gunzip | wc -c
tar cf - d | tar tf - | sort | head -3
(exit 3) || echo "subshell $?"
sh -c 'exit 7' || echo "child $?"
uname -m
/bin/uname -m
kill -9 $$
`;
const SCRIPT_OUTPUT = `d/a.txt
d/sub/b.txt
2:two
3:three
9.00
got TERM
after the trap
background done
captured INNER
10
e071f707df7bbeee2a6a1eb48011ddd0  -
300000
d/
d/a.txt
d/sub/
subshell 3
child 7
riscv64
wasm32
`;

const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, undefined, { rv64 });
const { shell } = machine;
/** The host program's working directory, with the same file the kernel side gets. */
const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-elf-"));

async function put(file: string, bytes: Uint8Array, mode: number, as = shell): Promise<void> {
  const fd = await as.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, mode);
  for (let rest = bytes; rest.byteLength > 0;) rest = rest.subarray(await as.write(fd, rest.subarray(0, 1 << 19)));
  await as.close(fd);
}

/** Runs `program` on the kernel and `native` on this machine with the same arguments, and compares them. */
async function probe(program: string, { args, input, label }: Case, native = fixtures.native): Promise<void> {
  const child = await spawn(machine, ["probe", ...args.map((arg) => (arg === SELF ? program : arg))], {
    path: program,
    env: Object.entries(ENV).map(([name, value]) => `${name}=${value}`),
    stdin: input !== undefined
  });
  if (child.stdin !== undefined) {
    await shell.write(child.stdin, encoder.encode(input ?? ""));
    await shell.close(child.stdin);
  }
  const output = await drain(machine, child.stdoutFd);
  const status = await wait(machine, child.pid);
  const host = spawnSync(
    native,
    args.map((arg) => (arg === SELF ? native : arg)),
    { cwd: hostHome, env: ENV, input: input ?? "", encoding: "utf8" }
  );
  assert.equal(output, host.stdout + host.stderr, `probe ${args.join(" ")}`);
  const expected =
    host.signal === null
      ? { kind: "exited", code: host.status }
      : { kind: "signaled", signal: os.constants.signals[host.signal], core: false };
  assert.deepEqual(status, expected, `probe ${args.join(" ")}: how it ended`);
  console.log(`  ok ${label} (${host.signal ?? `exit ${host.status}`})`);
}

/** What Linux prints for `threads timers`. */
const TIMERS = `create 0
set 0
armed 1
signal: fired 1, SI_TIMER 1, value 42
disarmed 1
interval: fired three times while computing 1, overrun 1
delete 0
create for a thread 0
thread: value 7
delete 0
setitimer 0
none before 1
alarm: 1
alarm left 0
no such clock -1 Invalid argument
`;

/** `threads ids` started by root: it does what a user may not, acts as a user, and then becomes one. */
const IDS_OF_ROOT = `users 0 0 0
mkdir in /usr: ok
setgroups: ok
seteuid 1000: ok
users 0 1000 0
mkdir in /usr: Permission denied
the real user may write /usr: ok
seteuid 0: ok
setgid 1000: ok
setuid 1000: ok
users 1000 1000 1000
groups 1000 1000 1000 and 1000 27
setuid 0: Operation not permitted
mkdir in /usr: Permission denied
`;

/** And started by the user every other process is. */
const IDS_OF_USER = `users 1000 1000 1000
mkdir in /usr: Permission denied
setgroups: Operation not permitted
seteuid 1000: ok
users 1000 1000 1000
mkdir in /usr: Permission denied
the real user may write /usr: Permission denied
seteuid 0: Operation not permitted
setgid 1000: ok
setuid 1000: ok
users 1000 1000 1000
groups 1000 1000 1000 and 1000
setuid 0: Operation not permitted
mkdir in /usr: Permission denied
`;

/** `threads mutexes`: four threads under a priority-inheritance mutex, then a robust mutex, plain and inheriting, whose owner ends. */
const MUTEXES = `a thread whose maker ended: ran
priority inheritance: ok
added 8000
robust: ok
${"the owner ended: EOWNERDEAD\nmade consistent: ok\nunlocked: ok\nlocked again: ok\n".repeat(2)}`;

/** `threads shared`: a writable shared mapping of a file, and what of it reaches the file when. */
const SHARED = `a file open for reading: Permission denied
msync: ok
after msync: msync...
munmap: ok
after munmap: msync... pwrite.. munmap..
size 8292
after the child exits: child...
`;

/** `threads files`: `flock`, `fallocate`, and the calls that copy between descriptors. */
const FILES = `exclusive: ok
the duplicate, again: ok
another open: Resource temporarily unavailable
to shared: ok
another open, shared: ok
back to exclusive: Resource temporarily unavailable
exclusive once it is alone: ok
a range for the description: ok
its duplicate, again: ok
another open of this process: Resource temporarily unavailable
and the process's own lock: Resource temporarily unavailable
what is in the way has no process: -1
once it is unlocked: ok
the parent lets go
the child got it: ok
bad operation: Invalid argument
fallocate: ok
size 5000
keep size: ok
punch: ok
size 5000, abcd....ijklmnop
no length: Invalid argument
a pipe: ESPIPE
read-only: Bad file descriptor
sendfile 5 "23456", offset 7, the descriptor at 0
sendfile 3 "789", the descriptor at 10
sendfile at the end: 0
copy_file_range 4 "01234567890123", offsets 4 14
copy_file_range 14 "01234567890123", the descriptors at 14 14
splice to a pipe 6, offset 9
splice from a pipe 6 "03456787890123", offset 7
splice from an empty pipe, not waiting: EAGAIN
splice to a narrow pipe 4096, offset 4096
splice to a full pipe, not waiting: EAGAIN
with room for 20 more: EAGAIN
splice of what is left 4076, and then 0
tee 10, the source still has 10 "duplicated"
and the copy 10 "duplicated"
tee of an empty pipe, not waiting: EAGAIN
tee of a file: Invalid argument
vmsplice 11 "from memory"
vmsplice from a pipe 9 "to memory"
vmsplice of a file: EBADF
sync_file_range: ok
of a pipe: ESPIPE
with a flag it has not: Invalid argument
`;

/** `threads timerfd`: a timerfd read, polled and counted, and a `memfd_create` file. */
const TIMERFD = `before it is set: -1 Resource temporarily unavailable
set: ok
epoll: 1 event, data 42
read: 8, at least one: yes
read later: 8, at least five: yes
interval 10000000 ns, time left: yes
disarmed: -1 Resource temporarily unavailable
a past wall time: 8, 1
a clock it cannot count: Invalid argument
memfd: ok
through the descriptor: mapped..
size 8192, links 0
seals of a plain one: 1, adding one: Operation not permitted
seals at first: 0, sealing its size: ok
shrinking: Operation not permitted
growing: Operation not permitted
writing inside: ok
sealing writes: ok
writing: Operation not permitted
mapping it shared to write: Operation not permitted
mapping it to read: ok, it holds over
seals now: 15, one more: Operation not permitted
`;

/** `threads signalfd`: blocked signals read from a signalfd, and a child watched through a pidfd. */
const SIGNALFD = `nothing pending: -1 Resource temporarily unavailable
poll: 1
read 128: signal 10 from itself
read 128: signal 15 from the child
pidfd while it runs: poll 0
signal 0: ok
after it ends: poll 1
waitid: ok, exit 3
signal after the wait: No such process
`;

/** `threads fifo`: a named pipe whose opens wait for each other, and `mknod`. */
const FIFO = `mkfifo: ok
again: File exists
a FIFO: yes
a writer with no reader: No such device or address
read 16: through the pipe
after the writer closed: 0
both ends: 1 x
an open FIFO: yes
mknod of a file: ok
a regular file: yes
`;

/** `threads sched`: nice values, policies and CPU affinity. */
const SCHED = `nice 0
raise it: ok
nice 5
lower it: Permission denied
policy 0
real time: Operation not permitted
batch: ok
policy 3
priority 0, of 1 to 99 for SCHED_RR
pin to CPU 0: ok
1 CPU, running on 0
no CPU: Invalid argument
`;

/** `threads xattr`: extended attributes in `user.*`. */
const XATTR = `none yet: ENODATA, 0 listed
set: ok
create again: EEXIST
replace a missing one: ENODATA
replace: ok
its size: 7
read 7: second!
too little room: ERANGE
an empty one: ok
its size: 0
21 bytes of names; user.note: yes, user.empty: yes, user.other: no
the size of the list: 21; too little room: ERANGE
trusted, as a user: EPERM
no name space: EOPNOTSUPP
a name space alone: EINVAL
a missing file: ENOENT
through a link: 7; on the link: EPERM
remove: ok, again: ENODATA
left: 11 bytes of names
`;

/** `threads sigqueue`: signals that carry a value. */
const SIGQUEUE = `handled 3 in order: 11 22 33
each queued: yes, from this process: yes
a standard signal queued twice: SIGUSR1 with 5, then nothing
to this thread: taken, value 99
from the child: value 77, its pid: yes, queued: yes
posing as kill to the child: EPERM
and to itself: sent
`;

/** `threads calls`: calls the runner makes of ones the kernel has. */
const CALLS = `pwritev2 at 2: 10
pwritev2 at the position: 4, now at 4
preadv2 at 1: 10 "bcd" "cdefghi", still at 4
preadv2 at the position: 3 "abc", now at 3
a flag there is not: EOPNOTSUPP
sendmmsg: 3, of 3 5 15 bytes
recvmmsg: 3: 3 "one" 5 "three" 15 "fifteen letters"
nothing left: EAGAIN
mincore: ok, in memory: 1 1
of an address inside a page: EINVAL
of a range with a hole: ENOMEM
mlock2: ok, with a flag there is not: EINVAL
mlockall of nothing: EINVAL; munlockall: ok
a full message queue: EAGAIN
a sleep cut short: EINTR, with time left: yes
a page without access in a fork's child: 7
execveat of no path: ENOENT
with a flag there is not: EINVAL
the new program: by descriptor
`;

/** `threads caps`: a user has none of root's capabilities and gets none. */
const CAPS = `asking for the version: ok, 0x20080522
capget: ok, effective 0 0, permitted 0 0, inheritable 0 0
a version there is not: EINVAL, told 0x20080522
giving up nothing: ok
taking CAP_CHOWN: EPERM
the sets of another process: EPERM
CAP_CHOWN is in the bounding set: 1
dropping it from there: EPERM
a capability there is not: EINVAL
keepcaps: 0, set: ok, now 1
no new privileges: 0, set: ok, now 1
and not unset: EINVAL
the signal at the parent's end: 0, set: ok, now 1, a signal there is not: EINVAL
the child of a process that ended: told
a subreaper: 0, set: ok, now 1
the child of its child that ended is its own: waited for, exit 7
`;

/** `threads traps`: a fault goes to the program's handler, and ends a program that has none. */
/** The scheduling calls that take a structure, which a Linux host answers the same. */
const SCHED_ATTR = `sched_getattr: ok, size 48, policy 0, nice 0, priority 0
into too little room: Invalid argument
sched_setattr with a nice value of 5: ok, getpriority says 5, sched_getattr 5
a real-time policy for a user: Operation not permitted
`;

/** `threads waits`: how long a call on a socket waits, who sleeps on a futex, and an open that a lease holds up. */
const WAITS = `SO_RCVTIMEO: ok, recv: -1 Resource temporarily unavailable, not before its time: yes
read: -1 Resource temporarily unavailable, not before its time: yes
SO_SNDTIMEO, send to one that does not read: -1 Resource temporarily unavailable
four threads that sleep on a futex: SSSS
woken for a bit nobody has: 0, for one that one has: 1, one woken and one moved: 2
woken where it was moved to: 1, where the last was: 1, then nobody: 0
the owner ended: 0, mine 1, its owner died 1, a plain wake E0
the owner ended without the word: 0, mine 1, its owner died 1, a plain wake E22
a read lease of a file open for writing: Resource temporarily unavailable
of one that is not: ok, it is F_RDLCK: yes
an open for writing that does not wait: -1 Resource temporarily unavailable, its holder was told: yes
one that waits is not done: yes, the lease given up: ok, then it is: yes
`;

/** And what only a riscv64 program asks. */
const MACHINE = `${SCHED_ATTR}riscv_hwprobe: ok, the base is IMA: 1, F and D: 1, C: 1, unaligned accesses are fast: yes
a key there is not: -1 with 0
flags there are not: Invalid argument
code written: ok, ran to 2100000; written again and flushed: ok, ran to 2700000
a flag there is not: Invalid argument
`;

const TRAPS = `a read of address 16: the handler was told 16, nothing mapped there: yes
a write, and the handler ran again: 2 times
in another thread: told 40
a poll of a page taken away: stopped 1, at byte 12 of it, by its protection: yes
given back: stopped 0, and it holds 7
a child with no handler: ended by SIGSEGV
a child that ignores the signal: ended by SIGSEGV
a child that blocks it: ended by SIGSEGV
and the program goes on
`;

/** `threads mapped`: files that change while they are mapped, and shared mappings that grow and move. */
const MAPPED = `another process after the cut: b00, and past it SIGBUS
the last byte there is b, the next 0 and 0
past the cut: shared SIGBUS, private SIGBUS, private and written SIGBUS
a call given what is past it: EFAULT
made longer: 0 0 0 0
written through it: 2 z 0
emptied by another: SIGBUS
its descriptor closed: 5 kept
around a hole: 2 13
written to the file: ok new
longer: moves, its end in the file: more
moved: 1 moves more, still the file's: m, where it was: SIGSEGV
mapped over shared memory: 1 more
turned around: 3210
remap_file_pages with a protection: EINVAL, of memory that is no file's: EINVAL
shared memory with no file: nobody's, past its end SIGBUS
sealed while it is mapped: EBUSY, only to be read by now: EBUSY, no more: 0, mapped again: EPERM
attached where it was: 1 segment, at no page's start: EINVAL, where it is: EINVAL, over it: 1 segment
`;

/** `threads seal`: mappings that stay as they are, in a child too. */
const SEALED = `mseal with flags: EINVAL, of no page's start: EINVAL, of nothing: ok, over a hole: ENOMEM, of two pages: ok, again: ok
munmap: EPERM, of more: EPERM, mprotect: EPERM, mremap longer: EPERM, shorter: EPERM, elsewhere: EPERM, over it: EPERM, mmap over it: EPERM
it holds: kept, and may be written: new, and given back: ok, then it holds 0
what is only read, given back: EPERM, freed: EPERM, and not sealed: ok, it holds: constant
in a child: EPERM, the page beside it: ok
of the heap: ok, which gets no shorter: yes
`;

/** `threads barrier`: a fence for the other threads, which one of them does without. */
const BARRIERS = `the commands there are: global, private and its registration, with flags: EINVAL, one there is not: EINVAL
private before it is registered for: EPERM, registered: ok, private: ok, global: ok
for code, not registered for: EPERM, registered: ok, done: ok
in a child: ok
rounds in which neither thread saw the other: 0
`;

/** `threads holes`: files with holes, and offsets past what 31 and 32 bits count. */
const HOLES = `nothing: 0 bytes, 0 blocks, then ENXIO
no data: ENXIO, no hole: ENXIO
past 4 GiB: 4
two ends: 5368717416 bytes, 16 blocks, 0-4096 5368717312-5368717416 then ENXIO
from the hole, data: 5368717312, hole: 3221225472, in the data, data: 5368717319, hole: 5368717416, at the end: ENXIO, before the start: ENXIO
read across: 6 ..tail----------
position: 5368717402, on by 10: 5368717412, read: 4 tail, write: 4, then at 5368717420, 3 GiB back from the end: 2147491948
pwritev: 4, over 2 GiB: 4 abcd
and the middle: 5368717420 bytes, 32 blocks, 0-4096 2147479552-2147487744 5368717312-5368717420 then ENXIO
mapped: tailmore, privately: tailmore
before its end, read: 6 ilmore
stored, read: 6 mapped
copy_file_range: 8, from 5368717420, to 6442450952
sendfile: 4, from 5368717416, at 7516192772
splice: 4 and 4, to 9663676418
they hold: tailmoretailmore
the copy: 9663676418 bytes, 32 blocks, 6442450944-6442455040 7516192768-7516196864 9663672320-9663676418 then ENXIO
six pages: 24576 bytes, 48 blocks, 0-24576 then ENXIO
a hole of a page and its edges: 0
with a hole: 24576 bytes, 40 blocks, 0-4096 8192-24576 then ENXIO
the edges: x..x
a hole past the end: 0
without its last: 24576 bytes, 32 blocks, 0-4096 8192-20480 then ENXIO
room past the end: 0
with room: 24576 bytes, 64 blocks, 0-4096 8192-20480 then ENXIO
the size it has: 0
without what is past it: 24576 bytes, 48 blocks, 0-4096 8192-20480 then ENXIO
room and size: 0
a page longer: 28672 bytes, 56 blocks, 0-4096 8192-20480 then ENXIO
shorter: 0, and longer: 0
a hole at the end: 4294967297 bytes, 8 blocks, 0-4096 then ENXIO
nothing that is moved: EOPNOTSUPP, EOPNOTSUPP, a hole that changes the size: EOPNOTSUPP
sealed, room: EPERM, a hole: 0, sealed again: EPERM
room past the last offset: EFBIG, before the first: EINVAL, a size below none: EINVAL
up to the limit: 4, signals 0, at it: EFBIG, signals 1, a size past it: EFBIG, signals 2, room past it: EFBIG, signals 3, the size it is: 0
at the limit: 4294967306 bytes, 8 blocks, 4294967296-4294967306 then ENXIO
`;

/** What `threads userfollow` prints for a user, and the two lines that root has others for. */
const FOLLOWED = `watched: ok
fault 0 at 0; put there: 1, again: File exists, where none is watched: ENOENT
fault 0 at 1; zeros: 4096, protected: ok
fault 3 at 0; no longer: ok
the parent reads c, 0 and ccwc
watched: ok
fault 1 at 0; remove 0 to 2; fault 0 at 0; remap 0, 2 long; unmap 0 to 2; fault ; unmap 4 to 6; unmap 
dropped, it holds f; moved, f and f
of parts: remove 1 to 3; remove 5 to 6; unmap 0 to 8
to follow children: EPERM
watched: ok
shared: fault 0 at 0, it holds f, and where the child wrote c
watched: ok
to go on with: fault 4 at 1, a page nobody wrote: EFAULT, this one: 1, again: File exists, it holds m
read only: ok, fault 4 at 1, it holds Z
by another mapping: fault 4 at 1, it holds ST
watched: ok
written: ok 0-8 3, up to 8
since: ok, up to 8
after writes: ok 1-3 3 5-6 3, up to 8
the others: ok 0-1 1 3-5 1 6-8 1, up to 8
with room for one: ok 1-3 3, up to 5
the first page: ok 5-6 3, up to 8
no more: ok, up to 8
a flag there is not: EINVAL
nobody asks for writes: EPERM
to wait in calls: EPERM
`;
const FOLLOWED_BY_ROOT = FOLLOWED.replace(
  "to follow children: EPERM",
  "watched: ok\nfork, of the child: fault 0 at 1, put there: 1, it read pq0"
).replace("to wait in calls: EPERM", "watched: ok\na call over two pages: 8, they hold c12345678c");

/** `threads userfault`: pages a thread puts in place when another misses them. */
const USERFAULTS = `a request before UFFDIO_API: EINVAL, another version: EINVAL, this one: ok, again: EINVAL, of another file: ENOTTY
to watch with no mode: EINVAL, what is not mapped: EINVAL, memory: ok, to put a page where none is watched: ENOENT
nothing is missing yet: EAGAIN
page 2, written, put there: 4096; page 3, read, put there: 4096; page 4, read, put there: 4096
they hold c!c, 0 and e
a page where one is: File exists
before it is missed: 4096, it holds z
a call that misses one: EFAULT, and one that does not: ok
given back: page 2, read, put there: 4096, it holds c
in a child: c, and where its parent misses a page 0
one is missed: 1, a signal came first: 1, it holds h
to protect what is watched for no writes: ENOENT, and for them: ok, read: p
page 0, written where it is protected, put there: 0, it holds pwz
closed: a page nobody put there holds 0
with no one to wait for: SIGBUS, put there: 4096, ok, poisoned: ok, SIGBUS
no longer watched: ok, ok, it holds 0
`;

/** `threads protect`: what a program may do with each of its pages, and how it learns what it may not. */
const PROTECT = `a store to a page that is only read: SEGV_ACCERR at byte 12, and once it is allowed the page holds 7
of 1, 2 and 8 bytes, a float and a double: 5 faults, 1 2 3 4 5
an atomic addition: 1 fault, it was 7 and is 17
an atomic exchange: 1 fault, done: 1, now 30
a load of a page with no access: SEGV_ACCERR at byte 12, and it still holds 17
of a double: 1 fault, 5
a page that may be written may be read: 0 faults, 17
a store over the end of a page into one that is only read: 1 fault, in the second: yes, whole: yes
in a loop: 1 fault, and the sum is right
a call into a page that is not for running: SEGV_ACCERR at byte 0, and then it returned
taken from a function that ran often: 2 faults
a child that stores to a constant: SIGSEGV
to a page its parent made only readable: SIGSEGV
whose stack runs out: SIGSEGV
a thread whose stack runs out: a fault below its stack: yes
read into a page that is only read: EFAULT
into one with no access: EFAULT, a write from it: EFAULT, a name there: EFAULT
process_vm_writev to a page that is only read: EFAULT
/proc/self/mem does: 4, done
mprotect of no page's start: EINVAL, of no such access: EINVAL, of what is not all mapped: ENOMEM
in /proc/self/maps: r--p rw-p r-xp none, a constant may be written: no, code r-xp, the stack rw-p
moved by mremap and longer: still only read: yes
and so is what was added: EFAULT
after the end of a file, on its last page: 0, on the next: SIGBUS
the file made longer: 9, and no further: SIGBUS
a shared mapping of a file open for reading, made writable: EACCES
a private one: ok
a mapping that grows down: 0 faults
`;

/** `threads highmem` in the address space a program has, and in 1 GiB of it. */
const HIGHMEM = `2.5 GiB reserved: ok
a page made usable: ok
a page made usable: ok
a page made usable: ok
the highest is past 2 GiB of this mapping: yes
512 MiB more, usable: ok
a futex up there, nobody waiting: 0
the child saw it all: yes
the parent keeps its own: page 2
unmapped: ok
3 GiB in one piece: ok
`;

/** `threads farmem`: 2 GiB mapped for use while two threads run, a fork of that, and `RLIMIT_AS`. */
const FARMEM = `pieces of 256 MiB mapped: 8
pages right in both threads: 32, failed calls: 0
a child has them too: yes
a limit of 2300 MiB: ok
another 512 MiB: ENOMEM
with two pieces gone: ok
another 512 MiB: ENOMEM
with the limit gone: ok
`;

/** `threads reserve`: the calls on address space the memory has not grown to. */
const RESERVE = `2 GiB reserved: ok
advice about its end: ok
asked whether its end is in memory: ok
its end protected again: ok
its second half given back: ok
and gone: ENOMEM
the last page of the first made usable: ok
it is zero, and keeps what is written: yes
the rest given back: ok
`;

/** `threads mqueue`: POSIX message queues through the C library. */
const MQUEUE = `a queue: ok
made twice: EEXIST
holds 4 of 32 bytes, 0 now, not waiting: yes
after three: 3
poll: in out
  30 urgent
  1 low
  1 low too
empty: EAGAIN
a small buffer: EMSGSIZE
a large message: EMSGSIZE
full: EAGAIN
notify: ok
notify twice: EBUSY
told by the queue: yes, with 42
waited for: from the child (2)
waiting until a time past: ETIMEDOUT
unlink: ok
opened by the name again: ENOENT
the descriptor still sends: ok
closed: ok
`;

/** `threads ptrace`: a child whose calls, memory and signals its parent looks into and changes. */
const PTRACE = `stops itself: 1
options: 0
opens at -100: /no/such (0)
read 14: /no/such/file
nothing there: 1, -1 1
changed: 0
written: 5
returns: 1, -2
closes: -1
signal: 1, 0 1 1
another: 1
forks: 1
the child stops: 1
the child ends: 1, 7
told of it: 1
ends: 1, 117
seized: 0, runs: -1 1
again: -1 1
interrupted: 0, 1
detached: 0
ends by: 1
`;

/** `threads breakpoint`: a child stops where its parent planted breakpoints in its code. */
const BREAKPOINT = `stops itself: 1
code: 1
planted: 0
only there: 1
hit: 1, says so: 1
called with: 1
floating-point registers: 0 0
taken away: 0
memory read: 8 1
memory written: 1
nothing there: -1 1
hit: 1, says so: 1
called with: 1
restored: 8, now at 1
ends: 1, 29
its memory is gone: 0
with no tracer it ends: 1
or a handler runs: 5
its own: 8 7
its own code: 4 1
`;

/** `threads newcalls`: clone3, openat2, futex_waitv. */
const NEWCALLS = `clone3 made a child: yes
its tid was stored: yes
its descriptor reports the end: 1
it exited with: 7
clone3 with a short structure: EINVAL
clone3 with a signal among the flags: EINVAL
clone3 with a stack of no size: EINVAL
openat2 creates: ok
with the mode: 600
openat2 with a mode and nothing to create: EINVAL
openat2 with a short structure: EINVAL
openat2 with an unknown restriction: EINVAL
openat2 with an unknown flag: EINVAL
openat2 of nothing: ENOENT
futex_waitv with no wake: ETIMEDOUT
futex_waitv with another value: EAGAIN
futex_waitv of none: EINVAL
futex_waitv of a futex of no size: EINVAL
futex_waitv woken at: 1
`;

/** `threads memlimit`: the limits on the heap and on the address space. */
const MEMLIMIT = `no limit at first: yes
a limit of 4 MiB on data: ok
the heap grows 64 KiB: ok
the heap grows 16 MiB: ENOMEM
with the limit gone: ok
a limit of 256 MiB on the address space: ok
16 MiB: ok
512 MiB: ENOMEM
512 MiB reserved and not used: ENOMEM
malloc of 512 MiB: ENOMEM
growing 16 MiB to 500: ENOMEM
growing it to 32: ok
512 MiB with the limit gone: ok
`;

/** `threads uselimit`: the limits on the size of a file and on CPU time. */
const USELIMIT = `a limit of 4096 bytes on files: ok
3000 bytes: 3000
3000 more: 1096, signals 0
at the limit: -1 File too large, signals 1
ftruncate past it: File too large, signals 2
ftruncate inside it: ok
past the hard limit: killed
a limit of a second of CPU: ok
told once, after a second and before three: yes
the limit is now at 2 seconds
`;

/** `threads interfaces`: what `getifaddrs` and the `SIOCGIF` requests say of the loopback. */
const INTERFACES = `getifaddrs: ok
lo, the link, up yes
lo, IPv4 127.0.0.1 mask 255.0.0.0, loopback yes
another interface with an IPv4 address: yes
the index of lo: 1, the name of 1: lo
the index of nothing: 0 No such device
SIOCGIFADDR: ok, 127.0.0.1
SIOCGIFFLAGS: ok, loopback yes
SIOCGIFMTU: ok, 65536
of nothing: No such device
SIOCGIFCONF: ok, lo among several
with no room it says how much: yes
of a file that is no socket: ENOTTY
`;

/** `threads seccomp`: strict mode, and filters that answer for calls. */
const SECCOMP = `no mode: 0
in strict mode write works
a call strict mode forbids: killed
SECCOMP_RET_ALLOW is there: ok
an action nobody knows: EOPNOTSUPP
a program with no return: Invalid argument
a flag nobody knows: Invalid argument
a filter: ok
the mode: 2
getppid: -1 Operation not permitted
getpid still works: yes
close(1234): -1 No such file or directory
close(1235): -1 Bad file descriptor
a trap: SIGSYS for getuid yes, code 1, errno 5, with the address yes
in a thread made after: Operation not permitted
a child inherits it, and the call that kills: SIGSYS
a second filter, through prctl: ok
umask: -1 Permission denied
getppid: -1 Operation not permitted
strict mode after a filter: Invalid argument
`;

/** `threads landlock`: rulesets, and what a process that restricted itself may still do. */
const LANDLOCK = `the version is 3 or later: yes
a ruleset of nothing: ENOMSG
of an access nobody knows: EINVAL
of a struct too short: EINVAL
the version with a struct: EINVAL
a ruleset: ok, closed on exec yes
a rule allowing nothing: ENOMSG
allowing what is not handled: EINVAL
on no descriptor: EBADF
a directory's access on a file: EINVAL
of a type nobody knows: EINVAL
in what is no ruleset: EBADFD
open: ok
same: ok
drop: ok
no_new_privs: ok
a flag nobody knows: EINVAL
with what is no ruleset: EBADFD
restricted: ok
read open/a: ok
write open/a: EACCES
read closed/b: EACCES
through the descriptor from before: 1
list open: ok
list closed: EACCES
a path to closed: ok
stat closed/b: ok
open/a by a link in closed: ok
closed/b by a link in open: EACCES
make open/new: ok
make closed/new: EACCES
remove open/new: ok
remove closed/b: EACCES
a directory in open, which is not handled: ok
write drop/w: ok, 2
truncate it: EACCES
open it truncating: EACCES
make drop/new truncating: ok
truncate it: EACCES
remove drop/new: ok
remove a directory as a file: EACCES
look into the parent: EPERM
rename in open: ok
to same, which allows no more: ok
to drop, where it could be written: EXDEV
from drop, to where it could be read: EXDEV
to closed: EACCES
a link from same in open: ok
a link from same in drop: EXDEV
a child reads same/c: ok
a child reads closed/b: EACCES
a second layer with no rule: ok
read same/c: EACCES
the parent is not restricted, and cleans up: ok
`;

/** `threads auxv`: the auxiliary vector in `/proc/self/auxv` is the one the program got. */
const AUXV = `read whole pairs: yes
AT_PAGESZ: as getauxval says
AT_PHDR: as getauxval says
AT_PHNUM: as getauxval says
AT_ENTRY: as getauxval says
AT_UID: as getauxval says
AT_RANDOM: as getauxval says
AT_CLKTCK: as getauxval says
AT_SECURE: as getauxval says
the last pair is AT_NULL: yes
a fork's child reads the same: yes
`;

/** `threads bpf`: maps, what the verifier refuses, and filters of sockets. */
const BPF = `a hash table: ok, closed on exec yes
of no type there is: EINVAL
an array with a long key: EINVAL
of nothing: EINVAL
one that is not there: ENOENT
changed only if it is there: ENOENT
made: ok, and again: File exists
one too many: E2BIG
looked at: ok 7
its keys: 2 and then ENOENT
taken away: ok, and again: ENOENT
frozen: ok, then a change: EPERM
no map: EINVAL EBADF
an array begins with ok 0, past its end: ENOENT E2BIG, without one: EINVAL
prefixes: ok, without BPF_F_NO_PREALLOC EINVAL
the longest is 2, of another 1, of none ENOENT, too long EINVAL, no room ENOSPC
a map of maps: ok, of none EINVAL
nothing in it: ENOENT, one of another length: EINVAL, one like it: ok, there is its id: yes, past its end: E2BIG
one that may not be there: EACCES, and it is said why
one that is looked for: ok, and it is said why
one that forgets: ok, 1000 taken, the first ENOENT
no result: EACCES, and it is said why
no end: EINVAL, and it is said why
a loop: EINVAL, and it is said why
what nothing leads to: EINVAL, and it is said why
below the stack: EACCES, and it is said why
past the context: EACCES, and it is said why
a helper there is not: EINVAL, and it is said why
a division by nothing: EINVAL, and it is said why
an element not looked for: EACCES, and it is said why
past an element: EACCES, and it is said why
before an element: EACCES, and it is said why
anywhere in an element: EACCES, and it is said why
no map: EINVAL, and it is said why
a filter: ok
taken from a socket that has none: ENOENT
put on it: ok, what is no program: EINVAL
nothing is kept: sent 4, received EAGAIN
two bytes are: sent 4, received 2
more than there are: sent 4, received 4
it saw 3
locked: ok, taken away: EPERM, unlocked: EPERM
on a socket for datagrams: ok, sent 8, received 6
a test run: ok, returned 31, 64 bytes
about it: ok, type 1, an id yes, fixture, maps 0
about a map: ok, type 2, 4 8 2
a command there is not: EINVAL
`;

/** `threads perfevents`: groups, inherited events, and what comes in the memory an event is mapped to. */
const PERF_EVENTS = `a group: ok ok
led by a member: EINVAL
led by what is no event: EBADF
a member waits for its leader: 0
read at once: 48 bytes, 2 events, both counted yes, by their ids yes
reset together: 0 0, the time stays: yes
a thread is counted when it inherits: yes
refresh of one that is inherited: EINVAL
a buffer for one that is inherited: EINVAL
stopped by its opener: ok
it counts no more: yes
more samples than there may be: EINVAL
something in a reserved field: EINVAL
a buffer of three pages: EINVAL
a buffer of eight: after a page, all of it
nothing to read: 0
samples came: 1, to read
some samples: yes, all of this thread: yes, one after the other: yes, a period each: yes
most are where the program was: yes
named 1, forked 1, others 0
unmapped: ok
for two samples: ok
told of 1 and then of the end 1, where it stopped: yes
another period: ok, and none: EINVAL
records to where its own go: EINVAL
chains of calls: yes, each from where the program was: yes
longer than any: EOVERFLOW
`;

/** `threads perf`: the software counters `perf_event_open` gives a thread. */
const PERF = `a task clock: ok, closed on exec yes
read before it is enabled: 8 bytes, 0
enable: ok
disable: ok
it counted while enabled: yes, and not after: yes
reset: ok
after a reset: 0
a read with no room: ENOSPC
a write: EINVAL
refresh of a counter that takes no samples: EINVAL
a cpu clock with its times and id: 32 bytes, counting yes, enabled yes, running all of it, the id ioctl gives yes
not closed on exec unless asked: yes
migrations: ok
a software event nobody knows: ENOENT
a flag nobody knows: EINVAL
of a thread that is not there: ESRCH
of every thread and no processor: EINVAL
a read format nobody knows: EINVAL
`;

/** `threads lent`: a child of vfork, splice where there is no room, and what a connection tells. */
const LENT = `the child left 2, 3, m and 7
an exec that failed: ENOENT
through a pipe and a socket: 1000000, 0 wrong, with waits
to a page read in part: EAGAIN, and 4 are left
a segment of 87: EINVAL, of 1000: 0
dropped 4, then 6 "456789"
TCP_INFO 0, state 1, who listens 10
`;

/** `threads filters`: what sockets get through a filter in the classic language. */
const FILTERS = `nothing is kept: ok, sent 8, received EAGAIN
three bytes are: ok, sent 8, received 3
more than there are: ok, sent 8, received 8
a byte: ok, sent 8, received 4
the order of the network: ok, sent 8, received 5
past the end: ok, sent 8, received EAGAIN
the length less two: ok, sent 8, received 6
the length of a header: ok, sent 8, received 4
a slot: ok, sent 8, received 7
a division by an X of nothing: ok, sent 8, received EAGAIN
to whom it is: ok, sent 8, received 4
the processor: ok, sent 8, received 4
no return: EINVAL
a jump out: EINVAL
a branch out: EINVAL
a division by nothing: EINVAL
a long shift: EINVAL
a slot nothing wrote: EINVAL
a slot there is not: EINVAL
an instruction there is not: EINVAL
what is not known: EINVAL
no instructions: EINVAL, none there: EFAULT, a short struct: EINVAL
taken away: ok, and again: ENOENT
one on a socket that is locked: EPERM
of records: ok, sent 8, received 3
to this port: ok, sent 8, received 4
to another: ok, sent 8, received EAGAIN
its length is in it: ok, sent 8, received 7
what it is of: ok, sent 8, received 2
`;

/** `threads exclusive`: which instances that watch a file are woken, and no descriptor at all. */
const EXCLUSIVE = `after event 1: 1 woken
after event 2: 2 woken
after event 3: 3 woken
after event 4: 4 woken
no descriptor may be open: open EMFILE, dup EMFILE, F_DUPFD EINVAL, pipe EMFILE
`;

/** `threads unsupported`: what `/proc/unsupported` says the program asked for in vain. */
const UNSUPPORTED = `syscall 1023 - 2 0x9 0xa 0xb
ioctl 0xdead - 1 0x1 0xdead 0x5
fcntl 777 - 1 0x1 0x309 0x4
prctl 9999 - 1 0x270f 0x1 0x2
`;

/** `threads comm`: the name of a thread and of a process. */
const COMM = `called by a link: called-by-a-lon, and its file says called-by-a-lon
PR_SET_NAME: 0, then renamed; comm says renamed and stat renamed
a long name is cut: a-name-of-more-
a thread begins as a-name-of-more- and names itself a-thread; the first is still a-name-of-more-, comm a-name-of-more-
a fork's child: a-name-of-more-
`;

/** `threads handles`: what `name_to_handle_at` gives, up to who may open by a handle. */
const HANDLES = `no room: -1 EOVERFLOW, and it is told how much: yes
more room than a handle has: -1 EINVAL
an unknown flag: -1 EINVAL
a file: 0, of as many bytes as it was told: yes
its other name has the same: yes; another file: no; a link to it: no, followed: yes; its descriptor: 0 yes
the mount id is that of statx: yes, and of a file beside it: yes
renamed, it has the same: yes
a file of /proc: -1 EOPNOTSUPP
`;
const HANDLES_OF_A_USER = `${HANDLES}a user opens by handle: -1 EPERM
`;
const HANDLES_OF_ROOT = `${HANDLES}root opens by handle: ok, and reads: the first
a handle of another kind: -1 ESTALE
one name gone, the other holds it: ok
every name gone: -1 ESTALE
`;

/** `threads uts`: the namespaces a process shows, and what is refused whoever asks. */
const NAMESPACES = `the link of a namespace: uts:[...]
the one children are made in: pid:[...]
the file is the namespace: yes
into it as another kind: -1 EINVAL
into a file that is none: -1 EINVAL
into no file: -1 EBADF
`;
const NAMESPACES_OF_A_USER = `${NAMESPACES}a new one, for a user: -1 EPERM
into one, for a user: -1 EPERM
`;
const NAMESPACES_OF_ROOT = `${NAMESPACES}the child, in a new one: 0, named as before
and renamed: inner
its link is another: yes
the parent, meanwhile: as before
into the child's: 0, named inner
the child, renamed by the parent: both
the child gone, the parent in it yet: both
back into the first: 0, as before
`;

/** `threads news`: which files of the kernel say that they changed, and when they stop, as root. */
const NEWS = `the name: readable
another name: readable, and something new
again: readable
it is: another
the mounts: readable
watched: ok
nothing yet: 0
one is mounted: 1, a
told once: 0
one is made read-only: readable, and something new
one is taken away: readable, and something new
a group, not read yet: readable, and something new
it says: populated 0,frozen 0
read: readable
a process is in it: readable, and something new
it says: populated 1,frozen 0
it ended with 0: readable, and something new
it says: populated 0,frozen 0
removed: ok
`;

/** `threads fanotify-root`: what groups that are given descriptors are told and asked, as root. */
const FANOTIFY_OF_ROOT = `FAN_CLASS_NOTIF: 0 made
both classes: -1 EINVAL
FAN_CLASS_CONTENT that reports handles: -1 EINVAL
names, without handles: -1 EINVAL
a question, of one that is only told: -1 EINVAL
a question about /proc: -1 EINVAL
a mark: 0
read: ACCESS|CLOSE_NOWRITE|OPEN file by me;
written: MODIFY|OPEN file by me;
cut, which is done to no open file: nothing
one descriptor of two closed: nothing
the other: CLOSE_WRITE file by me;
the directory, without FAN_ONDIR: nothing
FAN_ONDIR: 0 added
and with it: CLOSE_NOWRITE|OPEN nuriteo-given by me;
O_PATH opens nothing: nothing
flushed: nothing
a mark on a mount: 0
ignored: nothing
until it is written: CLOSE_WRITE file by me;
run: OPEN|OPEN_EXEC program by another;
opened: OPEN program by me;
no: OPEN_PERM file by another;
no: EPERM
yes: OPEN_PERM file by another;
yes: done
a read, no: ACCESS_PERM file by another;
a read, no: EPERM
a read, yes: ACCESS_PERM file by another;
a read, yes: done
a file made with no permissions: OPEN_PERM made by another;
a file made with no permissions: done
a program, no: OPEN_EXEC_PERM program by another;
a program, no: EPERM
a program, yes: OPEN_EXEC_PERM program by another;
a program, yes: done
an answer nobody asked for: -1 ENOENT
neither yes nor no: -1 EINVAL
half an answer: -1 EINVAL
killed while it waits: 9
its question: nothing
the group closes: 0
`;

/** `threads fanotify`: what a user's fanotify group is told of a directory it marks. */
const FANOTIFY = `a group that reports descriptors, for a user: -1 EPERM
names without the directory's handle: -1 EINVAL
no way to open a file: -1 EINVAL
a mark on a filesystem, for a user: -1 EPERM
a mark that asks for nothing: -1 EINVAL
removing a mark there is not: -1 ENOENT
a descriptor that is no group: -1 EINVAL
FAN_MARK_ONLYDIR on a file: -1 ENOTDIR
a mark on a directory: 0
nothing done: nothing
a file made, written and closed: CREATE by me, DFID_NAME the directory "one"; MODIFY|CLOSE_WRITE by me, DFID_NAME the directory "one", FID the file;
a directory made: CREATE|ONDIR by me, DFID_NAME the directory "sub";
the file renamed: MOVED_FROM by me, DFID_NAME the directory "one"; MOVED_TO by me, DFID_NAME the directory "two";
its mode changed: ATTRIB by me, DFID_NAME the directory "two", FID the file;
read, which was not asked for: nothing
the file removed: DELETE by me, DFID_NAME the directory "two";
the directory removed: DELETE|ONDIR by me, DFID_NAME the directory "sub";
the mode of the marked directory changed: ATTRIB|ONDIR by me, DFID_NAME the directory ".";
the mark removed, and a file made: nothing
removing it: 0
`;

/** `threads keys`: keys and keyrings, as a user has them on Linux. */
const KEYS = `a session of its own: a key
a ring: keyring ring 3f010000, mine 1, whole 1
a user key: user one 3f010000, mine 1, whole 1
a logon key: logon svc:one 3d010000, mine 1, whole 1
a big key: big_key large 3f010000, mine 1, whole 1
listed ring: I--Q--- perm 3f010000 keyring   ring: 3
listed user key: I--Q--- perm 3f010000 user      one: 7
listed logon key: I--Q--- perm 3d010000 logon     svc:one: 6
listed big key: I--Q--- perm 3f010000 big_key   large: 10 [buff]
no such type: errno 19
a type of the kernel: errno 1
a ring of the kernel: errno 1
no name: errno 22
no payload: errno 22
a payload nowhere: errno 14
a ring with a payload: errno 22
a logon key of no service: errno 22
a key in a key: errno 20
a key in no ring: errno 126
a key in ring 0: errno 22
read: 7 payload
read into 3: 7 ....
read a logon key: errno 95
read a big key: 10
read a ring: 12
update: 0
update a ring: errno 95
adding it again updates it: 1
a ring is replaced: 1
link: 0
link into a key: errno 20
a ring in itself: errno 35
a ring in the other: 0
and the other in it: errno 35
unlink: 0
unlink again: errno 2
move: 0
move with a flag nobody knows: errno 22
found below: 1
not found: errno 126
search for no type: errno 126
requested: 1
requested in vain: errno 126
requested of no type: errno 126
requested with nobody to make it: 1
and again: errno 126
the ring has it: 8
bits there are not: errno 22
no bits of reading: 0
read by who has it: 7
describe it: errno 13
its label: errno 126
update it: errno 13
link it: errno 13
no bits of finding: 0
read by its owner: errno 13
search for it: errno 13
request it: errno 13
all bits: 0
to another user: errno 13
to itself: 0
a time: 0
listed with a time: I--Q--- 16m 3f3f0000 user      one: 7
no time: 0
a second: 0
read what expired: errno 127
search for it: errno 127
request it: errno 126
listed after its time: I--Q--- expd 3f3f0000 user      one: 7
added again it is the same: 1
and can be read: 7
revoke: 0
revoke again: errno 128
read what was revoked: errno 128
search for it: errno 128
added again it is another: 1
invalidate: 0
it is not found: 1
clear: 0
clear a key: errno 20
the ring is empty: 0
restrict by a rule alone: errno 22
restrict by a type of no rules: errno 2
restrict: 0
restrict again: errno 17
add to it: errno 1
charged: 1 key, 22 bytes
no thread ring yet: errno 126
the thread's: keyring _tid 3f010000, mine 1, whole 1
the process's: keyring _pid 3f010000, mine 1, whole 1
the session's: keyring _ses 3f030000, mine 1, whole 1
the user's: a key
a group's: errno 22
where requests go: 0
where they went: 2
nowhere: errno 22
a thread has its own ring: 1, and shares: 1 1
a child, the thread's: errno 126
a child, the process's: errno 126
a child, the session's: 1
a child's own session: a key
what it had is out of reach: errno 13
the parent's is as it was: 1
a named session: keyring a name of this test 3f130000, mine 1, whole 1
a name of the kernel: errno 1
given to the parent: 0
the parent has it: a key
a ring that outlives sessions: a key
another user's: errno 1
able to: 2 f7 03 00
instantiate without authority: errno 1
negate without authority: errno 1
reject with no error: errno 22
assume authority: errno 126
give up authority: 0
no such operation: errno 95
nor in parts: errno 1
2 to the 2049th modulo 2^2048-1: 256 0000000000000000 0000000000000002
its length: 256 0000000000000000 0000000000000000
no room: errno 75
a key from it: 40 1c645c8ed0a6c6fb d96f04baeeb5b344
with nothing besides: 32 de3d01176ce1328a fcc8c65baedd9094
too long a key: errno 90
no such hash: errno 2
something spare: errno 22
another: 256 76b921a2765853c2 adb5fa53e6419f32
a length of no whole words: 256 0000000000488da2 bb8b5447bfb1a673
too short a prime: errno 22
a keyring: errno 95
no key: errno 126
no numbers: errno 22
a session again: a key
after exec, in the session: 1
after exec, the process: errno 126
`;

/** `threads memory`: `/proc/self/statm` follows what the process maps. */
const MEMORY = `it has pages, and no more resident than mapped: yes
a mapping of 8192 pages, written: size grew by them yes, resident by them yes
one with no access: size grew yes, resident grew no
unmapped: size fell by both yes, resident fell yes
`;

/** What sockets do at the edges, and calls that are refused: numbers of errors, which every C library has the same. */
const SOCKET_RULES = `with room for 64: 1, 32 bytes of control, cut short: no, from this process: yes
with room for 20: 1, 20 bytes of control, cut short: yes, from this process: no
with room for 0: 1, 0 bytes of control, cut short: yes, from this process: no
a peek from 2: 4 cdef, another: E11, a read: 6 abcdef
states: 10 1 1, after the peer closed: 8; a receive that drops: 4, and the memory is kept
sends to nobody: 1 E111 1; not connected any more: address 0, port 0
the time of the last datagram, before one came: E2, and after: 0
an option into more room than it takes: 0, 4 bytes, past it -1
a message of 3 MiB: 3145728, and it came: yes
an abstract name of a stream socket, to a datagram one: E111, and it can have it too: 0
to a group: 5, one of it has 5, another bound to it 5
60 connections to a port three share: 60, each had some: yes
a datagram with its own way: 1, from 7f000002, ttl 42, tos 16; a ttl of 256: E22
nobody listens: E111, and the port is another's: 0
`;
const CALL_RULES = `lseek of no file, a bad whence: E9, of a file: E22
clock_nanosleep of no clock, with no time: E22, of the thread's: E95
getrandom with both flags into nothing: E22
F_SETOWN to nobody: E3, to what has no opposite: E22
with O_PATH, fadvise: E9, lseek: E9, F_SETOWN: E9
copy_file_range onto itself: E22, to a pipe: E22
sendfile to a file that appends: E22
a shared mapping of /dev/zero that a child wrote to: 7
one of a /dev/zero open to be read, made writable: E13
flock of a pipe: 0, of its other end: E11
ppoll of nothing: 0, time left 0
rt_sigpending of 9 bytes: E22, of none: 0
sigaltstack of 16 bytes: E12, told of 77
waitid that waits for nothing: E22
24 MiB of stack where the limit is 32: status 0; the memory of what ended: E3
`;

/** `threads maps`: what the process finds in its own `/proc/self/maps`. */
const MAPS = `a local variable is in: [stack]
a mapping it made is there: yes
the program's code is there: yes
and gone when unmapped: yes
and named by its file: yes
a file it maps, but for the middle: yes no yes
the file: ok, a regular file yes
for writing: EACCES
`;

/** `threads admin`: calls of administration, as a user. */
const ADMIN = `a host name: yes
sethostname: Operation not permitted
sethostname, too long: Operation not permitted
setdomainname: Operation not permitted
the name stays: yes
the execution domain: 0
set: 0
kept: yes
the filesystem user is the effective one: yes
a user does not become root for files: yes
nor its group: yes
clearing the kernel log: Operation not permitted
getrusage: ok
getrusage of the children: ok
getrusage of no one: Invalid argument
swapon: Operation not permitted
swapoff: Operation not permitted
`;

/** `threads order`: what a store with release publishes is there for a load with acquire, on any machine. */
const ORDER = `flags seen before their data, by a thread: 0
by a process: 0
`;

/** `threads together`: memory a parent and the children it forks share. */
const TOGETHER = `mmap: ok
zeros: yes
the child's store: stored by the child
the child: 0
counted together: 40000 and 40000
read into it: 6 "stored"
the grandchild's store: g
eight bytes across two pages: 1122334455667788
a file mapped shared: from the file
the child that mapped it too: 0
what it stored: the child's store
msync: ok
in the file: the child's store
shmat: ok
the child that attached it too: 0
what it stored: the child's store
shmdt: ok
attached again: the parent's store, the child's store
shmctl: ok
mprotect: ok
madvise: ok
kept: stored by the child
msync: ok
munmap of the last page: ok
the rest: g
munmap: ok
`;

/** `threads tunnel`: an interface whose packets a program reads and answers, as Linux prints it. */
const TUNNEL = `features: 1003
with no interface: 8
read: error 77
asked of it: error 77
made: ok, wire0
again: error 17
it is: wire0 1001
read: error 11
no packet: error 22
while it is down: error 5
its address: ok
up by that: no
a socket for echoes: yes
sent: 16
an echo: 36 bytes of protocol 1 from 10.7.0.1 to 10.7.0.2, ttl 64
type 8, number 7, sum right
came back: 16, type 0, "hello"
a datagram: 35 bytes of protocol 17 from 10.7.0.1 to 10.7.0.2, ttl 64
nobody: error 111
told: 0, error 111, origin 2, type 3, code 3
connecting: error 115
the first segment: to port 9, flags 2
refused: error 111
no way: error 101
a route: ok
again: error 17
by it: 29 bytes of protocol 17 from 10.7.0.1 to 10.8.1.1, ttl 64
deleted: ok
again: error 3
to stay: ok
as another kind: error 22
found again: ok
for two: error 16
that is no tunnel: error 22
closed: error 19
one of frames: ok, tap0
its kind: 1
its address is chosen: ok, yes
`;

/** `threads uring`: io_uring by its system calls. */
const URING = `setup: 4 and 8 entries, one mapping: yes
a nop, a write and a read submitted: 3
  1: 0
  2: 4
  3: 4
read: "ring"
a timeout of 20 ms submitted: 1, back after them: yes
  4: -62
a read of an empty pipe submitted: 1, complete: 0
cancelled: 1
  5: -125
  6: 0
cancelled again: 1
  7: -2
a read submitted: 1, then 4 written, waited: 0
  8: 4
read: "late"
a poll submitted: 1, readable: yes, 1 byte there
a receive and a send submitted: 2
  10: 4
  11: 4
received: "ping"
an accept submitted: 1, connect: 0, accepted a descriptor: yes
read from it: 1
  13: 2
read: "hi"
a write and the read linked to it: 2
  14: 2
  15: 2
a read that fails, a nop linked to it and one that is not: 3
  16: -9
  17: -125
  18: 0
an eventfd registered: 0; no such operation and a close: 2
  19: -22
  20: 0
the eventfd counted: 8, yes; the descriptor is closed: yes
a wait of 10 ms for nothing: -1, ETIME: yes
a pipe entered as a ring: -1, EOPNOTSUPP: yes
closed: 0
`;

/** `threads ringfull`: what the kernel keeps for a ring has an end, and room comes again. */
const RING_FULL = `a read submitted: 1
writes that wait for it: more than 50, yes; then EAGAIN
all are done once it is: yes, 0 wrong
`;

/** `threads rings`: what io_uring has beyond single calls. */
const RINGS = `a receive of 20 ms at most:
  1: -125
  2: -62
and of one that is in time:
  1: 7
  2: -125
written 7, read "in time"
a message:
  3: 9
  4: 9
"a message", a descriptor with it: yes, which works: 1
files registered: 0, again: EBUSY
a buffer registered: 0
by their places, and past the buffer:
  5: 10
  6: 10
  7: -14
read: "registered"
the last of the files replaced: 1
  8: 6
read: "stored"
opened into a place, read and closed:
  9: 0
  10: 6
  11: 0
read: Linux
a ring of buffers: 0
  12: 3, buffer 40, more
  12: 3, buffer 41, more
received "one" and "two"; and with no buffer left:
  12: -105
  13: 2, buffer 42
the start of it: "th"
a poll that goes on, until it is cancelled:
  14: 1, more
  14: 1, more
  14: -125
  15: 1
accepted: yes, more: yes
accepted: yes, more: yes
two descriptors: yes
and no more:
  16: -125
  22: 0
a message to another ring, and there:
  17: 0
  99: 1234
held back: 2 submitted, 0 complete; after 3 bytes:
  18: 3
  19: 0
heard of only when it fails:
  21: -9
let go: files 0, buffers 0, again ENXIO
`;

/** One file mapped more than once, as a journal is by who writes it and who reads it. */
const TWICE = `the whole of it starts "head!"
in the whole: "by the first", in the middle: "far in"
another process reads "by the first" and "far in"
and what was stored since: "later", "later"
one goes: 0, the first is there: "by the first"
the others go: 0 0
the file has "lastlat"
`;

/** Who sent what came through a Unix socket, and what else a service manager asks for. */
const INTRODUCTIONS = `sent before anybody asked who:
  "before": from nobody, user none, group none;
datagrams:
  "plain": from itself, user own, group own;
  "claimed": from itself, user own, group own;
  "both": from itself, user own, group own; a descriptor;
  "no room", control cut: from itself, user own, group own;
as a process that is not there: refused
with a descriptor it has not: error 9
a lock on a socket: ok, which another has: error 11
a pidfd with each: ok
  "pidfd": from itself, user own, group own; a pidfd, closed on exec 1, of something alive: ok;
a stream stops where another begins:
  "abc": from itself, user own, group own;
  "d": from itself, user own, group own;
  "ef": from the child, user own, group own;
  "gh": from itself, user own, group own;
  error 11
devices' events: ok, listening: ok
the boot has an id of 37 bytes, always the same: yes
`;

/** `threads terminals`: what a terminal makes of what is typed and printed, by its flags. */
const TERMINALS = `flags: 500 5 bf 8a3b
characters: 3 28 127 21 4 0 1 0 17 19 26 0 18 15 23 22 0
a line:
  shown "ab\\r\\ncd\\r\\n"
  read "ab\\n" "cd\\n"
  printed "one\\r\\ntwo\\rthree\\r\\r\\n"
erased:
  shown "abc\\b \\b\\b \\bx\\r\\n"
  read "ax\\n"
erased past the start:
  shown "a\\b \\bb\\r\\n"
  read "b\\n"
a tab erased:
  shown "ab\\tc\\b \\b\\b\\b\\b\\b\\b\\bd\\r\\n"
  read "abd\\n"
two tabs erased:
  shown "\\t\\t\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\bd\\r\\n"
  read "d\\n"
a tab after a control character erased:
  shown "^A\\t\\b\\b\\b\\b\\b\\b\\b \\b\\b \\bd\\r\\n"
  read "d\\n"
a tab after a prompt erased:
  printed "$ 12345"
  shown "\\t\\bd\\r\\n"
  read "d\\n"
a control character erased:
  shown "a^A\\b \\b\\b \\bb\\r\\n"
  read "ab\\n"
a word erased:
  shown "one two_2 - \\b \\b\\b \\b\\b \\b\\b \\b\\b \\b\\b \\b\\b \\b\\b \\bx\\r\\n"
  read "one x\\n"
killed:
  shown "one two\\b \\b\\b \\b\\b \\b\\b \\b\\b \\b\\b \\b\\b \\bx\\r\\n"
  read "x\\n"
killed without ECHOKE:
  shown "one^U\\r\\nx\\r\\n"
  read "x\\n"
killed without ECHOK and ECHOKE:
  shown "one^Ux\\r\\n"
  read "x\\n"
erased without ECHOE:
  shown "ab^?c\\r\\n"
  read "ac\\n"
erased with ECHOPRT:
  shown "abc\\\\cb/de\\\\e\\r\\n"
  read "ad\\n"
a word erased with ECHOPRT:
  shown "ab cd\\\\dc/e\\r\\n"
  read "ab e\\n"
erased in UTF-8:
  shown "a\\xea\\xb0\\x80\\b \\bb\\r\\n"
  read "ab\\n"
erased in bytes:
  shown "a\\xea\\xb0\\x80\\b \\bb\\r\\n"
  read "a\\xea\\xb0b\\n"
a word erased in UTF-8:
  shown "a \\xea\\xb0\\x80\\xea\\xb0\\x80\\b \\b\\b \\bb\\r\\n"
  read "a b\\n"
a tab after UTF-8 erased:
  shown "\\xea\\xb0\\x80\\t\\b\\b\\b\\b\\b\\b\\bb\\r\\n"
  read "\\xea\\xb0\\x80b\\n"
taken literally:
  shown "a^\\b^Cb^\\b^?\\b \\b\\b \\b\\r\\n"
  read "a\\x03b\\n"
an end taken literally:
  shown "a^\\b^Jb\\r\\n"
  read "a\\nb\\n"
shown again:
  shown "ab^Ac^R\\r\\nab^Acd\\r\\n"
  read "ab\\x01cd\\n"
without IEXTEN:
  shown "a b^W^V^R\\r\\n"
  read "a b\\x17\\x16\\x12\\n"
without ECHO:
  shown ""
  read "d\\n"
without ECHO, with ECHONL:
  shown "\\r\\n"
  read "ab\\n"
without ECHOCTL:
  shown "a\\x01\\b \\bb\\r\\n"
  read "b\\n"
the end of the file:
  shown "abc\\r\\n"
  read "ab" "" "c\\n"
the end, read by halves:
  shown "abcdef\\r\\n"
  read "ab" "cd" "ef" "\\n"
other ends of a line:
  shown "ab|cd;ef\\r\\n"
  read "ab|" "cd;" "ef\\n"
NUL and high bytes:
  shown "a\\xff\\xe9\\r\\n"
  read "a\\xff\\xe9\\n"
a signal after a part of a line:
  shown "^Cb\\r\\n"
  read "b\\n"
the same with NOFLSH:
  shown "part^Cb\\r\\n"
  read "partb\\n"
a signal after a line:
  shown "^\\\\b\\r\\n"
  read "b\\n"
a stop in the middle:
  shown "abcde\\r\\n"
  read "abcde\\n"
ISTRIP:
  shown "ab\\r\\n"
  read "ab\\n"
ISTRIP of a character that ends:
  shown "a\\r\\n"
  read "a\\n"
IUCLC:
  shown "abc\\r\\n"
  read "abc\\n"
IGNCR:
  shown "ab\\r\\n"
  read "ab\\n"
INLCR:
  shown "a^Mb^M"
  read "a\\rb\\r"
INLCR and ICRNL:
  shown "a^Mb\\r\\n"
  read "a\\rb\\n" ""
PARMRK:
  shown "a\\xffb\\r\\n"
  read "a\\xff\\xffb\\n"
PARMRK and ISTRIP:
  shown "a\\b \\bb\\r\\n"
  read "b\\n"
raw:
  shown ""
  read "a\\r\\x03\\x04\\x11\\x16b"
raw with echo:
  shown "a\\r\\n^C\\t^?"
  read "a\\n\\x03\\t\\x7f"
raw with echo, without ECHOCTL:
  shown "a\\x03\\x7f"
  read "a\\x03\\x7f"
without OPOST:
  shown "a\\n"
  read "a\\n"
  printed "b\\nc\\rd\\te"
without ONLCR:
  shown "a\\n"
  read "a\\n"
  printed "b\\nc\\rd"
OCRNL:
  printed "a\\nb\\r\\n"
OCRNL without ONLCR:
  printed "a\\nb\\n"
ONOCR:
  printed "a\\rb\\r\\nc"
ONLRET:
  printed "ab\\n\\tc"
ONLRET and ONOCR:
  printed "\\nab\\nc\\r"
OLCUC:
  shown "AB\\r\\n"
  read "ab\\n"
  printed "XYZ\\r\\n"
XTABS:
  shown "a       b\\r\\n"
  read "a\\tb\\n"
  printed "        abc     d\\b\\b x\\x01       |\\r\\n        |"
XTABS, erased:
  shown "a       \\b\\b\\b\\b\\b\\b\\bb\\r\\n"
  read "ab\\n"
stopped: 1, printing: EAGAIN, writable: 0
let go: 1, printing: 2
  and it is "on"
stopped again: 2
any key does not let go: EAGAIN
with IXANY it does: ok
  shown "zyx"
tcflow off: ok, printing: EAGAIN, after Ctrl-Q: EAGAIN, tcflow on: ok, printing: ok
tcflow of the input: ok ok, and none there is: EINVAL
  it has "x\\x13\\x11"
packets: ok, and it says so: ok 1; of the slave: ENOTTY
  data "\\x00data"
nothing: 0
flushed: 1, urgent: yes, to read: yes
  it says "\\x01"
  output flushed "\\x02"
  stopped "\\x04"
  started "\\b"
  without Ctrl-S "\\x10"
  with it " "
one byte read: 1, which is 0
  the data is still there "\\x00ab"
  edited elsewhere, shown ""
  read "ab\\x7f\\x03c\\n"
speeds: 0 38400 38400; of the table: 115200 115200; any other: 0 10b0 12345 12345; left by TCSETS: 100010b0 777 12345
TIOCGPTLCK: ok 0; of the slave: ENOTTY
TIOCGPTN of the slave: ENOTTY
TIOCGETD: ok 0; the same again: ok; one there is not: EINVAL
TIOCMGET: ENOTTY, tcsendbreak: ok, tcdrain: ok, TIOCSBRK: ok
unread: ok 3, of the master: ok 6
exclusive: ok ok 1, not any more: ok 0
no terminal: ENXIO, TIOCSCTTY: ok, again: ok
/dev/tty: open, its session and group are mine: yes yes
sized: ok, told 1, the same again 1, another 2
  left "ab\\r\\ncd"
  shown "^C"
  shown "^\\\\"
  shown "^Z"
typed SIGINT 1, SIGQUIT 1, SIGTSTP 1
TIOCSIG: EINVAL ok, SIGINT 2
behind, with the signals ignored: read EIO, print ok, set ok, to the front ok, a group there is not another error
with the usual ones it stopped by SIGTTIN
the other end closed: SIGHUP 1, SIGCONT 1, read 0, print EIO; ended
`;

/** `threads aio`: Linux AIO by its system calls. */
const AIO = `io_setup: ok
over a context that is set: Invalid argument
a write submitted: 1
its event: 1, data 1, result 12, the same request: yes
a read and a sync submitted: 2
the eventfd heard: 8 1
their events: 2
  data 2, result 16
  data 3, result 0
read: "....asynchronous"
no event, not waiting: 0
no event in 20 ms: 0
more at least than at most: Invalid argument
a descriptor that is not open: Bad file descriptor
an operation there is not: Invalid argument
nothing submitted: 0
io_cancel of what is done: Invalid argument
two polls submitted: 2
neither done: 0
after 1 byte: 1, data 10, readable: yes
the other cancelled: in progress
its event: 1, data 11, result 0
io_destroy: ok
again: Invalid argument
events of no context: Invalid argument
`;

/** `threads cputimes`: the time in the kernel apart from the rest, wherever it is told. */
const CPU_TIMES = `the kernel worked: yes
times has both: 1 1
and they are getrusage's: 1 1
the sum is the CPU clock: 1
the one thread has all of it: 1 1
/proc/self/stat too: 1 1
/proc/stat has them among the rest: 1 1
another thread's is the process's: 1, not this one's: 1
no child yet: 0 0
the child: 0, and its times: 1 1
its SIGCHLD says them: 1 1
times of children: 1 1
getrusage of children: 1 1
the virtual timer counts user time: 1, the profiling one both: 1
both run out: 1 1
`;

/** `threads clock`: the wall clock is root's to set; `elf-root.test.ts` sets it. */
const CLOCK = `clock_settime: Operation not permitted
to no time at all: Invalid argument
of the steady clock: Invalid argument
of the CPU time: Invalid argument
settimeofday: Operation not permitted
with too many microseconds: Invalid argument
adjtimex reads: ok
the tick is near 10000: yes
its time is the wall's: yes
adjtimex changes: Operation not permitted
the steady clock adjusted: EOPNOTSUPP
a timer that hears of a set clock: ok
nothing to hear yet: yes
`;

/** `threads sigio`: signal-driven I/O on a pipe and a socket. */
const SIGIO = `the owner at first: 0
with no owner: quiet
the owner is this process: yes
told of the write: yes
without O_ASYNC: quiet
FIOASYNC on a socket: ok
its flag is set: yes
F_SETOWN: ok
told of the message: yes
`;

/** What macOS cannot build, held to what Linux prints: timers, the report of a call the kernel lacks, users. */
async function linuxOnly(): Promise<void> {
  const run = async (mode: string, env: readonly string[], from = machine): Promise<string> => {
    const child = await spawn(from, ["threads", mode], { path: THREADS, env });
    const output = await drain(from, child.stdoutFd);
    assert.deepEqual(await wait(from, child.pid), { kind: "exited", code: 0 }, `threads ${mode}`);
    return output;
  };
  assert.equal(await run("ids", []), IDS_OF_USER);
  assert.equal(await run("ids", [], await asRoot(machine)), IDS_OF_ROOT);
  console.log("  ok a user stays a user; root writes /usr, acts as a user, and becomes one for good");
  assert.equal(await run("timers", []), TIMERS);
  // On Linux the host's build says whether that is what Linux prints.
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["timers"], { encoding: "utf8" }).stdout,
      TIMERS,
      "timers on the host"
    );
  }
  console.log("  ok timers: by signal, while computing, by a thread, the interval timer of alarm");
  assert.equal(await run("mutexes", []), MUTEXES);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["mutexes"], { encoding: "utf8" }).stdout,
      MUTEXES,
      "mutexes on the host"
    );
  }
  console.log("  ok a priority-inheritance mutex excludes, and a robust one outlives its owner");
  assert.equal(await run("shared", []), SHARED);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["shared"], { encoding: "utf8" }).stdout,
      SHARED,
      "shared on the host"
    );
  }
  console.log("  ok a shared mapping of a file is written back by msync, munmap and exit, the changed pages only");
  assert.equal(await run("files", []), FILES);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["files"], { encoding: "utf8" }).stdout, FILES, "files on the host");
  }
  console.log("  ok flock belongs to the open file description; fallocate, sendfile, copy_file_range and splice");
  assert.equal(await run("timerfd", []), TIMERFD);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["timerfd"], { encoding: "utf8" }).stdout,
      TIMERFD,
      "timerfd on the host"
    );
  }
  console.log("  ok a timerfd counts its expirations for read and epoll; memfd_create makes a file to map");
  assert.equal(await run("signalfd", []), SIGNALFD);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["signalfd"], { encoding: "utf8" }).stdout,
      SIGNALFD,
      "signalfd on the host"
    );
  }
  console.log("  ok a signalfd reads blocked signals; a pidfd is polled, signalled and waited for");
  assert.equal(await run("fifo", []), FIFO);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["fifo"], { encoding: "utf8" }).stdout, FIFO, "fifo on the host");
  }
  console.log("  ok the opens of a named pipe's ends wait for each other; mknod makes files");
  assert.equal(await run("sched", []), SCHED);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["sched"], { encoding: "utf8" }).stdout, SCHED, "sched on the host");
  }
  console.log("  ok nice values, scheduling policies and CPU affinity are kept and refused as on Linux");
  assert.equal(await run("xattr", []), XATTR);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["xattr"], { encoding: "utf8" }).stdout, XATTR, "xattr on the host");
  }
  console.log("  ok extended attributes in user.* are set, read, listed and removed");
  assert.equal(await run("sigqueue", []), SIGQUEUE);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["sigqueue"], { encoding: "utf8" }).stdout,
      SIGQUEUE,
      "sigqueue on the host"
    );
  }
  console.log("  ok queued signals arrive each with its value, in order");
  assert.equal(await run("calls", []), CALLS);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["calls"], { encoding: "utf8" }).stdout, CALLS, "calls on the host");
  }
  console.log("  ok preadv2, pwritev2, sendmmsg, recvmmsg, the memory locks and execveat");
  assert.equal(await run("caps", []), CAPS);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["caps"], { encoding: "utf8" }).stdout, CAPS, "caps on the host");
  }
  console.log("  ok a user has no capabilities, and capset and prctl give none");
  assert.equal(await run("sigio", []), SIGIO);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["sigio"], { encoding: "utf8" }).stdout, SIGIO, "sigio on the host");
  }
  console.log("  ok a file with O_ASYNC tells its owner with SIGIO that it became ready");
  assert.equal(await run("terminals", []), TERMINALS);
  if (process.platform === "linux") {
    const native = spawnSync(fixtures.threadsNative, ["terminals"], { encoding: "utf8", timeout: 60_000 }).stdout;
    assert.equal(native, TERMINALS, "terminals on the host");
  }
  console.log("  ok a terminal: every flag of its line discipline, flow control, packets, sizes and job control");

  assert.equal(await run("aio", []), AIO);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["aio"], { encoding: "utf8" }).stdout, AIO, "aio on the host");
  }
  assert.equal(await run("introductions", []), INTRODUCTIONS);
  if (process.platform === "linux") {
    const host = spawnSync(fixtures.threadsNative, ["introductions"], { encoding: "utf8" }).stdout;
    assert.equal(host, INTRODUCTIONS, "introductions on the host");
  }
  console.log("  ok messages that say who sent them, and a pidfd of who did");
  assert.equal(await run("twice", []), TWICE);
  if (process.platform === "linux") {
    const host = spawnSync(fixtures.threadsNative, ["twice"], { encoding: "utf8" }).stdout;
    assert.equal(host, TWICE, "twice on the host");
  }
  console.log(
    "  ok a file mapped twice, longer the second time, is one memory, and who only reads it sees what is stored"
  );
  assert.equal(await run("tunnel", []), TUNNEL);
  if (process.platform === "linux") {
    // So does one that gives its users no network of their own, or no tunnel.
    const native = spawnSync(fixtures.threadsNative, ["tunnel"], { encoding: "utf8", timeout: 60_000 }).stdout;
    if (native !== "tunnel: none here\n") assert.equal(native, TUNNEL, "tunnel on the host");
  }
  console.log("  ok a tunnel: echoes, datagrams, errors and routes as the packets a program reads and writes");
  for (const [mode, expected] of [
    ["uring", URING],
    ["rings", RINGS]
  ] as const) {
    assert.equal(await run(mode, []), expected);
    if (process.platform !== "linux") continue;
    // A host that keeps io_uring from its programs says so in one line, and is not compared.
    const native = spawnSync(fixtures.threadsNative, [mode], { encoding: "utf8", timeout: 60_000 }).stdout;
    if (native !== "io_uring: none here\n") assert.equal(native, expected, `${mode} on the host`);
  }
  // Linux keeps as many entries as there is memory for.
  assert.equal(await run("ringfull", []), RING_FULL);
  console.log(
    "  ok io_uring: reads, writes, sockets, timeouts, polls, cancels and links through the rings; registered files, multishots"
  );
  assert.equal(await run("traps", []), TRAPS);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["traps"], { encoding: "utf8" }).stdout, TRAPS, "traps on the host");
  }
  console.log("  ok a fault goes to the program's handler with its address, and ends a program without one");
  assert.equal(await run("protect", []), PROTECT);
  if (process.platform === "linux") {
    const host = spawnSync(fixtures.threadsNative, ["protect"], { encoding: "utf8" }).stdout;
    assert.equal(host, PROTECT, "protect on the host");
  }
  console.log(
    "  ok a page is read, written and run only as it may be, and a refused instruction is made again once it may"
  );
  assert.equal(await run("mapped", []), MAPPED);
  if (process.platform === "linux") {
    const host = spawnSync(fixtures.threadsNative, ["mapped"], { encoding: "utf8" }).stdout;
    assert.equal(host, MAPPED, "mapped on the host");
  }
  console.log("  ok who has a file mapped loses what it loses, and shared mappings grow, move and turn around");
  for (const [mode, expected] of [
    ["seal", SEALED],
    ["barrier", BARRIERS],
    ["userfault", USERFAULTS],
    ["userfollow", FOLLOWED],
    ["holes", HOLES]
  ] as const) {
    assert.equal(await run(mode, []), expected);
    if (process.platform !== "linux") continue;
    const host = spawnSync(fixtures.threadsNative, [mode], { encoding: "utf8" }).stdout;
    assert.equal(host, expected, `${mode} on the host`);
  }
  assert.equal(await run("userfollow", [], await asRoot(machine)), FOLLOWED_BY_ROOT);
  console.log(
    "  ok sealed mappings stay, a thread has the others take a fence, and one puts in place what another misses"
  );
  console.log("  ok holes of files take no room, and offsets go past 4 GiB in every call that has one");
  assert.equal(await run("machine", []), MACHINE);
  if (process.platform === "linux") {
    const host = spawnSync(fixtures.threadsNative, ["machine"], { encoding: "utf8" }).stdout;
    assert.equal(host, SCHED_ATTR, "machine on the host");
  }
  console.log("  ok sched_getattr and sched_setattr, riscv_hwprobe, and code written again and flushed runs anew");
  assert.equal(await run("waits", []), WAITS);
  if (process.platform === "linux") {
    const host = spawnSync(fixtures.threadsNative, ["waits"], { encoding: "utf8" }).stdout;
    assert.equal(host, WAITS, "waits on the host");
  }
  console.log("  ok a socket's timeouts end its calls, a futex wakes and moves as many as it says, and leases");
  assert.equal(await run("order", []), ORDER);
  assert.equal(await run("together", []), TOGETHER);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["together"], { encoding: "utf8" }).stdout,
      TOGETHER,
      "together on the host"
    );
  }
  console.log(
    "  ok processes share memory mapped shared, a file's and a segment's too: stores, atomics, locks, futexes"
  );
  assert.equal(await run("clock", []), CLOCK);
  assert.equal(
    await run("oneclock", []),
    "went back: 0\nwoke early: 0\nout of order between processes: 0\n",
    "the monotonic clock"
  );
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["clock"], { encoding: "utf8" }).stdout, CLOCK, "clock on the host");
  }
  assert.equal(await run("cputimes", []), CPU_TIMES);
  if (process.platform === "linux") {
    const host = spawnSync(fixtures.threadsNative, ["cputimes"], { encoding: "utf8" });
    assert.equal(host.stdout, CPU_TIMES, "cputimes on the host");
  }
  console.log("  ok time in the kernel is system time, and the virtual timer leaves it out");
  assert.equal(await run("admin", []), ADMIN);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["admin"], { encoding: "utf8" }).stdout, ADMIN, "admin on the host");
  }
  console.log("  ok the names of the system, the execution domain, the filesystem user, the kernel log, usage, swap");
  assert.equal(await run("highmem", []), HIGHMEM);
  assert.equal(await run("highmem", ["NURITEO_ADDRESS_SPACE=1024"]), "2.5 GiB reserved: ENOMEM\n");
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["highmem"], { encoding: "utf8" }).stdout,
      HIGHMEM,
      "highmem on the host"
    );
  }
  console.log("  ok a program has nearly 4 GiB of address space: reserved, used in pieces, kept over a fork");
  assert.equal(await run("farmem", []), FARMEM);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["farmem"], { encoding: "utf8" }).stdout,
      FARMEM,
      "farmem on the host"
    );
  }
  // The room for the heap is smaller where there is less in all, and a thread still starts.
  assert.equal(
    await run("farmem", ["NURITEO_ADDRESS_SPACE=512"]),
    "pieces of 256 MiB mapped: 0\npages right in both threads: 0, failed calls: 0\n"
  );
  console.log("  ok memory past 1 GiB is there for every thread as it is mapped, and RLIMIT_AS bounds it");
  assert.equal(await run("reserve", []), RESERVE);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["reserve"], { encoding: "utf8" }).stdout,
      RESERVE,
      "reserve on the host"
    );
  }
  console.log("  ok address space the memory has not grown to is asked about, given back and made usable");
  assert.equal(await run("mqueue", []), MQUEUE);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["mqueue"], { encoding: "utf8" }).stdout,
      MQUEUE,
      "mqueue on the host"
    );
  }
  console.log("  ok POSIX message queues: priorities, limits, notification by a signal, a child by name");
  assert.equal(await run("ptrace", []), PTRACE);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["ptrace"], { encoding: "utf8" }).stdout,
      PTRACE,
      "ptrace on the host"
    );
  }
  console.log("  ok a parent traces its child: its calls, registers, memory, signals and forks");
  assert.equal(await run("breakpoint", []), BREAKPOINT);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["breakpoint"], { encoding: "utf8" }).stdout,
      BREAKPOINT,
      "breakpoint on the host"
    );
  }
  console.log("  ok and plants breakpoints in its code, by ptrace and through /proc/<pid>/mem");
  assert.equal(await run("newcalls", []), NEWCALLS);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["newcalls"], { encoding: "utf8" }).stdout,
      NEWCALLS,
      "newcalls on the host"
    );
  }
  console.log("  ok clone3 with a pidfd, openat2, futex_waitv");
  assert.equal(await run("memlimit", []), MEMLIMIT);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["memlimit"], { encoding: "utf8" }).stdout,
      MEMLIMIT,
      "memlimit on the host"
    );
  }
  console.log("  ok RLIMIT_DATA bounds the heap and RLIMIT_AS what mmap, mremap and malloc can have");
  assert.equal(await run("uselimit", []), USELIMIT);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["uselimit"], { encoding: "utf8" }).stdout,
      USELIMIT,
      "uselimit on the host"
    );
  }
  console.log("  ok RLIMIT_FSIZE sends SIGXFSZ, RLIMIT_CPU SIGXCPU and at the hard limit SIGKILL");
  assert.equal(await run("interfaces", []), INTERFACES);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["interfaces"], { encoding: "utf8" }).stdout,
      INTERFACES,
      "interfaces on the host"
    );
  }
  console.log("  ok getifaddrs asks a routing socket for lo and eth0; a socket answers the SIOCGIF requests");
  assert.equal(await run("seccomp", []), SECCOMP);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["seccomp"], { encoding: "utf8" }).stdout,
      SECCOMP,
      "seccomp on the host"
    );
  }
  console.log("  ok seccomp: strict mode kills, a filter answers with an errno, SIGSYS or death, and is inherited");
  assert.equal(await run("landlock", []), LANDLOCK);
  if (process.platform === "linux") {
    // A host whose kernel has no Landlock, or has it turned off, has nothing to compare.
    const native = spawnSync(fixtures.threadsNative, ["landlock"], { encoding: "utf8" }).stdout;
    if (native !== "no landlock\n") assert.equal(native, LANDLOCK, "landlock on the host");
    else console.log("  -- this host has no Landlock: not compared with it");
  }
  console.log("  ok landlock: a ruleset's layers deny opening, making, removing and moving outside its rules");
  assert.equal(await run("auxv", []), AUXV);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["auxv"], { encoding: "utf8" }).stdout, AUXV, "auxv on the host");
  }
  console.log("  ok /proc/self/auxv is the auxiliary vector the program was started with, and a fork's child's");
  assert.equal(await run("perf", []), PERF);
  if (process.platform === "linux") {
    // A host that keeps counters from its users (perf_event_paranoid) has nothing to compare.
    const native = spawnSync(fixtures.threadsNative, ["perf"], { encoding: "utf8" }).stdout;
    if (native !== "no perf\n") assert.equal(native, PERF, "perf on the host");
    else console.log("  -- this host lets no user open a counter: not compared with it");
  }
  console.log("  ok perf_event_open counts the time a thread runs, while enabled, and refuses what nothing counts");
  assert.equal(await run("perfevents", []), PERF_EVENTS);
  if (process.platform === "linux") {
    const native = spawnSync(fixtures.threadsNative, ["perfevents"], { encoding: "utf8" }).stdout;
    if (native !== "no perf\n") assert.equal(native, PERF_EVENTS, "perfevents on the host");
  }
  console.log("  ok its events are read in groups, go on in threads, and put samples and records in memory");
  assert.equal(await run("filters", []), FILTERS);
  assert.equal(await run("exclusive", []), EXCLUSIVE);
  if (process.platform === "linux") {
    const native = (mode: string): string => spawnSync(fixtures.threadsNative, [mode], { encoding: "utf8" }).stdout;
    assert.equal(native("filters"), FILTERS, "filters on the host");
    assert.equal(native("exclusive"), EXCLUSIVE, "exclusive on the host");
  }
  console.log("  ok classic filters say what a socket gets, and EPOLLEXCLUSIVE wakes one that waits");
  assert.equal(await run("lent", []), LENT);
  if (process.platform === "linux")
    assert.equal(spawnSync(fixtures.threadsNative, ["lent"], { encoding: "utf8" }).stdout, LENT, "lent on the host");
  console.log("  ok a child of vfork writes to its parent's memory, and a splice loses nothing where there is no room");
  assert.equal(await run("bpf", []), "no bpf\n");
  assert.equal(await run("bpf", [], await asRoot(machine)), BPF);
  if (process.platform === "linux") {
    const native = spawnSync(fixtures.threadsNative, ["bpf"], { encoding: "utf8" }).stdout;
    if (native !== "no bpf\n") assert.equal(native, BPF, "bpf on the host");
  }
  console.log("  ok eBPF programs are verified before they run, share maps, and filter what a socket gets");
  // A file of this kernel alone: there is no host to compare with.
  assert.equal(await run("unsupported", []), UNSUPPORTED);
  console.log(
    "  ok /proc/unsupported counts the system calls, ioctl requests, fcntl commands and prctl options refused as unknown"
  );
  await explains();
  assert.equal(await run("comm", []), COMM);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["comm"], { encoding: "utf8" }).stdout, COMM, "comm on the host");
  }
  console.log("  ok a process is named as exec called it; PR_SET_NAME names a thread, and comm is the first one's");
  assert.equal(await run("handles", []), HANDLES_OF_A_USER);
  if (process.platform === "linux") {
    const native = spawnSync(fixtures.threadsNative, ["handles"], { encoding: "utf8" }).stdout;
    assert.equal(native, HANDLES_OF_A_USER, "handles on the host");
  }
  assert.equal(await run("handles", [], await asRoot(machine)), HANDLES_OF_ROOT);
  console.log("  ok a file has one handle under every name; root opens by it until the file is gone");
  assert.equal(await run("uts", []), NAMESPACES_OF_A_USER);
  if (process.platform === "linux") {
    const native = spawnSync(fixtures.threadsNative, ["uts"], { encoding: "utf8" }).stdout;
    assert.equal(native, NAMESPACES_OF_A_USER, "namespaces on the host");
  }
  assert.equal(await run("uts", [], await asRoot(machine)), NAMESPACES_OF_ROOT);
  console.log(
    "  ok a process shows its namespaces; root makes a UTS namespace with names of its own and joins another's"
  );
  assert.equal(await run("news", [], await asRoot(machine)), NEWS);
  console.log("  ok who polls the host name, the mounts or a control group's events is told when they change");
  assert.equal(await run("fanotify", []), FANOTIFY);
  if (process.platform === "linux") {
    // A host that keeps fanotify from its users has nothing to compare.
    const native = spawnSync(fixtures.threadsNative, ["fanotify"], { encoding: "utf8" }).stdout;
    if (native !== "no fanotify\n") assert.equal(native, FANOTIFY, "fanotify on the host");
    else console.log("  -- this host gives its users no fanotify: not compared with it");
  }
  console.log(
    "  ok fanotify tells a user of what is made, written, renamed and removed in a directory, by handle and name"
  );
  assert.equal(await run("fanotify-root", [], await asRoot(machine)), FANOTIFY_OF_ROOT);
  if (process.platform === "linux" && process.getuid?.() === 0) {
    const native = spawnSync(fixtures.threadsNative, ["fanotify-root"], { encoding: "utf8" }).stdout;
    assert.equal(native, FANOTIFY_OF_ROOT, "fanotify as root on the host");
  }
  console.log("  ok root is given descriptors of what is opened, read and run, and says whether it may be");
  assert.equal(await run("keys", []), KEYS);
  if (process.platform === "linux") {
    const native = spawnSync(fixtures.threadsNative, ["keys"], { encoding: "utf8" }).stdout;
    assert.equal(native, KEYS, "keys on the host");
  }
  console.log(
    "  ok a user adds, finds, links, limits and ends keys; a fork, a thread and an exec have the rings they should"
  );
  for (const [mode, expected] of [
    ["socketrules", SOCKET_RULES],
    ["callrules", CALL_RULES]
  ] as const) {
    assert.equal(await run(mode, []), expected);
    if (process.platform === "linux") {
      assert.equal(
        spawnSync(fixtures.threadsNative, [mode], { encoding: "utf8" }).stdout,
        expected,
        `${mode} on the host`
      );
    }
  }
  console.log(
    "  ok sockets at the edges: credentials, peeking, late errors, groups, shared ports; and what is refused"
  );
  assert.equal(await run("memory", []), MEMORY);
  if (process.platform === "linux") {
    assert.equal(
      spawnSync(fixtures.threadsNative, ["memory"], { encoding: "utf8" }).stdout,
      MEMORY,
      "memory on the host"
    );
  }
  console.log("  ok /proc/self/statm follows what the process maps, reserves and unmaps");
  assert.equal(await run("maps", []), MAPS);
  if (process.platform === "linux") {
    assert.equal(spawnSync(fixtures.threadsNative, ["maps"], { encoding: "utf8" }).stdout, MAPS, "maps on the host");
  }
  console.log("  ok /proc/self/maps holds the stack, the code and what the program maps");
  assert.equal(await run("missing", []), "kexec_load -1 Function not implemented\n");
  assert.equal(
    await run("missing", ["NURITEO_SYSCALL_REPORT=1"]),
    "nuriteo: no system call kexec_load (104)\nkexec_load -1 Function not implemented\n"
  );
  console.log("  ok a call the kernel lacks is ENOSYS, and the program can be told which");
}

/** After `threads unsupported` has ended, a test that fails says what that program asked for in vain. */
async function explains(): Promise<void> {
  const asked =
    / threads syscall 1023 - 2 0x9 0xa 0xb [^]* threads ioctl 0xdead - 1 [^]* threads fcntl 777 - 1 [^]* threads prctl 9999 - 1 /u;
  const explanation = async (failing: Promise<unknown>): Promise<string> =>
    String(
      await explain(
        machine,
        await failing.then(
          () => assert.fail("it did not fail"),
          (failure: unknown) => failure
        )
      )
    );

  const child = await spawn(machine, ["threads", "missing"], { path: THREADS });
  await drain(machine, child.stdoutFd);
  const status = async (): Promise<void> =>
    assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 1 }, "how it ended");
  const ended = await explanation(status());
  assert.match(ended, /how it ended/u);
  assert.match(ended, asked);
  assert.match(ended, / threads syscall 104 kexec_load 1 /u);

  // A timeout leaves the reader waiting, and the record is read all the same.
  const [silent, writer] = await shell.pipe2(O.O_CLOEXEC);
  const late = await explanation(new Lines(machine.reader, silent).until("a word", 50));
  assert.match(late, /did not finish within 50 ms/u);
  assert.match(late, asked);
  await shell.close(writer);
  await shell.close(silent);
  console.log("  ok a failed expectation and a timeout say what programs asked for that the kernel does not have");
}

/**
 * Four threads that each work long enough for their translator to make its units one: the
 * result is the host's, and the process says that units were merged.
 */
async function merged(): Promise<void> {
  const child = await spawn(machine, ["threads", "work"], { path: THREADS, env: ["NURITEO_TRANSLATOR_REPORT=1"] });
  const output = await drain(machine, child.stdoutFd);
  assert.deepEqual(await wait(machine, child.pid), { kind: "exited", code: 0 });
  const host = spawnSync(fixtures.threadsNative, ["work"], { encoding: "utf8" });
  const report = /^translator: (\d+) merges\n$/m.exec(output);
  assert.ok(report, `no report of the translator in ${JSON.stringify(output)}`);
  assert.equal(output.replace(report[0], ""), host.stdout, "threads work");
  assert.ok(Number(report[1]) > 0, "no units were merged");
  console.log(`  ok four threads work in merged units (${report[1]} merges)`);
}

try {
  // No program has run: a failure has nothing to add.
  const plain = new Error("plain");
  assert.equal(await explain(machine, plain), plain);
  await put(PROBE, new Uint8Array(fs.readFileSync(fixtures.probe)), 0o755);
  await put(THREADS, new Uint8Array(fs.readFileSync(fixtures.threads)), 0o755);
  await put(DYNAMIC_PROBE, new Uint8Array(fs.readFileSync(fixtures.sharedProbe)), 0o755);
  // The dynamic linker goes where a Linux root has it, which is root's to write.
  const root = (await asRoot(machine)).shell;
  await root.mkdirat(AT.AT_FDCWD, path.dirname(INTERPRETER), 0o755);
  await put(INTERPRETER, new Uint8Array(fs.readFileSync(fixtures.musl)), 0o755, root);
  await shell.mkdirat(AT.AT_FDCWD, BIN, 0o755);
  await put(`${BIN}/busybox`, new Uint8Array(fs.readFileSync(fixtures.busybox)), 0o755);
  for (const applet of APPLETS) await shell.symlinkat("busybox", AT.AT_FDCWD, `${BIN}/${applet}`);
  await shell.chdir(HOME);
  await put("notes.txt", encoder.encode(NOTES), 0o644);
  await put("script.sh", encoder.encode(SCRIPT), 0o644);
  fs.writeFileSync(path.join(hostHome, "notes.txt"), NOTES);

  console.log("a static riscv64 program matches the host build");
  for (const entry of CASES) await probe(PROBE, entry);
  console.log("a process with threads ends and forks as on the host");
  for (const entry of THREAD_CASES) await probe(THREADS, entry, fixtures.threadsNative);
  await merged();
  await linuxOnly();
  console.log("so does one the dynamic linker loads, from /lib where root put it");
  for (const entry of CASES.filter(({ label }) => DYNAMIC.has(label))) await probe(DYNAMIC_PROBE, entry);

  const script = await spawn(machine, ["sh", "script.sh"], { path: `${BIN}/sh`, env: [`PATH=${BIN}:/bin:/usr/bin`] });
  assert.equal(await drain(machine, script.stdoutFd), SCRIPT_OUTPUT);
  assert.deepEqual(await wait(machine, script.pid), {
    kind: "signaled",
    signal: os.constants.signals.SIGKILL,
    core: false
  });
  console.log("Alpine's static busybox runs a shell script: fork, exec, pipes, a trap, a background job");
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  fs.rmSync(hostHome, { recursive: true });
  await shutdown(machine);
}
console.log(
  `riscv64 Linux programs run on the kernel (${CASES.length + THREAD_CASES.length + DYNAMIC.size + 4} cases and a script)`
);
