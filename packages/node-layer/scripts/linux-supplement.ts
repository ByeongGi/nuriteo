// Linux values that packages/protocol/syscalls.json does not carry yet. Each group names its
// upstream definition. generate-node-data.ts refuses a name the table also defines, so once the
// kernel table gains a group, the table wins and the entry here must be deleted.

/** include/uapi/asm-generic/signal.h, the numbering aarch64 uses. */
export const SIGNALS = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGIOT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9,
  SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGSTKFLT: 16, SIGCHLD: 17,
  SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25,
  SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPOLL: 29, SIGPWR: 30, SIGSYS: 31
} as const;

/** include/uapi/asm-generic/errno.h aliases that resolve to another errno. */
export const ERRNO_ALIASES = { EWOULDBLOCK: "EAGAIN", EDEADLOCK: "EDEADLK", ENOTSUP: "EOPNOTSUPP" } as const;

/** include/uapi/linux/stat.h permission bits. */
export const MODE_BITS = {
  S_IRWXU: 0o700, S_IRUSR: 0o400, S_IWUSR: 0o200, S_IXUSR: 0o100,
  S_IRWXG: 0o70, S_IRGRP: 0o40, S_IWGRP: 0o20, S_IXGRP: 0o10,
  S_IRWXO: 0o7, S_IROTH: 0o4, S_IWOTH: 0o2, S_IXOTH: 0o1
} as const;

/** glibc bits/dlfcn.h for aarch64. dlopen itself is not supported; Node reports the values. */
export const DLOPEN = { RTLD_LAZY: 1, RTLD_NOW: 2, RTLD_GLOBAL: 0x100, RTLD_LOCAL: 0, RTLD_DEEPBIND: 8 } as const;
