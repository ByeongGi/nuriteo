<!-- 이 파일은 tooling/generators/generate-elf-status.ts가 만든다. 손으로 고치지 않는다. 출처: packages/process-runtime/src/elf/host.ts의 호출 표, packages/protocol/syscalls.json. -->

# riscv64 리눅스 시스템 콜 지원 현황

riscv64 리눅스 프로그램이 부르는 시스템 콜마다 여기서 무엇을 받는지 적은 표다. `pnpm generate:elf-status`가 만들고 `pnpm check:elf-status`가 최신인지 확인한다.

- **커널**: 실행기가 가상 커널에 넘기고 커널이 처리한다. 비고는 커널의 호출 표가 적은 제한이다.
- **실행기**: 가상 커널에 그 호출이 없고 실행기(ELF 호스트)가 처리한다. 메모리 호출(`mmap`, `brk`)과 프로세스를 만드는 호출(`clone`, `execve`)이 그렇고, 다른 호출 여럿으로 풀어 하는 것(`sendfile`, `splice`)과 아무 일도 하지 않고 성공하는 것(`readahead`)도 여기에 든다.
- **없음**: `ENOSYS`다.

| 받는 것 | 호출 수 |
|---|---|
| 커널 | 254 |
| 실행기 | 37 |
| 없음 | 32 |

## 시스템 콜

| 번호 | 이름 | 받는 것 | 비고 |
|---|---|---|---|
| 0 | `io_setup` | 커널 | an AIO context for nr_events under id, which is the address of a page the caller mapped for it: Linux's id is an address that libaio reads |
| 1 | `io_destroy` | 커널 | removes the context; whoever waits for its events gets EINVAL |
| 2 | `io_submit` | 커널 | the caller has done the operations: events are the finished struct io_event, 32 bytes each, to queue. Returns the room left; with no events it only asks. One event alone whose last 32 bits are 1 is an IOCB_CMD_POLL to start: after data and obj the descriptor, one more than the eventfd to count on or 0, and the events to look for, 32 bits each. Returns 0 |
| 3 | `io_cancel` | 커널 | ends the operation submitted from iocb, which the kernel has only of a poll: EINPROGRESS, and its event comes. Any other is over by then, EINVAL |
| 4 | `io_getevents` | 커널 | struct io_event, 32 bytes each, as many as fit in events; waits for min_nr of them or for the timeout, which is relative, under the mask of nuriteo_next_mask if the caller kept one. Returns the bytes written, 32 an event |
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
| 40 | `mount` | 커널 | by a process with CAP_SYS_ADMIN over its mount namespace: a filesystem of a type the kernel knows, a bind mount, a move, other flags for what is mounted (MS_REMOUNT), or how mounting spreads (MS_SHARED, MS_SLAVE, MS_PRIVATE, MS_UNBINDABLE). size, nr_blocks and nr_inodes limit a tmpfs, half the memory by default; quotas are EINVAL. An unknown type is ENODEV |
| 41 | `pivot_root` | 커널 |  |
| 42 | `nfsservctl` | 없음 |  |
| 43 | `statfs` | 커널 |  |
| 44 | `fstatfs` | 커널 |  |
| 45 | `truncate` | 커널 | by path, without opening the file: nobody who watches it is told of an open |
| 46 | `ftruncate` | 커널 |  |
| 47 | `fallocate` | 커널 | mode 0 grows the file to offset + len and takes the room, which FALLOC_FL_KEEP_SIZE takes past the end too; the stored filesystem reserves nothing; FALLOC_FL_PUNCH_HOLE gives the blocks back, FALLOC_FL_ZERO_RANGE leaves room that reads as zeros; ENOSPC where a filesystem in memory is full; other modes are EOPNOTSUPP, as on tmpfs |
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
| 58 | `vhangup` | 커널 |  |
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
| 97 | `unshare` | 커널 | Every CLONE_NEW* flag. CLONE_NEWUSER takes no right and comes first; the others take CAP_SYS_ADMIN in the caller's user namespace. A new UTS namespace has the names of the old, an IPC namespace is empty, a mount namespace is a copy of the mounts, a network namespace has a loopback that is down, and a cgroup namespace has the caller's group as its root. After CLONE_NEWPID (once, in a process of one thread) and CLONE_NEWTIME the children start in the new one. CLONE_FS and CLONE_NEWNS give the calling thread directories and mounts of its own. CLONE_FILES and the flags of what threads share do nothing in a process of one thread and are EINVAL in one of several |
| 98 | `futex` | 커널 | uaddr and uaddr2 point at nuriteo_futex_word records holding the guest address the key names and the word value the runner read; the kernel compares that value with val (val3 for FUTEX_CMP_REQUEUE) and fails with EAGAIN on a mismatch |
| 99 | `set_robust_list` | 커널 | the head of the list of the robust futexes the calling thread holds, which its runner walks when the thread ends: the kernel keeps it for get_robust_list |
| 100 | `get_robust_list` | 커널 | the head of the list of thread pid, 0 for the caller's own: of another as ptrace may look into it (ESRCH, EPERM). The length is that of struct robust_list_head, 24 |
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
| 117 | `ptrace` | 커널 | the requests of ptrace but for the ones that step the processor, which are EIO as on riscv64. data is the bytes the fourth argument points to, or its own eight bytes when it is a number (a signal, options, the word of POKEDATA); what a request gives back is written to out, and the call returns how many bytes that is. For GETREGSET and SETREGSET addr is the note type and the bytes are the register set of riscv64. A request for the memory of the traced thread waits until its runner answers it |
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
| 167 | `prctl` | 커널 | PR_SET_PDEATHSIG, PR_GET_PDEATHSIG (returned, not stored), PR_GET_DUMPABLE, PR_SET_DUMPABLE, PR_GET_KEEPCAPS, PR_SET_KEEPCAPS, PR_CAPBSET_READ, PR_CAPBSET_DROP, PR_GET_SECUREBITS, PR_GET_SECCOMP, PR_SET_SECCOMP (strict mode; a filter goes through seccomp), PR_SET_CHILD_SUBREAPER, PR_GET_CHILD_SUBREAPER (returned, not stored), PR_SET_NO_NEW_PRIVS, PR_GET_NO_NEW_PRIVS, PR_CAP_AMBIENT, PR_RISCV_V_SET_CONTROL, PR_RISCV_V_GET_CONTROL (what the runner of a riscv64 program goes by); other options are EINVAL |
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
| 208 | `setsockopt` | 커널 | for SO_ATTACH_FILTER optval is the instructions of the filter, which the struct sock_fprog of the program points to |
| 209 | `getsockopt` | 커널 |  |
| 210 | `shutdown` | 커널 |  |
| 211 | `sendmsg` | 커널 |  |
| 212 | `recvmsg` | 커널 |  |
| 213 | `readahead` | 실행기 |  |
| 214 | `brk` | 실행기 |  |
| 215 | `munmap` | 실행기 |  |
| 216 | `mremap` | 실행기 |  |
| 217 | `add_key` | 커널 | types user, logon, keyring and big_key (ENODEV for any other). A payload too long for a frame with the names begins with what nuriteo_key_data brought |
| 218 | `request_key` | 커널 | finds a key in the keyrings of the caller. One that is not there is made by /sbin/request-key when there is callout information: the kernel starts it as root, as Linux does, and the call waits for its end. Where there is none the request is remembered as a negative key for 60 seconds and is ENOENT, and ENOKEY from then on |
| 219 | `keyctl` | 커널 | what Linux has pointers for comes in data: the payload, the name of a session (arg2 is 1 when there is one), the type and the description of a search apart by a NUL, the type and the rule of KEYCTL_RESTRICT_KEYRING (arg3 has bit 0 and bit 1 when there is the one and the other), the flags of KEYCTL_MOVE, the keyring of KEYCTL_REJECT, and for KEYCTL_DH_COMPUTE the numbers of the three keys, the room, and the name of a hash and what goes into it besides, apart by a NUL. An option that fills a buffer returns the length of what nuriteo_keyctl_get gives. KEYCTL_INSTANTIATE has its keyring in arg4. Diffie-Hellman takes primes of 1536 to 4096 bits and sha256. Operations on public keys and KEYCTL_WATCH_KEY are EOPNOTSUPP |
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
| 234 | `remap_file_pages` | 실행기 |  |
| 235 | `mbind` | 없음 |  |
| 236 | `get_mempolicy` | 없음 |  |
| 237 | `set_mempolicy` | 없음 |  |
| 238 | `migrate_pages` | 없음 |  |
| 239 | `move_pages` | 없음 |  |
| 240 | `rt_tgsigqueueinfo` | 커널 | rt_sigqueueinfo to one thread (pthread_sigqueue) |
| 241 | `perf_event_open` | 커널 | Counters and samples of threads. PERF_TYPE_SOFTWARE: CPU_CLOCK and TASK_CLOCK count the nanoseconds a thread ran and CONTEXT_SWITCHES the times it parked; page faults, migrations and the rest stay at zero, as nothing of the kind happens here, and BPF_OUTPUT is ENOENT. PERF_TYPE_HARDWARE: INSTRUCTIONS counts the instructions of the program the emulator ran and CPU_CYCLES the same, as rdcycle does; every other type and event is ENOENT, as on a machine whose processor lacks it. Groups, every read format, inherit, enable_on_exec, a processor, pid -1 (with CAP_PERFMON, or perf_event_paranoid below 1) and PERF_FLAG_FD_OUTPUT work; PERF_FLAG_PID_CGROUP is EOPNOTSUPP. The clocks and INSTRUCTIONS take samples of IP, TID, TIME, ADDR, READ, CALLCHAIN (by the frame pointers of the program), ID, CPU, PERIOD, STREAM_ID and IDENTIFIER, no closer than 10 microseconds or 10000 instructions, and with MMAP, MMAP2, COMM, TASK records; registers, stacks and the like are EOPNOTSUPP. Here attr is the bytes of the struct perf_event_attr and len their length |
| 242 | `accept4` | 커널 |  |
| 243 | `recvmmsg` | 실행기 |  |
| 258 | `riscv_hwprobe` | 실행기 |  |
| 259 | `riscv_flush_icache` | 실행기 |  |
| 260 | `wait4` | 커널 |  |
| 261 | `prlimit64` | 커널 | the limits the kernel applies: RLIMIT_NOFILE, RLIMIT_NPROC, RLIMIT_SIGPENDING, RLIMIT_NICE, RLIMIT_FSIZE (SIGXFSZ and EFBIG) and RLIMIT_CPU (SIGXCPU every second past the soft limit, SIGKILL at the hard one); the ELF runner applies RLIMIT_AS and RLIMIT_DATA. The others are kept and returned |
| 262 | `fanotify_init` | 커널 | a fanotify group. One that reports files by their handles (FAN_REPORT_FID, FAN_REPORT_DIR_FID, FAN_REPORT_NAME) is for anybody; one that is given descriptors, the classes of permission events (FAN_CLASS_CONTENT, FAN_CLASS_PRE_CONTENT), FAN_REPORT_TID, FAN_REPORT_PIDFD, FAN_UNLIMITED_QUEUE and FAN_UNLIMITED_MARKS are for one with CAP_SYS_ADMIN. FAN_ENABLE_AUDIT, FAN_REPORT_TARGET_FID, FAN_REPORT_FD_ERROR, and FAN_REPORT_PIDFD with FAN_REPORT_TID are EINVAL |
| 263 | `fanotify_mark` | 커널 | adds to, takes from or flushes the marks of a fanotify group: on a file or directory, or for one with CAP_SYS_ADMIN on a mount (FAN_MARK_MOUNT) or a filesystem (FAN_MARK_FILESYSTEM). FAN_OPEN_PERM, FAN_ACCESS_PERM and FAN_OPEN_EXEC_PERM have the call wait for the group's answer. FAN_MARK_IGNORE, FAN_MARK_EVICTABLE, FAN_RENAME, FAN_FS_ERROR and FAN_PRE_ACCESS are EINVAL |
| 264 | `name_to_handle_at` | 커널 | the handle of a file, which names it for open_by_handle_at whatever becomes of its names. Here handle is 20 bytes the kernel fills, and returns the count of: the mount id as statx has it, the handle type, and the 12 bytes of the handle; the caller's struct file_handle and its EOVERFLOW for one too short are its runner's. A symbolic link is not followed without AT_SYMLINK_FOLLOW. /proc, /sys and what has no inode of a stored filesystem are EOPNOTSUPP |
| 265 | `open_by_handle_at` | 커널 | opens the file of a handle on the filesystem of mount_fd, for one with CAP_DAC_READ_SEARCH. Here handle is the handle type and the bytes of the handle, 16 bytes for one this kernel made. ESTALE for a handle of another kind or of a file that is gone |
| 266 | `clock_adjtime` | 커널 | adjtimex for CLOCK_REALTIME |
| 267 | `syncfs` | 커널 |  |
| 268 | `setns` | 커널 | fd is a file of /proc/<pid>/ns (nstype 0 or its kind) or a pidfd (nstype the CLONE_NEW* flags to join); needs CAP_SYS_ADMIN over the namespace and where the caller is. Every kind can be joined: a user namespace by a process of one thread that is not in it already, a mount namespace with CAP_SYS_CHROOT, and a PID namespace, which must be the caller's own or one below it, as where its children start |
| 269 | `sendmmsg` | 실행기 |  |
| 270 | `process_vm_readv` | 커널 | one span of the call: reads up to len bytes at addr of the memory of process pid, fewer when what follows is not mapped or the process may not read it, EFAULT when nothing is. The runner of that process answers, so the call waits for it; a process that runs no riscv64 program is EPERM. The caller's runner makes the lists of spans into such calls |
| 271 | `process_vm_writev` | 커널 | one span of the call: writes up to 4096 of the bytes of data at addr of the memory of process pid, where that process may write, as process_vm_readv reads |
| 272 | `kcmp` | 커널 | whether two threads have the same of what `type` says (KCMP_*): 0 for the same, else 1 or 2 for an order. KCMP_FILE compares the open files of descriptor idx1 of the one and idx2 of the other; the rest compare what threads of a process share. KCMP_EPOLL_TFD is EOPNOTSUPP, as of a kernel built without epoll's half of it |
| 273 | `finit_module` | 없음 |  |
| 274 | `sched_setattr` | 실행기 |  |
| 275 | `sched_getattr` | 실행기 |  |
| 276 | `renameat2` | 커널 |  |
| 277 | `seccomp` | 커널 | SECCOMP_SET_MODE_STRICT, SECCOMP_SET_MODE_FILTER (flags TSYNC, LOG and SPEC_ALLOW; a listener is EINVAL) and SECCOMP_GET_ACTION_AVAIL. Here args is the bytes the third argument points to and len their length: the struct sock_filter array of the program, or the action asked about. A filter needs no_new_privs or CAP_SYS_ADMIN. The kernel keeps the filters and what a thread starts inherits them; the caller's runner asks nuriteo_seccomp before each call |
| 278 | `getrandom` | 커널 |  |
| 279 | `memfd_create` | 커널 | an unnamed file in memory, open for reading and writing; the name is shown by /proc/<pid>/fd as /memfd:name (deleted). With MFD_ALLOW_SEALING or MFD_NOEXEC_SEAL fcntl F_ADD_SEALS seals it against shrinking, growing, writing and a change of its execute bits; without, it starts sealed against seals |
| 280 | `bpf` | 커널 | Programs are verified, then run by an interpreter: SOCKET_FILTER (SO_ATTACH_BPF on sockets for datagrams and Unix sockets), CGROUP_DEVICE, CGROUP_SOCK (creation) and CGROUP_SOCK_ADDR (bind, connect, and sendmsg of UDP). CGROUP_SKB is loaded and attached nowhere (EOPNOTSUPP). Maps are HASH, ARRAY, PERCPU_HASH, PERCPU_ARRAY, LRU_HASH, LRU_PERCPU_HASH, LPM_TRIE, ARRAY_OF_MAPS and HASH_OF_MAPS. Every other type of program and map, BTF, links, batches and iterators are EINVAL, as in a kernel built without them; unprivileged users get EPERM. The commands on programs, maps and files of a bpf filesystem that crates/system-core/src/syscall/bpf.rs lists; EINVAL for the others. data is the first 160 bytes of union bpf_attr and after them what it points to: for BPF_PROG_LOAD 128 bytes of the licence and the instructions, for the commands on an element of a map the key and the value, for BPF_PROG_TEST_RUN the packet, for BPF_OBJ_PIN and BPF_OBJ_GET the path. What goes back besides a number is got with nuriteo_bpf_reply. For the commands on an element an index of 1 asks how long a key is, and above the low 16 bits how long the value. BPF_PROG_QUERY returns the number of programs with their flags in the high half for an index of 0, and the id of the program with that index, counted from 1, for another. The commands that look for the next id return it |
| 281 | `execveat` | 실행기 |  |
| 282 | `userfaultfd` | 커널 | a file that tells of the faults in ranges of the caller's memory: O_CLOEXEC, O_NONBLOCK and UFFD_USER_MODE_ONLY, without which it takes CAP_SYS_PTRACE or vm.unprivileged_userfaultfd. What its ioctl requests do is the runner's work, with nuriteo_userfault |
| 283 | `membarrier` | 커널 | every other thread that runs program code, of the process or of all that run riscv64 programs, passes a full memory barrier before the call returns: each is made to come out of its code and call the kernel, which a thread that waits in a call has done. ENOSYS for a process of another kind, whose threads do not look between instructions. No restartable sequences: those commands are EINVAL |
| 284 | `mlock2` | 실행기 |  |
| 285 | `copy_file_range` | 실행기 |  |
| 286 | `preadv2` | 실행기 |  |
| 287 | `pwritev2` | 실행기 |  |
| 288 | `pkey_mprotect` | 없음 |  |
| 289 | `pkey_alloc` | 없음 |  |
| 290 | `pkey_free` | 없음 |  |
| 291 | `statx` | 커널 |  |
| 292 | `io_pgetevents` | 실행기 |  |
| 293 | `rseq` | 없음 |  |
| 294 | `kexec_file_load` | 없음 |  |
| 424 | `pidfd_send_signal` | 커널 | kill of the process of a pidfd, or with a siginfo the signal rt_sigqueueinfo would send |
| 425 | `io_uring_setup` | 커널 | a ring of sq_entries submissions and cq_entries completions, powers of two, whose memory the caller mapped at ring_addr and sqes_addr of the program: the kernel only remembers the addresses, for whoever uses the descriptor next. setup is the IORING_SETUP_* flags, of which the kernel goes by IORING_SETUP_R_DISABLED. The descriptor is close-on-exec |
| 426 | `io_uring_enter` | 커널 | the submitting half: given is the submitted entries, each the frame of the call that does its work, and ring_addr the address the caller has for the rings (ESTALE when it is not the ring's). They are started before it returns. Returns how many were taken, with bit 32 set when completions wait and bit 33 when operations still run |
| 427 | `io_uring_register` | 커널 | the IORING_REGISTER_* operations: eventfds, files with their updates, tags and range of free places, buffers, restrictions and enabling, rings of buffers with their state, and a cancel that waits for its result. given is what Linux reads from memory, laid out by the host. From 0x100 on are the host's own: where the rings are, what is registered, buffers for a group, closing or installing a registered file, and a message to another ring. The rest is EINVAL |
| 428 | `open_tree` | 커널 | an O_PATH descriptor of path, or with OPEN_TREE_CLONE of a copy of the mount there (AT_RECURSIVE: and of those in it) that is in no namespace until move_mount puts it somewhere, and goes with the descriptor otherwise |
| 429 | `move_mount` | 커널 | puts a mount, or a tree open_tree or fsmount made, on another place; with MOVE_MOUNT_BENEATH under the mount that is there, and with MOVE_MOUNT_SET_GROUP into its peer group |
| 430 | `fsopen` | 커널 | a filesystem of one of the types mount knows, to be made by fsconfig; reading the descriptor gives what went wrong in words |
| 431 | `fsconfig` | 커널 | one parameter of a filesystem, or FSCONFIG_CMD_CREATE and FSCONFIG_CMD_RECONFIGURE. Here value is a string for every command; no filesystem takes a binary, a path or a descriptor |
| 432 | `fsmount` | 커널 | a mount of the filesystem fsconfig made, in no namespace until move_mount puts it somewhere |
| 433 | `fspick` | 커널 | the filesystem mounted at path, for fsconfig to change |
| 434 | `pidfd_open` | 커널 | a descriptor of a process, readable to poll once the process has ended; PIDFD_NONBLOCK |
| 435 | `clone3` | 실행기 |  |
| 436 | `close_range` | 커널 |  |
| 437 | `openat2` | 커널 | the fields of struct open_how are the arguments: flags, mode and RESOLVE_NO_XDEV, _NO_MAGICLINKS, _NO_SYMLINKS, _BENEATH or _IN_ROOT. RESOLVE_CACHED is answered by the caller with EAGAIN, as by a kernel that would have to wait |
| 438 | `pidfd_getfd` | 커널 | a duplicate, with FD_CLOEXEC, of descriptor targetfd of the process of a pidfd; allowed for root and for the user the process runs as |
| 439 | `faccessat2` | 커널 |  |
| 440 | `process_madvise` | 없음 |  |
| 441 | `epoll_pwait2` | 커널 |  |
| 442 | `mount_setattr` | 커널 | sets and clears the attributes of a mount, and its propagation; with AT_RECURSIVE of those in it too, all or none. MOUNT_ATTR_IDMAP is EINVAL |
| 443 | `quotactl_fd` | 없음 |  |
| 444 | `landlock_create_ruleset` | 커널 | A ruleset of file accesses (LANDLOCK_ACCESS_FS_* of ABI 3: through REFER and TRUNCATE), or with LANDLOCK_CREATE_RULESET_VERSION and no attr the ABI version, 3. Here attr is the bytes of the struct landlock_ruleset_attr and size their length; a longer struct of a later ABI is taken when its other fields are zero, else E2BIG. There are no network rules, device ioctl right or scopes |
| 445 | `landlock_add_rule` | 커널 | LANDLOCK_RULE_PATH_BENEATH: allows accesses on the file or directory of parent_fd and beneath it. Here attr is the 12 bytes of the struct landlock_path_beneath_attr and len their length. Any other rule type is EINVAL |
| 446 | `landlock_restrict_self` | 커널 | Adds the ruleset as a layer of the calling thread's domain, which what it starts inherits and nothing lifts; needs no_new_privs or CAP_SYS_ADMIN. Checked where files are opened (read, write, truncate, list), executed, made, removed, linked and renamed; a descriptor already open keeps what it could do, except ftruncate |
| 447 | `memfd_secret` | 없음 |  |
| 448 | `process_mrelease` | 없음 |  |
| 449 | `futex_waitv` | 실행기 |  |
| 450 | `set_mempolicy_home_node` | 없음 |  |
| 451 | `cachestat` | 커널 | how many pages of a range of a file are in memory: here all it has, since the kernel keeps files there. The range is by value, not in a struct cachestat_range |
| 452 | `fchmodat2` | 커널 |  |
| 453 | `map_shadow_stack` | 없음 |  |
| 454 | `futex_wake` | 없음 |  |
| 455 | `futex_wait` | 없음 |  |
| 456 | `futex_requeue` | 없음 |  |
| 457 | `statmount` | 커널 | what is asked of the mount with a unique id, as a struct statmount and its strings. Here the fields of the struct mnt_id_req are arguments, and the return value the bytes written, where Linux returns 0 |
| 458 | `listmount` | 커널 | the unique ids of the mounts below one, 8 bytes each. Here the fields of the struct mnt_id_req are arguments, and bufsize and the return value count bytes |
| 459 | `lsm_get_self_attr` | 없음 |  |
| 460 | `lsm_set_self_attr` | 없음 |  |
| 461 | `lsm_list_modules` | 없음 |  |
| 462 | `mseal` | 실행기 |  |
| 467 | `open_tree_attr` | 커널 | open_tree, and mount_setattr on what it opened |
| 468 | `file_getattr` | 커널 | the struct file_attr of a file: its FS_XFLAG_* flags. The size of the caller's struct is its runner's matter |
| 469 | `file_setattr` | 커널 | sets the FS_XFLAG_* flags of a file: IMMUTABLE, APPEND, NODUMP and NOATIME, as tmpfs has. An extent size or a project is EOPNOTSUPP |

## ioctl 요청

실행기가 넘기는 요청이다. 그 밖의 요청은 `ENOTTY`다.

`FIOCLEX`, `FIONCLEX`, `FIONBIO`, `FIOASYNC`, `FIONREAD`, `FIOQSIZE`, `FIOSETOWN`, `SIOCSPGRP`, `FIOGETOWN`, `SIOCGPGRP`, `SIOCGSTAMP`, `SIOCGSTAMPNS`, `TCGETS`, `TCSETS`, `TCSETSW`, `TCSETSF`, `TCGETS2`, `TCSETS2`, `TCSETSW2`, `TCSETSF2`, `TIOCGWINSZ`, `TIOCSWINSZ`, `TIOCGPGRP`, `TIOCSPGRP`, `TIOCGSID`, `TIOCGPTN`, `TIOCSPTLCK`, `TIOCOUTQ`, `TIOCSCTTY`, `TIOCNOTTY`, `USERFAULTFD_IOC_NEW`, `FUSE_DEV_IOC_CLONE`, `TIOCGPTPEER`, `TCSBRKP`, `TIOCSBRK`, `TIOCCBRK`, `TIOCEXCL`, `TIOCNXCL`, `TIOCGEXCL`, `TIOCSTI`, `TIOCPKT`, `TIOCGPKT`, `TIOCGPTLCK`, `TIOCSIG`, `TIOCGETD`, `TIOCSETD`, `TIOCGDEV`, `TIOCVHANGUP`, `TIOCCONS`, `TCFLSH`, `TCSBRK`, `TCXONC`, `PERF_EVENT_IOC_ENABLE`, `PERF_EVENT_IOC_DISABLE`, `PERF_EVENT_IOC_REFRESH`, `PERF_EVENT_IOC_RESET`, `PERF_EVENT_IOC_PERIOD`, `PERF_EVENT_IOC_SET_OUTPUT`, `PERF_EVENT_IOC_PAUSE_OUTPUT`, `PERF_EVENT_IOC_ID`, `LOOP_SET_FD`, `LOOP_CLR_FD`, `LOOP_SET_STATUS64`, `LOOP_GET_STATUS64`, `LOOP_CONFIGURE`, `LOOP_CTL_GET_FREE`, `BLKROGET`, `BLKGETSIZE`, `BLKSSZGET`, `BLKGETSIZE64`, `LOOP_CHANGE_FD`, `BLKRASET`, `BLKRAGET`, `LOOP_SET_CAPACITY`, `LOOP_SET_DIRECT_IO`, `LOOP_SET_BLOCK_SIZE`, `BLKROSET`, `BLKFLSBUF`, `BLKDISCARD`, `BLKIOMIN`, `BLKIOOPT`, `BLKALIGNOFF`, `BLKPBSZGET`, `BLKDISCARDZEROES`, `BLKROTATIONAL`, `BLKZEROOUT`, `BLKBSZGET`, `BLKBSZSET`, `NS_GET_USERNS`, `NS_GET_PARENT`, `NS_GET_NSTYPE`, `NS_GET_OWNER_UID`, `NS_GET_MNTNS_ID`, `FS_IOC_GETFLAGS`, `FS_IOC_SETFLAGS`, `FS_IOC_FSGETXATTR`, `FS_IOC_FSSETXATTR`, `RNDGETENTCNT`, `TUNSETIFF`, `TUNGETIFF`, `TUNGETFEATURES`, `TUNSETPERSIST`, `TUNSETOWNER`, `TUNSETGROUP`, `TUNSETOFFLOAD`, `SIOCSIFHWADDR`, `SIOCADDRT`, `SIOCDELRT`, `SIOCSIFADDR`, `SIOCDIFADDR`, `SIOCGIFNAME`, `SIOCGIFCONF`, `SIOCGIFFLAGS`, `SIOCSIFFLAGS`, `SIOCGIFADDR`, `SIOCSIFADDR`, `SIOCGIFBRDADDR`, `SIOCGIFNETMASK`, `SIOCSIFNETMASK`, `SIOCGIFMTU`, `SIOCSIFMTU`, `SIOCGIFHWADDR`, `SIOCGIFINDEX`, `SIOCGIFTXQLEN`, `SIOCSIFTXQLEN`, `TCGETA`, `TCSETA`, `TCSETAW`, `TCSETAF`, `UFFDIO_API`, `UFFDIO_REGISTER`, `UFFDIO_UNREGISTER`, `UFFDIO_WAKE`, `UFFDIO_COPY`, `UFFDIO_ZEROPAGE`, `UFFDIO_MOVE`, `UFFDIO_WRITEPROTECT`, `UFFDIO_CONTINUE`, `UFFDIO_POISON`, `PAGEMAP_SCAN`

## fcntl 명령

커널이 아는 명령이다. 레코드 잠금(`F_GETLK`와 `F_OFD_GETLK` 따위)은 실행기가 `nuriteo_fcntl_lock`으로 넘긴다.

`F_DUPFD`(0), `F_GETFD`(1), `F_SETFD`(2), `F_GETFL`(3), `F_SETFL`(4), `F_GETLK`(5), `F_SETLK`(6), `F_SETLKW`(7), `F_SETOWN`(8), `F_GETOWN`(9), `F_SETSIG`(10), `F_GETSIG`(11), `F_SETOWN_EX`(15), `F_GETOWN_EX`(16), `F_OFD_GETLK`(36), `F_OFD_SETLK`(37), `F_OFD_SETLKW`(38), `F_SETLEASE`(1024), `F_GETLEASE`(1025), `F_CREATED_QUERY`(1028), `F_DUPFD_CLOEXEC`(1030), `F_SETPIPE_SZ`(1031), `F_GETPIPE_SZ`(1032), `F_ADD_SEALS`(1033), `F_GET_SEALS`(1034)

없는 명령이다. `EINVAL`이다.

`F_GETOWNER_UIDS`(17), `F_NOTIFY`(1026), `F_DUPFD_QUERY`(1027), `F_CANCELLK`(1029), `F_GET_RW_HINT`(1035), `F_SET_RW_HINT`(1036), `F_GET_FILE_RW_HINT`(1037), `F_SET_FILE_RW_HINT`(1038), `F_GETDELEG`(1039), `F_SETDELEG`(1040)

## prctl 옵션

지원하는 옵션이다. `PR_SET_NAME`, `PR_GET_NAME`, `PR_RISCV_SET_ICACHE_FLUSH_CTX`은 실행기가 커널의 다른 호출로 하고, 나머지는 커널의 `prctl`이 한다.

`PR_SET_PDEATHSIG`(1), `PR_GET_PDEATHSIG`(2), `PR_GET_DUMPABLE`(3), `PR_SET_DUMPABLE`(4), `PR_GET_KEEPCAPS`(7), `PR_SET_KEEPCAPS`(8), `PR_GET_TIMING`(13), `PR_SET_TIMING`(14), `PR_SET_NAME`(15), `PR_GET_NAME`(16), `PR_GET_SECCOMP`(21), `PR_SET_SECCOMP`(22), `PR_CAPBSET_READ`(23), `PR_CAPBSET_DROP`(24), `PR_GET_SECUREBITS`(27), `PR_SET_SECUREBITS`(28), `PR_SET_TIMERSLACK`(29), `PR_GET_TIMERSLACK`(30), `PR_TASK_PERF_EVENTS_DISABLE`(31), `PR_TASK_PERF_EVENTS_ENABLE`(32), `PR_SET_CHILD_SUBREAPER`(36), `PR_GET_CHILD_SUBREAPER`(37), `PR_SET_NO_NEW_PRIVS`(38), `PR_GET_NO_NEW_PRIVS`(39), `PR_SET_THP_DISABLE`(41), `PR_GET_THP_DISABLE`(42), `PR_CAP_AMBIENT`(47), `PR_RISCV_V_SET_CONTROL`(69), `PR_RISCV_V_GET_CONTROL`(70), `PR_RISCV_SET_ICACHE_FLUSH_CTX`(71)

없는 옵션이다. `EINVAL`이다. 다른 아키텍처에만 있는 옵션은 적지 않았다.

`PR_SET_MM`(35), `PR_GET_TID_ADDRESS`(40), `PR_GET_SPECULATION_CTRL`(52), `PR_SET_SPECULATION_CTRL`(53), `PR_SET_TAGGED_ADDR_CTRL`(55), `PR_GET_TAGGED_ADDR_CTRL`(56), `PR_SET_IO_FLUSHER`(57), `PR_GET_IO_FLUSHER`(58), `PR_SET_SYSCALL_USER_DISPATCH`(59), `PR_SCHED_CORE`(62), `PR_SET_MDWE`(65), `PR_GET_MDWE`(66), `PR_SET_MEMORY_MERGE`(67), `PR_GET_MEMORY_MERGE`(68), `PR_GET_SHADOW_STACK_STATUS`(74), `PR_SET_SHADOW_STACK_STATUS`(75), `PR_LOCK_SHADOW_STACK_STATUS`(76), `PR_TIMER_CREATE_RESTORE_IDS`(77), `PR_FUTEX_HASH`(78), `PR_GET_AUXV`(1096112214), `PR_SET_VMA`(1398164801), `PR_SET_PTRACER`(1499557217)

## 소켓 옵션

커널이 아는 옵션이다. 에러 이름이 적힌 칸은 언제나 그 에러를 받고, **없음**은 `ENOPROTOOPT`다.

| 수준 | 번호 | 이름 | `setsockopt` | `getsockopt` |
|---|---|---|---|---|
| `SOL_SOCKET` | 1 | `SO_DEBUG` | 커널 | 커널 |
| `SOL_SOCKET` | 2 | `SO_REUSEADDR` | 커널 | 커널 |
| `SOL_SOCKET` | 3 | `SO_TYPE` | 없음 | 커널 |
| `SOL_SOCKET` | 4 | `SO_ERROR` | 없음 | 커널 |
| `SOL_SOCKET` | 5 | `SO_DONTROUTE` | 커널 | 커널 |
| `SOL_SOCKET` | 6 | `SO_BROADCAST` | 커널 | 커널 |
| `SOL_SOCKET` | 7 | `SO_SNDBUF` | 커널 | 커널 |
| `SOL_SOCKET` | 8 | `SO_RCVBUF` | 커널 | 커널 |
| `SOL_SOCKET` | 9 | `SO_KEEPALIVE` | 커널 | 커널 |
| `SOL_SOCKET` | 10 | `SO_OOBINLINE` | 커널 | 커널 |
| `SOL_SOCKET` | 11 | `SO_NO_CHECK` | 커널 | 커널 |
| `SOL_SOCKET` | 12 | `SO_PRIORITY` | 커널 | 커널 |
| `SOL_SOCKET` | 13 | `SO_LINGER` | 커널 | 커널 |
| `SOL_SOCKET` | 15 | `SO_REUSEPORT` | 커널 | 커널 |
| `SOL_SOCKET` | 16 | `SO_PASSCRED` | 커널 | 커널 |
| `SOL_SOCKET` | 17 | `SO_PEERCRED` | 없음 | 커널 |
| `SOL_SOCKET` | 18 | `SO_RCVLOWAT` | 커널 | 커널 |
| `SOL_SOCKET` | 19 | `SO_SNDLOWAT` | 없음 | 커널 |
| `SOL_SOCKET` | 20 | `SO_RCVTIMEO` | 커널 | 커널 |
| `SOL_SOCKET` | 21 | `SO_SNDTIMEO` | 커널 | 커널 |
| `SOL_SOCKET` | 28 | `SO_PEERNAME` | 없음 | 커널 |
| `SOL_SOCKET` | 30 | `SO_ACCEPTCONN` | 없음 | 커널 |
| `SOL_SOCKET` | 32 | `SO_SNDBUFFORCE` | `EPERM` | 없음 |
| `SOL_SOCKET` | 33 | `SO_RCVBUFFORCE` | `EPERM` | 없음 |
| `SOL_SOCKET` | 38 | `SO_PROTOCOL` | 없음 | 커널 |
| `SOL_SOCKET` | 39 | `SO_DOMAIN` | 없음 | 커널 |
| `SOL_SOCKET` | 44 | `SO_LOCK_FILTER` | 없음 | 커널 |
| `IPPROTO_IP` | 1 | `IP_TOS` | 커널 | 커널 |
| `IPPROTO_IP` | 2 | `IP_TTL` | 커널 | 커널 |
| `IPPROTO_IP` | 35 | `IP_ADD_MEMBERSHIP` | 커널 | 없음 |
| `IPPROTO_IP` | 36 | `IP_DROP_MEMBERSHIP` | 커널 | 없음 |
| `IPPROTO_IP` | 42 | `MCAST_JOIN_GROUP` | 커널 | 없음 |
| `IPPROTO_IP` | 45 | `MCAST_LEAVE_GROUP` | 커널 | 없음 |
| `IPPROTO_TCP` | 1 | `TCP_NODELAY` | 커널 | 커널 |
| `IPPROTO_TCP` | 2 | `TCP_MAXSEG` | 커널 | 커널 |
| `IPPROTO_TCP` | 3 | `TCP_CORK` | 커널 | 커널 |
| `IPPROTO_TCP` | 4 | `TCP_KEEPIDLE` | 커널 | 커널 |
| `IPPROTO_TCP` | 5 | `TCP_KEEPINTVL` | 커널 | 커널 |
| `IPPROTO_TCP` | 6 | `TCP_KEEPCNT` | 커널 | 커널 |
| `IPPROTO_TCP` | 18 | `TCP_USER_TIMEOUT` | 커널 | 커널 |
| `IPPROTO_IPV6` | 1 | `IPV6_ADDRFORM` | 커널 | 없음 |
| `IPPROTO_IPV6` | 20 | `IPV6_ADD_MEMBERSHIP` | 커널 | 없음 |
| `IPPROTO_IPV6` | 21 | `IPV6_DROP_MEMBERSHIP` | 커널 | 없음 |
| `IPPROTO_IPV6` | 26 | `IPV6_V6ONLY` | 커널 | 커널 |
| `IPPROTO_IPV6` | 42 | `MCAST_JOIN_GROUP` | 커널 | 없음 |
| `IPPROTO_IPV6` | 45 | `MCAST_LEAVE_GROUP` | 커널 | 없음 |
| `IPPROTO_IPV6` | 57 | `IPV6_RTHDR` | 커널 | 없음 |

없는 옵션이다. 여기에 없는 수준(`IPPROTO_UDP` 따위)의 옵션도 모두 없다.

- `SOL_SOCKET`: `SO_BSDCOMPAT`(14), `SO_BINDTODEVICE`(25), `SO_ATTACH_FILTER`(26), `SO_DETACH_FILTER`(27), `SO_TIMESTAMP`(29), `SO_PEERSEC`(31), `SO_PASSSEC`(34), `SO_TIMESTAMPNS`(35), `SO_MARK`(36), `SO_TIMESTAMPING`(37), `SO_RXQ_OVFL`(40), `SO_WIFI_STATUS`(41), `SO_PEEK_OFF`(42), `SO_NOFCS`(43), `SO_SELECT_ERR_QUEUE`(45), `SO_BUSY_POLL`(46), `SO_MAX_PACING_RATE`(47), `SO_BPF_EXTENSIONS`(48), `SO_INCOMING_CPU`(49), `SO_ATTACH_BPF`(50), `SO_ATTACH_REUSEPORT_CBPF`(51), `SO_ATTACH_REUSEPORT_EBPF`(52), `SO_CNX_ADVICE`(53), `SO_MEMINFO`(55), `SO_INCOMING_NAPI_ID`(56), `SO_COOKIE`(57), `SO_PEERGROUPS`(59), `SO_ZEROCOPY`(60), `SO_TXTIME`(61), `SO_BINDTOIFINDEX`(62), `SO_TIMESTAMP_NEW`(63), `SO_TIMESTAMPNS_NEW`(64), `SO_TIMESTAMPING_NEW`(65), `SO_RCVTIMEO_NEW`(66), `SO_SNDTIMEO_NEW`(67), `SO_DETACH_REUSEPORT_BPF`(68), `SO_PREFER_BUSY_POLL`(69), `SO_BUSY_POLL_BUDGET`(70), `SO_NETNS_COOKIE`(71), `SO_BUF_LOCK`(72), `SO_RESERVE_MEM`(73), `SO_TXREHASH`(74), `SO_RCVMARK`(75), `SO_PASSPIDFD`(76), `SO_PEERPIDFD`(77), `SO_DEVMEM_LINEAR`(78), `SO_DEVMEM_DMABUF`(79), `SO_DEVMEM_DONTNEED`(80), `SO_RCVPRIORITY`(82), `SO_PASSRIGHTS`(83), `SO_INQ`(84)
- `IPPROTO_IP`: `IP_HDRINCL`(3), `IP_OPTIONS`(4), `IP_ROUTER_ALERT`(5), `IP_RECVOPTS`(6), `IP_RETOPTS`(7), `IP_PKTINFO`(8), `IP_PKTOPTIONS`(9), `IP_MTU_DISCOVER`(10), `IP_RECVERR`(11), `IP_RECVTTL`(12), `IP_RECVTOS`(13), `IP_MTU`(14), `IP_FREEBIND`(15), `IP_IPSEC_POLICY`(16), `IP_XFRM_POLICY`(17), `IP_PASSSEC`(18), `IP_TRANSPARENT`(19), `IP_ORIGDSTADDR`(20), `IP_MINTTL`(21), `IP_NODEFRAG`(22), `IP_CHECKSUM`(23), `IP_BIND_ADDRESS_NO_PORT`(24), `IP_RECVFRAGSIZE`(25), `IP_RECVERR_RFC4884`(26), `IP_MULTICAST_IF`(32), `IP_MULTICAST_TTL`(33), `IP_MULTICAST_LOOP`(34), `IP_UNBLOCK_SOURCE`(37), `IP_BLOCK_SOURCE`(38), `IP_ADD_SOURCE_MEMBERSHIP`(39), `IP_DROP_SOURCE_MEMBERSHIP`(40), `IP_MSFILTER`(41), `MCAST_BLOCK_SOURCE`(43), `MCAST_UNBLOCK_SOURCE`(44), `MCAST_JOIN_SOURCE_GROUP`(46), `MCAST_LEAVE_SOURCE_GROUP`(47), `MCAST_MSFILTER`(48), `IP_MULTICAST_ALL`(49), `IP_UNICAST_IF`(50), `IP_LOCAL_PORT_RANGE`(51), `IP_PROTOCOL`(52)
- `IPPROTO_TCP`: `TCP_SYNCNT`(7), `TCP_LINGER2`(8), `TCP_DEFER_ACCEPT`(9), `TCP_WINDOW_CLAMP`(10), `TCP_INFO`(11), `TCP_QUICKACK`(12), `TCP_CONGESTION`(13), `TCP_MD5SIG`(14), `TCP_THIN_LINEAR_TIMEOUTS`(16), `TCP_THIN_DUPACK`(17), `TCP_REPAIR`(19), `TCP_REPAIR_QUEUE`(20), `TCP_QUEUE_SEQ`(21), `TCP_REPAIR_OPTIONS`(22), `TCP_FASTOPEN`(23), `TCP_TIMESTAMP`(24), `TCP_NOTSENT_LOWAT`(25), `TCP_CC_INFO`(26), `TCP_SAVE_SYN`(27), `TCP_SAVED_SYN`(28), `TCP_REPAIR_WINDOW`(29), `TCP_FASTOPEN_CONNECT`(30), `TCP_ULP`(31), `TCP_MD5SIG_EXT`(32), `TCP_FASTOPEN_KEY`(33), `TCP_FASTOPEN_NO_COOKIE`(34), `TCP_ZEROCOPY_RECEIVE`(35), `TCP_INQ`(36), `TCP_TX_DELAY`(37), `TCP_AO_ADD_KEY`(38), `TCP_AO_DEL_KEY`(39), `TCP_AO_INFO`(40), `TCP_AO_GET_KEYS`(41), `TCP_AO_REPAIR`(42), `TCP_IS_MPTCP`(43), `TCP_RTO_MAX_MS`(44), `TCP_RTO_MIN_US`(45), `TCP_DELACK_MAX_US`(46)
- `IPPROTO_IPV6`: `IPV6_2292PKTINFO`(2), `IPV6_2292HOPOPTS`(3), `IPV6_2292DSTOPTS`(4), `IPV6_2292RTHDR`(5), `IPV6_2292PKTOPTIONS`(6), `IPV6_CHECKSUM`(7), `IPV6_2292HOPLIMIT`(8), `IPV6_NEXTHOP`(9), `IPV6_AUTHHDR`(10), `IPV6_FLOWINFO`(11), `IPV6_UNICAST_HOPS`(16), `IPV6_MULTICAST_IF`(17), `IPV6_MULTICAST_HOPS`(18), `IPV6_MULTICAST_LOOP`(19), `IPV6_ROUTER_ALERT`(22), `IPV6_MTU_DISCOVER`(23), `IPV6_MTU`(24), `IPV6_RECVERR`(25), `IPV6_JOIN_ANYCAST`(27), `IPV6_LEAVE_ANYCAST`(28), `IPV6_MULTICAST_ALL`(29), `IPV6_ROUTER_ALERT_ISOLATE`(30), `IPV6_RECVERR_RFC4884`(31), `IPV6_FLOWLABEL_MGR`(32), `IPV6_FLOWINFO_SEND`(33), `IPV6_IPSEC_POLICY`(34), `IPV6_XFRM_POLICY`(35), `IPV6_HDRINCL`(36), `MCAST_BLOCK_SOURCE`(43), `MCAST_UNBLOCK_SOURCE`(44), `MCAST_JOIN_SOURCE_GROUP`(46), `MCAST_LEAVE_SOURCE_GROUP`(47), `MCAST_MSFILTER`(48), `IPV6_RECVPKTINFO`(49), `IPV6_PKTINFO`(50), `IPV6_RECVHOPLIMIT`(51), `IPV6_HOPLIMIT`(52), `IPV6_RECVHOPOPTS`(53), `IPV6_HOPOPTS`(54), `IPV6_RTHDRDSTOPTS`(55), `IPV6_RECVRTHDR`(56), `IPV6_RECVDSTOPTS`(58), `IPV6_DSTOPTS`(59), `IPV6_RECVPATHMTU`(60), `IPV6_PATHMTU`(61), `IPV6_DONTFRAG`(62), `IPV6_USE_MIN_MTU`(63), `IPV6_RECVTCLASS`(66), `IPV6_TCLASS`(67), `IPV6_AUTOFLOWLABEL`(70), `IPV6_ADDR_PREFERENCES`(72), `IPV6_MINHOPCOUNT`(73), `IPV6_ORIGDSTADDR`(74), `IPV6_TRANSPARENT`(75), `IPV6_UNICAST_IF`(76), `IPV6_RECVFRAGSIZE`(77), `IPV6_FREEBIND`(78)
