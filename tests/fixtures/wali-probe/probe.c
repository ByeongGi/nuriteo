// A WALI program with no libc: it calls the imports of the module `wali` directly, with the
// signatures and struct layouts of the WALI specification (spec/wali/spec in the WALI
// repository). It tests the host (packages/process-runtime/src/wali/host.ts) without a libc
// in between. Built for wasm32-unknown-linux-muslwali, where `long` is 64 bits and a pointer 32.
//
//   probe <args|env|cat|stat|files|more|pipe|mem|signal|time|ids|exit|enosys|fault|spin> ...

typedef unsigned int u32;
typedef unsigned long u64;

#define WALI(name) __attribute__((import_module("wali"), import_name(#name)))
#define SYS(name, ...) WALI(SYS_##name) long sys_##name(__VA_ARGS__)

WALI(__init) int wali_init(void);
WALI(__proc_exit) void wali_proc_exit(int);
WALI(__cl_get_argc) int wali_argc(void);
WALI(__cl_get_argv_len) int wali_argv_len(int);
WALI(__cl_copy_argv) int wali_copy_argv(char *, int);
WALI(__get_init_envfile) int wali_envfile(char *, int);

SYS(read, int, void *, u32);
SYS(write, int, const void *, u32);
SYS(open, const char *, int, int);
SYS(close, int);
SYS(stat, const char *, void *);
SYS(fstat, int, void *);
SYS(lstat, const char *, void *);
SYS(poll, void *, u64, int);
SYS(lseek, int, long, int);
SYS(mmap, void *, u32, int, int, int, long);
SYS(munmap, void *, u32);
SYS(mremap, void *, u32, u32, int, void *);
SYS(brk, void *);
SYS(rt_sigaction, int, const void *, void *, u32);
SYS(rt_sigprocmask, int, const void *, void *, u32);
SYS(rt_sigpending, void *, u32);
SYS(pread64, int, void *, u32, long);
SYS(pwrite64, int, const void *, u32, long);
SYS(writev, int, const void *, int);
SYS(access, const char *, int);
SYS(pipe2, int *, int);
SYS(dup2, int, int);
SYS(nanosleep, const void *, void *);
SYS(getpid, void);
SYS(getppid, void);
SYS(getuid, void);
SYS(fork, void);
SYS(exit_group, int);
SYS(kill, int, int);
SYS(uname, void *);
SYS(getcwd, char *, u32);
SYS(chdir, const char *);
SYS(rename, const char *, const char *);
SYS(mkdir, const char *, int);
SYS(rmdir, const char *);
SYS(unlink, const char *);
SYS(symlink, const char *, const char *);
SYS(readlink, const char *, char *, u32);
SYS(getdents64, int, void *, u32);
SYS(clock_gettime, int, void *);
SYS(openat, int, const char *, int, int);
SYS(mkdirat, int, const char *, int);
SYS(unlinkat, int, const char *, int);
SYS(renameat, int, const char *, int, const char *);
SYS(readlinkat, int, const char *, char *, u32);
SYS(faccessat, int, const char *, int);
SYS(newfstatat, int, const char *, void *, int);
SYS(symlinkat, const char *, int, const char *);
SYS(linkat, int, const char *, int, const char *, int);
SYS(utimensat, int, const char *, const void *, int);
SYS(fchmodat, int, const char *, int);
SYS(fchdir, int);
SYS(ftruncate, int, long);
SYS(readv, int, const void *, int);
SYS(fcntl, int, int, long);
SYS(ioctl, int, int, void *);
SYS(getrlimit, int, void *);
SYS(prlimit64, int, int, const void *, void *);
SYS(getrandom, void *, u32, int);
SYS(wait4, int, int *, int, void *);
SYS(ppoll, void *, u32, const void *, const void *, u32);
SYS(futex, int *, int, int, const void *, int *, int);
SYS(clock_getres, int, void *);
SYS(gettimeofday, void *, void *);
SYS(umask, int);
SYS(sigaltstack, const void *, void *);

// WALI's flags are x86-64's.
enum {
  O_WRONLY = 01,
  O_RDWR = 02,
  O_CREAT = 0100,
  O_TRUNC = 01000,
  O_DIRECTORY = 0200000,
  O_NOFOLLOW = 0400000,
  O_CLOEXEC = 02000000,
  PROT_READ = 1,
  PROT_WRITE = 2,
  MAP_PRIVATE = 2,
  MAP_ANONYMOUS = 0x20,
  MREMAP_MAYMOVE = 1,
  SIGUSR1 = 10,
  SIGUSR2 = 12,
  SIGTERM = 15,
  SIG_BLOCK = 0,
  SIG_UNBLOCK = 1,
  SA_SIGINFO = 4,
  POLLIN = 1,
  PAGE = 4096,
  O_NONBLOCK = 04000,
  AT_FDCWD = -100,
  AT_SYMLINK_NOFOLLOW = 0x100,
  AT_REMOVEDIR = 0x200,
  F_GETFL = 3,
  F_SETFL = 4,
  F_DUPFD_CLOEXEC = 1030,
  FIONREAD = 0x541b,
  TIOCGWINSZ = 0x5413,
  RLIMIT_NOFILE = 7,
  FUTEX_WAIT = 0,
  FUTEX_WAKE = 1,
};

struct timespec {
  long tv_sec;
  long tv_nsec;
};

struct stat {
  u64 st_dev;
  u64 st_ino;
  u64 st_nlink;
  u32 st_mode;
  u32 st_uid;
  u32 st_gid;
  u32 pad0;
  u64 st_rdev;
  long st_size;
  long st_blksize;
  long st_blocks;
  struct timespec st_atim;
  struct timespec st_mtim;
  struct timespec st_ctim;
  long unused[3];
};
_Static_assert(sizeof(struct stat) == 144, "struct stat");

struct iovec {
  void *iov_base;
  u32 iov_len;
};
_Static_assert(sizeof(struct iovec) == 8, "struct iovec");

struct pollfd {
  int fd;
  short events;
  short revents;
};

struct __attribute__((packed)) k_sigaction {
  void (*handler)(int);
  u64 flags;
  void (*restorer)(void);
  u32 mask[2];
};
_Static_assert(sizeof(struct k_sigaction) == 24, "struct k_sigaction");

struct __attribute__((packed)) dirent64 {
  u64 d_ino;
  long d_off;
  unsigned short d_reclen;
  unsigned char d_type;
  char d_name[];
};

// No libc: the compiler may still call these.
void *memset(void *to, int byte, u32 length) {
  unsigned char *at = to;
  while (length-- > 0) *at++ = (unsigned char)byte;
  return to;
}
void *memcpy(void *to, const void *from, u32 length) {
  unsigned char *at = to;
  const unsigned char *src = from;
  while (length-- > 0) *at++ = *src++;
  return to;
}

static u32 length_of(const char *text) {
  u32 length = 0;
  while (text[length] != 0) length += 1;
  return length;
}
static int same(const char *a, const char *b) {
  while (*a != 0 && *a == *b) a += 1, b += 1;
  return *a == *b;
}
static void out(const char *text) { sys_write(1, text, length_of(text)); }
static void num(long value) {
  char digits[24];
  int at = sizeof digits;
  u64 rest = value < 0 ? -(u64)value : (u64)value;
  do digits[--at] = (char)('0' + rest % 10); while ((rest /= 10) != 0);
  if (value < 0) digits[--at] = '-';
  sys_write(1, digits + at, sizeof digits - at);
}
static void octal(u64 value) {
  char digits[24];
  int at = sizeof digits;
  do digits[--at] = (char)('0' + value % 8); while ((value /= 8) != 0);
  sys_write(1, digits + at, sizeof digits - at);
}
/** `label value\n`. */
static void say(const char *label, long value) {
  out(label);
  out(" ");
  num(value);
  out("\n");
}

enum { MAX_ARGS = 8, ARG_ROOM = 512 };
static int argc;
static char argv[MAX_ARGS][ARG_ROOM];

static void show_stat(const char *label, long result, const struct stat *st) {
  out(label);
  if (result != 0) {
    out(" error ");
    num(result);
    out("\n");
    return;
  }
  out(" mode ");
  octal(st->st_mode);
  out(" size ");
  num(st->st_size);
  out(" nlink ");
  num((long)st->st_nlink);
  out(" uid ");
  num(st->st_uid);
  out(" gid ");
  num(st->st_gid);
  out(" ino ");
  num((long)st->st_ino);
  out(" mtime ");
  num(st->st_mtim.tv_sec);
  out(".");
  num(st->st_mtim.tv_nsec);
  out("\n");
}

static int run_env(void) {
  char path[256];
  struct stat st;
  if (wali_envfile(path, sizeof path) == 0) {
    out("no environment\n");
    return 0;
  }
  // What wali-musl does at startup: access, open, fstat, mmap, close.
  if (sys_access(path, 4) != 0) return 2;
  long fd = sys_open(path, 0, 0);
  if (fd < 0 || sys_fstat((int)fd, &st) != 0) return 3;
  long at = sys_mmap(0, (u32)st.st_size, PROT_READ | PROT_WRITE, MAP_PRIVATE, (int)fd, 0);
  if (at < 0) return 4;
  sys_close((int)fd);
  sys_write(1, (void *)(u32)at, (u32)st.st_size);
  return sys_munmap((void *)(u32)at, (u32)st.st_size) == 0 ? 0 : 5;
}

static int run_cat(const char *path) {
  char buffer[4096];
  long fd = sys_open(path, 0, 0);
  if (fd < 0) {
    say("open", fd);
    return 1;
  }
  for (long got; (got = sys_read((int)fd, buffer, sizeof buffer)) > 0;) sys_write(1, buffer, (u32)got);
  return (int)sys_close((int)fd);
}

static int run_stat(const char *path) {
  struct stat st;
  show_stat("stat", sys_stat(path, &st), &st);
  show_stat("lstat", sys_lstat(path, &st), &st);
  long fd = sys_open(path, 0, 0);
  show_stat("fstat", fd < 0 ? fd : sys_fstat((int)fd, &st), &st);
  return 0;
}

static int run_files(void) {
  char buffer[1024];
  say("mkdir", sys_mkdir("d", 0755));
  long fd = sys_open("d/a", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  say("create", fd < 0 ? fd : 0);
  struct iovec parts[2] = {{"hello ", 6}, {"world\n", 6}};
  say("writev", sys_writev((int)fd, parts, 2));
  say("pwrite", sys_pwrite64((int)fd, "J", 1, 0));
  say("close", sys_close((int)fd));
  say("rename", sys_rename("d/a", "d/b"));
  say("symlink", sys_symlink("b", "d/l"));
  long linked = sys_readlink("d/l", buffer, sizeof buffer);
  say("readlink", linked);
  fd = sys_open("d/l", 0, 0);
  say("seek", sys_lseek((int)fd, 6, 0));
  long got = sys_read((int)fd, buffer, sizeof buffer);
  out("read ");
  sys_write(1, buffer, got < 0 ? 0 : (u32)got);
  say("pread", sys_pread64((int)fd, buffer, 5, 0));
  sys_write(1, buffer, 5);
  out("\n");
  sys_close((int)fd);
  // The two pairs of flags x86-64 and the kernel number differently.
  say("O_DIRECTORY on a file", sys_open("d/b", O_DIRECTORY, 0));
  say("O_NOFOLLOW on a link", sys_open("d/l", O_NOFOLLOW, 0));
  fd = sys_open("d", O_DIRECTORY | O_CLOEXEC, 0);
  say("O_DIRECTORY on a directory", fd < 0 ? fd : 0);
  long filled = sys_getdents64((int)fd, buffer, sizeof buffer);
  for (long at = 0; at < filled;) {
    struct dirent64 *entry = (struct dirent64 *)(buffer + at);
    out("entry ");
    num(entry->d_type);
    out(" ");
    out(entry->d_name);
    out("\n");
    at += entry->d_reclen;
  }
  sys_close((int)fd);
  say("access missing", sys_access("d/missing", 0));
  say("unlink", sys_unlink("d/l") + sys_unlink("d/b"));
  say("rmdir", sys_rmdir("d"));
  return 0;
}

static int run_pipe(void) {
  int ends[2];
  char buffer[16];
  struct pollfd waiting = {0, POLLIN, 0};
  say("pipe2", sys_pipe2(ends, O_CLOEXEC));
  waiting.fd = ends[0];
  say("poll empty", sys_poll(&waiting, 1, 0));
  say("dup2", sys_dup2(ends[1], 9) == 9);
  say("write", sys_write(9, "ping", 4));
  say("poll ready", sys_poll(&waiting, 1, -1));
  say("revents", waiting.revents);
  long got = sys_read(ends[0], buffer, sizeof buffer);
  sys_write(1, buffer, got < 0 ? 0 : (u32)got);
  out("\n");
  return 0;
}

static int zeros(const unsigned char *at, u32 length) {
  for (u32 index = 0; index < length; index += 1) if (at[index] != 0) return 0;
  return 1;
}

static int run_mem(const char *path) {
  long first = sys_mmap(0, 3 * PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  unsigned char *a = (unsigned char *)(u32)first;
  say("mapped", first > 0 && first % PAGE == 0);
  say("fresh pages are zero", zeros(a, 3 * PAGE));
  memset(a, 0x5a, 3 * PAGE);
  say("munmap", sys_munmap(a, 3 * PAGE));
  long second = sys_mmap(0, 3 * PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  say("reused pages are zero", second > 0 && zeros((unsigned char *)(u32)second, 3 * PAGE));
  unsigned char *b = (unsigned char *)(u32)second;
  b[0] = 7, b[3 * PAGE - 1] = 9;
  // Another mapping right after it, so growing in place is impossible.
  long wall = sys_mmap(0, PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  say("mremap in place refused", sys_mremap(b, 3 * PAGE, 64 * PAGE, 0, 0));
  long moved = sys_mremap(b, 3 * PAGE, 64 * PAGE, MREMAP_MAYMOVE, 0);
  unsigned char *c = (unsigned char *)(u32)moved;
  say("mremap moved", moved > 0 && moved != second);
  say("mremap kept the data", c[0] == 7 && c[3 * PAGE - 1] == 9 && zeros(c + 3 * PAGE, 61 * PAGE));
  say("mremap shrink", sys_mremap(c, 64 * PAGE, PAGE, 0, 0) == moved);
  say("munmap unaligned", sys_munmap(c + 1, PAGE));
  say("munmap", sys_munmap(c, PAGE) + sys_munmap((void *)(u32)wall, PAGE));
  say("brk does not move", sys_brk(0) == sys_brk((void *)(u32)(sys_brk(0) + PAGE)));
  long fd = sys_open(path, 0, 0);
  long file = sys_mmap(0, 2 * PAGE, PROT_READ, MAP_PRIVATE, (int)fd, 0);
  out("file mapping ");
  if (file > 0) sys_write(1, (void *)(u32)file, length_of((char *)(u32)file));
  say("shared writable file mapping", sys_mmap(0, PAGE, PROT_READ | PROT_WRITE, 1, (int)fd, 0));
  say("mapping a closed descriptor", sys_mmap(0, PAGE, PROT_READ, MAP_PRIVATE, 99, 0));
  return 0;
}

static volatile int taken;
static void on_signal(int signal) {
  taken = signal;
  say("handler", signal);
}
static void on_info(int signal, int *info, void *context) {
  taken = signal;
  say("info handler", signal);
  say("si_signo", info == 0 ? -1 : info[0]);
  say("context", context != 0);
}

static int run_signal(void) {
  struct k_sigaction action = {on_signal, 0, 0, {0, 0}};
  struct k_sigaction old = {0, 0, 0, {0, 0}};
  u64 mask = 1ul << (SIGUSR2 - 1);
  u64 pending = 0;
  int self = (int)sys_getpid();
  say("sigaction", sys_rt_sigaction(SIGUSR1, &action, &old, 8));
  say("old handler is default", old.handler == 0);
  say("kill", sys_kill(self, SIGUSR1));
  say("taken", taken);
  say("sigaction again", sys_rt_sigaction(SIGUSR1, 0, &old, 8));
  say("old handler is ours", old.handler == on_signal);

  say("block", sys_rt_sigprocmask(SIG_BLOCK, &mask, 0, 8));
  action.handler = (void (*)(int))on_info;
  action.flags = SA_SIGINFO;
  say("sigaction", sys_rt_sigaction(SIGUSR2, &action, 0, 8));
  taken = 0;
  say("kill", sys_kill(self, SIGUSR2));
  say("taken while blocked", taken);
  sys_rt_sigpending(&pending, 8);
  say("pending", (pending & mask) != 0);
  say("unblock", sys_rt_sigprocmask(SIG_UNBLOCK, &mask, 0, 8));
  say("taken", taken);

  // wali-musl's SIG_IGN; 1 is a function table index like any other.
  action.handler = (void (*)(int))-2;
  action.flags = 0;
  say("ignore", sys_rt_sigaction(SIGTERM, &action, 0, 8));
  say("kill ignored", sys_kill(self, SIGTERM));
  action.handler = 0;
  say("default", sys_rt_sigaction(SIGTERM, &action, 0, 8));
  say("bad signal", sys_rt_sigaction(99, &action, 0, 8));
  out("dying\n");
  sys_kill(self, SIGTERM);
  out("survived\n");
  return 0;
}

static int run_time(void) {
  struct timespec before, after, real, nap = {0, 20000000};
  say("monotonic", sys_clock_gettime(1, &before));
  say("nanosleep", sys_nanosleep(&nap, 0));
  sys_clock_gettime(1, &after);
  long elapsed = (after.tv_sec - before.tv_sec) * 1000000000 + after.tv_nsec - before.tv_nsec;
  say("slept at least 20 ms", elapsed >= 20000000);
  sys_clock_gettime(0, &real);
  say("realtime", real.tv_sec);
  return 0;
}

static int run_ids(void) {
  char buffer[65 * 6];
  say("pid", sys_getpid());
  say("ppid", sys_getppid());
  say("uid", sys_getuid());
  long length = sys_getcwd(buffer, sizeof buffer);
  out("cwd ");
  out(length < 0 ? "?" : buffer);
  say("", length);
  say("getcwd too small", sys_getcwd(buffer, 2));
  say("chdir", sys_chdir("/"));
  sys_getcwd(buffer, sizeof buffer);
  out("cwd ");
  out(buffer);
  out("\n");
  say("uname", sys_uname(buffer));
  out("sysname ");
  out(buffer);
  out("\nmachine ");
  out(buffer + 65 * 4);
  out("\n");
  return 0;
}

static int run_more(void) {
  char buffer[64];
  struct stat st;
  int ends[2];
  say("mkdirat", sys_mkdirat(AT_FDCWD, "m", 0755));
  long dir = sys_open("m", O_DIRECTORY, 0);
  long fd = sys_openat((int)dir, "a", O_RDWR | O_CREAT, 0600);
  say("openat", fd < 0 ? fd : 0);
  say("write", sys_write((int)fd, "0123456789", 10));
  say("ftruncate", sys_ftruncate((int)fd, 4));
  char first[2], second[8];
  struct iovec parts[2] = {{first, 2}, {second, 8}};
  say("seek", sys_lseek((int)fd, 0, 0));
  say("readv", sys_readv((int)fd, parts, 2));
  sys_write(1, first, 2);
  sys_write(1, second, 2);
  out("\n");
  say("fchmodat", sys_fchmodat((int)dir, "a", 0640));
  struct timespec times[2] = {{1000, 5}, {2000000000, 123456789}};
  say("utimensat", sys_utimensat((int)dir, "a", times, 0));
  say("linkat", sys_linkat((int)dir, "a", (int)dir, "b", 0));
  say("newfstatat", sys_newfstatat((int)dir, "b", &st, 0));
  show_stat("linked", 0, &st);
  say("atime", st.st_atim.tv_sec * 10 + st.st_atim.tv_nsec);
  say("symlinkat", sys_symlinkat("a", (int)dir, "l"));
  say("newfstatat nofollow is a link", sys_newfstatat((int)dir, "l", &st, AT_SYMLINK_NOFOLLOW) == 0 && (st.st_mode & 0170000) == 0120000);
  say("readlinkat", sys_readlinkat((int)dir, "l", buffer, sizeof buffer));
  say("renameat", sys_renameat((int)dir, "b", (int)dir, "c"));
  say("faccessat", sys_faccessat((int)dir, "c", 4));
  say("faccessat missing", sys_faccessat((int)dir, "b", 0));
  say("fchdir", sys_fchdir((int)dir));
  say("unlink in the new directory", sys_unlink("a") + sys_unlink("c") + sys_unlink("l"));
  say("fchdir back", sys_chdir(".."));
  say("unlinkat directory", sys_unlinkat(AT_FDCWD, "m", AT_REMOVEDIR));
  sys_close((int)fd);
  sys_close((int)dir);

  sys_pipe2(ends, 0);
  long flags = sys_fcntl(ends[0], F_GETFL, 0);
  say("F_SETFL", sys_fcntl(ends[0], F_SETFL, flags | O_NONBLOCK));
  say("F_GETFL has O_NONBLOCK", (sys_fcntl(ends[0], F_GETFL, 0) & O_NONBLOCK) != 0);
  say("read would block", sys_read(ends[0], buffer, 1));
  say("F_DUPFD_CLOEXEC", sys_fcntl(ends[1], F_DUPFD_CLOEXEC, 20));
  sys_write(20, "abc", 3);
  int ready = -1;
  say("FIONREAD", sys_ioctl(ends[0], FIONREAD, &ready));
  say("readable", ready);
  say("TIOCGWINSZ on a pipe", sys_ioctl(ends[0], TIOCGWINSZ, buffer));
  say("ioctl unknown", sys_ioctl(ends[0], 0x1234, buffer));
  struct pollfd waiting = {ends[1], POLLIN, 0};
  struct timespec brief = {0, 1000000};
  say("ppoll times out", sys_ppoll(&waiting, 1, &brief, 0, 8));

  u64 limit[2] = {0, 0}, same_limit[2] = {1, 1};
  say("getrlimit", sys_getrlimit(RLIMIT_NOFILE, limit));
  say("prlimit64", sys_prlimit64(0, RLIMIT_NOFILE, 0, same_limit));
  say("limits agree", limit[0] == same_limit[0] && limit[1] == same_limit[1] && limit[0] > 0);
  unsigned char random[32];
  memset(random, 0, sizeof random);
  say("getrandom", sys_getrandom(random, sizeof random, 0));
  say("random is not zeros", !zeros(random, sizeof random));
  int status = 0;
  say("wait4 without children", sys_wait4(-1, &status, 0, 0));
  int word = 5;
  say("futex wake", sys_futex(&word, FUTEX_WAKE, 1, 0, 0, 0));
  say("futex wait on another value", sys_futex(&word, FUTEX_WAIT, 4, 0, 0, 0));
  say("futex wait times out", sys_futex(&word, FUTEX_WAIT, 5, &brief, 0, 0));
  struct timespec res = {-1, -1};
  long day[2] = {0, 0};
  say("clock_getres", sys_clock_getres(1, &res));
  say("resolution is under a second", res.tv_sec == 0 && res.tv_nsec > 0);
  say("gettimeofday", sys_gettimeofday(day, 0));
  say("microseconds in range", day[0] > 1700000000 && day[1] >= 0 && day[1] < 1000000);
  say("umask", sys_umask(027));
  say("umask again", sys_umask(022));
  int stack[3] = {-1, -1, -1};
  say("sigaltstack", sys_sigaltstack(0, stack));
  say("no alternate stack", stack[1]);
  return 0;
}

static int run(void) {
  const char *command = argc > 1 ? argv[1] : "";
  if (same(command, "args")) {
    for (int index = 2; index < argc; index += 1) out(argv[index]), out("\n");
    return 0;
  }
  if (same(command, "env")) return run_env();
  if (same(command, "cat")) return run_cat(argv[2]);
  if (same(command, "stat")) return run_stat(argv[2]);
  if (same(command, "files")) return run_files();
  if (same(command, "pipe")) return run_pipe();
  if (same(command, "mem")) return run_mem(argv[2]);
  if (same(command, "signal")) return run_signal();
  if (same(command, "time")) return run_time();
  if (same(command, "ids")) return run_ids();
  if (same(command, "more")) return run_more();
  if (same(command, "exit")) return (int)sys_exit_group(argv[2][0] - '0');
  if (same(command, "enosys")) {
    say("fork", sys_fork());
    return 0;
  }
  if (same(command, "fault")) {
    say("write from outside the memory", sys_write(1, (void *)0xfffffff0u, 64));
    say("stat into outside the memory", sys_stat("/", (void *)0xfffffff0u));
    return 0;
  }
  if (same(command, "spin")) {
    out("spinning\n");
    for (volatile u64 turns = 0;; turns += 1) continue;
  }
  out("usage: probe <command>\n");
  return 2;
}

__attribute__((export_name("_start"))) void _start(void) {
  if (wali_init() != 0) wali_proc_exit(70);
  argc = wali_argc();
  if (argc > MAX_ARGS) argc = MAX_ARGS;
  for (int index = 0; index < argc; index += 1) {
    if (wali_argv_len(index) >= ARG_ROOM) wali_proc_exit(71);
    wali_copy_argv(argv[index], index);
  }
  wali_proc_exit(run());
}
