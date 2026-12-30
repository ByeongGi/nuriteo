<!-- 이 파일은 tooling/generators/generate-elf-status.ts가 만든다. 손으로 고치지 않는다. 출처: packages/process-runtime/src/elf/host.ts의 호출 표, packages/protocol/syscalls.json. -->

# riscv64 리눅스 시스템 콜 지원 현황

riscv64 리눅스 프로그램이 부르는 시스템 콜마다 여기서 무엇을 받는지 적은 표다. `pnpm generate:elf-status`가 만들고 `pnpm check:elf-status`가 최신인지 확인한다.

- **커널**: 실행기가 가상 커널에 넘기고 커널이 처리한다. 비고는 커널의 호출 표가 적은 제한이다.
- **실행기**: 가상 커널에 그 호출이 없고 실행기(ELF 호스트)가 처리한다. 메모리 호출(`mmap`, `brk`)과 프로세스를 만드는 호출(`clone`, `execve`)이 그렇고, 다른 호출 여럿으로 풀어 하는 것(`sendfile`, `splice`)과 아무 일도 하지 않고 성공하는 것(`mlock`, `readahead`)도 여기에 든다.
- **없음**: `ENOSYS`다.

| 받는 것 | 호출 수 |
|---|---|
| 커널 | 224 |
| 실행기 | 39 |
| 없음 | 57 |

## 시스템 콜

| 번호 | 이름 | 받는 것 | 비고 |
|---|---|---|---|
| 0 | `io_setup` | 커널 | an AIO context for nr_events under id, which is the address of a page the caller mapped for it: Linux's id is an address that libaio reads |
| 1 | `io_destroy` | 커널 | removes the context; whoever waits for its events gets EINVAL |
| 2 | `io_submit` | 커널 | the caller has done the operations: events are the finished struct io_event, 32 bytes each, to queue. Returns the room left; with no events it only asks |
| 3 | `io_cancel` | 실행기 |  |
| 4 | `io_getevents` | 커널 | struct io_event, 32 bytes each, as many as fit in events; waits for min_nr of them or for the timeout, which is relative. Returns the bytes written, 32 an event |
| 5 | `setxattr` | 커널 | sets an attribute in user.*, or as root in trusted.* and security.*; system.* is EOPNOTSUPP. Attributes are kept in memory, not in the stores |
| 6 | `lsetxattr` | 커널 | sets an attribute in user.*, or as root in trusted.* and security.*; system.* is EOPNOTSUPP. Attributes are kept in memory, not in the stores of a symbolic link itself |
| 7 | `fsetxattr` | 커널 | sets an attribute in user.*, or as root in trusted.* and security.*; system.* is EOPNOTSUPP. Attributes are kept in memory, not in the stores of an open file |
| 8 | `getxattr` | 커널 | reads an attribute; a size of 0 asks for its length |
| 9 | `lgetxattr` | 커널 | reads an attribute of a symbolic link itself; a size of 0 asks for its length |
| 10 | `fgetxattr` | 커널 | reads an attribute of an open file; a size of 0 asks for its length |
| 11 | `listxattr` | 커널 | the attribute names, each ended by a NUL; a size of 0 asks for their length |
| 12 | `llistxattr` | 커널 | the attribute names of a symbolic link itself, each ended by a NUL; a size of 0 asks for their length |
| 13 | `flistxattr` | 커널 | the attribute names of an open file, each ended by a NUL; a size of 0 asks for their length |
| 14 | `removexattr` | 커널 | removes an attribute |
| 15 | `lremovexattr` | 커널 | removes an attribute of a symbolic link itself |
| 16 | `fremovexattr` | 커널 | removes an attribute of an open file |
| 17 | `getcwd` | 커널 |  |
| 18 | `lookup_dcookie` | 없음 |  |
| 19 | `eventfd2` | 커널 |  |
| 20 | `epoll_create1` | 커널 |  |
| 21 | `epoll_ctl` | 커널 |  |
| 22 | `epoll_pwait` | 커널 |  |
| 23 | `dup` | 커널 |  |
| 24 | `dup3` | 커널 |  |
| 25 | `fcntl` | 커널 |  |
| 26 | `inotify_init1` | 커널 |  |
| 27 | `inotify_add_watch` | 커널 |  |
| 28 | `inotify_rm_watch` | 커널 |  |
| 29 | `ioctl` | 커널 |  |
| 30 | `ioprio_set` | 커널 | kept and reported, with no effect on I/O, and inherited by a child. The real-time class needs CAP_SYS_ADMIN or CAP_SYS_NICE; another user's process needs CAP_SYS_NICE |
| 31 | `ioprio_get` | 커널 | the I/O priority of the process, group or user named; of several, the best. One that set none has 0 (IOPRIO_CLASS_NONE) |
| 32 | `flock` | 커널 | a lock on the whole file that the open file description owns: descriptors made by dup and fork share it, and it goes when the last of them closes. Apart from fcntl's record locks, as on Linux |
| 33 | `mknodat` | 커널 | a regular file, a FIFO or a socket node; a character device only for root; block devices and directories are EPERM |
| 34 | `mkdirat` | 커널 |  |
| 35 | `unlinkat` | 커널 |  |
| 36 | `symlinkat` | 커널 |  |
| 37 | `linkat` | 커널 |  |
| 38 | `renameat` | 없음 |  |
| 39 | `umount2` | 커널 | by a process with CAP_SYS_ADMIN: takes away a filesystem that mount put there. EBUSY while a file of it is open or a process is in it, unless MNT_DETACH, and for the filesystems the kernel started with; EINVAL for what is no mount |
| 40 | `mount` | 커널 | by a process with CAP_SYS_ADMIN: a new tmpfs (or ramfs) on a directory, with mode, uid and gid from the options; its size is not limited. MS_RDONLY, MS_NOSUID, MS_NODEV and MS_NOEXEC are kept and MS_REMOUNT changes them: a read-only mount refuses every change with EROFS, and does not become one (EBUSY) while a file of it is open for writing. A change of propagation succeeds. A second proc, sysfs, devtmpfs or devpts is EBUSY, a bind mount and a move EINVAL, another type ENODEV |
| 41 | `pivot_root` | 커널 |  |
| 42 | `nfsservctl` | 없음 |  |
| 43 | `statfs` | 커널 |  |
| 44 | `fstatfs` | 커널 |  |
| 45 | `truncate` | 실행기 |  |
| 46 | `ftruncate` | 커널 |  |
| 47 | `fallocate` | 커널 | mode 0 grows the file to offset + len; FALLOC_FL_KEEP_SIZE alone does nothing, since no space is reserved; FALLOC_FL_PUNCH_HOLE and FALLOC_FL_ZERO_RANGE write zeros; other modes are EOPNOTSUPP |
| 48 | `faccessat` | 커널 |  |
| 49 | `chdir` | 커널 |  |
| 50 | `fchdir` | 커널 |  |
| 51 | `chroot` | 커널 |  |
| 52 | `fchmod` | 커널 |  |
| 53 | `fchmodat` | 커널 |  |
| 54 | `fchownat` | 커널 |  |
| 55 | `fchown` | 커널 |  |
| 56 | `openat` | 커널 |  |
| 57 | `close` | 커널 |  |
| 58 | `vhangup` | 없음 |  |
| 59 | `pipe2` | 커널 |  |
| 60 | `quotactl` | 없음 |  |
| 61 | `getdents64` | 커널 |  |
| 62 | `lseek` | 커널 |  |
| 63 | `read` | 커널 |  |
| 64 | `write` | 커널 |  |
| 65 | `readv` | 커널 |  |
| 66 | `writev` | 커널 |  |
| 67 | `pread64` | 커널 |  |
| 68 | `pwrite64` | 커널 |  |
| 69 | `preadv` | 커널 |  |
| 70 | `pwritev` | 커널 |  |
| 71 | `sendfile` | 실행기 |  |
| 72 | `pselect6` | 실행기 |  |
| 73 | `ppoll` | 커널 |  |
| 74 | `signalfd4` | 커널 | fd -1 makes a descriptor read as signalfd_siginfo records of the pending signals in mask; another fd must be a signalfd, whose mask is replaced |
| 75 | `vmsplice` | 실행기 |  |
| 76 | `splice` | 실행기 |  |
| 77 | `tee` | 커널 | copies what the pipe fd_in holds to the pipe fd_out and leaves it there; waits for data and for room unless SPLICE_F_NONBLOCK or O_NONBLOCK |
| 78 | `readlinkat` | 커널 |  |
| 79 | `newfstatat` | 커널 |  |
| 80 | `fstat` | 커널 |  |
| 81 | `sync` | 커널 |  |
| 82 | `fsync` | 커널 |  |
| 83 | `fdatasync` | 커널 |  |
| 84 | `sync_file_range` | 커널 | checks its arguments and the kind of file; when data reaches storage is the store's to decide |
| 85 | `timerfd_create` | 커널 | a timer read as a count of expirations; CLOCK_REALTIME, CLOCK_MONOTONIC and CLOCK_BOOTTIME |
| 86 | `timerfd_settime` | 커널 | TFD_TIMER_ABSTIME sets an absolute time on the timer's clock; with TFD_TIMER_CANCEL_ON_SET as well, on a wall clock, a read fails with ECANCELED once the wall clock was set |
| 87 | `timerfd_gettime` | 커널 | the time left and the interval |
| 88 | `utimensat` | 커널 |  |
| 89 | `acct` | 없음 |  |
| 90 | `capget` | 커널 | the capability sets of a process as three 64-bit sets: effective, permitted, inheritable. Linux's versioned header and 32-bit halves are the caller's to make |
| 91 | `capset` | 커널 | replaces the caller's capability sets, which only gives capabilities up: pid is 0 or the caller. The sets are the process's, not the thread's |
| 92 | `personality` | 커널 | sets the execution domain unless it is 0xffffffff; kept and inherited, with no effect on how programs run |
| 93 | `exit` | 커널 |  |
| 94 | `exit_group` | 커널 |  |
| 95 | `waitid` | 커널 |  |
| 96 | `set_tid_address` | 커널 |  |
| 97 | `unshare` | 커널 | CLONE_NEWUTS, CLONE_NEWIPC, CLONE_NEWNS and CLONE_NEWPID, by a thread with CAP_SYS_ADMIN: a new UTS namespace has the names of the old, a new IPC namespace is empty, a new mount namespace is a copy of the mounts, and after CLONE_NEWPID (once, in a process of one thread) the children start in a new PID namespace, the first as its pid 1. The other namespaces are not made (EINVAL, as a kernel built without them). CLONE_FS, CLONE_FILES and the flags of what threads share do nothing in a process of one thread and are EINVAL in one of several |
| 98 | `futex` | 커널 | uaddr and uaddr2 point at nuriteo_futex_word records holding the guest address the key names and the word value the runner read; the kernel compares that value with val (val3 for FUTEX_CMP_REQUEUE) and fails with EAGAIN on a mismatch |
| 99 | `set_robust_list` | 실행기 |  |
| 100 | `get_robust_list` | 실행기 |  |
| 101 | `nanosleep` | 커널 |  |
| 102 | `getitimer` | 커널 |  |
| 103 | `setitimer` | 커널 |  |
| 104 | `kexec_load` | 없음 |  |
| 105 | `init_module` | 없음 |  |
| 106 | `delete_module` | 없음 |  |
| 107 | `timer_create` | 커널 |  |
| 108 | `timer_gettime` | 커널 |  |
| 109 | `timer_getoverrun` | 커널 |  |
| 110 | `timer_settime` | 커널 |  |
| 111 | `timer_delete` | 커널 |  |
| 112 | `clock_settime` | 커널 | CLOCK_REALTIME only, by a process with CAP_SYS_TIME: the wall clock of this kernel, not of the host. Timers set to an absolute wall time move with it |
| 113 | `clock_gettime` | 커널 |  |
| 114 | `clock_getres` | 커널 |  |
| 115 | `clock_nanosleep` | 커널 |  |
| 116 | `syslog` | 커널 | the kernel log: one line written at boot. Reading all of it and asking its size are for anyone, the rest for CAP_SYSLOG. A read that would wait for a message returns 0 |
| 117 | `ptrace` | 없음 |  |
| 118 | `sched_setparam` | 커널 | keeps the priority of a thread under its policy. Linux passes it in a sched_param |
| 119 | `sched_setscheduler` | 커널 | keeps the policy and priority of a thread; real-time policies are for root. Linux passes the priority in a sched_param |
| 120 | `sched_getscheduler` | 커널 | the policy of a thread |
| 121 | `sched_getparam` | 커널 | the priority of a thread, as a sched_param |
| 122 | `sched_setaffinity` | 커널 | keeps the CPUs of the mask that exist as what sched_getaffinity and getcpu report; a mask with none of them is EINVAL |
| 123 | `sched_getaffinity` | 커널 |  |
| 124 | `sched_yield` | 커널 | returns at once: the host schedules the workers |
| 125 | `sched_get_priority_max` | 커널 | 99 for the real-time policies and 0 for the others |
| 126 | `sched_get_priority_min` | 커널 | 1 for the real-time policies and 0 for the others |
| 127 | `sched_rr_get_interval` | 커널 | always 100 ms |
| 128 | `restart_syscall` | 없음 |  |
| 129 | `kill` | 커널 |  |
| 130 | `tkill` | 커널 |  |
| 131 | `tgkill` | 커널 |  |
| 132 | `sigaltstack` | 커널 |  |
| 133 | `rt_sigsuspend` | 커널 |  |
| 134 | `rt_sigaction` | 커널 |  |
| 135 | `rt_sigprocmask` | 커널 |  |
| 136 | `rt_sigpending` | 커널 |  |
| 137 | `rt_sigtimedwait` | 커널 |  |
| 138 | `rt_sigqueueinfo` | 커널 | sends a signal with the siginfo given (sigqueue); to another process only with a negative si_code other than SI_TKILL |
| 139 | `rt_sigreturn` | 실행기 |  |
| 140 | `setpriority` | 커널 | sets the nice value; a user may lower it only as far as RLIMIT_NICE allows. The value changes nothing about when the process runs |
| 141 | `getpriority` | 커널 | 20 less the lowest nice value of the processes named, as the Linux system call returns it |
| 142 | `reboot` | 커널 | by a process with CAP_SYS_BOOT, with the magic numbers of Linux. RESTART, RESTART2, HALT and POWER_OFF end every process with SIGKILL, as they end the processes of a container; nothing starts them again. CAD_ON and CAD_OFF do nothing. KEXEC, SW_SUSPEND and unknown commands are EINVAL |
| 143 | `setregid` | 커널 |  |
| 144 | `setgid` | 커널 |  |
| 145 | `setreuid` | 커널 |  |
| 146 | `setuid` | 커널 |  |
| 147 | `setresuid` | 커널 |  |
| 148 | `getresuid` | 커널 |  |
| 149 | `setresgid` | 커널 |  |
| 150 | `getresgid` | 커널 |  |
| 151 | `setfsuid` | 커널 | the user that file access is checked as; follows the effective user whenever that changes. Returns the previous one whether or not it changed |
| 152 | `setfsgid` | 커널 | the group that file access is checked as |
| 153 | `times` | 커널 |  |
| 154 | `setpgid` | 커널 |  |
| 155 | `getpgid` | 커널 |  |
| 156 | `getsid` | 커널 |  |
| 157 | `setsid` | 커널 |  |
| 158 | `getgroups` | 커널 |  |
| 159 | `setgroups` | 커널 |  |
| 160 | `uname` | 커널 |  |
| 161 | `sethostname` | 커널 | at most 64 bytes, by a process with CAP_SYS_ADMIN; uname reports it |
| 162 | `setdomainname` | 커널 | at most 64 bytes, by a process with CAP_SYS_ADMIN; uname reports it |
| 163 | `getrlimit` | 커널 |  |
| 164 | `setrlimit` | 커널 |  |
| 165 | `getrusage` | 커널 | CPU time of the process, its waited-for children or the calling thread, as user time, and for the process or the thread the times it waited in a call (ru_nvcsw); the other fields are zero |
| 166 | `umask` | 커널 |  |
| 167 | `prctl` | 커널 | PR_SET_PDEATHSIG, PR_GET_PDEATHSIG (returned, not stored), PR_GET_DUMPABLE, PR_SET_DUMPABLE, PR_GET_KEEPCAPS, PR_SET_KEEPCAPS, PR_CAPBSET_READ, PR_CAPBSET_DROP, PR_GET_SECUREBITS, PR_GET_SECCOMP, PR_SET_SECCOMP (strict mode; a filter goes through seccomp), PR_SET_CHILD_SUBREAPER, PR_GET_CHILD_SUBREAPER (returned, not stored), PR_SET_NO_NEW_PRIVS, PR_GET_NO_NEW_PRIVS, PR_CAP_AMBIENT (there is no ambient set); other options are EINVAL |
| 168 | `getcpu` | 커널 | the first CPU the caller may run on, and node 0 |
| 169 | `gettimeofday` | 커널 |  |
| 170 | `settimeofday` | 커널 | struct timeval; no bytes for none. The timezone comes apart, with whether there is one, and is kept for gettimeofday |
| 171 | `adjtimex` | 커널 | struct timex in and out. Reading is for anyone; changes need CAP_SYS_TIME. ADJ_SETOFFSET steps the clock; the clock is never slewed |
| 172 | `getpid` | 커널 |  |
| 173 | `getppid` | 커널 |  |
| 174 | `getuid` | 커널 |  |
| 175 | `geteuid` | 커널 |  |
| 176 | `getgid` | 커널 |  |
| 177 | `getegid` | 커널 |  |
| 178 | `gettid` | 커널 |  |
| 179 | `sysinfo` | 커널 |  |
| 180 | `mq_open` | 커널 | a POSIX message queue by name, without the leading slash; the descriptor closes on exec. attr is struct mq_attr; no bytes for none |
| 181 | `mq_unlink` | 커널 | removes the name; the queue lasts until its descriptors close |
| 182 | `mq_timedsend` | 커널 | waits for room until the wall-clock time, unless O_NONBLOCK |
| 183 | `mq_timedreceive` | 커널 | the oldest message of the highest priority |
| 184 | `mq_notify` | 커널 | registers the caller to be told once of a message on the empty queue, by a signal, by a cookie on a netlink socket (SIGEV_THREAD, with the 32 bytes of the cookie after the sigevent) or not at all; no bytes for none |
| 185 | `mq_getsetattr` | 커널 | struct mq_attr; only O_NONBLOCK changes; no bytes of newattr for none |
| 186 | `msgget` | 커널 | a System V message queue by key, made with IPC_CREAT; IPC_PRIVATE always makes one |
| 187 | `msgctl` | 커널 | IPC_STAT writes a msqid64_ds of 120 bytes to stat, IPC_SET reads one from set, IPC_RMID removes the queue; the argument a command does not use is ignored; IPC_INFO and MSG_INFO write a msginfo (32 bytes) and return the highest id in use; MSG_STAT and MSG_STAT_ANY are IPC_STAT that returns the id, for an index, which is an id here |
| 188 | `msgrcv` | 커널 | returns the length of the text; the type comes apart from it, as in msgsnd. MSG_COPY is not supported |
| 189 | `msgsnd` | 커널 | the message is its type and its text apart: Linux's msgp points at a long followed by the text. Waits while the queue is full unless IPC_NOWAIT |
| 190 | `semget` | 커널 | a System V semaphore set by key; a set has at most 256 semaphores |
| 191 | `semctl` | 커널 | returns the value GETVAL, GETPID, GETNCNT and GETZCNT ask for, else 0. set carries what the command reads: the int of SETVAL, the unsigned shorts of SETALL, the semid64_ds of IPC_SET. out receives the semid64_ds of IPC_STAT (88 bytes) or the unsigned shorts of GETALL; IPC_INFO and SEM_INFO write a seminfo (40 bytes) and return the highest id in use; SEM_STAT and SEM_STAT_ANY are IPC_STAT that returns the id |
| 192 | `semtimedop` | 커널 | as semop, giving up with EAGAIN after timeout |
| 193 | `semop` | 커널 | sops is nsops sembuf records of 6 bytes, size their bytes; waits until every operation can be done at once |
| 194 | `shmget` | 커널 | a System V shared memory segment by key. The kernel maps no memory: a segment is an unnamed file, and a runner maps it as it maps files |
| 195 | `shmctl` | 커널 | IPC_STAT writes a shmid64_ds of 112 bytes to stat, IPC_SET reads one from set, IPC_RMID removes the segment once nothing is attached; SHM_LOCK and SHM_UNLOCK do nothing; IPC_INFO writes a shminfo64 (72 bytes), SHM_INFO a shm_info (48), and they return the highest id in use; SHM_STAT and SHM_STAT_ANY are IPC_STAT that returns the id |
| 196 | `shmat` | 커널 | counts an attachment of the caller's process and returns a descriptor of the segment's file, read-only with SHM_RDONLY, for the runner to map; Linux takes an address and returns one |
| 197 | `shmdt` | 커널 | ends one attachment of the caller's process to the segment; Linux takes the address |
| 198 | `socket` | 커널 | AF_UNIX, AF_INET and AF_INET6, stream and datagram; AF_NETLINK with NETLINK_ROUTE, which answers the dumps of links (RTM_GETLINK) and addresses (RTM_GETADDR) that getifaddrs makes and a link asked for by index, and says EOPNOTSUPP to the rest |
| 199 | `socketpair` | 커널 |  |
| 200 | `bind` | 커널 |  |
| 201 | `listen` | 커널 |  |
| 202 | `accept` | 커널 |  |
| 203 | `connect` | 커널 |  |
| 204 | `getsockname` | 커널 |  |
| 205 | `getpeername` | 커널 |  |
| 206 | `sendto` | 커널 |  |
| 207 | `recvfrom` | 커널 |  |
| 208 | `setsockopt` | 커널 |  |
| 209 | `getsockopt` | 커널 |  |
| 210 | `shutdown` | 커널 |  |
| 211 | `sendmsg` | 커널 |  |
| 212 | `recvmsg` | 커널 |  |
| 213 | `readahead` | 실행기 |  |
| 214 | `brk` | 실행기 |  |
| 215 | `munmap` | 실행기 |  |
| 216 | `mremap` | 실행기 |  |
| 217 | `add_key` | 없음 |  |
| 218 | `request_key` | 없음 |  |
| 219 | `keyctl` | 없음 |  |
| 220 | `clone` | 실행기 |  |
| 221 | `execve` | 실행기 |  |
| 222 | `mmap` | 실행기 |  |
| 223 | `fadvise64` | 실행기 |  |
| 224 | `swapon` | 커널 | there is no swap: EPERM without CAP_SYS_ADMIN, and EINVAL with it, as for a file that is no swap area |
| 225 | `swapoff` | 커널 | there is no swap: EPERM without CAP_SYS_ADMIN, and EINVAL with it |
| 226 | `mprotect` | 실행기 |  |
| 227 | `msync` | 실행기 |  |
| 228 | `mlock` | 실행기 |  |
| 229 | `munlock` | 실행기 |  |
| 230 | `mlockall` | 실행기 |  |
| 231 | `munlockall` | 실행기 |  |
| 232 | `mincore` | 실행기 |  |
| 233 | `madvise` | 실행기 |  |
| 234 | `remap_file_pages` | 없음 |  |
| 235 | `mbind` | 없음 |  |
| 236 | `get_mempolicy` | 없음 |  |
| 237 | `set_mempolicy` | 없음 |  |
| 238 | `migrate_pages` | 없음 |  |
| 239 | `move_pages` | 없음 |  |
| 240 | `rt_tgsigqueueinfo` | 커널 | rt_sigqueueinfo to one thread (pthread_sigqueue) |
| 241 | `perf_event_open` | 커널 | Software counters of one thread (PERF_TYPE_SOFTWARE): CPU_CLOCK and TASK_CLOCK count the nanoseconds it ran, CONTEXT_SWITCHES the times it parked, and the faults and migrations stay at zero. read gives the count, then the times and the id the read format asks for; the ioctls ENABLE, DISABLE, RESET and ID work. Here attr is the bytes of the struct perf_event_attr and len their length. Every other event type is ENOENT, as on a machine with no counters: instructions are counted by no one. Sampling is EOPNOTSUPP, a group or PERF_FORMAT_GROUP EINVAL, a counter of every thread (pid -1) EACCES; inherit is not followed |
| 242 | `accept4` | 커널 |  |
| 243 | `recvmmsg` | 실행기 |  |
| 258 | `riscv_hwprobe` | 실행기 |  |
| 259 | `riscv_flush_icache` | 실행기 |  |
| 260 | `wait4` | 커널 |  |
| 261 | `prlimit64` | 커널 | the limits the kernel applies: RLIMIT_NOFILE, RLIMIT_NPROC, RLIMIT_SIGPENDING, RLIMIT_NICE, RLIMIT_FSIZE (SIGXFSZ and EFBIG) and RLIMIT_CPU (SIGXCPU every second past the soft limit, SIGKILL at the hard one); the ELF runner applies RLIMIT_AS and RLIMIT_DATA. The others are kept and returned |
| 262 | `fanotify_init` | 커널 | a fanotify group that reports files by their handles: FAN_REPORT_FID, FAN_REPORT_DIR_FID and FAN_REPORT_NAME, with FAN_REPORT_TID, FAN_UNLIMITED_QUEUE and FAN_UNLIMITED_MARKS for one with CAP_SYS_ADMIN. A group that reports descriptors, which only one with CAP_SYS_ADMIN may make, is ENOSYS; the classes of permission events, FAN_REPORT_PIDFD and FAN_REPORT_TARGET_FID are EINVAL |
| 263 | `fanotify_mark` | 커널 | adds to, takes from or flushes the marks of a fanotify group: on a file or directory, or with FAN_MARK_FILESYSTEM on a filesystem for one with CAP_SYS_ADMIN. A mount mark is EINVAL, as are FAN_MARK_IGNORE, FAN_MARK_EVICTABLE, FAN_RENAME, FAN_FS_ERROR and the permission events |
| 264 | `name_to_handle_at` | 커널 | the handle of a file, which names it for open_by_handle_at whatever becomes of its names. Here handle is 20 bytes the kernel fills, and returns the count of: the mount id as statx has it, the handle type, and the 12 bytes of the handle; the caller's struct file_handle and its EOVERFLOW for one too short are its runner's. A symbolic link is not followed without AT_SYMLINK_FOLLOW. /proc, /sys and what has no inode of a stored filesystem are EOPNOTSUPP |
| 265 | `open_by_handle_at` | 커널 | opens the file of a handle on the filesystem of mount_fd, for one with CAP_DAC_READ_SEARCH. Here handle is the handle type and the bytes of the handle, 16 bytes for one this kernel made. ESTALE for a handle of another kind or of a file that is gone |
| 266 | `clock_adjtime` | 커널 | adjtimex for CLOCK_REALTIME |
| 267 | `syncfs` | 커널 |  |
| 268 | `setns` | 커널 | fd is a file of /proc/<pid>/ns (nstype 0 or its kind) or a pidfd (nstype the CLONE_NEW* flags to join); needs CAP_SYS_ADMIN. Joining a UTS, an IPC or a mount namespace changes the names, the IPC objects and the mounts the caller sees; joining a PID namespace, which must be the caller's own or one below it, is where its children start. The others are the ones every thread is in |
| 269 | `sendmmsg` | 실행기 |  |
| 270 | `process_vm_readv` | 없음 |  |
| 271 | `process_vm_writev` | 없음 |  |
| 272 | `kcmp` | 없음 |  |
| 273 | `finit_module` | 없음 |  |
| 274 | `sched_setattr` | 실행기 |  |
| 275 | `sched_getattr` | 실행기 |  |
| 276 | `renameat2` | 커널 |  |
| 277 | `seccomp` | 커널 | SECCOMP_SET_MODE_STRICT, SECCOMP_SET_MODE_FILTER (flags TSYNC, LOG and SPEC_ALLOW; a listener is EINVAL) and SECCOMP_GET_ACTION_AVAIL. Here args is the bytes the third argument points to and len their length: the struct sock_filter array of the program, or the action asked about. A filter needs no_new_privs or CAP_SYS_ADMIN. The kernel keeps the filters and what a thread starts inherits them; the caller's runner asks nuriteo_seccomp before each call |
| 278 | `getrandom` | 커널 |  |
| 279 | `memfd_create` | 커널 | an unnamed file in memory, open for reading and writing; the name is not kept. With MFD_ALLOW_SEALING or MFD_NOEXEC_SEAL fcntl F_ADD_SEALS seals it against shrinking, growing, writing and a change of its execute bits; without, it starts sealed against seals |
| 280 | `bpf` | 없음 |  |
| 281 | `execveat` | 실행기 |  |
| 282 | `userfaultfd` | 없음 |  |
| 283 | `membarrier` | 없음 |  |
| 284 | `mlock2` | 실행기 |  |
| 285 | `copy_file_range` | 실행기 |  |
| 286 | `preadv2` | 실행기 |  |
| 287 | `pwritev2` | 실행기 |  |
| 288 | `pkey_mprotect` | 없음 |  |
| 289 | `pkey_alloc` | 없음 |  |
| 290 | `pkey_free` | 없음 |  |
| 291 | `statx` | 커널 |  |
| 292 | `io_pgetevents` | 없음 |  |
| 293 | `rseq` | 없음 |  |
| 294 | `kexec_file_load` | 없음 |  |
| 424 | `pidfd_send_signal` | 커널 | kill of the process of a pidfd, or with a siginfo the signal rt_sigqueueinfo would send |
| 425 | `io_uring_setup` | 커널 | a ring of sq_entries submissions and cq_entries completions, powers of two, whose memory the caller mapped at ring_addr and sqes_addr of the program: the kernel only remembers the addresses, for whoever uses the descriptor next. The descriptor is close-on-exec |
| 426 | `io_uring_enter` | 커널 | the submitting half: given is the submitted entries, each the frame of the call that does its work, and ring_addr the address the caller has for the rings (ESTALE when it is not the ring's). They are started before it returns. Returns how many were taken, with bit 32 set when completions wait and bit 33 when operations still run |
| 427 | `io_uring_register` | 커널 | IORING_REGISTER_EVENTFD (and _ASYNC) with the eventfd as value, IORING_UNREGISTER_EVENTFD; 0x100, 0x101 and 0x102 answer where the rings and the entries are mapped and how many there are. The rest is EINVAL |
| 428 | `open_tree` | 없음 |  |
| 429 | `move_mount` | 없음 |  |
| 430 | `fsopen` | 없음 |  |
| 431 | `fsconfig` | 없음 |  |
| 432 | `fsmount` | 없음 |  |
| 433 | `fspick` | 없음 |  |
| 434 | `pidfd_open` | 커널 | a descriptor of a process, readable to poll once the process has ended; PIDFD_NONBLOCK |
| 435 | `clone3` | 실행기 |  |
| 436 | `close_range` | 커널 |  |
| 437 | `openat2` | 실행기 |  |
| 438 | `pidfd_getfd` | 커널 | a duplicate, with FD_CLOEXEC, of descriptor targetfd of the process of a pidfd; allowed for root and for the user the process runs as |
| 439 | `faccessat2` | 커널 |  |
| 440 | `process_madvise` | 없음 |  |
| 441 | `epoll_pwait2` | 커널 |  |
| 442 | `mount_setattr` | 없음 |  |
| 443 | `quotactl_fd` | 없음 |  |
| 444 | `landlock_create_ruleset` | 커널 | A ruleset of file accesses (LANDLOCK_ACCESS_FS_* of ABI 3: through REFER and TRUNCATE), or with LANDLOCK_CREATE_RULESET_VERSION and no attr the ABI version, 3. Here attr is the bytes of the struct landlock_ruleset_attr and size their length; a longer struct of a later ABI is taken when its other fields are zero, else E2BIG. There are no network rules, device ioctl right or scopes |
| 445 | `landlock_add_rule` | 커널 | LANDLOCK_RULE_PATH_BENEATH: allows accesses on the file or directory of parent_fd and beneath it. Here attr is the 12 bytes of the struct landlock_path_beneath_attr and len their length. Any other rule type is EINVAL |
| 446 | `landlock_restrict_self` | 커널 | Adds the ruleset as a layer of the calling thread's domain, which what it starts inherits and nothing lifts; needs no_new_privs or CAP_SYS_ADMIN. Checked where files are opened (read, write, truncate, list), executed, made, removed, linked and renamed; a descriptor already open keeps what it could do, except ftruncate |
| 447 | `memfd_secret` | 없음 |  |
| 448 | `process_mrelease` | 없음 |  |
| 449 | `futex_waitv` | 실행기 |  |
| 450 | `set_mempolicy_home_node` | 없음 |  |
| 451 | `cachestat` | 없음 |  |
| 452 | `fchmodat2` | 없음 |  |
| 453 | `map_shadow_stack` | 없음 |  |
| 454 | `futex_wake` | 없음 |  |
| 455 | `futex_wait` | 없음 |  |
| 456 | `futex_requeue` | 없음 |  |
| 457 | `statmount` | 없음 |  |
| 458 | `listmount` | 없음 |  |
| 459 | `lsm_get_self_attr` | 없음 |  |
| 460 | `lsm_set_self_attr` | 없음 |  |
| 461 | `lsm_list_modules` | 없음 |  |
| 462 | `mseal` | 없음 |  |

## ioctl 요청

실행기가 넘기는 요청이다. 그 밖의 요청은 `ENOTTY`다.

`FIOCLEX`, `FIONCLEX`, `FIONBIO`, `FIOASYNC`, `FIONREAD`, `FIOQSIZE`, `TCGETS`, `TCSETS`, `TCSETSW`, `TCSETSF`, `TIOCGWINSZ`, `TIOCSWINSZ`, `TIOCGPGRP`, `TIOCSPGRP`, `TIOCGSID`, `TIOCGPTN`, `TIOCSPTLCK`, `TIOCOUTQ`, `TIOCSCTTY`, `TIOCNOTTY`, `TIOCGPTPEER`, `TCFLSH`, `TCSBRK`, `TCXONC`, `PERF_EVENT_IOC_ENABLE`, `PERF_EVENT_IOC_DISABLE`, `PERF_EVENT_IOC_REFRESH`, `PERF_EVENT_IOC_RESET`, `PERF_EVENT_IOC_ID`, `LOOP_SET_FD`, `LOOP_CLR_FD`, `LOOP_SET_STATUS64`, `LOOP_GET_STATUS64`, `LOOP_CONFIGURE`, `LOOP_CTL_GET_FREE`, `BLKROGET`, `BLKGETSIZE`, `BLKSSZGET`, `BLKGETSIZE64`, `SIOCGIFNAME`, `SIOCGIFCONF`, `SIOCGIFFLAGS`, `SIOCGIFADDR`, `SIOCGIFBRDADDR`, `SIOCGIFNETMASK`, `SIOCGIFMTU`, `SIOCGIFHWADDR`, `SIOCGIFINDEX`, `SIOCGIFTXQLEN`

`fcntl` 명령, `prctl` 옵션, 소켓 옵션처럼 인자로 갈리는 나머지는 이 표에 없다. 커널의 호출 표(`packages/protocol/syscall-status.md`)와 설계 문서(`docs/design/virtual-kernel.md`)가 적는다.
