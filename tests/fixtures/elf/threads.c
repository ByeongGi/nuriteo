/*
 * How a process with threads ends and forks, which the portable probe (../wali-libc/probe.c)
 * leaves out because a WALI program cannot do it. Built for riscv64 Linux and for this machine;
 * the two must print the same.
 *
 *   threads main-exits     the first thread leaves by pthread_exit while another still runs
 *   threads thread-exits   a thread other than the first calls exit
 *   threads fork           a process with a second thread forks; the child has one
 *   threads many           threads created and joined in rounds, their stacks reused
 *   threads work           four threads that compute for long enough to be translated
 *
 * And what only Linux has, which the test holds to what Linux prints:
 *
 *   threads timers         POSIX timers by signal and by thread, an interval timer, an alarm
 *   threads missing        a system call the kernel lacks
 *   threads ids            the user and groups it runs as, changed as far as it may
 *   threads mutexes        a priority-inheritance mutex, and a robust one whose owner ends
 *   threads shared         what is written to a shared mapping of a file reaches the file
 *   threads ptrace         a traced child: its calls, registers, memory, signals and fork
 *   threads breakpoint     a traced child stops at breakpoints its parent plants in its code
 *   threads mapped         files that get shorter and longer while they are mapped, and mappings that move
 *   threads seal           mappings that stay as they are (mseal)
 *   threads barrier        a fence for the other threads of the process (membarrier)
 *   threads userfault      pages a thread puts in place when another misses them (userfaultfd)
 *   threads userfollow     memory that another process sees to, or that is shared, and what was written (userfaultfd)
 *   threads socketrules    what sockets do at the edges: credentials, peeking, late errors, groups, shared ports
 *   threads callrules      calls that are refused, in the order the kernel looks at what they were given
 *   threads filters        filters of sockets in the classic language (SO_ATTACH_FILTER)
 *   threads exclusive      one of the instances that watch a file is woken (EPOLLEXCLUSIVE); no descriptor at all
 *   threads protect        pages that may be read, written or run, and the faults where they may not
 */
#ifdef __linux__
#define _GNU_SOURCE
#endif
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#ifdef __linux__
#include <mqueue.h>
#include <errno.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/sendfile.h>
#include <fcntl.h>
#include <grp.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/resource.h>
#include <sys/ioctl.h>
#include <sys/fsuid.h>
#include <sys/klog.h>
#include <sys/personality.h>
#include <sys/auxv.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/user.h>
#include <sys/swap.h>
#include <sys/utsname.h>
#include <sys/time.h>
#include <sys/times.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/xattr.h>
#include <stdint.h>
#include <sys/timerfd.h>
#include <sys/timex.h>
#include <linux/aio_abi.h>
#include <linux/falloc.h>
#include <linux/futex.h>
#include <linux/io_uring.h>
#include <linux/keyctl.h>
#include <sys/un.h>
#include <semaphore.h>
#include <setjmp.h>
#include <sys/ipc.h>
#include <sys/msg.h>
#include <sys/shm.h>
#include <stdatomic.h>
#include <sys/eventfd.h>
#include <sys/fanotify.h>
#include <sys/vfs.h>
#include <sys/signalfd.h>
#include <poll.h>
#include <termios.h>
#include <sys/ttydefaults.h>
#include <sys/epoll.h>
#include <time.h>
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <net/route.h>
#include <linux/audit.h>
#include <linux/bpf.h>
#include <linux/errqueue.h>
#include <linux/filter.h>
#include <linux/if_packet.h>
#include <linux/if_tun.h>
#include <linux/landlock.h>
#include <linux/perf_event.h>
#include <linux/seccomp.h>
#include <linux/userfaultfd.h>
#include <stddef.h>
#include <netinet/in.h>
#include <netinet/tcp.h>

static volatile sig_atomic_t fired, code, value, alarms, from_thread;

static void on_timer(int signal, siginfo_t *info, void *context) {
  (void)signal, (void)context;
  fired += 1;
  code = info->si_code;
  value = info->si_value.sival_int;
}

static void on_alarm(int signal) {
  (void)signal;
  alarms += 1;
}

static void on_thread(union sigval sent) { from_thread = sent.sival_int; }

static int timers(void) {
  struct sigaction action = {.sa_sigaction = on_timer, .sa_flags = SA_SIGINFO};
  sigset_t blocked, old;
  timer_t timer;
  struct itimerspec left;
  sigaction(SIGUSR1, &action, NULL);
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGUSR1);
  sigaddset(&blocked, SIGALRM);
  sigprocmask(SIG_BLOCK, &blocked, &old);

  /* Once, by a signal that carries a value; the handler runs while the program waits. */
  struct sigevent by_signal = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGUSR1, .sigev_value.sival_int = 42};
  printf("create %d\n", timer_create(CLOCK_MONOTONIC, &by_signal, &timer));
  struct itimerspec once = {{0, 0}, {0, 20000000}};
  printf("set %d\n", timer_settime(timer, 0, &once, NULL));
  timer_gettime(timer, &left);
  printf("armed %d\n", left.it_value.tv_sec == 0 && left.it_value.tv_nsec > 0 && left.it_value.tv_nsec <= 20000000);
  while (fired == 0) sigsuspend(&old);
  printf("signal: fired %d, SI_TIMER %d, value %d\n", (int)fired, code == SI_TIMER, (int)value);
  timer_gettime(timer, &left);
  printf("disarmed %d\n", left.it_value.tv_sec == 0 && left.it_value.tv_nsec == 0);

  /* Every 5 ms, while the program computes and makes no system call. */
  fired = 0;
  struct itimerspec every = {{0, 5000000}, {0, 5000000}};
  timer_settime(timer, 0, &every, NULL);
  sigprocmask(SIG_SETMASK, &old, NULL);
  /* Counted from here: on a busy machine some came before, each at the return from the last one's handler. */
  const int earlier = fired;
  volatile unsigned long spun = 0;
  do spun += 1;
  while (fired < earlier + 3);
  sigprocmask(SIG_BLOCK, &blocked, NULL);
  printf("interval: fired three times while computing %d, overrun %d\n", spun > 0, timer_getoverrun(timer) >= 0);
  printf("delete %d\n", timer_delete(timer));

  /* By a thread the C library makes. */
  struct sigevent by_thread = {.sigev_notify = SIGEV_THREAD, .sigev_notify_function = on_thread, .sigev_value.sival_int = 7};
  printf("create for a thread %d\n", timer_create(CLOCK_REALTIME, &by_thread, &timer));
  timer_settime(timer, 0, &once, NULL);
  struct timespec nap = {0, 1000000};
  while (from_thread == 0) nanosleep(&nap, NULL);
  printf("thread: value %d\n", (int)from_thread);
  printf("delete %d\n", timer_delete(timer));

  /* The interval timer alarm is made of. */
  signal(SIGALRM, on_alarm);
  struct itimerval soon = {{0, 0}, {0, 10000}};
  struct itimerval before;
  printf("setitimer %d\n", setitimer(ITIMER_REAL, &soon, &before));
  printf("none before %d\n", before.it_value.tv_sec == 0 && before.it_value.tv_usec == 0);
  while (alarms == 0) sigsuspend(&old);
  printf("alarm: %d\n", (int)alarms);
  printf("alarm left %u\n", alarm(0));

  int refused = timer_create(99, NULL, &timer);
  printf("no such clock %d %s\n", refused, strerror(errno));
  return 0;
}

static int missing(void) {
  errno = 0;
  long result = syscall(SYS_kexec_load, 0, 0, 0, 0);
  printf("kexec_load %ld %s\n", result, strerror(errno));
  return 0;
}

static void said(const char *what, int result) {
  const char *how = result == 0 ? "ok" : strerror(errno);
  printf("%s: %s\n", what, how);
}

static void users(void) {
  uid_t real, effective, saved;
  getresuid(&real, &effective, &saved);
  printf("users %u %u %u\n", (unsigned)real, (unsigned)effective, (unsigned)saved);
}

/* What root may do and a user may not, and root becoming a user: for a while, then for good. */
static int ids(void) {
  const char *made = "/usr/made-by-ids";
  users();
  said("mkdir in /usr", mkdir(made, 0755));
  rmdir(made);
  gid_t wanted[2] = {1000, 27};
  said("setgroups", setgroups(2, wanted));
  said("seteuid 1000", seteuid(1000));
  users();
  said("mkdir in /usr", mkdir(made, 0755));
  said("the real user may write /usr", access("/usr", W_OK));
  said("seteuid 0", seteuid(0));
  said("setgid 1000", setgid(1000));
  said("setuid 1000", setuid(1000));
  users();
  gid_t real, effective, saved, groups[8];
  getresgid(&real, &effective, &saved);
  printf("groups %u %u %u and", (unsigned)real, (unsigned)effective, (unsigned)saved);
  int count = getgroups(8, groups);
  for (int index = 0; index < count; index += 1) printf(" %u", (unsigned)groups[index]);
  printf("\n");
  said("setuid 0", setuid(0));
  said("mkdir in /usr", mkdir(made, 0755));
  return 0;
}
#endif

#ifdef __linux__
static pthread_mutex_t shared;
static int total;

static void *adds(void *arg) {
  (void)arg;
  for (int i = 0; i < 2000; i++) {
    pthread_mutex_lock(&shared);
    total++;
    pthread_mutex_unlock(&shared);
  }
  return NULL;
}

/* Ends holding the mutex, by the system call itself: the C library gets no chance to let go. */
static void *leaves(void *arg) {
  pthread_mutex_lock(&shared);
  __atomic_store_n((int *)arg, 1, __ATOMIC_SEQ_CST);
  syscall(SYS_exit, 0);
  return NULL;
}

/* A thread made by a thread that has since ended: it waits to be told, then says it ran. */
static sem_t outlives_go, outlives_done;
static pthread_t outliving;

static void *outlives(void *arg) {
  (void)arg;
  sem_wait(&outlives_go);
  sem_post(&outlives_done);
  return NULL;
}

static void *makes_a_thread(void *arg) {
  (void)arg;
  pthread_create(&outliving, NULL, outlives, NULL);
  return NULL;
}

static int mutexes(void) {
  pthread_mutexattr_t attr;
  pthread_t threads[4];
  /* A thread goes on after the thread that made it has ended. */
  pthread_t maker;
  struct timespec until;
  sem_init(&outlives_go, 0, 0);
  sem_init(&outlives_done, 0, 0);
  pthread_create(&maker, NULL, makes_a_thread, NULL);
  pthread_join(maker, NULL);
  usleep(50000);
  sem_post(&outlives_go);
  clock_gettime(CLOCK_REALTIME, &until);
  until.tv_sec += 10;
  int outlived = sem_timedwait(&outlives_done, &until);
  if (outlived == 0) pthread_join(outliving, NULL);
  printf("a thread whose maker ended: %s\n", outlived == 0 ? "ran" : "gone");
  pthread_mutexattr_init(&attr);
  said("priority inheritance", pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT) == 0 ? 0 : -1);
  pthread_mutex_init(&shared, &attr);
  for (int i = 0; i < 4; i++) pthread_create(&threads[i], NULL, adds, NULL);
  for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
  printf("added %d\n", total);
  fflush(stdout);
  pthread_mutex_destroy(&shared);

  said("robust", pthread_mutexattr_setrobust(&attr, PTHREAD_MUTEX_ROBUST) == 0 ? 0 : -1);
  for (int pi = 0; pi < 2; pi++) {
    pthread_mutexattr_setprotocol(&attr, pi ? PTHREAD_PRIO_INHERIT : PTHREAD_PRIO_NONE);
    pthread_mutexattr_setpshared(&attr, PTHREAD_PROCESS_SHARED);
    pthread_mutex_init(&shared, &attr);
    int held = 0;
    pthread_create(&threads[0], NULL, leaves, &held);
    while (!__atomic_load_n(&held, __ATOMIC_SEQ_CST)) sched_yield();
    int locked = pthread_mutex_lock(&shared);
    printf("the owner ended: %s\n", locked == EOWNERDEAD ? "EOWNERDEAD" : locked == 0 ? "locked" : strerror(locked));
    said("made consistent", pthread_mutex_consistent(&shared) == 0 ? 0 : -1);
    said("unlocked", pthread_mutex_unlock(&shared) == 0 ? 0 : -1);
    said("locked again", pthread_mutex_lock(&shared) == 0 ? 0 : -1);
    pthread_mutex_unlock(&shared);
    pthread_mutex_destroy(&shared);
    fflush(stdout);
  }
  /* The thread that left is still counted by the C library; the process ends without it. */
  _exit(0);
}
#endif

#ifdef __linux__
/* The eight bytes of the file at `at`, as text. */
static const char *in_file(int fd, long at) {
  static char texts[4][9];
  static int next;
  char *text = texts[next++ % 4];
  memset(text, 0, 9);
  if (pread(fd, text, 8, at) != 8) return "short";
  return text;
}

static const char *outcome(int result) {
  return result == 0 ? "ok" : strerror(errno);
}

/* flock, fallocate, and the calls that copy between descriptors. */
static int file_calls(void) {
  const char *path = "/tmp/threads-files";
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  int other = open(path, O_RDWR);
  if (fd < 0 || other < 0) return 1;

  /* A lock belongs to the open file description: a duplicate shares it, another open does not. */
  int same = dup(fd);
  printf("exclusive: %s\n", outcome(flock(fd, LOCK_EX)));
  printf("the duplicate, again: %s\n", outcome(flock(same, LOCK_EX | LOCK_NB)));
  printf("another open: %s\n", outcome(flock(other, LOCK_SH | LOCK_NB)));
  printf("to shared: %s\n", outcome(flock(same, LOCK_SH)));
  printf("another open, shared: %s\n", outcome(flock(other, LOCK_SH | LOCK_NB)));
  printf("back to exclusive: %s\n", outcome(flock(fd, LOCK_EX | LOCK_NB)));
  flock(other, LOCK_UN);
  printf("exclusive once it is alone: %s\n", outcome(flock(fd, LOCK_EX | LOCK_NB)));
  /* A record lock of an open file description: the same process's other open is another owner. */
  struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = 0, .l_len = 10};
  printf("a range for the description: %s\n", outcome(fcntl(fd, F_OFD_SETLK, &range)));
  printf("its duplicate, again: %s\n", outcome(fcntl(same, F_OFD_SETLK, &range)));
  printf("another open of this process: %s\n", outcome(fcntl(other, F_OFD_SETLK, &range)));
  range.l_type = F_RDLCK;
  printf("and the process's own lock: %s\n", outcome(fcntl(other, F_SETLK, &range)));
  range.l_type = F_WRLCK;
  fcntl(other, F_GETLK, &range);
  printf("what is in the way has no process: %d\n", (int)range.l_pid);
  range = (struct flock){.l_type = F_UNLCK, .l_whence = SEEK_SET};
  fcntl(fd, F_OFD_SETLK, &range);
  range.l_type = F_WRLCK;
  printf("once it is unlocked: %s\n", outcome(fcntl(other, F_OFD_SETLK, &range)));
  range.l_type = F_UNLCK;
  fcntl(other, F_OFD_SETLK, &range);
  fflush(stdout);
  /* A child waits for the lock, which the description gives up with its last descriptor. */
  int ready[2];
  if (pipe(ready) != 0) return 1;
  pid_t child = fork();
  if (child == 0) {
    /* Its copies of the descriptors are of the same description, which holds the lock. */
    close(fd);
    close(same);
    int theirs = open(path, O_RDWR);
    write(ready[1], "r", 1);
    int result = flock(theirs, LOCK_EX);
    printf("the child got it: %s\n", outcome(result));
    fflush(stdout);
    _exit(0);
  }
  char byte;
  read(ready[0], &byte, 1);
  close(same);
  usleep(20000);
  printf("the parent lets go\n");
  fflush(stdout);
  close(fd);
  waitpid(child, NULL, 0);
  printf("bad operation: %s\n", outcome(flock(other, 3)));

  fd = open(path, O_RDWR);
  struct stat status;
  printf("fallocate: %s\n", outcome(fallocate(fd, 0, 0, 5000)));
  fstat(fd, &status);
  printf("size %ld\n", (long)status.st_size);
  pwrite(fd, "abcdefghijklmnop", 16, 0);
  printf("keep size: %s\n", outcome(fallocate(fd, FALLOC_FL_KEEP_SIZE, 0, 9000)));
  printf("punch: %s\n", outcome(fallocate(fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, 4, 4)));
  fstat(fd, &status);
  char text[17] = {0};
  pread(fd, text, 16, 0);
  for (int at = 0; at < 16; at++) if (text[at] == 0) text[at] = '.';
  printf("size %ld, %s\n", (long)status.st_size, text);
  printf("no length: %s\n", outcome(fallocate(fd, 0, 0, 0)));
  /* By number: the C libraries word this one differently. */
  printf("a pipe: %s\n", fallocate(ready[1], 0, 0, 10) == -1 && errno == ESPIPE ? "ESPIPE" : "not ESPIPE");
  printf("read-only: %s\n", outcome(fallocate(open(path, O_RDONLY), 0, 0, 10)));

  /* sendfile: from a position it is given, and from the descriptor's own. */
  ftruncate(fd, 0);
  pwrite(fd, "0123456789", 10, 0);
  int pipes[2];
  if (pipe(pipes) != 0) return 1;
  off_t at = 2;
  char got[32] = {0};
  long sent = sendfile(pipes[1], fd, &at, 5);
  read(pipes[0], got, sizeof got - 1);
  printf("sendfile %ld \"%s\", offset %ld, the descriptor at %ld\n", sent, got, (long)at, (long)lseek(fd, 0, SEEK_CUR));
  memset(got, 0, sizeof got);
  lseek(fd, 7, SEEK_SET);
  sent = sendfile(pipes[1], fd, NULL, 100);
  read(pipes[0], got, sizeof got - 1);
  printf("sendfile %ld \"%s\", the descriptor at %ld\n", sent, got, (long)lseek(fd, 0, SEEK_CUR));
  printf("sendfile at the end: %ld\n", (long)sendfile(pipes[1], fd, NULL, 100));

  /* copy_file_range: within one file, and to the descriptor's own position. */
  off_t from = 0, to = 10;
  long copied = copy_file_range(fd, &from, fd, &to, 4, 0);
  memset(got, 0, sizeof got);
  pread(fd, got, 31, 0);
  printf("copy_file_range %ld \"%s\", offsets %ld %ld\n", copied, got, (long)from, (long)to);
  int target = open("/tmp/threads-files-copy", O_RDWR | O_CREAT | O_TRUNC, 0600);
  lseek(fd, 0, SEEK_SET);
  copied = copy_file_range(fd, NULL, target, NULL, 1000, 0);
  memset(got, 0, sizeof got);
  pread(target, got, 31, 0);
  printf("copy_file_range %ld \"%s\", the descriptors at %ld %ld\n", copied, got, (long)lseek(fd, 0, SEEK_CUR), (long)lseek(target, 0, SEEK_CUR));

  /* splice: a file to a pipe, and the pipe to a file. */
  from = 3;
  long moved = splice(fd, &from, pipes[1], NULL, 6, 0);
  printf("splice to a pipe %ld, offset %ld\n", moved, (long)from);
  to = 1;
  moved = splice(pipes[0], NULL, target, &to, 100, 0);
  memset(got, 0, sizeof got);
  pread(target, got, 31, 0);
  printf("splice from a pipe %ld \"%s\", offset %ld\n", moved, got, (long)to);

  /* Not waiting: an empty pipe has nothing yet, a pipe takes what fits, and then no more. */
  int narrow[2];
  if (pipe(narrow) != 0) return 1;
  long nothing = splice(narrow[0], NULL, target, &to, 100, SPLICE_F_NONBLOCK);
  printf("splice from an empty pipe, not waiting: %s\n", nothing == -1 && errno == EAGAIN ? "EAGAIN" : "other");
  fcntl(narrow[1], F_SETPIPE_SZ, 4096);
  ftruncate(target, 10000);
  from = 0;
  long fitted = splice(target, &from, narrow[1], NULL, 10000, SPLICE_F_NONBLOCK);
  printf("splice to a narrow pipe %ld, offset %ld\n", fitted, (long)from);
  long full = splice(target, &from, narrow[1], NULL, 10000, SPLICE_F_NONBLOCK);
  printf("splice to a full pipe, not waiting: %s\n", full == -1 && errno == EAGAIN ? "EAGAIN" : "other");
  /* A little room in a page that still has bytes is none. */
  read(narrow[0], got, 20);
  full = splice(target, &from, narrow[1], NULL, 4096, SPLICE_F_NONBLOCK);
  printf("with room for 20 more: %s\n", full == -1 && errno == EAGAIN ? "EAGAIN" : "other");
  close(narrow[1]);
  long rest = splice(narrow[0], NULL, target, &from, 10000, SPLICE_F_NONBLOCK);
  long over = splice(narrow[0], NULL, target, &from, 10000, SPLICE_F_NONBLOCK);
  printf("splice of what is left %ld, and then %ld\n", rest, over);
  close(narrow[0]);

  /* tee: what one pipe holds goes to another and stays where it was. */
  int second[2];
  if (pipe(second) != 0) return 1;
  write(pipes[1], "duplicated", 10);
  long teed = tee(pipes[0], second[1], 100, 0);
  memset(got, 0, sizeof got);
  long kept = read(pipes[0], got, sizeof got - 1);
  printf("tee %ld, the source still has %ld \"%s\"\n", teed, kept, got);
  memset(got, 0, sizeof got);
  long copy = read(second[0], got, sizeof got - 1);
  printf("and the copy %ld \"%s\"\n", copy, got);
  long empty = tee(pipes[0], second[1], 100, SPLICE_F_NONBLOCK);
  printf("tee of an empty pipe, not waiting: %s\n", empty == -1 && errno == EAGAIN ? "EAGAIN" : "other");
  long plain = tee(fd, second[1], 100, 0);
  printf("tee of a file: %s\n", outcome((int)plain));

  /* vmsplice: memory to a pipe, and what a pipe holds to memory. */
  struct iovec parts[2] = {{"from ", 5}, {"memory", 6}};
  long given = vmsplice(second[1], parts, 2, 0);
  memset(got, 0, sizeof got);
  read(second[0], got, sizeof got - 1);
  printf("vmsplice %ld \"%s\"\n", given, got);
  write(second[1], "to memory", 9);
  char into[16] = {0};
  struct iovec room = {into, sizeof into - 1};
  long taken = vmsplice(second[0], &room, 1, 0);
  printf("vmsplice from a pipe %ld \"%s\"\n", taken, into);
  long refused = vmsplice(fd, parts, 2, 0);
  printf("vmsplice of a file: %s\n", refused == -1 && errno == EBADF ? "EBADF" : "other");

  printf("sync_file_range: %s\n", outcome(sync_file_range(fd, 0, 0, SYNC_FILE_RANGE_WRITE)));
  int ranged = sync_file_range(second[0], 0, 0, 0);
  printf("of a pipe: %s\n", ranged == -1 && errno == ESPIPE ? "ESPIPE" : "other");
  printf("with a flag it has not: %s\n", outcome(sync_file_range(fd, 0, 0, 8)));
  unlink(path);
  unlink("/tmp/threads-files-copy");
  return 0;
}

/* A timerfd read, polled and counted; a file made by memfd_create and mapped. */
static int timer_files(void) {
  int timer = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK);
  uint64_t count = 0;
  errno = 0;
  long got = read(timer, &count, sizeof count);
  printf("before it is set: %ld %s\n", got, strerror(errno));
  struct itimerspec spec = {.it_value = {0, 20000000}, .it_interval = {0, 10000000}};
  printf("set: %s\n", outcome(timerfd_settime(timer, 0, &spec, NULL)));
  int poller = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN, .data.u32 = 42};
  epoll_ctl(poller, EPOLL_CTL_ADD, timer, &event);
  struct epoll_event ready;
  int events = epoll_wait(poller, &ready, 1, 2000);
  printf("epoll: %d event, data %u\n", events, events == 1 ? ready.data.u32 : 0);
  got = read(timer, &count, sizeof count);
  printf("read: %ld, at least one: %s\n", got, count >= 1 ? "yes" : "no");
  /* Five more intervals pass while nothing reads. */
  usleep(55000);
  got = read(timer, &count, sizeof count);
  printf("read later: %ld, at least five: %s\n", got, count >= 5 ? "yes" : "no");
  struct itimerspec now;
  timerfd_gettime(timer, &now);
  printf("interval %ld ns, time left: %s\n", now.it_interval.tv_nsec,
         now.it_value.tv_sec == 0 && now.it_value.tv_nsec > 0 && now.it_value.tv_nsec <= 10000000 ? "yes" : "no");
  struct itimerspec off = {0};
  timerfd_settime(timer, 0, &off, &now);
  errno = 0;
  got = read(timer, &count, sizeof count);
  printf("disarmed: %ld %s\n", got, strerror(errno));
  /* A blocking timer on the wall clock, set to a time that passed. */
  int wall = timerfd_create(CLOCK_REALTIME, TFD_CLOEXEC);
  struct itimerspec past = {.it_value = {1, 0}};
  timerfd_settime(wall, TFD_TIMER_ABSTIME, &past, NULL);
  got = read(wall, &count, sizeof count);
  printf("a past wall time: %ld, %llu\n", got, (unsigned long long)count);
  printf("a clock it cannot count: %s\n", outcome(timerfd_create(CLOCK_PROCESS_CPUTIME_ID, 0) < 0 ? -1 : 0));

  int memory = memfd_create("scratch", MFD_CLOEXEC);
  printf("memfd: %s\n", outcome(memory < 0 ? -1 : 0));
  if (ftruncate(memory, 8192) != 0) return 1;
  char *map = mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, memory, 0);
  if (map == MAP_FAILED) return 1;
  memcpy(map + 4096, "mapped..", 8);
  msync(map, 8192, MS_SYNC);
  printf("through the descriptor: %s\n", in_file(memory, 4096));
  struct stat status;
  fstat(memory, &status);
  printf("size %ld, links %ld\n", (long)status.st_size, (long)status.st_nlink);
  /* Seals: one not made for them takes none; one made for them stops shrinking, growing, writing. */
  /* Each is read before the call that would change it: C does not order a call's arguments. */
  int seals = fcntl(memory, F_GET_SEALS);
  printf("seals of a plain one: %d, adding one: %s\n", seals, outcome(fcntl(memory, F_ADD_SEALS, F_SEAL_WRITE)));
  int sealed = memfd_create("sealed", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  if (ftruncate(sealed, 4096) != 0 || pwrite(sealed, "kept", 4, 0) != 4) return 1;
  seals = fcntl(sealed, F_GET_SEALS);
  printf("seals at first: %d, sealing its size: %s\n", seals,
         outcome(fcntl(sealed, F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW)));
  printf("shrinking: %s\n", outcome(ftruncate(sealed, 100)));
  printf("growing: %s\n", outcome(ftruncate(sealed, 8192)));
  printf("writing inside: %s\n", outcome(pwrite(sealed, "over", 4, 0) == 4 ? 0 : -1));
  printf("sealing writes: %s\n", outcome(fcntl(sealed, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_SEAL)));
  printf("writing: %s\n", outcome(pwrite(sealed, "more", 4, 0) == 4 ? 0 : -1));
  void *writable = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, sealed, 0);
  printf("mapping it shared to write: %s\n", outcome(writable == MAP_FAILED ? -1 : 0));
  char *readable = mmap(NULL, 4096, PROT_READ, MAP_SHARED, sealed, 0);
  printf("mapping it to read: %s, it holds %.4s\n", outcome(readable == MAP_FAILED ? -1 : 0),
         readable == MAP_FAILED ? "" : readable);
  seals = fcntl(sealed, F_GET_SEALS);
  printf("seals now: %d, one more: %s\n", seals, outcome(fcntl(sealed, F_ADD_SEALS, F_SEAL_GROW)));
  return 0;
}

/* Blocked signals read from a signalfd, and a child watched through a pidfd. */
static int signal_files(void) {
  sigset_t mask;
  sigemptyset(&mask);
  sigaddset(&mask, SIGUSR1);
  sigaddset(&mask, SIGTERM);
  sigprocmask(SIG_BLOCK, &mask, NULL);
  int signals = signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
  struct signalfd_siginfo info;
  errno = 0;
  long got = read(signals, &info, sizeof info);
  printf("nothing pending: %ld %s\n", got, strerror(errno));
  kill(getpid(), SIGUSR1);
  struct pollfd poller = {.fd = signals, .events = POLLIN};
  printf("poll: %d\n", poll(&poller, 1, 1000));
  got = read(signals, &info, sizeof info);
  printf("read %ld: signal %u from %s\n", got, info.ssi_signo, info.ssi_pid == (uint32_t)getpid() ? "itself" : "another");
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    kill(getppid(), SIGTERM);
    _exit(7);
  }
  poll(&poller, 1, 2000);
  got = read(signals, &info, sizeof info);
  printf("read %ld: signal %u from %s\n", got, info.ssi_signo, info.ssi_pid == (uint32_t)child ? "the child" : "another");
  waitpid(child, NULL, 0);
  fflush(stdout);

  int gate[2];
  if (pipe(gate) != 0) return 1;
  pid_t second = fork();
  if (second == 0) {
    char byte;
    read(gate[0], &byte, 1);
    _exit(3);
  }
  int process = (int)syscall(SYS_pidfd_open, second, 0);
  struct pollfd watcher = {.fd = process, .events = POLLIN};
  printf("pidfd while it runs: poll %d\n", poll(&watcher, 1, 0));
  printf("signal 0: %s\n", outcome((int)syscall(SYS_pidfd_send_signal, process, 0, NULL, 0)));
  write(gate[1], "g", 1);
  printf("after it ends: poll %d\n", poll(&watcher, 1, 2000));
  siginfo_t status;
  memset(&status, 0, sizeof status);
  printf("waitid: %s, ", outcome(waitid(P_PIDFD, (id_t)process, &status, WEXITED)));
  printf("exit %d\n", status.si_status);
  printf("signal after the wait: %s\n", outcome((int)syscall(SYS_pidfd_send_signal, process, SIGTERM, NULL, 0)));
  return 0;
}

/* A named pipe: the opens of its ends wait for each other. */
static int named_pipe(void) {
  const char *path = "/tmp/threads-fifo";
  unlink(path);
  printf("mkfifo: %s\n", outcome(mkfifo(path, 0600)));
  printf("again: %s\n", outcome(mkfifo(path, 0600)));
  struct stat status;
  stat(path, &status);
  printf("a FIFO: %s\n", S_ISFIFO(status.st_mode) ? "yes" : "no");
  errno = 0;
  int early = open(path, O_WRONLY | O_NONBLOCK);
  printf("a writer with no reader: %s\n", early < 0 ? strerror(errno) : "opened");
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    int out = open(path, O_WRONLY);
    write(out, "through the pipe", 16);
    close(out);
    _exit(0);
  }
  /* This open waits for the child's. */
  int in = open(path, O_RDONLY);
  char text[32] = {0};
  long got = read(in, text, sizeof text - 1);
  printf("read %ld: %s\n", got, text);
  got = read(in, text, sizeof text);
  printf("after the writer closed: %ld\n", got);
  waitpid(child, NULL, 0);
  close(in);
  int both = open(path, O_RDWR);
  write(both, "x", 1);
  got = read(both, text, 1);
  printf("both ends: %ld %c\n", got, text[0]);
  fstat(both, &status);
  printf("an open FIFO: %s\n", S_ISFIFO(status.st_mode) ? "yes" : "no");
  printf("mknod of a file: %s\n", outcome(mknod("/tmp/threads-node", S_IFREG | 0600, 0)));
  stat("/tmp/threads-node", &status);
  printf("a regular file: %s\n", S_ISREG(status.st_mode) ? "yes" : "no");
  unlink(path);
  unlink("/tmp/threads-node");
  return 0;
}

/* Nice values, policies and CPU affinity: kept, reported, and refused as Linux refuses. */
static int scheduling(void) {
  printf("nice %d\n", getpriority(PRIO_PROCESS, 0));
  printf("raise it: %s\n", outcome(setpriority(PRIO_PROCESS, 0, 5)));
  printf("nice %d\n", getpriority(PRIO_PROCESS, 0));
  printf("lower it: %s\n", outcome(setpriority(PRIO_PROCESS, 0, 0)));
  /* By system call: musl's wrappers of these four only fail. */
  printf("policy %ld\n", syscall(SYS_sched_getscheduler, 0));
  struct sched_param param = {.sched_priority = 10};
  printf("real time: %s\n", outcome((int)syscall(SYS_sched_setscheduler, 0, SCHED_FIFO, &param)));
  param.sched_priority = 0;
  printf("batch: %s\n", outcome((int)syscall(SYS_sched_setscheduler, 0, SCHED_BATCH, &param)));
  printf("policy %ld\n", syscall(SYS_sched_getscheduler, 0));
  param.sched_priority = 7;
  syscall(SYS_sched_getparam, 0, &param);
  printf("priority %d, of %d to %d for SCHED_RR\n", param.sched_priority, sched_get_priority_min(SCHED_RR),
         sched_get_priority_max(SCHED_RR));
  cpu_set_t set;
  CPU_ZERO(&set);
  CPU_SET(0, &set);
  printf("pin to CPU 0: %s\n", outcome(sched_setaffinity(0, sizeof set, &set)));
  CPU_ZERO(&set);
  sched_getaffinity(0, sizeof set, &set);
  printf("%d CPU, running on %d\n", CPU_COUNT(&set), sched_getcpu());
  CPU_ZERO(&set);
  printf("no CPU: %s\n", outcome(sched_setaffinity(0, sizeof set, &set)));
  return 0;
}

/* The error of a failed call by name: the C libraries word some of these differently. */
static const char *failure(long result) {
  if (result >= 0) return "ok";
  switch (errno) {
    case ENODATA: return "ENODATA";
    case ERANGE: return "ERANGE";
    case EEXIST: return "EEXIST";
    case EPERM: return "EPERM";
    case EOPNOTSUPP: return "EOPNOTSUPP";
    case EINVAL: return "EINVAL";
    case ENOENT: return "ENOENT";
    default: return "another error";
  }
}

/* Whether a list of names, each ended by a NUL, has `name`: file systems order them differently. */
static const char *listed(const char *names, long length, const char *name) {
  for (long at = 0; at < length; at += (long)strlen(names + at) + 1) {
    if (strcmp(names + at, name) == 0) return "yes";
  }
  return "no";
}

/* Extended attributes in user.*: set, read, list, remove. */
static int attributes(void) {
  const char *path = "threads-xattr";
  unlink(path);
  int fd = open(path, O_CREAT | O_RDWR, 0600);
  char value[32] = {0};
  char names[64] = {0};
  printf("none yet: %s, %ld listed\n", failure(getxattr(path, "user.note", value, sizeof value)),
         (long)listxattr(path, names, sizeof names));
  printf("set: %s\n", failure(setxattr(path, "user.note", "first", 5, XATTR_CREATE)));
  printf("create again: %s\n", failure(setxattr(path, "user.note", "x", 1, XATTR_CREATE)));
  printf("replace a missing one: %s\n", failure(setxattr(path, "user.other", "x", 1, XATTR_REPLACE)));
  printf("replace: %s\n", failure(fsetxattr(fd, "user.note", "second!", 7, XATTR_REPLACE)));
  printf("its size: %ld\n", (long)getxattr(path, "user.note", NULL, 0));
  long got = fgetxattr(fd, "user.note", value, sizeof value);
  printf("read %ld: %.*s\n", got, (int)(got > 0 ? got : 0), value);
  printf("too little room: %s\n", failure(getxattr(path, "user.note", value, 3)));
  printf("an empty one: %s\n", failure(setxattr(path, "user.empty", "", 0, 0)));
  printf("its size: %ld\n", (long)getxattr(path, "user.empty", value, sizeof value));
  long length = listxattr(path, names, sizeof names);
  printf("%ld bytes of names; user.note: %s, user.empty: %s, user.other: %s\n", length,
         listed(names, length, "user.note"), listed(names, length, "user.empty"), listed(names, length, "user.other"));
  printf("the size of the list: %ld; too little room: %s\n", (long)flistxattr(fd, NULL, 0),
         failure(listxattr(path, names, 4)));
  printf("trusted, as a user: %s\n", failure(setxattr(path, "trusted.note", "x", 1, 0)));
  printf("no name space: %s\n", failure(setxattr(path, "note", "x", 1, 0)));
  printf("a name space alone: %s\n", failure(setxattr(path, "user.", "x", 1, 0)));
  printf("a missing file: %s\n", failure(getxattr("threads-xattr-missing", "user.note", value, sizeof value)));
  symlink(path, "threads-xattr-link");
  printf("through a link: %ld; on the link: %s\n", (long)getxattr("threads-xattr-link", "user.note", NULL, 0),
         failure(lsetxattr("threads-xattr-link", "user.note", "x", 1, 0)));
  /* One after the other: the order in which a call's arguments are worked out is the compiler's. */
  const char *removed = failure(removexattr(path, "user.note"));
  printf("remove: %s, again: %s\n", removed, failure(fremovexattr(fd, "user.note")));
  printf("left: %ld bytes of names\n", (long)listxattr(path, names, sizeof names));
  close(fd);
  unlink("threads-xattr-link");
  unlink(path);
  return 0;
}

static volatile int queued_values[8];
static volatile int queued_count;
static volatile int queued_code_ok = 1;
static volatile int queued_sender_ok = 1;

static void queued_handler(int number, siginfo_t *info, void *context) {
  (void)number;
  (void)context;
  if (queued_count < 8) queued_values[queued_count++] = info->si_value.sival_int;
  if (info->si_code != SI_QUEUE) queued_code_ok = 0;
  if (info->si_pid != getpid() || info->si_uid != getuid()) queued_sender_ok = 0;
}

/* The siginfo sigqueue makes, for the calls the C library has no wrapper of. */
static void queued_info(siginfo_t *info, int number, int code, int value) {
  memset(info, 0, sizeof *info);
  info->si_signo = number;
  info->si_code = code;
  info->si_pid = getpid();
  info->si_uid = getuid();
  info->si_value.sival_int = value;
}

/* sigqueue: signals that carry a value, each instance of a real-time signal kept. */
static int queued_signals(void) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_sigaction = queued_handler;
  action.sa_flags = SA_SIGINFO;
  sigemptyset(&action.sa_mask);
  sigaction(SIGRTMIN, &action, NULL);
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGRTMIN);
  sigaddset(&set, SIGRTMIN + 1);
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  for (int value = 11; value <= 33; value += 11) sigqueue(getpid(), SIGRTMIN, (union sigval){.sival_int = value});
  sigset_t one;
  sigemptyset(&one);
  sigaddset(&one, SIGRTMIN);
  sigprocmask(SIG_UNBLOCK, &one, NULL);
  printf("handled %d in order: %d %d %d\n", queued_count, queued_values[0], queued_values[1], queued_values[2]);
  printf("each queued: %s, from this process: %s\n", queued_code_ok ? "yes" : "no", queued_sender_ok ? "yes" : "no");

  /* A standard signal is pending once, however often it is queued. */
  sigqueue(getpid(), SIGUSR1, (union sigval){.sival_int = 5});
  sigqueue(getpid(), SIGUSR1, (union sigval){.sival_int = 6});
  sigemptyset(&one);
  sigaddset(&one, SIGUSR1);
  struct timespec none = {0, 0};
  siginfo_t info;
  int first = sigtimedwait(&one, &info, &none);
  int value = info.si_value.sival_int;
  int second = sigtimedwait(&one, &info, &none);
  printf("a standard signal queued twice: %s with %d, then %s\n", first == SIGUSR1 ? "SIGUSR1" : "nothing", value,
         second < 0 ? "nothing" : "another");

  /* To one thread, by the system call pthread_sigqueue makes. */
  queued_info(&info, SIGRTMIN + 1, SI_QUEUE, 99);
  long sent = syscall(SYS_rt_tgsigqueueinfo, getpid(), (pid_t)syscall(SYS_gettid), SIGRTMIN + 1, &info);
  sigemptyset(&one);
  sigaddset(&one, SIGRTMIN + 1);
  memset(&info, 0, sizeof info);
  int taken = sigtimedwait(&one, &info, &none);
  printf("to this thread: %s, value %d\n", sent == 0 && taken == SIGRTMIN + 1 ? "taken" : "lost",
         info.si_value.sival_int);
  fflush(stdout);

  int ready[2];
  if (pipe(ready) != 0) return 1;
  pid_t child = fork();
  if (child == 0) {
    sigqueue(getppid(), SIGRTMIN + 1, (union sigval){.sival_int = 77});
    char byte;
    read(ready[0], &byte, 1);
    _exit(0);
  }
  memset(&info, 0, sizeof info);
  taken = sigwaitinfo(&one, &info);
  printf("from the child: value %d, its pid: %s, queued: %s\n", info.si_value.sival_int,
         info.si_pid == child ? "yes" : "no", info.si_code == SI_QUEUE ? "yes" : "no");
  /* Only a process signalling itself may say that kill or the kernel sent it. */
  queued_info(&info, SIGUSR1, SI_USER, 0);
  errno = 0;
  sent = syscall(SYS_rt_sigqueueinfo, child, SIGUSR1, &info);
  printf("posing as kill to the child: %s\n", sent == 0 ? "sent" : failure(sent));
  sent = syscall(SYS_rt_sigqueueinfo, getpid(), SIGUSR1, &info);
  printf("and to itself: %s\n", sent == 0 ? "sent" : failure(sent));
  write(ready[1], "x", 1);
  waitpid(child, NULL, 0);
  return 0;
}

extern char **environ;

/* Calls made of ones the kernel has: preadv2, pwritev2, sendmmsg, recvmmsg, the memory locks, execveat. */
/** What the Linux Test Project found the runner to do otherwise. */
static void mended_calls(void) {
  struct {
    long type;
    char text[1024];
  } message = {1, ""};
  int queue = msgget(IPC_PRIVATE, 0600);
  int sent = 0;
  while (sent < 1000 && msgsnd(queue, &message, sizeof message.text, IPC_NOWAIT) == 0) sent += 1;
  int refused = errno;
  printf("a full message queue: %s\n", sent < 1000 && refused == EAGAIN ? "EAGAIN" : "another answer");
  msgctl(queue, IPC_RMID, NULL);

  struct sigaction action = {.sa_handler = on_alarm};
  sigaction(SIGALRM, &action, NULL);
  struct itimerval soon = {.it_value = {.tv_usec = 50000}};
  struct timespec asked = {30, 0}, rest = {0, 0};
  setitimer(ITIMER_REAL, &soon, NULL);
  errno = 0;
  int slept = nanosleep(&asked, &rest);
  int why = errno;
  printf("a sleep cut short: %s, with time left: %s\n", slept < 0 && why == EINTR ? "EINTR" : "another answer",
         rest.tv_sec >= 1 && rest.tv_sec < 30 ? "yes" : "no");

  char *page = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  page[0] = 7;
  mprotect(page, 4096, PROT_NONE);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    mprotect(page, 4096, PROT_READ);
    _exit(page[0]);
  }
  int status = 0;
  waitpid(child, &status, 0);
  printf("a page without access in a fork's child: %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : -1);
  munmap(page, 4096);
}

static int composed_calls(void) {
  const char *path = "/tmp/threads-calls";
  int fd = open(path, O_CREAT | O_TRUNC | O_RDWR, 0600);
  char left[4] = {0}, right[8] = {0};
  struct iovec out[2] = {{"abcd", 4}, {"efghij", 6}};
  printf("pwritev2 at 2: %ld\n", syscall(SYS_pwritev2, fd, out, 2, 2L, 0L, 0));
  /* The write first, then where it left the position: not as two arguments of one call. */
  long put = syscall(SYS_pwritev2, fd, out, 1, -1L, -1L, 0);
  printf("pwritev2 at the position: %ld, now at %ld\n", put, (long)lseek(fd, 0, SEEK_CUR));
  struct iovec in[2] = {{left, 3}, {right, 7}};
  long got = syscall(SYS_preadv2, fd, in, 2, 1L, 0L, 0);
  printf("preadv2 at 1: %ld \"%s\" \"%s\", still at %ld\n", got, left, right, (long)lseek(fd, 0, SEEK_CUR));
  lseek(fd, 0, SEEK_SET);
  memset(right, 0, sizeof right);
  got = syscall(SYS_preadv2, fd, in, 1, -1L, -1L, 0);
  printf("preadv2 at the position: %ld \"%s\", now at %ld\n", got, left, (long)lseek(fd, 0, SEEK_CUR));
  errno = 0;
  got = syscall(SYS_preadv2, fd, in, 1, 0L, 0L, 0x4000);
  printf("a flag there is not: %s\n", got < 0 && errno == EOPNOTSUPP ? "EOPNOTSUPP" : "another answer");
  close(fd);
  unlink(path);

  int pair[2];
  if (socketpair(AF_UNIX, SOCK_DGRAM, 0, pair) != 0) return 1;
  struct iovec parts[3] = {{"one", 3}, {"three", 5}, {"fifteen letters", 15}};
  struct mmsghdr sending[3];
  memset(sending, 0, sizeof sending);
  for (int at = 0; at < 3; at += 1) {
    sending[at].msg_hdr.msg_iov = &parts[at];
    sending[at].msg_hdr.msg_iovlen = 1;
  }
  int sent = sendmmsg(pair[0], sending, 3, 0);
  printf("sendmmsg: %d, of %u %u %u bytes\n", sent, sending[0].msg_len, sending[1].msg_len, sending[2].msg_len);
  char texts[4][32];
  struct iovec rooms[4];
  struct mmsghdr receiving[4];
  memset(receiving, 0, sizeof receiving);
  memset(texts, 0, sizeof texts);
  for (int at = 0; at < 4; at += 1) {
    rooms[at] = (struct iovec){texts[at], sizeof texts[at] - 1};
    receiving[at].msg_hdr.msg_iov = &rooms[at];
    receiving[at].msg_hdr.msg_iovlen = 1;
  }
  int received = recvmmsg(pair[1], receiving, 4, MSG_WAITFORONE, NULL);
  printf("recvmmsg: %d:", received);
  for (int at = 0; at < received; at += 1) printf(" %u \"%s\"", receiving[at].msg_len, texts[at]);
  errno = 0;
  received = recvmmsg(pair[1], receiving, 4, MSG_DONTWAIT, NULL);
  printf("\nnothing left: %s\n", received < 0 && errno == EAGAIN ? "EAGAIN" : "another answer");

  char *page = mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  page[0] = page[4096] = 1;
  unsigned char in_core[2] = {0, 0};
  int result = mincore(page, 8192, in_core);
  printf("mincore: %s, in memory: %d %d\n", outcome(result), in_core[0] & 1, in_core[1] & 1);
  errno = 0;
  result = mincore(page + 1, 4096, in_core);
  printf("of an address inside a page: %s\n", result < 0 && errno == EINVAL ? "EINVAL" : "another answer");
  munmap(page + 4096, 4096);
  errno = 0;
  result = mincore(page, 8192, in_core);
  printf("of a range with a hole: %s\n", result < 0 && errno == ENOMEM ? "ENOMEM" : "another answer");
  printf("mlock2: %s, with a flag there is not: %s\n", outcome((int)syscall(SYS_mlock2, page, 4096L, 0)),
         failure(syscall(SYS_mlock2, page, 4096L, 0x80)));
  printf("mlockall of nothing: %s; munlockall: %s\n", failure(mlockall(0)), outcome(munlockall()));

  mended_calls();
  errno = 0;
  char *said[] = {"threads", "said", "by descriptor", NULL};
  result = (int)syscall(SYS_execveat, AT_FDCWD, "", said, environ, 0);
  printf("execveat of no path: %s\n", failure(result));
  result = (int)syscall(SYS_execveat, AT_FDCWD, "/proc/self/exe", said, environ, 0x4000);
  printf("with a flag there is not: %s\n", failure(result));
  fflush(stdout);
  fd = open("/proc/self/exe", O_RDONLY);
  fexecve(fd, said, environ);
  printf("fexecve failed: %s\n", strerror(errno));
  return 1;
}

/* The header and one half of the sets of capget and capset, which the C library does not declare. */
struct cap_header {
  uint32_t version;
  int pid;
};
struct cap_half {
  uint32_t effective, permitted, inheritable;
};

/* What a user has of root's privilege: nothing, and no way to more. */
/* A fault of the program's own: its handler is told where, and goes on from somewhere else. */
static sigjmp_buf out_of_fault;
static volatile long fault_at = -1;
static volatile int fault_code, fault_depth;

/* A load whose result goes nowhere: what a runtime polls a page with, to be stopped by a fault. */
static void polls(volatile int *page) {
#ifdef __riscv
  __asm__ volatile("lwu zero, 0(%0)" : : "r"(page) : "memory");
#else
  (void)*page;
#endif
}

static volatile int fault_protected;

static void on_fault(int signal, siginfo_t *info, void *context) {
  (void)context;
  fault_at = (long)info->si_addr;
  fault_code = info->si_code == SEGV_MAPERR;
  fault_protected = info->si_code == SEGV_ACCERR;
  fault_depth += signal == SIGSEGV;
  siglongjmp(out_of_fault, 1);
}

static void *faults_in_a_thread(void *arg) {
  volatile int *nothing = (volatile int *)arg;
  if (sigsetjmp(out_of_fault, 1) == 0) *nothing = 1;
  return (void *)fault_at;
}

/* How a child that reads address 24 ends, having first done `prepare`. */
static const char *fault_ends(void (*prepare)(void)) {
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    prepare();
    volatile int *nothing = (volatile int *)24;
    _exit(*nothing);
  }
  int status;
  waitpid(child, &status, 0);
  if (WIFSIGNALED(status)) return WTERMSIG(status) == SIGSEGV ? "ended by SIGSEGV" : "ended by another signal";
  return "exited";
}

static void default_first(void) { signal(SIGSEGV, SIG_DFL); }

static void ignores_first(void) { signal(SIGSEGV, SIG_IGN); }

static void blocks_first(void) {
  struct sigaction act = {.sa_sigaction = on_fault, .sa_flags = SA_SIGINFO};
  sigaction(SIGSEGV, &act, NULL);
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGSEGV);
  sigprocmask(SIG_BLOCK, &set, NULL);
}

static int traps(void) {
  struct sigaction act = {.sa_sigaction = on_fault, .sa_flags = SA_SIGINFO};
  sigemptyset(&act.sa_mask);
  sigaction(SIGSEGV, &act, NULL);
  volatile int *nothing = (volatile int *)16;
  volatile int reads = 0;
  if (sigsetjmp(out_of_fault, 1) == 0) reads = *nothing;
  printf("a read of address 16: the handler was told %ld, nothing mapped there: %s\n", fault_at, fault_code ? "yes" : "no");
  if (sigsetjmp(out_of_fault, 1) == 0) *nothing = reads;
  printf("a write, and the handler ran again: %d times\n", fault_depth);
  pthread_t thread;
  void *told;
  pthread_create(&thread, NULL, faults_in_a_thread, (void *)40);
  pthread_join(thread, &told);
  printf("in another thread: told %ld\n", (long)told);
  /* A page taken away stops the thread that polls it, and one given back does not. */
  volatile int *page = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  page[1] = 7;
  polls(page);
  mprotect((void *)page, 4096, PROT_NONE);
  int stopped = 0;
  if (sigsetjmp(out_of_fault, 1) == 0) polls(page + 3);
  else stopped = 1;
  printf("a poll of a page taken away: stopped %d, at byte %ld of it, by its protection: %s\n", stopped,
         fault_at - (long)page, fault_protected ? "yes" : "no");
  mprotect((void *)page, 4096, PROT_READ);
  stopped = 0;
  if (sigsetjmp(out_of_fault, 1) == 0) polls(page);
  else stopped = 1;
  printf("given back: stopped %d, and it holds %d\n", stopped, page[1]);
  munmap((void *)page, 4096);
  printf("a child with no handler: %s\n", fault_ends(default_first));
  printf("a child that ignores the signal: %s\n", fault_ends(ignores_first));
  printf("a child that blocks it: %s\n", fault_ends(blocks_first));
  printf("and the program goes on\n");
  return 0;
}

static int parent_death_fd;

static void on_parent_death(int signal) {
  (void)signal;
  if (write(parent_death_fd, "d", 1) != 1) _exit(1);
  _exit(0);
}

/* `struct sched_attr` as Linux first had it. */
struct attr_of_thread {
  unsigned size, policy;
  unsigned long long flags;
  int nice;
  unsigned priority;
  unsigned long long runtime, deadline, period;
};

static long long waited_from(const struct timespec *start) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (now.tv_sec - start->tv_sec) * 1000LL + (now.tv_nsec - start->tv_nsec) / 1000000;
}

static int wait_word, other_word;
static int waiter_ids[4];

static long word_call(int *word, int op, unsigned value, unsigned long more, int *second, unsigned last) {
  return syscall(SYS_futex, word, op, value, more, second, last);
}

static int owned_word, owned_taken, owned_waiter;

static char state_of(int *id, char wanted);

/* Owns the word, sees somebody wait for it, and ends: as it is, or after it gave up the word itself. */
static void *ends_as_owner(void *gives_up) {
  word_call(&owned_word, FUTEX_LOCK_PI, 0, 0, NULL, 0);
  __atomic_store_n(&owned_taken, 1, __ATOMIC_SEQ_CST);
  state_of(&owned_waiter, 'S');
  if (gives_up == NULL) return NULL;
  __atomic_store_n(&owned_word, FUTEX_OWNER_DIED, __ATOMIC_SEQ_CST);
  long woken = word_call(&owned_word, FUTEX_WAKE, 1, 0, NULL, 0);
  return (void *)(intptr_t)(woken < 0 ? errno : 0);
}

static void waits_for_owners(void) {
  owned_waiter = syscall(SYS_gettid);
  for (int gives_up = 0; gives_up <= 1; gives_up += 1) {
    pthread_t owner;
    void *answer;
    owned_word = owned_taken = 0;
    pthread_create(&owner, NULL, ends_as_owner, gives_up ? &owned_word : NULL);
    while (!__atomic_load_n(&owned_taken, __ATOMIC_SEQ_CST)) usleep(1000);
    long got = word_call(&owned_word, FUTEX_LOCK_PI, 0, 0, NULL, 0);
    int word = owned_word;
    pthread_join(owner, &answer);
    printf("the owner ended%s: %ld, mine %d, its owner died %d, a plain wake E%d\n", gives_up ? " without the word" : "", got,
           (word & FUTEX_TID_MASK) == owned_waiter, (word & FUTEX_OWNER_DIED) != 0, (int)(intptr_t)answer);
  }
}

/* Sleeps on the word for its own bit alone, until it is woken. */
static void *sleeps_for_a_bit(void *given) {
  int index = (int)(intptr_t)given;
  __atomic_store_n(&waiter_ids[index], (int)syscall(SYS_gettid), __ATOMIC_SEQ_CST);
  return (void *)word_call(&wait_word, FUTEX_WAIT_BITSET_PRIVATE, 0, 0, NULL, 1u << index);
}

/* The state /proc has of a thread, once it is the one waited for or ten seconds went by. */
static char state_of(int *id, char wanted) {
  char state = '?';
  for (int tries = 0; tries < 1000 && state != wanted; tries += 1) {
    usleep(10000);
    int thread = __atomic_load_n(id, __ATOMIC_SEQ_CST);
    if (thread == 0) continue;
    char path[64], line[256] = "";
    snprintf(path, sizeof path, "/proc/self/task/%d/stat", thread);
    int fd = open(path, O_RDONLY);
    if (fd < 0) continue;
    if (read(fd, line, sizeof line - 1) < 0) line[0] = 0;
    close(fd);
    char *name_end = strrchr(line, ')');
    if (name_end != NULL && name_end[1] != 0) state = name_end[2];
  }
  return state;
}

/* How long a call on a socket waits, who sleeps on a futex, and an open that a lease holds up. */
static int waits(void) {
  int pair[2];
  char bytes[4096] = "";
  struct timeval limit = {0, 50000};
  struct timespec start;
  socketpair(AF_UNIX, SOCK_STREAM, 0, pair);
  int set = setsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  setsockopt(pair[0], SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit);
  clock_gettime(CLOCK_MONOTONIC, &start);
  long result = recv(pair[0], bytes, sizeof bytes, 0);
  int why = errno;
  long long took = waited_from(&start);
  printf("SO_RCVTIMEO: %s, recv: %ld %s, not before its time: %s\n", outcome(set), result, strerror(why),
         took >= 45 ? "yes" : "no");
  clock_gettime(CLOCK_MONOTONIC, &start);
  result = read(pair[0], bytes, sizeof bytes);
  why = errno;
  took = waited_from(&start);
  printf("read: %ld %s, not before its time: %s\n", result, strerror(why), took >= 45 ? "yes" : "no");
  do result = send(pair[0], bytes, sizeof bytes, 0);
  while (result > 0);
  why = errno;
  printf("SO_SNDTIMEO, send to one that does not read: %ld %s\n", result, strerror(why));
  close(pair[0]);
  close(pair[1]);

  pthread_t threads[4];
  void *answers[4];
  for (int index = 0; index < 4; index += 1)
    pthread_create(&threads[index], NULL, sleeps_for_a_bit, (void *)(intptr_t)index);
  char states[5] = "";
  for (int index = 0; index < 4; index += 1) states[index] = state_of(&waiter_ids[index], 'S');
  printf("four threads that sleep on a futex: %s\n", states);
  long other_bit = word_call(&wait_word, FUTEX_WAKE_BITSET_PRIVATE, 4, 0, NULL, 1u << 9);
  long one_bit = word_call(&wait_word, FUTEX_WAKE_BITSET_PRIVATE, 4, 0, NULL, 1u << 2);
  long moved = word_call(&wait_word, FUTEX_CMP_REQUEUE_PRIVATE, 1, 1, &other_word, 0);
  printf("woken for a bit nobody has: %ld, for one that one has: %ld, one woken and one moved: %ld\n", other_bit,
         one_bit, moved);
  long there = word_call(&other_word, FUTEX_WAKE_PRIVATE, 4, 0, NULL, 0);
  long left = word_call(&wait_word, FUTEX_WAKE_PRIVATE, 4, 0, NULL, 0);
  for (int index = 0; index < 4; index += 1) pthread_join(threads[index], &answers[index]);
  printf("woken where it was moved to: %ld, where the last was: %ld, then nobody: %ld\n", there, left,
         word_call(&wait_word, FUTEX_WAKE_PRIVATE, 4, 0, NULL, 0));

  waits_for_owners();

  const char *path = "/tmp/threads-waits";
  int writer = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  int refused = fcntl(writer, F_SETLEASE, F_RDLCK);
  printf("a read lease of a file open for writing: %s\n", outcome(refused));
  close(writer);
  int fd = open(path, O_RDONLY);
  sigset_t io;
  sigemptyset(&io);
  sigaddset(&io, SIGIO);
  sigprocmask(SIG_BLOCK, &io, NULL);
  int given = fcntl(fd, F_SETLEASE, F_RDLCK);
  printf("of one that is not: %s, it is F_RDLCK: %s\n", outcome(given), fcntl(fd, F_GETLEASE) == F_RDLCK ? "yes" : "no");
  int opened = open(path, O_WRONLY | O_NONBLOCK);
  why = errno;
  struct timespec ten = {10, 0};
  int told = sigtimedwait(&io, NULL, &ten);
  printf("an open for writing that does not wait: %d %s, its holder was told: %s\n", opened, strerror(why),
         told == SIGIO ? "yes" : "no");
  pid_t child = fork();
  if (child == 0) {
    close(fd);
    _exit(open(path, O_WRONLY) >= 0 ? 0 : 1);
  }
  usleep(100000);
  int status = -1;
  pid_t early = waitpid(child, &status, WNOHANG);
  int let_go = fcntl(fd, F_SETLEASE, F_UNLCK);
  waitpid(child, &status, 0);
  printf("one that waits is not done: %s, the lease given up: %s, then it is: %s\n", early == 0 ? "yes" : "no",
         outcome(let_go), status == 0 ? "yes" : "no");
  close(fd);
  unlink(path);
  return 0;
}
/* Puts the result of a call, or the number of its error, which every C library has the same. */
static const char *number(long result) {
  static char texts[8][24];
  static int at;
  char *text = texts[at++ % 8];
  if (result < 0) snprintf(text, 24, "E%d", errno);
  else snprintf(text, 24, "%ld", result);
  return text;
}

static struct sockaddr_in of_loopback(int port) {
  struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  return to;
}

/* A bound UDP or TCP socket, and the address it was given. */
static int bound(int kind, struct sockaddr_in *at) {
  int fd = socket(AF_INET, kind, 0);
  socklen_t size = sizeof *at;
  *at = of_loopback(0);
  bind(fd, (struct sockaddr *)at, sizeof *at);
  getsockname(fd, (struct sockaddr *)at, &size);
  return fd;
}

static int tcp_state_of(int fd) {
  unsigned char info[256] = {0};
  socklen_t size = sizeof info;
  return getsockopt(fd, IPPROTO_TCP, 11, info, &size) == 0 ? info[0] : -1;
}

/* One message with room for `room` bytes of control data, and what came of it. */
static void credentials_in(int fd, size_t room) {
  char byte[8];
  _Alignas(struct cmsghdr) char control[64] = {0};
  struct iovec part = {byte, sizeof byte};
  struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control, .msg_controllen = room};
  long got = recvmsg(fd, &message, 0);
  struct cmsghdr *first = CMSG_FIRSTHDR(&message);
  struct ucred who = {0};
  if (first != NULL && message.msg_controllen >= CMSG_LEN(sizeof who)) memcpy(&who, CMSG_DATA(first), sizeof who);
  printf("with room for %zu: %s, %zu bytes of control, cut short: %s, from this process: %s\n", room, number(got),
         (size_t)message.msg_controllen, message.msg_flags & MSG_CTRUNC ? "yes" : "no", who.pid == getpid() ? "yes" : "no");
}

/* What sockets do at the edges: credentials, peeking, errors told late, groups, shared ports. */
static int socket_rules(void) {
  int pair[2], on = 1;
  socketpair(AF_UNIX, SOCK_STREAM, 0, pair);
  setsockopt(pair[1], SOL_SOCKET, SO_PASSCRED, &on, sizeof on);
  for (int i = 0; i < 3; i++) write(pair[0], "x", 1), credentials_in(pair[1], (size_t[]){64, 20, 0}[i]);
  on = 0;
  setsockopt(pair[1], SOL_SOCKET, SO_PASSCRED, &on, sizeof on);

  char text[16] = {0};
  int from = 2;
  setsockopt(pair[1], SOL_SOCKET, 42, &from, sizeof from);
  write(pair[0], "abcdef", 6);
  long peeked = recv(pair[1], text, sizeof text, MSG_PEEK);
  printf("a peek from 2: %s %.4s", number(peeked), text);
  long again = recv(pair[1], text, sizeof text, MSG_PEEK | MSG_DONTWAIT);
  printf(", another: %s", number(again));
  long all = recv(pair[1], text, sizeof text, 0);
  printf(", a read: %s %.6s\n", number(all), text);

  struct sockaddr_in at;
  int listener = bound(SOCK_STREAM, &at);
  listen(listener, 4);
  int client = socket(AF_INET, SOCK_STREAM, 0);
  connect(client, (struct sockaddr *)&at, sizeof at);
  int server = accept(listener, NULL, NULL);
  printf("states: %d %d %d", tcp_state_of(listener), tcp_state_of(client), tcp_state_of(server));
  write(client, "gone", 4);
  strcpy(text, "kept");
  struct pollfd ready = {server, POLLIN, 0};
  poll(&ready, 1, 2000);
  long dropped = recv(server, text, 4, MSG_TRUNC);
  close(client);
  poll(&ready, 1, 2000);
  printf(", after the peer closed: %d; a receive that drops: %s, and the memory is %.4s\n", tcp_state_of(server),
         number(dropped), text);

  int nobody = bound(SOCK_DGRAM, &at);
  close(nobody);
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  connect(udp, (struct sockaddr *)&at, sizeof at);
  for (int i = 0; i < 3; i++) {
    long sent = send(udp, "x", 1, 0);
    printf("%s%s", i == 0 ? "sends to nobody: " : " ", number(sent));
    usleep(20000);
  }
  recv(udp, text, 1, MSG_DONTWAIT);
  struct sockaddr nowhere = {.sa_family = AF_UNSPEC};
  connect(udp, &nowhere, sizeof nowhere);
  socklen_t size = sizeof at;
  getsockname(udp, (struct sockaddr *)&at, &size);
  printf("; not connected any more: address %x, port %d\n", ntohl(at.sin_addr.s_addr), ntohs(at.sin_port));

  struct timespec stamp;
  long before = ioctl(udp, 0x8907, &stamp);
  printf("the time of the last datagram, before one came: %s", number(before));
  bind(udp, (struct sockaddr *)&(struct sockaddr_in){.sin_family = AF_INET}, sizeof at);
  getsockname(udp, (struct sockaddr *)&at, &size);
  at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  sendto(udp, "x", 1, 0, (struct sockaddr *)&at, sizeof at);
  recv(udp, text, 1, 0);
  long after = ioctl(udp, 0x8907, &stamp);
  printf(", and after: %s\n", number(after));

  int words[4] = {-1, -1, -1, -1};
  size = sizeof words;
  long asked = getsockopt(udp, SOL_SOCKET, SO_TYPE, words, &size);
  printf("an option into more room than it takes: %s, %d bytes, past it %d\n", number(asked), (int)size, words[1]);

  /* A send of more than any buffer holds waits until all of it is sent. */
  size_t much = 3 << 20;
  pid_t reader = fork();
  if (reader == 0) {
    char *into = malloc(much);
    size_t read_ = 0;
    for (long got; read_ < much && (got = read(pair[1], into, much)) > 0;) read_ += got;
    _exit(read_ == much ? 0 : 1);
  }
  struct iovec parts[2] = {{calloc(1, much), much / 2}, {NULL, much / 2}};
  parts[1].iov_base = (char *)parts[0].iov_base + much / 2;
  struct msghdr large = {.msg_iov = parts, .msg_iovlen = 2};
  long whole = sendmsg(pair[0], &large, 0);
  int status = -1;
  waitpid(reader, &status, 0);
  printf("a message of 3 MiB: %s, and it came: %s\n", number(whole), status == 0 ? "yes" : "no");

  struct sockaddr_un name = {.sun_family = AF_UNIX};
  int length = (int)offsetof(struct sockaddr_un, sun_path) + 1 +
               snprintf(name.sun_path + 1, 64, "nuriteo-rules-%d", (int)getpid());
  int stream = socket(AF_UNIX, SOCK_STREAM, 0), datagram = socket(AF_UNIX, SOCK_DGRAM, 0);
  bind(stream, (struct sockaddr *)&name, length);
  long other = connect(datagram, (struct sockaddr *)&name, length);
  printf("an abstract name of a stream socket, to a datagram one: %s", number(other));
  long same = bind(datagram, (struct sockaddr *)&name, length);
  printf(", and it can have it too: %s\n", number(same));

  struct ip_mreqn group = {.imr_multiaddr.s_addr = htonl(0xe0000264), .imr_address.s_addr = htonl(INADDR_LOOPBACK)};
  int hears[2];
  on = 1;
  struct sockaddr_in to = {.sin_family = AF_INET, .sin_addr = group.imr_multiaddr};
  for (int i = 0; i < 2; i++) {
    hears[i] = socket(AF_INET, SOCK_DGRAM, 0);
    setsockopt(hears[i], SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
    bind(hears[i], (struct sockaddr *)&to, sizeof to);
    size = sizeof to;
    getsockname(hears[i], (struct sockaddr *)&to, &size);
  }
  setsockopt(hears[0], IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group);
  int sender = socket(AF_INET, SOCK_DGRAM, 0);
  setsockopt(sender, IPPROTO_IP, IP_MULTICAST_IF, &group, sizeof group);
  long sent = sendto(sender, "group", 5, 0, (struct sockaddr *)&to, sizeof to);
  printf("to a group: %s", number(sent));
  for (int i = 0; i < 2; i++) {
    ready = (struct pollfd){hears[i], POLLIN, 0};
    poll(&ready, 1, 2000);
    long got = recv(hears[i], text, sizeof text, MSG_DONTWAIT);
    printf("%s%s", i == 0 ? ", one of it has " : ", another bound to it ", number(got));
  }
  puts("");

  int shared[3], counts[3] = {0};
  at = of_loopback(0);
  for (int i = 0; i < 3; i++) {
    shared[i] = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    setsockopt(shared[i], SOL_SOCKET, SO_REUSEPORT, &on, sizeof on);
    bind(shared[i], (struct sockaddr *)&at, sizeof at);
    size = sizeof at;
    getsockname(shared[i], (struct sockaddr *)&at, &size);
    listen(shared[i], 64);
  }
  for (int i = 0; i < 60; i++) {
    int one = socket(AF_INET, SOCK_STREAM, 0);
    connect(one, (struct sockaddr *)&at, sizeof at);
    for (int j = 0; j < 3; j++)
      for (int got; (got = accept(shared[j], NULL, NULL)) >= 0; counts[j]++) close(got);
    close(one);
  }
  for (int j = 0; j < 3; j++)
    for (int got; (got = accept(shared[j], NULL, NULL)) >= 0; counts[j]++) close(got);
  printf("60 connections to a port three share: %d, each had some: %s\n", counts[0] + counts[1] + counts[2],
         counts[0] && counts[1] && counts[2] ? "yes" : "no");

  /* One datagram that goes another way than the socket's options say. */
  int receiver = bound(SOCK_DGRAM, &at);
  union {
    struct cmsghdr align;
    char room[128];
  } control = {0};
  struct iovec one_byte = {text, 1};
  struct sockaddr_in source = {0};
  struct msghdr way = {.msg_name = &at, .msg_namelen = sizeof at, .msg_iov = &one_byte, .msg_iovlen = 1};
  way.msg_control = control.room;
  way.msg_controllen = CMSG_SPACE(sizeof(int)) * 2 + CMSG_SPACE(sizeof(struct in_pktinfo));
  struct cmsghdr *each = CMSG_FIRSTHDR(&way);
  *each = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = IPPROTO_IP, .cmsg_type = IP_TTL};
  *(int *)CMSG_DATA(each) = 42;
  each = CMSG_NXTHDR(&way, each);
  *each = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = IPPROTO_IP, .cmsg_type = IP_TOS};
  *(int *)CMSG_DATA(each) = 16;
  each = CMSG_NXTHDR(&way, each);
  *each = (struct cmsghdr){
      .cmsg_len = CMSG_LEN(sizeof(struct in_pktinfo)), .cmsg_level = IPPROTO_IP, .cmsg_type = IP_PKTINFO};
  *(struct in_pktinfo *)CMSG_DATA(each) = (struct in_pktinfo){.ipi_spec_dst.s_addr = htonl(0x7f000002)};
  sender = socket(AF_INET, SOCK_DGRAM, 0);
  sent = sendmsg(sender, &way, 0);
  printf("a datagram with its own way: %s", number(sent));
  /* What is asked for after it came is told all the same. */
  setsockopt(receiver, IPPROTO_IP, IP_RECVTTL, &on, sizeof on);
  setsockopt(receiver, IPPROTO_IP, IP_RECVTOS, &on, sizeof on);
  way.msg_name = &source;
  way.msg_controllen = sizeof control.room;
  recvmsg(receiver, &way, 0);
  printf(", from %x", ntohl(source.sin_addr.s_addr));
  for (each = CMSG_FIRSTHDR(&way); each != NULL; each = CMSG_NXTHDR(&way, each))
    printf(", %s %d", each->cmsg_type == IP_TTL ? "ttl" : "tos", *CMSG_DATA(each));
  way.msg_name = &at;
  way.msg_controllen = CMSG_SPACE(sizeof(int));
  each = CMSG_FIRSTHDR(&way);
  *each = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = IPPROTO_IP, .cmsg_type = IP_TTL};
  *(int *)CMSG_DATA(each) = 256;
  sent = sendmsg(sender, &way, 0);
  printf("; a ttl of 256: %s\n", number(sent));

  /* A port that bind picked is free again when nobody listens where the socket connects to. */
  struct sockaddr_in closed;
  close(bound(SOCK_STREAM, &closed));
  int picked = bound(SOCK_STREAM, &at);
  long refused = connect(picked, (struct sockaddr *)&closed, sizeof closed);
  printf("nobody listens: %s", number(refused));
  long taken = bind(socket(AF_INET, SOCK_STREAM, 0), (struct sockaddr *)&at, sizeof at);
  printf(", and the port is another's: %s\n", number(taken));
  return 0;
}

/* A frame of 4 KiB for each step down. */
__attribute__((noinline)) static int down(int depth) {
  volatile char frame[4096];
  for (size_t at = 0; at < sizeof frame; at += 64) frame[at] = (char)depth;
  return depth == 0 ? 0 : down(depth - 1) + frame[64] - (char)depth;
}

/* Calls that are refused, in the order the kernel looks at what they were given. */
static int call_rules(void) {
  char path[] = "/tmp/rules-XXXXXX";
  int fd = mkstemp(path), pipes[2];
  pipe(pipes);
  write(fd, "0123456789abcdefghij", 20);
  long a = syscall(SYS_lseek, -1, 0L, 99);
  printf("lseek of no file, a bad whence: %s", number(a));
  a = syscall(SYS_lseek, fd, 0L, 99);
  printf(", of a file: %s\n", number(a));
  a = syscall(SYS_clock_nanosleep, 0x7fffffff, 0, NULL, NULL);
  printf("clock_nanosleep of no clock, with no time: %s", number(a));
  a = syscall(SYS_clock_nanosleep, CLOCK_THREAD_CPUTIME_ID, 0, NULL, NULL);
  printf(", of the thread's: %s\n", number(a));
  a = syscall(SYS_getrandom, NULL, 8L, 6);
  printf("getrandom with both flags into nothing: %s\n", number(a));
  a = fcntl(pipes[0], F_SETOWN, 12345678);
  printf("F_SETOWN to nobody: %s", number(a));
  a = syscall(SYS_fcntl, pipes[0], F_SETOWN, -2147483647 - 1);
  printf(", to what has no opposite: %s\n", number(a));
  int opath = open(path, O_PATH);
  a = syscall(SYS_fadvise64, opath, 0L, 10L, 0);
  printf("with O_PATH, fadvise: %s", number(a));
  a = lseek(opath, 0, SEEK_SET);
  printf(", lseek: %s", number(a));
  a = fcntl(opath, F_SETOWN, 0);
  printf(", F_SETOWN: %s\n", number(a));
  long long in = 0, out = 5;
  a = syscall(SYS_copy_file_range, fd, &in, fd, &out, 10L, 0);
  printf("copy_file_range onto itself: %s", number(a));
  in = -1, out = 0;
  a = syscall(SYS_copy_file_range, fd, &in, pipes[1], &out, 1L, 0);
  printf(", to a pipe: %s\n", number(a));
  int appends = open(path, O_WRONLY | O_APPEND);
  off_t start = 0;
  a = sendfile(appends, fd, &start, 4);
  printf("sendfile to a file that appends: %s\n", number(a));
  int zero = open("/dev/zero", O_RDWR);
  int *shared = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, zero, 0);
  pid_t child = fork();
  if (child == 0) _exit((*shared = 7) != 7);
  int status;
  waitpid(child, &status, 0);
  printf("a shared mapping of /dev/zero that a child wrote to: %d\n", *shared);
  int reads_zero = open("/dev/zero", O_RDONLY);
  void *only_read = mmap(NULL, 4096, PROT_READ, MAP_SHARED, reads_zero, 0);
  a = mprotect(only_read, 4096, PROT_READ | PROT_WRITE);
  printf("one of a /dev/zero open to be read, made writable: %s\n", number(a));
  close(reads_zero);
  errno = 0;
  a = flock(pipes[0], LOCK_EX | LOCK_NB);
  printf("flock of a pipe: %s", number(a));
  a = flock(pipes[1], LOCK_EX | LOCK_NB);
  printf(", of its other end: %s\n", number(a));
  struct timespec wait = {0, 1000000};
  a = syscall(SYS_ppoll, NULL, 0L, &wait, NULL, 8L);
  printf("ppoll of nothing: %s, time left %ld\n", number(a), (long)wait.tv_nsec);
  a = syscall(SYS_rt_sigpending, NULL, 9L);
  printf("rt_sigpending of 9 bytes: %s", number(a));
  a = syscall(SYS_rt_sigpending, NULL, 0L);
  printf(", of none: %s\n", number(a));
  /* What there was is not told of a call that is refused. */
  stack_t small = {.ss_sp = path, .ss_size = 16}, before = {.ss_size = 77};
  a = syscall(SYS_sigaltstack, &small, &before);
  printf("sigaltstack of 16 bytes: %s, told of %d\n", number(a), (int)before.ss_size);
  siginfo_t info;
  a = syscall(SYS_waitid, P_ALL, 0, &info, WNOHANG, NULL);
  printf("waitid that waits for nothing: %s\n", number(a));
  unlink(path);
  fflush(stdout);
  child = fork();
  if (child == 0) {
    struct rlimit room;
    getrlimit(RLIMIT_STACK, &room);
    room.rlim_cur = 32 << 20;
    setrlimit(RLIMIT_STACK, &room);
    execl("/proc/self/exe", "threads", "deep", NULL);
    _exit(1);
  }
  int ended = -1;
  siginfo_t of_child;
  waitid(P_PID, child, &of_child, WEXITED | WNOWAIT);
  struct iovec nowhere = {NULL, 8};
  a = syscall(SYS_process_vm_writev, child, &nowhere, 1L, &nowhere, 1L, 0L);
  waitpid(child, &ended, 0);
  printf("24 MiB of stack where the limit is 32: status %d; the memory of what ended: %s\n", ended, number(a));
  return 0;
}
/* What only a riscv64 program asks, and the scheduling calls that take a structure. */
static int of_the_machine(void) {
  struct attr_of_thread attr;
  memset(&attr, 0xff, sizeof attr);
  long result = syscall(SYS_sched_getattr, 0, &attr, sizeof attr, 0);
  printf("sched_getattr: %s, size %u, policy %u, nice %d, priority %u\n", outcome((int)result), attr.size, attr.policy,
         attr.nice, attr.priority);
  printf("into too little room: %s\n", outcome((int)syscall(SYS_sched_getattr, 0, &attr, 8, 0)));
  memset(&attr, 0, sizeof attr);
  attr.size = sizeof attr;
  attr.nice = 5;
  result = syscall(SYS_sched_setattr, 0, &attr, 0);
  errno = 0;
  int nice_now = getpriority(PRIO_PROCESS, 0);
  memset(&attr, 0xff, sizeof attr);
  syscall(SYS_sched_getattr, 0, &attr, sizeof attr, 0);
  printf("sched_setattr with a nice value of 5: %s, getpriority says %d, sched_getattr %d\n", outcome((int)result),
         nice_now, attr.nice);
  memset(&attr, 0, sizeof attr);
  attr.size = sizeof attr;
  attr.policy = SCHED_FIFO;
  attr.priority = 10;
  printf("a real-time policy for a user: %s\n", outcome((int)syscall(SYS_sched_setattr, 0, &attr, 0)));
#ifdef __riscv
  struct {
    long long key;
    unsigned long long value;
  } pairs[4] = {{3, 99}, {4, 99}, {5, 99}, {1000, 99}};
  result = syscall(258, pairs, 4, 0, NULL, 0);
  printf("riscv_hwprobe: %s, the base is IMA: %llu, F and D: %llu, C: %llu, unaligned accesses are fast: %s\n",
         outcome((int)result), pairs[0].value & 1, pairs[1].value & 1, (pairs[1].value >> 1) & 1,
         (pairs[2].value & 7) == 3 ? "yes" : "no");
  printf("a key there is not: %lld with %llu\n", pairs[3].key, pairs[3].value);
  printf("flags there are not: %s\n", outcome((int)syscall(258, pairs, 1, 0, NULL, 0x80)));
  /* Code the program writes, runs until it is translated, writes again and flushes. */
  unsigned *code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  code[0] = 0x00000513 | (7u << 20); /* li a0, 7 */
  code[1] = 0x00008067;              /* ret */
  int (*made)(void) = (int (*)(void))code;
  long flushed = syscall(259, code, code + 2, 0);
  long sum = 0;
  for (int i = 0; i < 300000; i++) sum += made();
  code[0] = 0x00000513 | (9u << 20);
  long again = syscall(259, code, code + 2, 0);
  long after = 0;
  for (int i = 0; i < 300000; i++) after += made();
  printf("code written: %s, ran to %ld; written again and flushed: %s, ran to %ld\n", outcome((int)flushed), sum,
         outcome((int)again), after);
  printf("a flag there is not: %s\n", outcome((int)syscall(259, code, code + 2, 8)));
  munmap(code, 4096);
#endif
  return 0;
}

static int capabilities(void) {
  struct cap_header header = {0, 0};
  long result = syscall(SYS_capget, &header, NULL);
  printf("asking for the version: %s, 0x%x\n", outcome((int)result), header.version);
  struct cap_half sets[2];
  memset(sets, 0xff, sizeof sets);
  header.version = 0x20080522;
  result = syscall(SYS_capget, &header, sets);
  printf("capget: %s, effective %x %x, permitted %x %x, inheritable %x %x\n", outcome((int)result),
         sets[0].effective, sets[1].effective, sets[0].permitted, sets[1].permitted, sets[0].inheritable,
         sets[1].inheritable);
  header.version = 7;
  result = syscall(SYS_capget, &header, sets);
  printf("a version there is not: %s, told 0x%x\n", failure(result), header.version);
  printf("giving up nothing: %s\n", failure(syscall(SYS_capset, &header, sets)));
  sets[0].permitted = sets[0].effective = 1;
  printf("taking CAP_CHOWN: %s\n", failure(syscall(SYS_capset, &header, sets)));
  header.pid = 1;
  sets[0].permitted = sets[0].effective = 0;
  printf("the sets of another process: %s\n", failure(syscall(SYS_capset, &header, sets)));

  printf("CAP_CHOWN is in the bounding set: %d\n", prctl(PR_CAPBSET_READ, 0, 0, 0, 0));
  printf("dropping it from there: %s\n", failure(prctl(PR_CAPBSET_DROP, 0, 0, 0, 0)));
  printf("a capability there is not: %s\n", failure(prctl(PR_CAPBSET_READ, 200, 0, 0, 0)));
  printf("keepcaps: %d", prctl(PR_GET_KEEPCAPS, 0, 0, 0, 0));
  printf(", set: %s", failure(prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0)));
  printf(", now %d\n", prctl(PR_GET_KEEPCAPS, 0, 0, 0, 0));
  printf("no new privileges: %d", prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0));
  printf(", set: %s", failure(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)));
  printf(", now %d\n", prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0));
  printf("and not unset: %s\n", failure(prctl(PR_SET_NO_NEW_PRIVS, 0, 0, 0, 0)));
  /* A process that asks is sent a signal when its parent ends. */
  int told = -1;
  prctl(PR_GET_PDEATHSIG, &told);
  printf("the signal at the parent's end: %d", told);
  printf(", set: %s", failure(prctl(PR_SET_PDEATHSIG, SIGUSR1)));
  prctl(PR_GET_PDEATHSIG, &told);
  printf(", now %d", told == SIGUSR1);
  printf(", a signal there is not: %s\n", failure(prctl(PR_SET_PDEATHSIG, 9999)));
  prctl(PR_SET_PDEATHSIG, 0);
  int ready[2], tell[2];
  if (pipe(ready) != 0 || pipe(tell) != 0) return 1;
  fflush(stdout);
  pid_t middle = fork();
  if (middle == 0) {
    pid_t last = fork();
    if (last == 0) {
      parent_death_fd = tell[1];
      signal(SIGUSR1, on_parent_death);
      prctl(PR_SET_PDEATHSIG, SIGUSR1);
      if (write(ready[1], "r", 1) != 1) _exit(1);
      for (;;) pause();
    }
    char byte;
    _exit(read(ready[0], &byte, 1) == 1 ? 0 : 1);
  }
  waitpid(middle, NULL, 0);
  char heard = '?';
  close(tell[1]);
  printf("the child of a process that ended: %s\n", read(tell[0], &heard, 1) == 1 && heard == 'd' ? "told" : "not told");
  /* A process that asks is the parent of the descendants whose parent ends, and waits for them. */
  int reaps = -1;
  prctl(PR_GET_CHILD_SUBREAPER, &reaps);
  int asked = prctl(PR_SET_CHILD_SUBREAPER, 1);
  printf("a subreaper: %d, set: %s", reaps, failure(asked));
  prctl(PR_GET_CHILD_SUBREAPER, &reaps);
  printf(", now %d\n", reaps);
  int go[2];
  if (pipe(go) != 0) return 1;
  pid_t reaper = getpid();
  fflush(stdout);
  pid_t between = fork();
  if (between == 0) {
    if (fork() == 0) {
      char byte;
      if (read(go[0], &byte, 1) != 1) _exit(9);
      _exit(getppid() == reaper ? 7 : 8);
    }
    _exit(0);
  }
  int ended = 0;
  waitpid(between, &ended, 0);
  if (write(go[1], "g", 1) != 1) return 1;
  pid_t orphan = waitpid(-1, &ended, 0);
  printf("the child of its child that ended is its own: %s, exit %d\n", orphan > 0 && orphan != between ? "waited for" : "not there",
         WEXITSTATUS(ended));
  return 0;
}

static const char *mapping(void *at);

/* More than 2 GiB of address space: reserved, then used a piece at a time, and kept over a fork. */
static int high_memory(void) {
  const size_t gib = (size_t)1 << 30;
  const int anonymous = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE;
  char *reserved = mmap(NULL, 2 * gib + gib / 2, PROT_NONE, anonymous, -1, 0);
  printf("2.5 GiB reserved: %s\n", mapping(reserved));
  if (reserved == MAP_FAILED) return 0;
  /* A page at each end of the reservation and one in the middle. */
  char *pages[3] = {reserved, reserved + gib + gib / 4, reserved + 2 * gib + gib / 2 - 4096};
  for (int i = 0; i < 3; i++) {
    printf("a page made usable: %s\n", outcome(mprotect(pages[i], 4096, PROT_READ | PROT_WRITE)));
    snprintf(pages[i], 4096, "page %d", i);
  }
  printf("the highest is past 2 GiB of this mapping: %s\n", (size_t)(pages[2] - reserved) > 2 * gib ? "yes" : "no");
  char *used = mmap(NULL, gib / 2, PROT_READ | PROT_WRITE, anonymous, -1, 0);
  printf("512 MiB more, usable: %s\n", mapping(used));
  used[0] = 'a';
  used[gib / 2 - 1] = 'z';
  uint32_t *word = (uint32_t *)(pages[2] + 2048);
  printf("a futex up there, nobody waiting: %ld\n", syscall(SYS_futex, word, 1 /* FUTEX_WAKE */, 1, NULL, NULL, 0));
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    int same = used[0] == 'a' && used[gib / 2 - 1] == 'z';
    for (int i = 0; i < 3; i++) {
      char expected[16];
      snprintf(expected, sizeof expected, "page %d", i);
      same = same && strcmp(pages[i], expected) == 0;
    }
    /* What the child writes is its own. */
    strcpy(pages[2], "the child's");
    _exit(same ? 0 : 1);
  }
  int status = 0;
  waitpid(child, &status, 0);
  printf("the child saw it all: %s\n", WIFEXITED(status) && WEXITSTATUS(status) == 0 ? "yes" : "no");
  printf("the parent keeps its own: %s\n", pages[2]);
  printf("unmapped: %s\n", outcome(munmap(reserved, 2 * gib + gib / 2)));
  munmap(used, gib / 2);
  char *again = mmap(NULL, 3 * gib, PROT_NONE, anonymous, -1, 0);
  printf("3 GiB in one piece: %s\n", mapping(again));
  return 0;
}

/* What `reach_far` gives its other thread to do, one address after the other, and when it is done. */
static struct {
  sem_t given, done;
  uint32_t *volatile word;
  int pipe[2];
  int wrong;
} reaching;

/* Uses each word by loads, stores and atomics, and through the kernel, as soon as it is mapped. */
static void *reach(void *unused) {
  (void)unused;
  for (;;) {
    sem_wait(&reaching.given);
    uint32_t *word = reaching.word;
    if (word == NULL) return NULL;
    word[1] = word[0] + 1;
    __atomic_fetch_add(&word[1], 1, __ATOMIC_SEQ_CST);
    if (write(reaching.pipe[1], word, 8) != 8 || read(reaching.pipe[0], word + 2, 8) != 8) reaching.wrong++;
    sem_post(&reaching.done);
  }
}

/*
 * More than 1 GiB mapped for use, a piece at a time, with one page in 64 MiB touched: by this
 * thread, by one that was there before the memory was, and by a forked child. Then a limit.
 */
static int reach_far(void) {
  const size_t mib = (size_t)1 << 20, piece = 256 * mib, step = 64 * mib;
  const int anonymous = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE;
  char *pieces[8];
  pthread_t thread;
  sem_init(&reaching.given, 0, 0);
  sem_init(&reaching.done, 0, 0);
  if (pipe(reaching.pipe) != 0) return 1;
  pthread_create(&thread, NULL, reach, NULL);
  int mapped = 0, right = 0;
  for (int i = 0; i < 8; i++) {
    pieces[i] = mmap(NULL, piece, PROT_READ | PROT_WRITE, anonymous, -1, 0);
    if (pieces[i] == MAP_FAILED) break;
    mapped++;
    for (size_t at = 0; at < piece; at += step) {
      uint32_t *word = (uint32_t *)(pieces[i] + at + step - 4096);
      word[0] = (uint32_t)(i * 1000 + at / step);
      reaching.word = word;
      sem_post(&reaching.given);
      sem_wait(&reaching.done);
      right += word[1] == word[0] + 2 && word[2] == word[0] && word[3] == word[1];
    }
  }
  reaching.word = NULL;
  sem_post(&reaching.given);
  pthread_join(thread, NULL);
  printf("pieces of 256 MiB mapped: %d\n", mapped);
  printf("pages right in both threads: %d, failed calls: %d\n", right, reaching.wrong);
  if (mapped < 8) return 0;
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    int same = 1;
    for (int i = 0; i < 8; i++) {
      for (size_t at = 0; at < piece; at += step) {
        const uint32_t *word = (const uint32_t *)(pieces[i] + at + step - 4096);
        same = same && word[0] == (uint32_t)(i * 1000 + at / step) && word[1] == word[0] + 2;
      }
    }
    _exit(same ? 0 : 1);
  }
  int status = 0;
  waitpid(child, &status, 0);
  printf("a child has them too: %s\n", WIFEXITED(status) && WEXITSTATUS(status) == 0 ? "yes" : "no");

  struct rlimit limit = {.rlim_cur = 2300 * mib, .rlim_max = RLIM_INFINITY};
  printf("a limit of 2300 MiB: %s\n", outcome(setrlimit(RLIMIT_AS, &limit)));
  printf("another 512 MiB: %s\n", mapping(mmap(NULL, 512 * mib, PROT_READ | PROT_WRITE, anonymous, -1, 0)));
  munmap(pieces[7], piece);
  munmap(pieces[6], piece);
  /* Not where the two were: this machine clears what is mapped again. */
  void *reserved = mmap(NULL, 512 * mib + 4096, PROT_NONE, anonymous, -1, 0);
  printf("with two pieces gone: %s\n", mapping(reserved));
  printf("another 512 MiB: %s\n", mapping(mmap(NULL, 512 * mib, PROT_READ | PROT_WRITE, anonymous, -1, 0)));
  limit.rlim_cur = RLIM_INFINITY;
  setrlimit(RLIMIT_AS, &limit);
  printf("with the limit gone: %s\n", mapping(mmap(NULL, 640 * mib, PROT_READ | PROT_WRITE, anonymous, -1, 0)));
  return 0;
}

/* The calls on a reservation of 2 GiB before any of it is used, when there may be no memory for it yet. */
static int reserve_far(void) {
  const size_t gib = (size_t)1 << 30;
  const int anonymous = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE;
  char *at = mmap(NULL, 2 * gib, PROT_NONE, anonymous, -1, 0);
  printf("2 GiB reserved: %s\n", mapping(at));
  if (at == MAP_FAILED) return 1;
  unsigned char resident[1];
  printf("advice about its end: %s\n", outcome(madvise(at + 2 * gib - 4096, 4096, MADV_DONTNEED)));
  printf("asked whether its end is in memory: %s\n", outcome(mincore(at + 2 * gib - 4096, 4096, resident)));
  printf("its end protected again: %s\n", outcome(mprotect(at + 2 * gib - 4096, 4096, PROT_NONE)));
  printf("its second half given back: %s\n", outcome(munmap(at + gib, gib)));
  int gone = mprotect(at + gib, 4096, PROT_READ) != 0 && errno == ENOMEM;
  printf("and gone: %s\n", gone ? "ENOMEM" : "no");
  char *last = at + gib - 4096;
  printf("the last page of the first made usable: %s\n", outcome(mprotect(last, 4096, PROT_READ | PROT_WRITE)));
  int zero = last[0] == 0 && last[4095] == 0;
  last[4095] = 7;
  printf("it is zero, and keeps what is written: %s\n", zero && last[4095] == 7 ? "yes" : "no");
  printf("the rest given back: %s\n", outcome(munmap(at, gib)));
  return 0;
}

static volatile sig_atomic_t queue_code, queue_value;

static void on_queue(int number, siginfo_t *info, void *context) {
  (void)number;
  (void)context;
  queue_code = info->si_code;
  queue_value = info->si_value.sival_int;
}

static const char *queued(long result) {
  if (result >= 0) return "ok";
  switch (errno) {
    case EAGAIN: return "EAGAIN";
    case EMSGSIZE: return "EMSGSIZE";
    case ETIMEDOUT: return "ETIMEDOUT";
    case ENOENT: return "ENOENT";
    case EEXIST: return "EEXIST";
    case EBUSY: return "EBUSY";
    case EINVAL: return "EINVAL";
    case EBADF: return "EBADF";
    default: return strerror(errno);
  }
}

/* POSIX message queues, through the C library. */
static int message_queues(void) {
  char name[64];
  snprintf(name, sizeof name, "/threads-mq-%d", (int)getpid());
  mq_unlink(name);
  struct mq_attr attr = {.mq_maxmsg = 4, .mq_msgsize = 32};
  mqd_t queue = mq_open(name, O_CREAT | O_EXCL | O_RDWR | O_NONBLOCK, 0600, &attr);
  printf("a queue: %s\n", queued(queue));
  printf("made twice: %s\n", queued(mq_open(name, O_CREAT | O_EXCL | O_RDWR, 0600, &attr)));
  struct mq_attr found;
  mq_getattr(queue, &found);
  printf("holds %ld of %ld bytes, %ld now, not waiting: %s\n", found.mq_maxmsg, found.mq_msgsize, found.mq_curmsgs,
         found.mq_flags & O_NONBLOCK ? "yes" : "no");

  mq_send(queue, "low", 3, 1);
  mq_send(queue, "urgent", 6, 30);
  mq_send(queue, "low too", 7, 1);
  mq_getattr(queue, &found);
  printf("after three: %ld\n", found.mq_curmsgs);
  struct pollfd ready = {.fd = (int)queue, .events = POLLIN | POLLOUT};
  poll(&ready, 1, 0);
  printf("poll: %s%s\n", ready.revents & POLLIN ? "in " : "", ready.revents & POLLOUT ? "out" : "");
  char text[33];
  for (int i = 0; i < 3; i++) {
    unsigned priority = 0;
    ssize_t length = mq_receive(queue, text, 32, &priority);
    text[length < 0 ? 0 : length] = 0;
    printf("  %u %s\n", priority, text);
  }
  printf("empty: %s\n", queued(mq_receive(queue, text, 32, NULL)));
  printf("a small buffer: %s\n", queued(mq_receive(queue, text, 31, NULL)));
  printf("a large message: %s\n", queued(mq_send(queue, name, 33, 0)));
  for (int i = 0; i < 4; i++) mq_send(queue, "fill", 4, 0);
  printf("full: %s\n", queued(mq_send(queue, "fill", 4, 0)));
  for (int i = 0; i < 4; i++) mq_receive(queue, text, 32, NULL);

  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_sigaction = on_queue;
  action.sa_flags = SA_SIGINFO;
  sigaction(SIGUSR1, &action, NULL);
  struct sigevent event = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGUSR1, .sigev_value.sival_int = 42};
  printf("notify: %s\n", queued(mq_notify(queue, &event)));
  printf("notify twice: %s\n", queued(mq_notify(queue, &event)));
  mq_send(queue, "news", 4, 0);
  printf("told by the queue: %s, with %d\n", queue_code == SI_MESGQ ? "yes" : "no", (int)queue_value);
  mq_receive(queue, text, 32, NULL);

  /* A child opens the queue by name; the parent waits for what it sends. */
  attr.mq_flags = 0;
  mq_setattr(queue, &attr, NULL);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    mqd_t theirs = mq_open(name, O_WRONLY);
    struct timespec pause = {0, 20 * 1000 * 1000};
    nanosleep(&pause, NULL);
    _exit(mq_send(theirs, "from the child", 14, 2) == 0 ? 0 : 1);
  }
  unsigned priority = 0;
  ssize_t length = mq_receive(queue, text, 32, &priority);
  text[length < 0 ? 0 : length] = 0;
  printf("waited for: %s (%u)\n", text, priority);
  int status = 0;
  waitpid(child, &status, 0);
  struct timespec past = {1, 0};
  printf("waiting until a time past: %s\n", queued(mq_timedreceive(queue, text, 32, NULL, &past)));

  printf("unlink: %s\n", queued(mq_unlink(name)));
  printf("opened by the name again: %s\n", queued(mq_open(name, O_RDONLY)));
  printf("the descriptor still sends: %s\n", queued(mq_send(queue, "kept", 4, 0)));
  printf("closed: %s\n", queued(mq_close(queue)));
  return 0;
}

/* The structures of clone3, openat2 and futex_waitv, as the kernel has them. */
struct clone3_args {
  uint64_t flags, pidfd, child_tid, parent_tid, exit_signal, stack, stack_size, tls;
};
struct open2_how {
  uint64_t flags, mode, resolve;
};
struct waitv_entry {
  uint64_t value, address;
  uint32_t flags, reserved;
};

static uint32_t waited_words[2];

static void *wake_second(void *unused) {
  (void)unused;
  struct timespec pause = {0, 50 * 1000 * 1000};
  nanosleep(&pause, NULL);
  syscall(SYS_futex, &waited_words[1], 1 /* FUTEX_WAKE */, 1, NULL, NULL, 0);
  return NULL;
}

static const char *named(long result) {
  if (result >= 0) return "ok";
  switch (errno) {
    case EINVAL: return "EINVAL";
    case EAGAIN: return "EAGAIN";
    case ETIMEDOUT: return "ETIMEDOUT";
    case E2BIG: return "E2BIG";
    case EFAULT: return "EFAULT";
    case ENOENT: return "ENOENT";
    case EACCES: return "EACCES";
    case EXDEV: return "EXDEV";
    case ENOMSG: return "ENOMSG";
    case EBADF: return "EBADF";
    case EBADFD: return "EBADFD";
    case EPERM: return "EPERM";
    case ENOSPC: return "ENOSPC";
    case ESRCH: return "ESRCH";
    case ENOTDIR: return "ENOTDIR";
    case ENOSYS: return "ENOSYS";
    case EOVERFLOW: return "EOVERFLOW";
    case ESTALE: return "ESTALE";
    case EOPNOTSUPP: return "EOPNOTSUPP";
    case ENOMEM: return "ENOMEM";
    case ENOTTY: return "ENOTTY";
    case EMFILE: return "EMFILE";
    default: return strerror(errno);
  }
}

/* clone3, openat2, futex_waitv: the calls newer programs try first. */
static int newer_calls(void) {
  int pidfd = -1;
  pid_t parent_tid = 0;
  struct clone3_args args = {.flags = 0x1000 /* CLONE_PIDFD */ | CLONE_PARENT_SETTID,
                             .pidfd = (uint64_t)(uintptr_t)&pidfd,
                             .parent_tid = (uint64_t)(uintptr_t)&parent_tid,
                             .exit_signal = SIGCHLD};
  fflush(stdout);
  long child = syscall(435, &args, sizeof args);
  if (child == 0) _exit(7);
  int status = 0;
  printf("clone3 made a child: %s\n", child > 0 ? "yes" : named(child));
  printf("its tid was stored: %s\n", parent_tid == child ? "yes" : "no");
  struct pollfd ended = {.fd = pidfd, .events = POLLIN};
  printf("its descriptor reports the end: %d\n", poll(&ended, 1, 5000));
  printf("it exited with: %d\n", waitpid((pid_t)child, &status, 0) == child ? WEXITSTATUS(status) : -1);
  close(pidfd);
  printf("clone3 with a short structure: %s\n", named(syscall(435, &args, 8)));
  args.flags = SIGCHLD;
  printf("clone3 with a signal among the flags: %s\n", named(syscall(435, &args, sizeof args)));
  args.flags = 0;
  args.stack = 4096;
  printf("clone3 with a stack of no size: %s\n", named(syscall(435, &args, sizeof args)));

  const char *path = "/tmp/threads-openat2";
  unlink(path);
  struct open2_how how = {.flags = O_CREAT | O_RDWR | O_CLOEXEC, .mode = 0600};
  long fd = syscall(437, AT_FDCWD, path, &how, sizeof how);
  printf("openat2 creates: %s\n", named(fd));
  struct stat made;
  fstat((int)fd, &made);
  printf("with the mode: %o\n", (unsigned)(made.st_mode & 0777));
  close((int)fd);
  how.flags = O_RDONLY;
  printf("openat2 with a mode and nothing to create: %s\n", named(syscall(437, AT_FDCWD, path, &how, sizeof how)));
  how.mode = 0;
  printf("openat2 with a short structure: %s\n", named(syscall(437, AT_FDCWD, path, &how, 8)));
  how.resolve = 0x8000;
  printf("openat2 with an unknown restriction: %s\n", named(syscall(437, AT_FDCWD, path, &how, sizeof how)));
  how.resolve = 0;
  how.flags = 1ull << 40;
  printf("openat2 with an unknown flag: %s\n", named(syscall(437, AT_FDCWD, path, &how, sizeof how)));
  how.flags = O_RDONLY;
  printf("openat2 of nothing: %s\n", named(syscall(437, AT_FDCWD, "/tmp/threads-none", &how, sizeof how)));
  unlink(path);

  struct waitv_entry entries[2] = {
      {.value = 0, .address = (uint64_t)(uintptr_t)&waited_words[0], .flags = 2 /* FUTEX_32 */},
      {.value = 0, .address = (uint64_t)(uintptr_t)&waited_words[1], .flags = 2},
  };
  struct timespec until;
  clock_gettime(CLOCK_MONOTONIC, &until);
  until.tv_nsec += 20 * 1000 * 1000;
  if (until.tv_nsec >= 1000000000) {
    until.tv_sec += 1;
    until.tv_nsec -= 1000000000;
  }
  printf("futex_waitv with no wake: %s\n", named(syscall(449, entries, 2, 0, &until, CLOCK_MONOTONIC)));
  entries[1].value = 5;
  printf("futex_waitv with another value: %s\n", named(syscall(449, entries, 2, 0, NULL, 0)));
  entries[1].value = 0;
  printf("futex_waitv of none: %s\n", named(syscall(449, entries, 0, 0, NULL, 0)));
  entries[0].flags = 0;
  printf("futex_waitv of a futex of no size: %s\n", named(syscall(449, entries, 2, 0, NULL, 0)));
  entries[0].flags = 2;
  pthread_t waker;
  pthread_create(&waker, NULL, wake_second, NULL);
  printf("futex_waitv woken at: %ld\n", syscall(449, entries, 2, 0, NULL, 0));
  pthread_join(waker, NULL);
  return 0;
}

/* The C libraries word ENOMEM differently. */
static const char *mapping(void *at) {
  if (at != MAP_FAILED) return "ok";
  return errno == ENOMEM ? "ENOMEM" : strerror(errno);
}

/* Moves the end of the heap by `by` bytes with the system call: musl's sbrk refuses to. */
static const char *heap(intptr_t by) {
  long end = syscall(SYS_brk, 0);
  return syscall(SYS_brk, end + by) == end + by ? "ok" : "ENOMEM";
}

/* RLIMIT_DATA bounds the heap brk grows, RLIMIT_AS what is mapped at all. */
static int memory_limits(void) {
  const size_t mib = 1 << 20;
  struct rlimit limit;
  getrlimit(RLIMIT_AS, &limit);
  printf("no limit at first: %s\n", limit.rlim_cur == RLIM_INFINITY ? "yes" : "no");

  struct rlimit data = {.rlim_cur = 4 * mib, .rlim_max = RLIM_INFINITY};
  printf("a limit of 4 MiB on data: %s\n", outcome(setrlimit(RLIMIT_DATA, &data)));
  printf("the heap grows 64 KiB: %s\n", heap(64 << 10));
  printf("the heap grows 16 MiB: %s\n", heap(16 * (intptr_t)mib));
  data.rlim_cur = RLIM_INFINITY;
  setrlimit(RLIMIT_DATA, &data);
  printf("with the limit gone: %s\n", heap(16 * (intptr_t)mib));
  heap(-(16 * (intptr_t)mib));

  limit.rlim_cur = 256 * mib;
  printf("a limit of 256 MiB on the address space: %s\n", outcome(setrlimit(RLIMIT_AS, &limit)));
  const int anonymous = MAP_PRIVATE | MAP_ANONYMOUS;
  void *small = mmap(NULL, 16 * mib, PROT_READ | PROT_WRITE, anonymous, -1, 0);
  printf("16 MiB: %s\n", mapping(small));
  printf("512 MiB: %s\n", mapping(mmap(NULL, 512 * mib, PROT_READ | PROT_WRITE, anonymous, -1, 0)));
  printf("512 MiB reserved and not used: %s\n",
         mapping(mmap(NULL, 512 * mib, PROT_NONE, anonymous | MAP_NORESERVE, -1, 0)));
  /* Volatile: a compiler otherwise takes an allocation nobody uses to succeed. */
  void *volatile block = malloc(512 * mib);
  printf("malloc of 512 MiB: %s\n", block == NULL ? "ENOMEM" : "ok");
  free(block);
  void *grown = mremap(small, 16 * mib, 500 * mib, MREMAP_MAYMOVE);
  printf("growing 16 MiB to 500: %s\n", mapping(grown));
  grown = mremap(small, 16 * mib, 32 * mib, MREMAP_MAYMOVE);
  printf("growing it to 32: %s\n", mapping(grown));
  if (grown != MAP_FAILED) munmap(grown, 32 * mib);

  limit.rlim_cur = RLIM_INFINITY;
  setrlimit(RLIMIT_AS, &limit);
  void *large = mmap(NULL, 512 * mib, PROT_NONE, anonymous | MAP_NORESERVE, -1, 0);
  printf("512 MiB with the limit gone: %s\n", mapping(large));
  if (large != MAP_FAILED) munmap(large, 512 * mib);
  return 0;
}

/* The interfaces of the machine: getifaddrs, which asks a routing socket, and the ioctls of a socket. */
static int interfaces(void) {
  struct ifaddrs *list = NULL;
  printf("getifaddrs: %s\n", outcome(getifaddrs(&list)));
  int others = 0;
  for (struct ifaddrs *each = list; each != NULL; each = each->ifa_next) {
    if (strcmp(each->ifa_name, "lo") != 0) {
      others += each->ifa_addr != NULL && each->ifa_addr->sa_family == AF_INET;
      continue;
    }
    char text[INET_ADDRSTRLEN] = "", mask[INET_ADDRSTRLEN] = "";
    int family = each->ifa_addr == NULL ? 0 : each->ifa_addr->sa_family;
    if (family == AF_INET) {
      inet_ntop(family, &((struct sockaddr_in *)each->ifa_addr)->sin_addr, text, sizeof text);
      inet_ntop(family, &((struct sockaddr_in *)each->ifa_netmask)->sin_addr, mask, sizeof mask);
      printf("lo, IPv4 %s mask %s, loopback %s\n", text, mask, each->ifa_flags & IFF_LOOPBACK ? "yes" : "no");
    } else if (family == AF_PACKET) {
      printf("lo, the link, up %s\n", each->ifa_flags & IFF_UP ? "yes" : "no");
    }
  }
  printf("another interface with an IPv4 address: %s\n", others > 0 ? "yes" : "no");
  freeifaddrs(list);
  printf("the index of lo: %u, the name of 1: %s\n", if_nametoindex("lo"),
         if_indextoname(1, (char[IF_NAMESIZE]){0}));
  unsigned missing = if_nametoindex("nothing0");
  printf("the index of nothing: %u %s\n", missing, strerror(errno));

  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  struct ifreq one = {.ifr_name = "lo"};
  printf("SIOCGIFADDR: %s", outcome(ioctl(fd, SIOCGIFADDR, &one)));
  printf(", %s\n", inet_ntoa(((struct sockaddr_in *)&one.ifr_addr)->sin_addr));
  printf("SIOCGIFFLAGS: %s", outcome(ioctl(fd, SIOCGIFFLAGS, &one)));
  printf(", loopback %s\n", one.ifr_flags & IFF_LOOPBACK ? "yes" : "no");
  printf("SIOCGIFMTU: %s", outcome(ioctl(fd, SIOCGIFMTU, &one)));
  printf(", %d\n", one.ifr_mtu);
  struct ifreq none = {.ifr_name = "nothing0"};
  printf("of nothing: %s\n", outcome(ioctl(fd, SIOCGIFADDR, &none)));
  struct ifreq room[8];
  struct ifconf all = {.ifc_len = sizeof room, .ifc_req = room};
  printf("SIOCGIFCONF: %s", outcome(ioctl(fd, SIOCGIFCONF, &all)));
  int count = all.ifc_len / (int)sizeof room[0], found = 0;
  for (int index = 0; index < count; index++) found += strcmp(room[index].ifr_name, "lo") == 0;
  printf(", lo among %s\n", found == 1 && count > 1 ? "several" : "few");
  all = (struct ifconf){0};
  ioctl(fd, SIOCGIFCONF, &all);
  printf("with no room it says how much: %s\n", all.ifc_len == count * (int)sizeof room[0] ? "yes" : "no");
  int file = open("/dev/null", O_RDONLY);
  /* By its name: the C libraries word ENOTTY differently. */
  int asked = ioctl(file, SIOCGIFADDR, &one);
  printf("of a file that is no socket: %s\n", asked == -1 && errno == ENOTTY ? "ENOTTY" : outcome(asked));
  return 0;
}

static volatile sig_atomic_t over_size, over_time;

static void on_limit(int signal) {
  if (signal == SIGXFSZ) over_size++;
  else over_time++;
}

static double cpu_seconds(void) {
  struct timespec used;
  clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &used);
  return (double)used.tv_sec + (double)used.tv_nsec / 1e9;
}

static volatile sig_atomic_t virtual_over, prof_over;

static void on_cpu_timer(int signal) {
  if (signal == SIGVTALRM) virtual_over++;
  else prof_over++;
}

static double seconds(struct timeval time) { return (double)time.tv_sec + (double)time.tv_usec / 1e6; }

/* Runs on its own for `span` seconds of user time. */
static void compute_for(double span) {
  struct rusage usage;
  double until;
  getrusage(RUSAGE_THREAD, &usage);
  until = seconds(usage.ru_utime) + span;
  do {
    for (volatile int turn = 0; turn < 1000000; turn++) {}
    getrusage(RUSAGE_THREAD, &usage);
  } while (seconds(usage.ru_utime) < until);
}

/* Has the kernel work until it says it did for `span` seconds; 0 when that does not come. */
static int work_the_kernel(double span) {
  static char room[1 << 16];
  struct rusage usage;
  double until, limit = cpu_seconds() + 60;
  getrusage(RUSAGE_THREAD, &usage);
  until = seconds(usage.ru_stime) + span;
  do {
    for (int turn = 0; turn < 20; turn++)
      if (syscall(SYS_getrandom, room, sizeof room, 0) < 0) return 0;
    getrusage(RUSAGE_THREAD, &usage);
  } while (seconds(usage.ru_stime) < until && cpu_seconds() < limit);
  return seconds(usage.ru_stime) >= until;
}

struct used {
  double user, system;
};

static struct used used_by(int who) {
  struct rusage usage;
  getrusage(who, &usage);
  return (struct used){seconds(usage.ru_utime), seconds(usage.ru_stime)};
}

/* Whether `told` is between what was read before it and after it, but for a few ticks: a machine
 * that is busy may let any time go by between two calls. */
static int between(double before, double told, double after) {
  return told > before - 0.03 && told < after + 0.03;
}

static void *compute_in_a_thread(void *unused) {
  compute_for(0.4);
  return unused;
}

static _Atomic long latest_time, times_back;

static long monotonic_now(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1000000000 + now.tv_nsec;
}

static void *reads_clock(void *unused) {
  for (int i = 0; i < 20000; i += 1) {
    long seen = atomic_load(&latest_time), now = monotonic_now();
    if (now < seen) atomic_fetch_add(&times_back, 1);
    while (seen < now && !atomic_compare_exchange_weak(&latest_time, &seen, now));
  }
  return unused;
}

/* The monotonic clock, which a runner may answer without the kernel: it goes forward whichever
 * thread reads it, a sleep until some time is over by then, and another process has the same. */
static int one_clock(void) {
  pthread_t readers[4];
  for (int i = 0; i < 4; i += 1) pthread_create(&readers[i], NULL, reads_clock, NULL);
  for (int i = 0; i < 4; i += 1) pthread_join(readers[i], NULL);
  printf("went back: %ld\n", atomic_load(&times_back));
  int early = 0;
  for (int i = 0; i < 50; i += 1) {
    long until = monotonic_now() + 300000;
    struct timespec at = {until / 1000000000, until % 1000000000};
    clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &at, NULL);
    early += monotonic_now() < until;
  }
  printf("woke early: %d\n", early);
  int there[2], back[2], wrong = 0;
  if (pipe(there) != 0 || pipe(back) != 0) return 1;
  fflush(stdout);
  if (fork() == 0) {
    close(there[1]);
    for (long time; read(there[0], &time, sizeof time) == sizeof time;) {
      time = monotonic_now();
      if (write(back[1], &time, sizeof time) != sizeof time) break;
    }
    _exit(0);
  }
  close(there[0]);
  for (int i = 0; i < 200; i += 1) {
    long before = monotonic_now(), time = 0;
    if (write(there[1], &before, sizeof before) != sizeof before) return 1;
    if (read(back[0], &time, sizeof time) != sizeof time) return 1;
    wrong += time < before || monotonic_now() < time;
  }
  close(there[1]);
  wait(NULL);
  printf("out of order between processes: %d\n", wrong);
  return 0;
}

/* The time in the kernel apart from the rest, in all the places that tell of it. */
static int cpu_times(void) {
  struct tms ticks;
  double each = 1.0 / (double)sysconf(_SC_CLK_TCK);
  unsigned long user = 0, system = 0;
  char line[1024];
  compute_for(0.1);
  printf("the kernel worked: %s\n", work_the_kernel(0.1) ? "yes" : "no");
  struct used was = used_by(RUSAGE_SELF);
  times(&ticks);
  struct used thread = used_by(RUSAGE_THREAD);
  double total = cpu_seconds();
  FILE *stat = fopen("/proc/self/stat", "r");
  if (fgets(line, sizeof line, stat) != NULL)
    sscanf(strrchr(line, ')') + 2, "%*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu", &user, &system);
  fclose(stat);
  struct used is = used_by(RUSAGE_SELF);
  printf("times has both: %d %d\n", ticks.tms_utime > 5, ticks.tms_stime > 5);
  printf("and they are getrusage's: %d %d\n", between(was.user, (double)ticks.tms_utime * each, is.user),
         between(was.system, (double)ticks.tms_stime * each, is.system));
  printf("the sum is the CPU clock: %d\n", between(was.user + was.system, total, is.user + is.system));
  printf("the one thread has all of it: %d %d\n", between(was.user, thread.user, is.user),
         between(was.system, thread.system, is.system));
  printf("/proc/self/stat too: %d %d\n", between(was.user, (double)user * each, is.user),
         between(was.system, (double)system * each, is.system));
  stat = fopen("/proc/stat", "r");
  if (fscanf(stat, "cpu %lu %*u %lu", &user, &system) != 2) user = system = 0;
  fclose(stat);
  printf("/proc/stat has them among the rest: %d %d\n", user >= (unsigned long)ticks.tms_utime / 2,
         system >= (unsigned long)ticks.tms_stime / 2);

  pthread_t other;
  pthread_create(&other, NULL, compute_in_a_thread, NULL);
  was = used_by(RUSAGE_THREAD);
  pthread_join(other, NULL);
  thread = used_by(RUSAGE_THREAD);
  is = used_by(RUSAGE_SELF);
  printf("another thread's is the process's: %d, not this one's: %d\n", is.user >= thread.user + 0.2,
         thread.user - was.user < 0.2);

  times(&ticks);
  printf("no child yet: %ld %ld\n", (long)ticks.tms_cutime, (long)ticks.tms_cstime);
  fflush(stdout);
  sigset_t ended;
  siginfo_t info;
  sigemptyset(&ended);
  sigaddset(&ended, SIGCHLD);
  sigprocmask(SIG_BLOCK, &ended, NULL);
  pid_t child = fork();
  if (child == 0) {
    compute_for(0.1);
    _exit(work_the_kernel(0.1) ? 0 : 1);
  }
  int status;
  struct rusage usage;
  while (sigwaitinfo(&ended, &info) == -1 && errno == EINTR) {}
  wait4(child, &status, 0, &usage);
  /* A process that ended uses no more: these are all the same. */
  is = (struct used){seconds(usage.ru_utime), seconds(usage.ru_stime)};
  printf("the child: %d, and its times: %d %d\n", status, is.user > 0.05, is.system > 0.05);
  printf("its SIGCHLD says them: %d %d\n", between(is.user, (double)info.si_utime * each, is.user),
         between(is.system, (double)info.si_stime * each, is.system));
  times(&ticks);
  was = used_by(RUSAGE_CHILDREN);
  printf("times of children: %d %d\n", between(is.user, (double)ticks.tms_cutime * each, is.user),
         between(is.system, (double)ticks.tms_cstime * each, is.system));
  printf("getrusage of children: %d %d\n", between(is.user, was.user, is.user),
         between(is.system, was.system, is.system));

  signal(SIGVTALRM, on_cpu_timer);
  signal(SIGPROF, on_cpu_timer);
  /* Neither runs out: what is left of each says which time it counts. */
  struct itimerval span = {{0, 0}, {1000, 0}}, virtual, prof;
  struct used first = used_by(RUSAGE_SELF);
  setitimer(ITIMER_VIRTUAL, &span, NULL);
  setitimer(ITIMER_PROF, &span, NULL);
  struct used set = used_by(RUSAGE_SELF);
  work_the_kernel(0.2);
  was = used_by(RUSAGE_SELF);
  getitimer(ITIMER_VIRTUAL, &virtual);
  getitimer(ITIMER_PROF, &prof);
  is = used_by(RUSAGE_SELF);
  printf("the virtual timer counts user time: %d, the profiling one both: %d\n",
         between(was.user - set.user, 1000 - seconds(virtual.it_value), is.user - first.user),
         between(was.user + was.system - set.user - set.system, 1000 - seconds(prof.it_value),
                 is.user + is.system - first.user - first.system));
  span.it_value = (struct timeval){0, 50000};
  setitimer(ITIMER_VIRTUAL, &span, NULL);
  setitimer(ITIMER_PROF, &span, NULL);
  for (int turn = 0; turn < 1000 && !(virtual_over && prof_over); turn++) compute_for(0.01);
  printf("both run out: %d %d\n", virtual_over, prof_over);
  return 0;
}

/* RLIMIT_FSIZE bounds the file a write or ftruncate makes, RLIMIT_CPU the time a process runs. */
#if defined(__riscv)
#define THIS_ARCH AUDIT_ARCH_RISCV64
#elif defined(__x86_64__)
#define THIS_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define THIS_ARCH AUDIT_ARCH_AARCH64
#endif

static volatile sig_atomic_t trapped_call, trapped_code, trapped_errno, trapped_at;

static void on_trap(int signal, siginfo_t *info, void *context) {
  (void)signal, (void)context;
  trapped_call = info->si_syscall;
  trapped_code = info->si_code;
  trapped_errno = info->si_errno;
  trapped_at = info->si_call_addr != NULL;
}

static void *call_in_a_thread(void *result) {
  *(long *)result = syscall(SYS_getppid) == -1 ? errno : 0;
  return NULL;
}

/* How a child that `ends` itself went: the signal that killed it, or 0. */
static int killed_by(void (*ends)(void)) {
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    ends();
    _exit(0);
  }
  int status = 0;
  waitpid(child, &status, 0);
  return WIFSIGNALED(status) ? WTERMSIG(status) : 0;
}

static void in_strict_mode(void) {
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_STRICT) != 0) _exit(1);
  static const char said[] = "in strict mode write works\n";
  write(1, said, sizeof said - 1);
  syscall(SYS_getpid);
  write(1, "not reached\n", 12);
}

static void by_a_filter(void) {
  long refused = syscall(SYS_getppid) == -1 ? errno : 0;
  if (refused != EPERM) _exit(2);
  syscall(SYS_getgid);
}

/* seccomp: strict mode, and filters that answer for calls with an errno, a signal or death. */
static int seccomp_modes(void) {
  printf("no mode: %d\n", prctl(PR_GET_SECCOMP));
  int strict = killed_by(in_strict_mode);
  printf("a call strict mode forbids: %s\n", strict == SIGKILL ? "killed" : "not killed");

  uint32_t allow = SECCOMP_RET_ALLOW, unknown = 0x12340000;
  printf("SECCOMP_RET_ALLOW is there: %s\n", outcome((int)syscall(SYS_seccomp, SECCOMP_GET_ACTION_AVAIL, 0, &allow)));
  /* By its name: the C libraries word EOPNOTSUPP differently. */
  long asked = syscall(SYS_seccomp, SECCOMP_GET_ACTION_AVAIL, 0, &unknown);
  printf("an action nobody knows: %s\n", asked == -1 && errno == EOPNOTSUPP ? "EOPNOTSUPP" : outcome((int)asked));

  struct sock_filter rules[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, THIS_ARCH, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_getppid, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_getuid, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRAP | 5),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_getgid, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_close, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 1234, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOENT),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog filter = {.len = sizeof rules / sizeof rules[0], .filter = rules};
  struct sock_filter broken[] = {BPF_STMT(BPF_LD | BPF_W | BPF_ABS, 0)};
  struct sock_fprog no_return = {.len = 1, .filter = broken};
  prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
  printf("a program with no return: %s\n", outcome((int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &no_return)));
  printf("a flag nobody knows: %s\n", outcome((int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 1 << 20, &filter)));
  printf("a filter: %s\n", outcome((int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &filter)));
  printf("the mode: %d\n", prctl(PR_GET_SECCOMP));

  long parent = syscall(SYS_getppid);
  printf("getppid: %ld %s\n", parent, strerror(errno));
  printf("getpid still works: %s\n", syscall(SYS_getpid) > 0 ? "yes" : "no");
  int closed = close(1234);
  printf("close(1234): %d %s\n", closed, strerror(errno));
  closed = close(1235);
  printf("close(1235): %d %s\n", closed, strerror(errno));

  struct sigaction action = {.sa_sigaction = on_trap, .sa_flags = SA_SIGINFO};
  sigaction(SIGSYS, &action, NULL);
  syscall(SYS_getuid);
  printf("a trap: SIGSYS for getuid %s, code %d, errno %d, with the address %s\n", trapped_call == SYS_getuid ? "yes" : "no",
         (int)trapped_code, (int)trapped_errno, trapped_at ? "yes" : "no");

  pthread_t thread;
  long in_thread = -1;
  pthread_create(&thread, NULL, call_in_a_thread, &in_thread);
  pthread_join(thread, NULL);
  printf("in a thread made after: %s\n", strerror((int)in_thread));
  int by_filter = killed_by(by_a_filter);
  printf("a child inherits it, and the call that kills: %s\n", by_filter == SIGSYS ? "SIGSYS" : "not SIGSYS");

  /* A second filter cannot give back what the first took, and takes more. */
  struct sock_filter more[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_umask, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EACCES),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog second = {.len = sizeof more / sizeof more[0], .filter = more};
  printf("a second filter, through prctl: %s\n", outcome(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &second)));
  long mask = syscall(SYS_umask, 022);
  printf("umask: %ld %s\n", mask, strerror(errno));
  parent = syscall(SYS_getppid);
  printf("getppid: %ld %s\n", parent, strerror(errno));
  printf("strict mode after a filter: %s\n", outcome(prctl(PR_SET_SECCOMP, SECCOMP_MODE_STRICT)));
  return 0;
}

/* The name of the mapping of /proc/self/maps that holds `addr`: "" for one with none, NULL when no line holds it. */
static const char *mapping_of(const void *addr) {
  static char name[256];
  FILE *maps = fopen("/proc/self/maps", "r");
  if (maps == NULL) return NULL;
  char line[512];
  const char *found = NULL;
  while (found == NULL && fgets(line, sizeof line, maps) != NULL) {
    unsigned long start = 0, end = 0;
    char perms[8] = "";
    name[0] = 0;
    if (sscanf(line, "%lx-%lx %7s %*s %*s %*s %255[^\n]", &start, &end, perms, name) < 3) continue;
    if ((unsigned long)addr >= start && (unsigned long)addr < end && perms[0] == 'r') found = name;
  }
  fclose(maps);
  return found;
}

/* /proc/self/maps: the process finds what it has mapped there. */
static int own_maps(void) {
  int local = 0;
  const char *stack = mapping_of(&local);
  printf("a local variable is in: %s\n", stack == NULL ? "nothing" : stack);
  char *block = mmap(NULL, 1 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  const char *anonymous = mapping_of(block + 4096);
  printf("a mapping it made is there: %s\n", anonymous == NULL ? "no" : "yes");
  printf("the program's code is there: %s\n", mapping_of((void *)own_maps) == NULL ? "no" : "yes");
  munmap(block, 1 << 20);
  printf("and gone when unmapped: %s\n", mapping_of(block + 4096) == NULL ? "yes" : "no");
  const char *code = mapping_of((void *)own_maps);
  printf("and named by its file: %s\n", code != NULL && strstr(code, "/threads") != NULL ? "yes" : "no");
  int program = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
  const long page = sysconf(_SC_PAGESIZE);
  char *file = mmap(NULL, 3 * page, PROT_READ, MAP_PRIVATE, program, 0);
  close(program);
  munmap(file + page, page);
  printf("a file it maps, but for the middle:");
  for (int i = 0; i < 3; i++) {
    const char *name = mapping_of(file + i * page);
    printf(" %s", name != NULL && strstr(name, "/threads") != NULL ? "yes" : "no");
  }
  printf("\n");
  int fd = open("/proc/self/maps", O_RDONLY | O_CLOEXEC);
  struct stat info;
  int stated = fstat(fd, &info);
  printf("the file: %s, a regular file %s\n", outcome(stated), S_ISREG(info.st_mode) ? "yes" : "no");
  int writing = open("/proc/self/maps", O_WRONLY);
  printf("for writing: %s\n", writing == -1 && errno == EACCES ? "EACCES" : "opened");
  close(fd);
  return 0;
}

#ifndef SYS_landlock_create_ruleset
#define SYS_landlock_create_ruleset 444
#define SYS_landlock_add_rule 445
#define SYS_landlock_restrict_self 446
#endif

static long closed_after(int fd) {
  if (fd >= 0) close(fd);
  return fd;
}

static long rule_beneath(int ruleset, const char *path, unsigned long long allowed) {
  struct landlock_path_beneath_attr rule = {.allowed_access = allowed, .parent_fd = open(path, O_PATH | O_CLOEXEC)};
  long added = syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
  int kept = errno;
  if (rule.parent_fd >= 0) close(rule.parent_fd);
  errno = kept;
  return added;
}

static void put(const char *path) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  write(fd, "x", 1);
  close(fd);
}

static void in_a_domain(void) {
  const unsigned long long read_file = LANDLOCK_ACCESS_FS_READ_FILE, write_file = LANDLOCK_ACCESS_FS_WRITE_FILE;
  const unsigned long long moves = LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_REFER;
  struct landlock_ruleset_attr attr = {0};
  printf("a ruleset of nothing: %s\n", named(syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0)));
  attr.handled_access_fs = 1ull << 40;
  printf("of an access nobody knows: %s\n", named(syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0)));
  attr.handled_access_fs = read_file | write_file | moves | LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_TRUNCATE;
  printf("of a struct too short: %s\n", named(syscall(SYS_landlock_create_ruleset, &attr, 4, 0)));
  printf("the version with a struct: %s\n", named(syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, LANDLOCK_CREATE_RULESET_VERSION)));
  int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
  printf("a ruleset: %s, closed on exec %s\n", named(ruleset), fcntl(ruleset, F_GETFD) == FD_CLOEXEC ? "yes" : "no");

  printf("a rule allowing nothing: %s\n", named(rule_beneath(ruleset, "open", 0)));
  printf("allowing what is not handled: %s\n", named(rule_beneath(ruleset, "open", LANDLOCK_ACCESS_FS_EXECUTE)));
  printf("on no descriptor: %s\n", named(rule_beneath(ruleset, "missing", read_file)));
  printf("a directory's access on a file: %s\n", named(rule_beneath(ruleset, "open/a", LANDLOCK_ACCESS_FS_READ_DIR)));
  struct landlock_path_beneath_attr rule = {.allowed_access = read_file, .parent_fd = 0};
  printf("of a type nobody knows: %s\n", named(syscall(SYS_landlock_add_rule, ruleset, 99, &rule, 0)));
  printf("in what is no ruleset: %s\n", named(syscall(SYS_landlock_add_rule, 1, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)));
  printf("open: %s\n", named(rule_beneath(ruleset, "open", read_file | moves | LANDLOCK_ACCESS_FS_READ_DIR)));
  printf("same: %s\n", named(rule_beneath(ruleset, "same", read_file | moves)));
  printf("drop: %s\n", named(rule_beneath(ruleset, "drop", write_file | moves)));

  int held = open("closed/b", O_RDONLY);
  printf("no_new_privs: %s\n", named(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)));
  printf("a flag nobody knows: %s\n", named(syscall(SYS_landlock_restrict_self, ruleset, 1 << 20)));
  printf("with what is no ruleset: %s\n", named(syscall(SYS_landlock_restrict_self, held, 0)));
  printf("restricted: %s\n", named(syscall(SYS_landlock_restrict_self, ruleset, 0)));
  close(ruleset);

  printf("read open/a: %s\n", named(closed_after(open("open/a", O_RDONLY))));
  printf("write open/a: %s\n", named(closed_after(open("open/a", O_WRONLY))));
  printf("read closed/b: %s\n", named(closed_after(open("closed/b", O_RDONLY))));
  char byte = 0;
  printf("through the descriptor from before: %zd\n", read(held, &byte, 1));
  printf("list open: %s\n", named(closed_after(open("open", O_RDONLY | O_DIRECTORY))));
  printf("list closed: %s\n", named(closed_after(open("closed", O_RDONLY | O_DIRECTORY))));
  printf("a path to closed: %s\n", named(closed_after(open("closed", O_PATH))));
  struct stat info;
  printf("stat closed/b: %s\n", named(stat("closed/b", &info)));
  printf("open/a by a link in closed: %s\n", named(closed_after(open("closed/in", O_RDONLY))));
  printf("closed/b by a link in open: %s\n", named(closed_after(open("open/out", O_RDONLY))));
  printf("make open/new: %s\n", named(closed_after(open("open/new", O_RDONLY | O_CREAT, 0600))));
  printf("make closed/new: %s\n", named(closed_after(open("closed/new", O_RDONLY | O_CREAT, 0600))));
  printf("remove open/new: %s\n", named(unlink("open/new")));
  printf("remove closed/b: %s\n", named(unlink("closed/b")));
  printf("a directory in open, which is not handled: %s\n", named(mkdir("open/dir", 0700)));

  int writing = open("drop/w", O_WRONLY);
  printf("write drop/w: %s, %zd\n", named(writing), write(writing, "yz", 2));
  printf("truncate it: %s\n", named(ftruncate(writing, 0)));
  printf("open it truncating: %s\n", named(closed_after(open("drop/w", O_WRONLY | O_TRUNC))));
  close(writing);
  /* A file that is made now has nothing to cut, and may not be cut later. */
  writing = open("drop/new", O_WRONLY | O_CREAT | O_TRUNC, 0600);
  printf("make drop/new truncating: %s\n", named(writing));
  printf("truncate it: %s\n", named(ftruncate(writing, 0)));
  close(writing);
  printf("remove drop/new: %s\n", named(unlink("drop/new")));
  printf("remove a directory as a file: %s\n", named(unlink("drop")));
  struct iovec here = {&byte, 1}, there = {&byte, 1};
  printf("look into the parent: %s\n", named(syscall(SYS_process_vm_readv, getppid(), &here, 1, &there, 1, 0)));

  printf("rename in open: %s\n", named(rename("open/a", "open/c")));
  printf("to same, which allows no more: %s\n", named(rename("open/c", "same/c")));
  printf("to drop, where it could be written: %s\n", named(rename("same/c", "drop/c")));
  printf("from drop, to where it could be read: %s\n", named(rename("drop/w", "open/w")));
  printf("to closed: %s\n", named(rename("same/c", "closed/c")));
  printf("a link from same in open: %s\n", named(link("same/c", "open/l")));
  printf("a link from same in drop: %s\n", named(link("same/c", "drop/l")));

  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    printf("a child reads same/c: %s\n", named(closed_after(open("same/c", O_RDONLY))));
    printf("a child reads closed/b: %s\n", named(closed_after(open("closed/b", O_RDONLY))));
    fflush(stdout);
    _exit(0);
  }
  waitpid(child, NULL, 0);

  attr.handled_access_fs = read_file;
  ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
  printf("a second layer with no rule: %s\n", named(syscall(SYS_landlock_restrict_self, ruleset, 0)));
  printf("read same/c: %s\n", named(closed_after(open("same/c", O_RDONLY))));
  fflush(stdout);
}

/* Landlock: a process restricts its own use of the file hierarchy, and what it starts. */
static int landlock(void) {
  long version = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (version < 0) {
    printf("no landlock\n");
    return 0;
  }
  printf("the version is 3 or later: %s\n", version >= 3 ? "yes" : "no");
  char base[] = "/tmp/threads-landlock-XXXXXX";
  if (mkdtemp(base) == NULL || chdir(base) != 0) return 1;
  static const char *const dirs[] = {"open", "same", "drop", "closed"};
  for (size_t i = 0; i < sizeof dirs / sizeof *dirs; i++) mkdir(dirs[i], 0700);
  put("open/a");
  put("closed/b");
  put("drop/w");
  symlink("../open/a", "closed/in");
  symlink("../closed/b", "open/out");
  killed_by(in_a_domain);
  static const char *const left[] = {"open/a", "open/c", "open/new", "open/l", "open/out", "open/w", "same/c",
                                     "drop/w", "drop/c", "drop/l", "closed/b", "closed/in", "closed/new", "closed/c"};
  for (size_t i = 0; i < sizeof left / sizeof *left; i++) unlink(left[i]);
  rmdir("open/dir");
  for (size_t i = 0; i < sizeof dirs / sizeof *dirs; i++) rmdir(dirs[i]);
  chdir("/");
  printf("the parent is not restricted, and cleans up: %s\n", named(rmdir(base)));
  return 0;
}

/* /proc/self/auxv: the auxiliary vector the program was started with. */
static int own_auxv(void) {
  unsigned long pairs[128];
  int fd = open("/proc/self/auxv", O_RDONLY);
  ssize_t got = fd < 0 ? -1 : read(fd, pairs, sizeof pairs);
  close(fd);
  printf("read whole pairs: %s\n", got > 0 && got % 16 == 0 ? "yes" : "no");
  size_t count = got > 0 ? (size_t)got / 16 : 0;
  static const struct {
    unsigned long type;
    const char *name;
  } wanted[] = {{AT_PAGESZ, "AT_PAGESZ"}, {AT_PHDR, "AT_PHDR"}, {AT_PHNUM, "AT_PHNUM"}, {AT_ENTRY, "AT_ENTRY"},
                {AT_UID, "AT_UID"},       {AT_RANDOM, "AT_RANDOM"}, {AT_CLKTCK, "AT_CLKTCK"}, {AT_SECURE, "AT_SECURE"}};
  for (size_t w = 0; w < sizeof wanted / sizeof *wanted; w++) {
    const char *found = "missing";
    for (size_t i = 0; i < count; i++) {
      if (pairs[2 * i] == wanted[w].type) found = pairs[2 * i + 1] == getauxval(wanted[w].type) ? "as getauxval says" : "different";
    }
    printf("%s: %s\n", wanted[w].name, found);
  }
  printf("the last pair is AT_NULL: %s\n", count > 0 && pairs[2 * count - 2] == AT_NULL ? "yes" : "no");
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    unsigned long again[128];
    int file = open("/proc/self/auxv", O_RDONLY);
    ssize_t same = read(file, again, sizeof again);
    printf("a fork's child reads the same: %s\n", same == got && memcmp(again, pairs, (size_t)got) == 0 ? "yes" : "no");
    fflush(stdout);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  return 0;
}

static long perf_open(struct perf_event_attr *attr, pid_t pid, int cpu, unsigned long flags) {
  attr->size = sizeof *attr;
  return syscall(SYS_perf_event_open, attr, pid, cpu, -1, flags);
}

static volatile unsigned long spun;

/* perf_event_open: the software counters of a thread. */
static int perf_counters(void) {
  struct perf_event_attr clock = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .disabled = 1};
  int fd = (int)perf_open(&clock, 0, -1, PERF_FLAG_FD_CLOEXEC);
  if (fd < 0 && (errno == EACCES || errno == EPERM || errno == ENOSYS)) {
    printf("no perf\n");
    return 0;
  }
  printf("a task clock: %s, closed on exec %s\n", named(fd), fcntl(fd, F_GETFD) == FD_CLOEXEC ? "yes" : "no");
  unsigned long long count = 1;
  printf("read before it is enabled: %zd bytes, %llu\n", read(fd, &count, sizeof count), count);
  printf("enable: %s\n", named(ioctl(fd, PERF_EVENT_IOC_ENABLE, 0)));
  for (unsigned long i = 0; i < 3000000; i++) spun += i;
  printf("disable: %s\n", named(ioctl(fd, PERF_EVENT_IOC_DISABLE, 0)));
  unsigned long long first = 0, second = 0;
  read(fd, &first, sizeof first);
  for (unsigned long i = 0; i < 300000; i++) spun += i;
  read(fd, &second, sizeof second);
  printf("it counted while enabled: %s, and not after: %s\n", first > 0 ? "yes" : "no", first == second ? "yes" : "no");
  printf("reset: %s\n", named(ioctl(fd, PERF_EVENT_IOC_RESET, 0)));
  read(fd, &count, sizeof count);
  printf("after a reset: %llu\n", count);
  char small[4];
  printf("a read with no room: %s\n", named(read(fd, small, sizeof small)));
  printf("a write: %s\n", named(write(fd, small, sizeof small)));
  printf("refresh of a counter that takes no samples: %s\n", named(ioctl(fd, PERF_EVENT_IOC_REFRESH, 1)));
  close(fd);

  struct perf_event_attr timed = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_CPU_CLOCK,
                                  .read_format = PERF_FORMAT_TOTAL_TIME_ENABLED | PERF_FORMAT_TOTAL_TIME_RUNNING | PERF_FORMAT_ID};
  fd = (int)perf_open(&timed, 0, -1, 0);
  for (unsigned long i = 0; i < 3000000; i++) spun += i;
  unsigned long long all[4] = {0};
  ssize_t got = read(fd, all, sizeof all);
  unsigned long long id = 0;
  int asked = ioctl(fd, PERF_EVENT_IOC_ID, &id);
  printf("a cpu clock with its times and id: %zd bytes, counting %s, enabled %s, running %s, the id ioctl gives %s\n", got,
         all[0] > 0 ? "yes" : "no", all[1] > 0 ? "yes" : "no", all[1] == all[2] ? "all of it" : "part of it",
         asked == 0 && id == all[3] ? "yes" : "no");
  printf("not closed on exec unless asked: %s\n", fcntl(fd, F_GETFD) == 0 ? "yes" : "no");
  close(fd);

  struct perf_event_attr faults = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_CPU_MIGRATIONS};
  printf("migrations: %s\n", named(closed_after((int)perf_open(&faults, 0, -1, 0))));
  struct perf_event_attr unknown = {.type = PERF_TYPE_SOFTWARE, .config = 1000};
  printf("a software event nobody knows: %s\n", named(perf_open(&unknown, 0, -1, 0)));
  printf("a flag nobody knows: %s\n", named(perf_open(&clock, 0, -1, 1ul << 20)));
  printf("of a thread that is not there: %s\n", named(perf_open(&clock, 0x3ffffffe, -1, 0)));
  printf("of every thread and no processor: %s\n", named(perf_open(&clock, -1, -1, 0)));
  clock.read_format = 1ull << 40;
  printf("a read format nobody knows: %s\n", named(perf_open(&clock, 0, -1, 0)));
  return 0;
}

static long perf_join(struct perf_event_attr *attr, int leader) {
  attr->size = sizeof *attr;
  return syscall(SYS_perf_event_open, attr, 0, -1, leader, 0);
}

static __attribute__((noinline)) void perf_spin(unsigned long turns) {
  for (unsigned long i = 0; i < turns; i++) spun += i;
}

static void *perf_spinner(void *ran) {
  perf_spin(3000000);
  struct timespec used;
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &used);
  *(unsigned long long *)ran = (unsigned long long)used.tv_nsec;
  return NULL;
}

static volatile sig_atomic_t perf_in, perf_hup;
static void perf_told(int signal, siginfo_t *info, void *context) {
  (void)signal, (void)context;
  if (info->si_code == POLL_IN) perf_in++;
  if (info->si_code == POLL_HUP) perf_hup++;
}

/* What perf_event_open puts in memory: samples, and records of what happened to the program. */
static void perf_records(void) {
  struct perf_event_attr attr = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .disabled = 1,
                                 .sample_period = 1000000, .wakeup_events = 1, .exclude_kernel = 1, .comm = 1, .task = 1,
                                 .sample_type = PERF_SAMPLE_IP | PERF_SAMPLE_TID | PERF_SAMPLE_TIME | PERF_SAMPLE_PERIOD};
  int fd = (int)perf_join(&attr, -1);
  size_t page = (size_t)sysconf(_SC_PAGESIZE);
  printf("a buffer of three pages: %s\n", mmap(NULL, 4 * page, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0) == MAP_FAILED ? named(-1) : "ok");
  struct perf_event_mmap_page *head = mmap(NULL, 9 * page, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (head == MAP_FAILED) {
    printf("a buffer of eight: %s\n", named(-1));
    return;
  }
  printf("a buffer of eight: after %s, %s\n", head->data_offset == page ? "a page" : "?", head->data_size == 8 * page ? "all of it" : "?");
  struct pollfd waiting = {.fd = fd, .events = POLLIN};
  printf("nothing to read: %d\n", poll(&waiting, 1, 0));
  ioctl(fd, PERF_EVENT_IOC_ENABLE, 0);
  prctl(PR_SET_NAME, "sampled");
  for (int tries = 0; tries < 2000 && head->data_head < 600; tries++) perf_spin(300000);
  int ready = poll(&waiting, 1, 5000);
  printf("samples came: %d, %s\n", ready, waiting.revents & POLLIN ? "to read" : "?");
  pid_t child = fork();
  if (child == 0) _exit(0);
  waitpid(child, NULL, 0);
  ioctl(fd, PERF_EVENT_IOC_DISABLE, 0);
  prctl(PR_SET_NAME, "threads");
  unsigned long long end = __atomic_load_n(&head->data_head, __ATOMIC_ACQUIRE), at = 0, last = 0;
  int samples = 0, mine = 0, ordered = 1, periods = 1, here = 0, comms = 0, forks = 0, others = 0;
  while (at < end) {
    unsigned char record[256];
    struct perf_event_header header;
    for (size_t i = 0; i < sizeof header; i++) ((unsigned char *)&header)[i] = ((unsigned char *)head)[page + (at + i) % (8 * page)];
    for (size_t i = 0; i < header.size && i < sizeof record; i++) record[i] = ((unsigned char *)head)[page + (at + i) % (8 * page)];
    unsigned int *ids = (unsigned int *)(record + 8);
    if (header.type == PERF_RECORD_SAMPLE) {
      unsigned long long *words = (unsigned long long *)(record + 8);
      samples++;
      if (ids[2] == (unsigned int)getpid() && ids[3] == (unsigned int)gettid()) mine++;
      if (words[2] < last) ordered = 0;
      last = words[2];
      if (words[3] < 1000000) periods = 0;
      if (words[0] >= (unsigned long)perf_spin && words[0] < (unsigned long)perf_spin + 200) here++;
    } else if (header.type == PERF_RECORD_COMM) {
      if (strcmp((char *)record + 16, "sampled") == 0) comms++;
    } else if (header.type == PERF_RECORD_FORK) {
      if (ids[0] == (unsigned int)child && ids[1] == (unsigned int)getpid()) forks++;
    } else if (header.type != PERF_RECORD_THROTTLE && header.type != PERF_RECORD_UNTHROTTLE) others++;
    at += header.size;
  }
  __atomic_store_n(&head->data_tail, end, __ATOMIC_RELEASE);
  printf("some samples: %s, all of this thread: %s, one after the other: %s, a period each: %s\n", samples > 5 ? "yes" : "no",
         samples == mine ? "yes" : "no", ordered ? "yes" : "no", periods ? "yes" : "no");
  printf("most are where the program was: %s\n", here * 2 > samples ? "yes" : "no");
  printf("named %d, forked %d, others %d\n", comms, forks, others);
  printf("unmapped: %s\n", named(munmap(head, 9 * page)));

  struct sigaction action = {.sa_sigaction = perf_told, .sa_flags = SA_SIGINFO | SA_RESTART};
  sigaction(SIGUSR1, &action, NULL);
  fcntl(fd, F_SETOWN, getpid());
  fcntl(fd, F_SETSIG, SIGUSR1);
  fcntl(fd, F_SETFL, O_ASYNC);
  printf("for two samples: %s\n", named(ioctl(fd, PERF_EVENT_IOC_REFRESH, 2)));
  for (int tries = 0; tries < 2000 && perf_hup == 0; tries++) perf_spin(300000);
  unsigned long long before = 0, after = 0;
  read(fd, &before, sizeof before);
  perf_spin(300000);
  read(fd, &after, sizeof after);
  printf("told of %d and then of the end %d, where it stopped: %s\n", perf_in, perf_hup, before == after ? "yes" : "no");
  printf("another period: %s, and none: %s\n", named(ioctl(fd, PERF_EVENT_IOC_PERIOD, &(unsigned long long){2000000})),
         named(ioctl(fd, PERF_EVENT_IOC_PERIOD, &(unsigned long long){0})));
  printf("records to where its own go: %s\n", named(ioctl(fd, PERF_EVENT_IOC_SET_OUTPUT, fd)));
  close(fd);
}

static __attribute__((noinline)) void perf_called(unsigned long turns) {
  for (unsigned long i = 0; i < turns; i++) spun += i;
  __asm__ volatile("" ::: "memory");
}
static __attribute__((noinline)) void perf_caller(unsigned long turns) {
  perf_called(turns);
  spun++;
}

/* PERF_SAMPLE_CALLCHAIN. This program keeps no frame pointers, so its chains end early or nowhere: what
 * is looked at is the first of them, and their form. */
static void perf_chains(void) {
  struct perf_event_attr attr = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .disabled = 1,
                                 .sample_period = 1000000, .exclude_kernel = 1, .exclude_callchain_kernel = 1,
                                 .sample_max_stack = 5, .sample_type = PERF_SAMPLE_IP | PERF_SAMPLE_CALLCHAIN};
  size_t page = (size_t)sysconf(_SC_PAGESIZE);
  int fd = (int)perf_join(&attr, -1);
  struct perf_event_mmap_page *head = mmap(NULL, 9 * page, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (head == MAP_FAILED) {
    printf("chains: %s\n", named(-1));
    return;
  }
  ioctl(fd, PERF_EVENT_IOC_ENABLE, 0);
  for (int tries = 0; tries < 2000 && head->data_head < 600; tries++) perf_caller(300000);
  ioctl(fd, PERF_EVENT_IOC_DISABLE, 0);
  unsigned long long end = __atomic_load_n(&head->data_head, __ATOMIC_ACQUIRE), at = 0;
  int samples = 0, formed = 0;
  while (at < end && end <= 8 * page) {
    struct perf_event_header *header = (void *)((char *)head + page + at);
    unsigned long long *words = (unsigned long long *)(header + 1);
    if (header->type == PERF_RECORD_SAMPLE) {
      samples++;
      if (words[1] >= 2 && words[1] <= 6 && words[2] == PERF_CONTEXT_USER && words[3] == words[0] &&
          header->size == sizeof *header + 8 * (2 + words[1]))
        formed++;
    }
    at += header->size;
  }
  printf("chains of calls: %s, each from where the program was: %s\n", samples > 2 ? "yes" : "no", samples == formed ? "yes" : "no");
  munmap(head, 9 * page);
  close(fd);
  attr.sample_max_stack = 60000;
  printf("longer than any: %s\n", named(perf_join(&attr, -1)));
}

/* perf_event_open: groups, threads that inherit an event, and samples. */
static int perf_events(void) {
  struct perf_event_attr clock = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .disabled = 1, .exclude_kernel = 1,
                                  .read_format = PERF_FORMAT_GROUP | PERF_FORMAT_ID | PERF_FORMAT_TOTAL_TIME_ENABLED};
  int leader = (int)perf_join(&clock, -1);
  if (leader < 0 && (errno == EACCES || errno == EPERM || errno == ENOSYS)) {
    printf("no perf\n");
    return 0;
  }
  struct perf_event_attr second = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_CPU_CLOCK, .exclude_kernel = 1};
  int member = (int)perf_join(&second, leader);
  printf("a group: %s %s\n", named(leader), named(member));
  printf("led by a member: %s\n", named(perf_join(&second, member)));
  printf("led by what is no event: %s\n", named(perf_join(&second, 1)));
  perf_spin(300000);
  unsigned long long all[16] = {0}, ids[2] = {0}, one = 1;
  read(member, &one, sizeof one);
  printf("a member waits for its leader: %llu\n", one);
  ioctl(leader, PERF_EVENT_IOC_ENABLE, 0);
  perf_spin(3000000);
  ioctl(leader, PERF_EVENT_IOC_DISABLE, 0);
  ssize_t got = read(leader, all, sizeof all);
  ioctl(leader, PERF_EVENT_IOC_ID, &ids[0]);
  ioctl(member, PERF_EVENT_IOC_ID, &ids[1]);
  printf("read at once: %zd bytes, %llu events, both counted %s, by their ids %s\n", got, all[0], all[2] > 0 && all[4] > 0 ? "yes" : "no",
         all[3] == ids[0] && all[5] == ids[1] && ids[0] != ids[1] ? "yes" : "no");
  ioctl(member, PERF_EVENT_IOC_RESET, PERF_IOC_FLAG_GROUP);
  read(leader, all, sizeof all);
  printf("reset together: %llu %llu, the time stays: %s\n", all[2], all[4], all[1] > 0 ? "yes" : "no");
  close(member);
  close(leader);

  struct perf_event_attr inherited = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .inherit = 1, .exclude_kernel = 1};
  struct perf_event_attr own = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .exclude_kernel = 1};
  int with = (int)perf_join(&inherited, -1), without = (int)perf_join(&own, -1);
  pthread_t thread;
  unsigned long long threads = 0, alone = 0, ran = 0;
  pthread_create(&thread, NULL, perf_spinner, &ran);
  pthread_join(thread, NULL);
  read(with, &threads, sizeof threads);
  read(without, &alone, sizeof alone);
  printf("a thread is counted when it inherits: %s\n", threads - alone > ran / 2 ? "yes" : "no");
  printf("refresh of one that is inherited: %s\n", named(ioctl(with, PERF_EVENT_IOC_REFRESH, 1)));
  printf("a buffer for one that is inherited: %s\n", mmap(NULL, 4096, PROT_READ, MAP_SHARED, with, 0) == MAP_FAILED ? named(-1) : "ok");
  printf("stopped by its opener: %s\n", named(prctl(PR_TASK_PERF_EVENTS_DISABLE, 0, 0, 0, 0)));
  read(without, &alone, sizeof alone);
  perf_spin(300000);
  read(without, &threads, sizeof threads);
  printf("it counts no more: %s\n", alone == threads ? "yes" : "no");
  close(with);
  close(without);

  struct perf_event_attr often = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .freq = 1, .sample_freq = 100000000, .exclude_kernel = 1};
  printf("more samples than there may be: %s\n", named(perf_join(&often, -1)));
  struct perf_event_attr bits = {.type = PERF_TYPE_SOFTWARE, .config = PERF_COUNT_SW_TASK_CLOCK, .exclude_kernel = 1, .__reserved_2 = 1};
  printf("something in a reserved field: %s\n", named(perf_join(&bits, -1)));
  perf_records();
  perf_chains();
  return 0;
}

#define INSN(c, d, s, o, i) ((struct bpf_insn){.code = (c), .dst_reg = (d), .src_reg = (s), .off = (o), .imm = (i)})
#define INSN_MAP(reg, fd) INSN(0x18, reg, BPF_PSEUDO_MAP_FD, 0, fd), INSN(0, 0, 0, 0, 0)
#define INSN_END INSN(0x95, 0, 0, 0, 0)
/* r0 = the address of the element 0 of the map, whose key is at the end of the stack. */
#define INSN_FIND(fd) \
  INSN(0x62, 10, 0, -4, 0), INSN_MAP(1, fd), INSN(0xbf, 2, 10, 0, 0), INSN(0x07, 2, 0, 0, -4), INSN(0x85, 0, 0, 0, BPF_FUNC_map_lookup_elem)

static long bpf_do(int cmd, union bpf_attr *attr) { return syscall(SYS_bpf, cmd, attr, sizeof *attr); }

static long bpf_make_map(unsigned type, unsigned key, unsigned value, unsigned entries) {
  union bpf_attr attr;
  memset(&attr, 0, sizeof attr);
  attr.map_type = type;
  attr.key_size = key;
  attr.value_size = value;
  attr.max_entries = entries;
  return bpf_do(BPF_MAP_CREATE, &attr);
}

static long bpf_on(int cmd, int map, const void *key, const void *value, unsigned long long flags) {
  union bpf_attr attr;
  memset(&attr, 0, sizeof attr);
  attr.map_fd = (unsigned)map;
  attr.key = (uintptr_t)key;
  attr.value = (uintptr_t)value;
  attr.flags = flags;
  return bpf_do(cmd, &attr);
}

static char bpf_log[65536];

static long bpf_program(const struct bpf_insn *insns, size_t size) {
  union bpf_attr attr;
  memset(&attr, 0, sizeof attr);
  bpf_log[0] = 0;
  attr.prog_type = BPF_PROG_TYPE_SOCKET_FILTER;
  attr.insns = (uintptr_t)insns;
  attr.insn_cnt = (unsigned)(size / sizeof *insns);
  attr.license = (uintptr_t) "GPL";
  attr.log_level = 1;
  attr.log_size = sizeof bpf_log;
  attr.log_buf = (uintptr_t)bpf_log;
  strcpy(attr.prog_name, "fixture");
  return bpf_do(BPF_PROG_LOAD, &attr);
}
#define PROGRAM(...) bpf_program((struct bpf_insn[]){__VA_ARGS__}, sizeof((struct bpf_insn[]){__VA_ARGS__}))

static void bpf_refused(const char *what, long got) {
  const char *result = named(got);
  printf("%s: %s%s\n", what, result, bpf_log[0] != 0 ? ", and it is said why" : "");
  if (got >= 0) close((int)got);
}

/* bpf: maps, what the verifier refuses, and a filter of a socket. */
static int bpf_programs(void) {
  int hash = (int)bpf_make_map(BPF_MAP_TYPE_HASH, 4, 8, 2);
  if (hash < 0 && (errno == EPERM || errno == ENOSYS)) {
    printf("no bpf\n");
    return 0;
  }
  printf("a hash table: %s, closed on exec %s\n", named(hash), fcntl(hash, F_GETFD) == FD_CLOEXEC ? "yes" : "no");
  printf("of no type there is: %s\n", named(bpf_make_map(9999, 4, 8, 1)));
  printf("an array with a long key: %s\n", named(bpf_make_map(BPF_MAP_TYPE_ARRAY, 8, 8, 1)));
  printf("of nothing: %s\n", named(bpf_make_map(BPF_MAP_TYPE_HASH, 4, 0, 1)));
  unsigned one = 1, two = 2, three = 3, next = 0;
  unsigned long long value = 7, got = 0;
  printf("one that is not there: %s\n", named(bpf_on(BPF_MAP_LOOKUP_ELEM, hash, &one, &got, 0)));
  printf("changed only if it is there: %s\n", named(bpf_on(BPF_MAP_UPDATE_ELEM, hash, &one, &value, BPF_EXIST)));
  printf("made: %s", named(bpf_on(BPF_MAP_UPDATE_ELEM, hash, &one, &value, BPF_NOEXIST)));
  printf(", and again: %s\n", named(bpf_on(BPF_MAP_UPDATE_ELEM, hash, &one, &value, BPF_NOEXIST)));
  bpf_on(BPF_MAP_UPDATE_ELEM, hash, &two, &value, 0);
  printf("one too many: %s\n", named(bpf_on(BPF_MAP_UPDATE_ELEM, hash, &three, &value, 0)));
  printf("looked at: %s", named(bpf_on(BPF_MAP_LOOKUP_ELEM, hash, &two, &got, 0)));
  printf(" %llu\n", got);
  int keys = 0;
  const unsigned *from = NULL;
  for (; bpf_on(BPF_MAP_GET_NEXT_KEY, hash, from, &next, 0) == 0 && keys < 9; keys++) from = &next;
  printf("its keys: %d and then %s\n", keys, named(-1));
  printf("taken away: %s", named(bpf_on(BPF_MAP_DELETE_ELEM, hash, &two, NULL, 0)));
  printf(", and again: %s\n", named(bpf_on(BPF_MAP_DELETE_ELEM, hash, &two, NULL, 0)));
  union bpf_attr freeze = {.map_fd = (unsigned)hash};
  printf("frozen: %s", named(bpf_do(BPF_MAP_FREEZE, &freeze)));
  printf(", then a change: %s\n", named(bpf_on(BPF_MAP_UPDATE_ELEM, hash, &one, &value, 0)));
  printf("no map: %s %s\n", named(bpf_on(BPF_MAP_LOOKUP_ELEM, 1, &one, &got, 0)), named(bpf_on(BPF_MAP_LOOKUP_ELEM, -1, &one, &got, 0)));

  int array = (int)bpf_make_map(BPF_MAP_TYPE_ARRAY, 4, 8, 2);
  next = 0;
  got = 9;
  printf("an array begins with %s", named(bpf_on(BPF_MAP_LOOKUP_ELEM, array, &next, &got, 0)));
  printf(" %llu, past its end: %s", got, named(bpf_on(BPF_MAP_LOOKUP_ELEM, array, &two, &got, 0)));
  printf(" %s", named(bpf_on(BPF_MAP_UPDATE_ELEM, array, &two, &value, 0)));
  printf(", without one: %s\n", named(bpf_on(BPF_MAP_DELETE_ELEM, array, &next, NULL, 0)));

  /* A prefix, of which the longest is found. */
  struct { unsigned length; unsigned char of[4]; } wide = {8, {10, 0, 0, 0}}, narrow = {16, {10, 1, 0, 0}}, asked = {32, {10, 1, 2, 3}},
                                                    long_one = {33, {0}};
  union bpf_attr trie_of = {.map_type = BPF_MAP_TYPE_LPM_TRIE, .key_size = 8, .value_size = 4, .max_entries = 2, .map_flags = BPF_F_NO_PREALLOC};
  int trie = (int)bpf_do(BPF_MAP_CREATE, &trie_of);
  printf("prefixes: %s, without BPF_F_NO_PREALLOC %s\n", named(trie), named(bpf_make_map(BPF_MAP_TYPE_LPM_TRIE, 8, 4, 2)));
  unsigned short_value = 1, found = 0;
  bpf_on(BPF_MAP_UPDATE_ELEM, trie, &wide, &short_value, 0);
  short_value = 2;
  bpf_on(BPF_MAP_UPDATE_ELEM, trie, &narrow, &short_value, 0);
  bpf_on(BPF_MAP_LOOKUP_ELEM, trie, &asked, &found, 0);
  printf("the longest is %u", found);
  asked.of[1] = 2;
  bpf_on(BPF_MAP_LOOKUP_ELEM, trie, &asked, &found, 0);
  printf(", of another %u", found);
  asked.of[0] = 11;
  printf(", of none %s", named(bpf_on(BPF_MAP_LOOKUP_ELEM, trie, &asked, &found, 0)));
  printf(", too long %s", named(bpf_on(BPF_MAP_UPDATE_ELEM, trie, &long_one, &short_value, 0)));
  printf(", no room %s\n", named(bpf_on(BPF_MAP_UPDATE_ELEM, trie, &asked, &short_value, 0)));

  /* Maps in a map, which a program looks in one after the other. */
  union bpf_attr outer_of = {.map_type = BPF_MAP_TYPE_ARRAY_OF_MAPS, .key_size = 4, .value_size = 4, .max_entries = 2, .inner_map_fd = (unsigned)array};
  int outer = (int)bpf_do(BPF_MAP_CREATE, &outer_of), other = (int)bpf_make_map(BPF_MAP_TYPE_ARRAY, 4, 8, 3);
  printf("a map of maps: %s, of none %s\n", named(outer), named(bpf_make_map(BPF_MAP_TYPE_ARRAY_OF_MAPS, 4, 4, 2)));
  next = 0;
  printf("nothing in it: %s", named(bpf_on(BPF_MAP_LOOKUP_ELEM, outer, &next, &found, 0)));
  printf(", one of another length: %s", named(bpf_on(BPF_MAP_UPDATE_ELEM, outer, &next, &other, 0)));
  printf(", one like it: %s", named(bpf_on(BPF_MAP_UPDATE_ELEM, outer, &next, &array, 0)));
  printf(", there is its id: %s", bpf_on(BPF_MAP_LOOKUP_ELEM, outer, &next, &found, 0) == 0 && found > 0 ? "yes" : "no");
  printf(", past its end: %s\n", named(bpf_on(BPF_MAP_UPDATE_ELEM, outer, &two, &array, 0)));
  bpf_refused("one that may not be there", PROGRAM(INSN_FIND(outer), INSN(0xbf, 1, 0, 0, 0), INSN(0xbf, 2, 10, 0, 0), INSN(0x07, 2, 0, 0, -4),
                                                  INSN(0x85, 0, 0, 0, BPF_FUNC_map_lookup_elem), INSN(0xb7, 0, 0, 0, 0), INSN_END));
  bpf_refused("one that is looked for", PROGRAM(INSN_FIND(outer), INSN(0x15, 0, 0, 4, 0), INSN(0xbf, 1, 0, 0, 0), INSN(0xbf, 2, 10, 0, 0),
                                               INSN(0x07, 2, 0, 0, -4), INSN(0x85, 0, 0, 0, BPF_FUNC_map_lookup_elem), INSN(0xb7, 0, 0, 0, 0), INSN_END));

  /* One that forgets is never full. */
  int recent = (int)bpf_make_map(BPF_MAP_TYPE_LRU_HASH, 4, 8, 64);
  int kept = 0;
  for (unsigned i = 0; i < 1000; i++) kept += bpf_on(BPF_MAP_UPDATE_ELEM, recent, &i, &value, 0) == 0;
  printf("one that forgets: %s, %d taken", named(recent), kept);
  unsigned first = 0;
  printf(", the first %s\n", named(bpf_on(BPF_MAP_LOOKUP_ELEM, recent, &first, &got, 0)));

  /* What the verifier does not let through, with every capability. */
  bpf_refused("no result", PROGRAM(INSN_END));
  bpf_refused("no end", PROGRAM(INSN(0xb7, 0, 0, 0, 0)));
  bpf_refused("a loop", PROGRAM(INSN(0xb7, 0, 0, 0, 0), INSN(0x05, 0, 0, -1, 0), INSN_END));
  bpf_refused("what nothing leads to", PROGRAM(INSN(0xb7, 0, 0, 0, 0), INSN_END, INSN_END));
  bpf_refused("below the stack", PROGRAM(INSN(0x7a, 10, 0, -520, 0), INSN(0xb7, 0, 0, 0, 0), INSN_END));
  bpf_refused("past the context", PROGRAM(INSN(0x61, 0, 1, 4000, 0), INSN_END));
  bpf_refused("a helper there is not", PROGRAM(INSN(0x85, 0, 0, 0, 99999), INSN_END));
  bpf_refused("a division by nothing", PROGRAM(INSN(0xb7, 0, 0, 0, 1), INSN(0x37, 0, 0, 0, 0), INSN_END));
  bpf_refused("an element not looked for", PROGRAM(INSN_FIND(hash), INSN(0x7a, 0, 0, 0, 1), INSN(0xb7, 0, 0, 0, 0), INSN_END));
  bpf_refused("past an element",
              PROGRAM(INSN_FIND(array), INSN(0x15, 0, 0, 1, 0), INSN(0x7a, 0, 0, 8, 1), INSN(0xb7, 0, 0, 0, 0), INSN_END));
  bpf_refused("before an element",
              PROGRAM(INSN_FIND(array), INSN(0x15, 0, 0, 1, 0), INSN(0x7a, 0, 0, -8, 1), INSN(0xb7, 0, 0, 0, 0), INSN_END));
  bpf_refused("anywhere in an element", PROGRAM(INSN(0x61, 7, 1, 0, 0), INSN_FIND(array), INSN(0x15, 0, 0, 2, 0), INSN(0x0f, 0, 7, 0, 0),
                                                INSN(0x72, 0, 0, 0, 1), INSN(0xb7, 0, 0, 0, 0), INSN_END));
  bpf_refused("no map", PROGRAM(INSN_FIND(1), INSN(0xb7, 0, 0, 0, 0), INSN_END));

  /* Counts what it sees in the element 0, and keeps as much of a message as its first byte says. */
  int filter = (int)PROGRAM(INSN(0xbf, 6, 1, 0, 0), INSN_FIND(array), INSN(0x15, 0, 0, 2, 0), INSN(0xb7, 1, 0, 0, 1),
                            INSN(0xdb, 0, 1, 0, 0), INSN(0x30, 0, 0, 0, 0), INSN_END);
  printf("a filter: %s\n", named(filter));
  int pair[2], locked = 1, open = 0;
  socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, pair);
  printf("taken from a socket that has none: %s\n", named(setsockopt(pair[1], SOL_SOCKET, SO_DETACH_BPF, &open, sizeof open)));
  printf("put on it: %s, what is no program: %s\n", named(setsockopt(pair[1], SOL_SOCKET, SO_ATTACH_BPF, &filter, sizeof filter)),
         named(setsockopt(pair[1], SOL_SOCKET, SO_ATTACH_BPF, &array, sizeof array)));
  close(filter);
  char text[32];
  printf("nothing is kept: sent %zd", write(pair[0], "\0abc", 4));
  printf(", received %s\n", named(read(pair[1], text, sizeof text)));
  printf("two bytes are: sent %zd", write(pair[0], "\2abc", 4));
  printf(", received %zd\n", read(pair[1], text, sizeof text));
  printf("more than there are: sent %zd", write(pair[0], "\200abc", 4));
  printf(", received %zd\n", read(pair[1], text, sizeof text));
  bpf_on(BPF_MAP_LOOKUP_ELEM, array, &next, &got, 0);
  printf("it saw %llu\n", got);
  printf("locked: %s", named(setsockopt(pair[1], SOL_SOCKET, SO_LOCK_FILTER, &locked, sizeof locked)));
  printf(", taken away: %s", named(setsockopt(pair[1], SOL_SOCKET, SO_DETACH_BPF, &open, sizeof open)));
  printf(", unlocked: %s\n", named(setsockopt(pair[1], SOL_SOCKET, SO_LOCK_FILTER, &open, sizeof open)));
  close(pair[0]);
  close(pair[1]);

  /* A datagram has its header before it: the length in that is what is returned. */
  int udp = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK, 0), from_udp = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t length = sizeof at;
  bind(udp, (struct sockaddr *)&at, sizeof at);
  getsockname(udp, (struct sockaddr *)&at, &length);
  filter = (int)PROGRAM(INSN(0xbf, 6, 1, 0, 0), INSN(0x28, 0, 0, 0, 4), INSN(0x17, 0, 0, 0, 2), INSN_END);
  printf("on a socket for datagrams: %s", named(setsockopt(udp, SOL_SOCKET, SO_ATTACH_BPF, &filter, sizeof filter)));
  printf(", sent %zd", sendto(from_udp, "datagram", 8, 0, (struct sockaddr *)&at, sizeof at));
  printf(", received %zd\n", read(udp, text, sizeof text));
  close(udp);
  close(from_udp);

  /* A run of it without a socket, past the Ethernet header, and what there is to know of it. */
  unsigned char packet[64] = {0}, out[64] = {0};
  packet[14 + 5] = 33;
  union bpf_attr test;
  memset(&test, 0, sizeof test);
  test.test.prog_fd = (unsigned)filter;
  test.test.data_in = (uintptr_t)packet;
  test.test.data_out = (uintptr_t)out;
  test.test.data_size_in = test.test.data_size_out = sizeof packet;
  printf("a test run: %s", named(bpf_do(BPF_PROG_TEST_RUN, &test)));
  printf(", returned %u, %u bytes\n", test.test.retval, test.test.data_size_out);
  struct bpf_prog_info info;
  memset(&info, 0, sizeof info);
  union bpf_attr about;
  memset(&about, 0, sizeof about);
  about.info.bpf_fd = (unsigned)filter;
  about.info.info_len = sizeof info;
  about.info.info = (uintptr_t)&info;
  printf("about it: %s", named(bpf_do(BPF_OBJ_GET_INFO_BY_FD, &about)));
  printf(", type %u, an id %s, %s, maps %u\n", info.type, info.id > 0 ? "yes" : "no", info.name, info.nr_map_ids);
  struct bpf_map_info of_map;
  memset(&of_map, 0, sizeof of_map);
  about.info.bpf_fd = (unsigned)array;
  about.info.info_len = sizeof of_map;
  about.info.info = (uintptr_t)&of_map;
  printf("about a map: %s", named(bpf_do(BPF_OBJ_GET_INFO_BY_FD, &about)));
  printf(", type %u, %u %u %u\n", of_map.type, of_map.key_size, of_map.value_size, of_map.max_entries);
  printf("a command there is not: %s\n", named(bpf_do(9999, &about)));
  return 0;
}

/* What a classic filter does with what `to` is sent, through `from`. */
static void filter_sees(int from, int to, const char *what, struct sock_filter *insns, unsigned short count) {
  struct sock_fprog program = {.len = count, .filter = insns};
  int put = setsockopt(to, SOL_SOCKET, SO_ATTACH_FILTER, &program, sizeof program);
  printf("%s: %s", what, named(put));
  if (put == 0) {
    char text[64];
    ssize_t sent = send(from, "\x45""bcdefgh", 8, 0);
    ssize_t got = recv(to, text, sizeof text, MSG_DONTWAIT);
    printf(", sent %zd, received ", sent);
    if (got < 0) printf("%s", named(got));
    else printf("%zd", got);
  }
  printf("\n");
}
#define SEES(from, to, what, ...) \
  filter_sees(from, to, what, (struct sock_filter[]){__VA_ARGS__}, sizeof((struct sock_filter[]){__VA_ARGS__}) / sizeof(struct sock_filter))
#define KEEP(n) BPF_STMT(BPF_RET | BPF_K, n)
#define KEEP_A BPF_STMT(BPF_RET | BPF_A, 0)
#define LOAD(size, at) BPF_STMT(BPF_LD | BPF_ABS | (size), at)
#define KNOWN(what) ((unsigned)SKF_AD_OFF + (what))

/* SO_ATTACH_FILTER: filters in the classic language, of sockets for datagrams and of Unix sockets. */
static int classic_filters(void) {
  int pair[2];
  socketpair(AF_UNIX, SOCK_DGRAM, 0, pair);
  int from = pair[0], to = pair[1];
  SEES(from, to, "nothing is kept", KEEP(0));
  SEES(from, to, "three bytes are", KEEP(3));
  SEES(from, to, "more than there are", KEEP(0xffffffff));
  SEES(from, to, "a byte", LOAD(BPF_B, 0), BPF_STMT(BPF_ALU | BPF_RSH | BPF_K, 4), KEEP_A);
  SEES(from, to, "the order of the network", LOAD(BPF_H, 1), BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0x6263, 0, 1), KEEP(5), KEEP(6));
  SEES(from, to, "past the end", LOAD(BPF_W, 5), KEEP(5));
  SEES(from, to, "the length less two", BPF_STMT(BPF_LD | BPF_LEN | BPF_W, 0), BPF_STMT(BPF_ALU | BPF_SUB | BPF_K, 2), KEEP_A);
  SEES(from, to, "the length of a header", BPF_STMT(BPF_LDX | BPF_MSH | BPF_B, 0), BPF_STMT(BPF_MISC | BPF_TXA, 0),
       BPF_STMT(BPF_ALU | BPF_DIV | BPF_K, 5), KEEP_A);
  SEES(from, to, "a slot", BPF_STMT(BPF_LD | BPF_IMM, 7), BPF_STMT(BPF_ST, 3), BPF_STMT(BPF_LD | BPF_IMM, 0),
       BPF_STMT(BPF_LD | BPF_MEM, 3), KEEP_A);
  SEES(from, to, "a division by an X of nothing", BPF_STMT(BPF_LD | BPF_IMM, 7), BPF_STMT(BPF_ALU | BPF_DIV | BPF_X, 0), KEEP(5));
  SEES(from, to, "to whom it is", LOAD(BPF_W, KNOWN(SKF_AD_PKTTYPE)), BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PACKET_HOST, 0, 1), KEEP(4), KEEP(0));
  SEES(from, to, "the processor", LOAD(BPF_W, KNOWN(SKF_AD_CPU)), BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 4096, 0, 1), KEEP(0), KEEP(4));

  SEES(from, to, "no return", BPF_STMT(BPF_LD | BPF_IMM, 7));
  SEES(from, to, "a jump out", BPF_STMT(BPF_JMP | BPF_JA, 1), KEEP(1));
  SEES(from, to, "a branch out", BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 7), KEEP(1));
  SEES(from, to, "a division by nothing", BPF_STMT(BPF_ALU | BPF_DIV | BPF_K, 0), KEEP(1));
  SEES(from, to, "a long shift", BPF_STMT(BPF_ALU | BPF_LSH | BPF_K, 32), KEEP(1));
  SEES(from, to, "a slot nothing wrote", BPF_STMT(BPF_LD | BPF_MEM, 1), KEEP(1));
  SEES(from, to, "a slot there is not", BPF_STMT(BPF_ST, 16), KEEP(1));
  SEES(from, to, "an instruction there is not", BPF_STMT(0xff, 0), KEEP(1));
  SEES(from, to, "what is not known", LOAD(BPF_W, KNOWN(SKF_AD_MAX)), KEEP(1));
  struct sock_fprog none = {.len = 0, .filter = (struct sock_filter[]){KEEP(1)}}, nowhere = {.len = 1, .filter = (void *)8};
  printf("no instructions: %s", named(setsockopt(to, SOL_SOCKET, SO_ATTACH_FILTER, &none, sizeof none)));
  printf(", none there: %s", named(setsockopt(to, SOL_SOCKET, SO_ATTACH_FILTER, &nowhere, sizeof nowhere)));
  printf(", a short struct: %s\n", named(setsockopt(to, SOL_SOCKET, SO_ATTACH_FILTER, &none, 8)));
  int yes = 1;
  printf("taken away: %s", named(setsockopt(to, SOL_SOCKET, SO_DETACH_FILTER, &yes, sizeof yes)));
  printf(", and again: %s\n", named(setsockopt(to, SOL_SOCKET, SO_DETACH_FILTER, &yes, sizeof yes)));
  setsockopt(to, SOL_SOCKET, SO_LOCK_FILTER, &yes, sizeof yes);
  SEES(from, to, "one on a socket that is locked", KEEP(1));
  close(from);
  close(to);

  socketpair(AF_UNIX, SOCK_SEQPACKET, 0, pair);
  SEES(pair[0], pair[1], "of records", KEEP(3));
  close(pair[0]);
  close(pair[1]);

  /* The header of a datagram is before it, and counts. */
  from = socket(AF_INET, SOCK_DGRAM, 0);
  to = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t length = sizeof at;
  bind(to, (struct sockaddr *)&at, sizeof at);
  getsockname(to, (struct sockaddr *)&at, &length);
  connect(from, (struct sockaddr *)&at, sizeof at);
  SEES(from, to, "to this port", LOAD(BPF_H, 2), BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ntohs(at.sin_port), 0, 1), KEEP(12), KEEP(0));
  SEES(from, to, "to another", LOAD(BPF_H, 2), BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ntohs(at.sin_port), 0, 1), KEEP(0), KEEP(12));
  SEES(from, to, "its length is in it", LOAD(BPF_H, 4), BPF_STMT(BPF_ALU | BPF_SUB | BPF_K, 1), KEEP_A);
  SEES(from, to, "what it is of", LOAD(BPF_W, KNOWN(SKF_AD_PROTOCOL)), BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0x0800, 0, 1), KEEP(10), KEEP(0));
  close(from);
  close(to);
  return 0;
}

static int exclusive_pipe[2], exclusive_woken;

static void *exclusive_waiter(void *ready) {
  int set = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN | EPOLLET | EPOLLEXCLUSIVE};
  epoll_ctl(set, EPOLL_CTL_ADD, exclusive_pipe[0], &event);
  __atomic_add_fetch((int *)ready, 1, __ATOMIC_SEQ_CST);
  if (epoll_wait(set, &event, 1, 20000) == 1) __atomic_add_fetch(&exclusive_woken, 1, __ATOMIC_SEQ_CST);
  close(set);
  return NULL;
}

/* EPOLLEXCLUSIVE: of the instances that watch a file, one is woken. And no descriptor at all. */
static int exclusive_events(void) {
  enum { WAITERS = 4 };
  pthread_t threads[WAITERS];
  int ready = 0;
  char byte;
  pipe(exclusive_pipe);
  for (int i = 0; i < WAITERS; i++) pthread_create(&threads[i], NULL, exclusive_waiter, &ready);
  while (__atomic_load_n(&ready, __ATOMIC_SEQ_CST) < WAITERS) usleep(1000);
  usleep(200000);
  for (int i = 0; i < WAITERS; i++) {
    write(exclusive_pipe[1], "x", 1);
    usleep(200000);
    printf("after event %d: %d woken\n", i + 1, __atomic_load_n(&exclusive_woken, __ATOMIC_SEQ_CST));
    read(exclusive_pipe[0], &byte, 1);
  }
  for (int i = 0; i < WAITERS; i++) pthread_join(threads[i], NULL);

  struct rlimit before, none;
  getrlimit(RLIMIT_NOFILE, &before);
  none = before;
  none.rlim_cur = 0;
  setrlimit(RLIMIT_NOFILE, &none);
  long opened = open("/dev/null", O_RDONLY);
  printf("no descriptor may be open: open %s", named(opened));
  printf(", dup %s", named(dup(0)));
  printf(", F_DUPFD %s", named(fcntl(0, F_DUPFD, 0)));
  printf(", pipe %s\n", named(pipe(exclusive_pipe)));
  setrlimit(RLIMIT_NOFILE, &before);
  return 0;
}

/* /proc/unsupported: what this program asked for that the kernel does not have. Not a file of Linux. */
static int unsupported_calls(void) {
  syscall(1023, 7L, 8L, 0L);
  syscall(1023, 9L, 10L, 11L);
  ioctl(1, 0xdead, 5);
  fcntl(1, 777, 4);
  prctl(9999, 1, 2, 3, 4);
  FILE *log = fopen("/proc/unsupported", "r");
  if (log == NULL) {
    printf("no log\n");
    return 0;
  }
  char line[512];
  while (fgets(line, sizeof line, log) != NULL) {
    int pid = 0, used = 0;
    char comm[64];
    if (sscanf(line, "%d %63s %n", &pid, comm, &used) != 2 || pid != getpid()) continue;
    /* The kind, the number, the name, the count and the first three arguments: the rest is what the registers held. */
    char *end = line + used;
    for (int fields = 0; fields < 7 && *end != 0 && *end != '\n'; fields++) {
      end += strcspn(end, " \n");
      if (*end == ' ' && fields < 6) end++;
    }
    printf("%.*s\n", (int)(end - (line + used)), line + used);
  }
  fclose(log);
  return 0;
}

/* The first two numbers of /proc/self/statm: the pages mapped, and those resident. */
static void statm(long *size, long *resident) {
  *size = *resident = -1;
  FILE *file = fopen("/proc/self/statm", "r");
  if (file == NULL) return;
  if (fscanf(file, "%ld %ld", size, resident) != 2) *size = *resident = -1;
  fclose(file);
}

/* /proc/self/statm follows what the process maps. */
static int own_memory(void) {
  const long pages = 8192;
  long before = 0, rss_before = 0, with = 0, rss_with = 0, reserved = 0, rss_reserved = 0, after = 0, rss_after = 0;
  statm(&before, &rss_before);
  printf("it has pages, and no more resident than mapped: %s\n", before > 0 && rss_before > 0 && rss_before <= before ? "yes" : "no");
  char *block = mmap(NULL, (size_t)pages * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  for (long page = 0; page < pages; page++) block[page * 4096] = 1;
  statm(&with, &rss_with);
  printf("a mapping of 8192 pages, written: size grew by them %s, resident by them %s\n", with - before >= pages ? "yes" : "no",
         rss_with - rss_before >= pages - 64 ? "yes" : "no");
  char *none = mmap(NULL, (size_t)pages * 4096, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  statm(&reserved, &rss_reserved);
  printf("one with no access: size grew %s, resident grew %s\n", reserved - with >= pages ? "yes" : "no",
         rss_reserved - rss_with >= pages / 2 ? "yes" : "no");
  munmap(none, (size_t)pages * 4096);
  munmap(block, (size_t)pages * 4096);
  statm(&after, &rss_after);
  printf("unmapped: size fell by both %s, resident fell %s\n", reserved - after >= 2 * pages ? "yes" : "no",
         rss_with - rss_after >= pages - 64 ? "yes" : "no");
  return 0;
}

/* The first line of a file, without its newline. */
static void first_line(const char *path, char *line, size_t size) {
  line[0] = '\0';
  FILE *file = fopen(path, "r");
  if (file == NULL) return;
  if (fgets(line, (int)size, file) == NULL) line[0] = '\0';
  fclose(file);
  line[strcspn(line, "\n")] = '\0';
}

/* A thread reads the name it began with, then names itself. */
static void *names_itself(void *arg) {
  char *names = arg;
  prctl(PR_GET_NAME, names);
  prctl(PR_SET_NAME, "a-thread");
  prctl(PR_GET_NAME, names + 16);
  return NULL;
}

/* The name of a thread and of a process: what exec called it, and what PR_SET_NAME makes it. */
static int own_comm(int shown) {
  char name[16] = "", file[64] = "", stat[256] = "";
  if (shown) {
    prctl(PR_GET_NAME, name);
    first_line("/proc/self/comm", file, sizeof file);
    printf("called by a link: %s, and its file says %s\n", name, file);
    return 0;
  }
  char exe[4096];
  ssize_t length = readlink("/proc/self/exe", exe, sizeof exe - 1);
  if (length < 0) return 1;
  exe[length] = '\0';
  const char *link = "/tmp/called-by-a-long-name";
  unlink(link);
  if (symlink(exe, link) != 0) return 1;
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    execl(link, "another-name", "comm", "shown", (char *)NULL);
    _exit(127);
  }
  waitpid(child, NULL, 0);
  unlink(link);

  int set = prctl(PR_SET_NAME, "renamed");
  prctl(PR_GET_NAME, name);
  first_line("/proc/self/comm", file, sizeof file);
  first_line("/proc/self/stat", stat, sizeof stat);
  char *open = strchr(stat, '('), *close = strrchr(stat, ')');
  if (open != NULL && close != NULL) *close = '\0';
  printf("PR_SET_NAME: %d, then %s; comm says %s and stat %s\n", set, name, file, open == NULL ? "?" : open + 1);

  prctl(PR_SET_NAME, "a-name-of-more-than-fifteen");
  prctl(PR_GET_NAME, name);
  printf("a long name is cut: %s\n", name);

  char names[32] = "";
  pthread_t thread;
  pthread_create(&thread, NULL, names_itself, names);
  pthread_join(thread, NULL);
  prctl(PR_GET_NAME, name);
  first_line("/proc/self/comm", file, sizeof file);
  printf("a thread begins as %s and names itself %s; the first is still %s, comm %s\n", names, names + 16, name, file);

  fflush(stdout);
  child = fork();
  if (child == 0) {
    prctl(PR_GET_NAME, name);
    printf("a fork's child: %s\n", name);
    fflush(stdout);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  return 0;
}

/* The handle of a path: its bytes and type in `handle`, the outcome returned. */
static int handle_of(int dirfd, const char *path, int flags, struct file_handle *handle, int *mount) {
  handle->handle_bytes = MAX_HANDLE_SZ;
  return name_to_handle_at(dirfd, path, handle, mount, flags);
}

static int same_handle(const struct file_handle *a, const struct file_handle *b) {
  return a->handle_bytes == b->handle_bytes && a->handle_type == b->handle_type &&
         memcmp(a->f_handle, b->f_handle, a->handle_bytes) == 0;
}

/* File handles: what name_to_handle_at gives, and as root what open_by_handle_at opens. */
static int file_handles(int as_root) {
  union {
    struct file_handle handle;
    char room[sizeof(struct file_handle) + MAX_HANDLE_SZ];
  } one, two, other, link, followed, empty, moved, short_one;
  int mount = -1, mount_of_other = -1;
  const char *dir = "/tmp/nuriteo-handles";
  char path[128];
  const char *names[] = {"one", "two", "other", "link", "moved"};
  for (size_t index = 0; index < sizeof names / sizeof *names; index++) {
    snprintf(path, sizeof path, "%s/%s", dir, names[index]);
    unlink(path);
  }
  rmdir(dir);
  if (mkdir(dir, 0755) != 0) return 1;
  int at = open(dir, O_RDONLY | O_DIRECTORY);
  int fd = openat(at, "one", O_CREAT | O_WRONLY, 0644);
  if (write(fd, "the first\n", 10) != 10) return 1;
  close(fd);
  close(openat(at, "other", O_CREAT | O_WRONLY, 0644));
  if (linkat(at, "one", at, "two", 0) != 0 || symlinkat("one", at, "link") != 0) return 1;

  short_one.handle.handle_bytes = 0;
  long result = name_to_handle_at(at, "one", &short_one.handle, &mount, 0);
  printf("no room: %ld %s, and it is told how much: %s\n", result, named(result), short_one.handle.handle_bytes > 0 ? "yes" : "no");
  unsigned told = short_one.handle.handle_bytes;
  short_one.handle.handle_bytes = MAX_HANDLE_SZ + 1;
  result = name_to_handle_at(at, "one", &short_one.handle, &mount, 0);
  printf("more room than a handle has: %ld %s\n", result, named(result));
  result = handle_of(at, "one", 0x8000000, &one.handle, &mount);
  printf("an unknown flag: %ld %s\n", result, named(result));

  result = handle_of(at, "one", 0, &one.handle, &mount);
  printf("a file: %ld, of as many bytes as it was told: %s\n", result, one.handle.handle_bytes == told ? "yes" : "no");
  handle_of(at, "two", 0, &two.handle, &mount);
  handle_of(at, "other", 0, &other.handle, &mount_of_other);
  handle_of(at, "link", 0, &link.handle, &mount);
  handle_of(at, "link", AT_SYMLINK_FOLLOW, &followed.handle, &mount);
  fd = openat(at, "one", O_RDONLY);
  result = handle_of(fd, "", AT_EMPTY_PATH, &empty.handle, &mount);
  close(fd);
  printf("its other name has the same: %s; another file: %s; a link to it: %s, followed: %s; its descriptor: %ld %s\n",
         same_handle(&one.handle, &two.handle) ? "yes" : "no", same_handle(&one.handle, &other.handle) ? "yes" : "no",
         same_handle(&one.handle, &link.handle) ? "yes" : "no", same_handle(&one.handle, &followed.handle) ? "yes" : "no", result,
         same_handle(&one.handle, &empty.handle) ? "yes" : "no");

  /* The mount id is statx's: stx_mnt_id is at 144 of the 256 bytes. */
  unsigned char statx_buf[256] = {0};
  uint64_t mount_of_statx = 0;
  if (syscall(SYS_statx, at, "one", 0, 0x1000, statx_buf) == 0) memcpy(&mount_of_statx, statx_buf + 144, 8);
  printf("the mount id is that of statx: %s, and of a file beside it: %s\n", (uint64_t)mount == mount_of_statx ? "yes" : "no",
         mount == mount_of_other ? "yes" : "no");

  if (renameat(at, "one", at, "moved") != 0) return 1;
  handle_of(at, "moved", 0, &moved.handle, &mount);
  printf("renamed, it has the same: %s\n", same_handle(&one.handle, &moved.handle) ? "yes" : "no");

  result = handle_of(AT_FDCWD, "/proc/self/status", 0, &empty.handle, &mount);
  printf("a file of /proc: %ld %s\n", result, named(result));

  if (!as_root) {
    result = open_by_handle_at(at, &one.handle, O_RDONLY);
    printf("a user opens by handle: %ld %s\n", result, named(result));
  } else {
    char text[32] = "";
    fd = open_by_handle_at(at, &one.handle, O_RDONLY);
    ssize_t count = fd < 0 ? -1 : read(fd, text, sizeof text - 1);
    if (count > 0 && text[count - 1] == '\n') text[count - 1] = '\0';
    printf("root opens by handle: %s, and reads: %s\n", fd >= 0 ? "ok" : "failed", text);
    if (fd >= 0) close(fd);
    other.handle.handle_type += 1;
    result = open_by_handle_at(at, &other.handle, O_RDONLY);
    printf("a handle of another kind: %ld %s\n", result, named(result));
    unlinkat(at, "moved", 0);
    fd = open_by_handle_at(at, &one.handle, O_RDONLY);
    printf("one name gone, the other holds it: %s\n", fd >= 0 ? "ok" : "failed");
    if (fd >= 0) close(fd);
    unlinkat(at, "two", 0);
    result = open_by_handle_at(at, &one.handle, O_RDONLY);
    printf("every name gone: %ld %s\n", result, named(result));
  }
  for (size_t index = 0; index < sizeof names / sizeof *names; index++) unlinkat(at, names[index], 0);
  close(at);
  rmdir(dir);
  return 0;
}

/* What a fanotify group that reports handles is told of a directory: each event as its mask,
   who did it, and its records, where a handle is told from the two the caller knows. */
static void fan_events(int fan, const char *after, const struct file_handle *dir, const struct file_handle *file, const int fsid[2]) {
  static const struct {
    unsigned bit;
    const char *name;
  } bits[] = {{0x2, "MODIFY"}, {0x4, "ATTRIB"}, {0x8, "CLOSE_WRITE"}, {0x40, "MOVED_FROM"}, {0x80, "MOVED_TO"},
              {0x100, "CREATE"}, {0x200, "DELETE"}, {0x40000000, "ONDIR"}};
  unsigned char buffer[4096];
  char text[2048] = "";
  size_t used = 0;
  for (;;) {
    ssize_t count = read(fan, buffer, sizeof buffer);
    if (count <= 0) break;
    for (ssize_t at = 0; at + 24 <= count;) {
      uint32_t length;
      uint16_t metadata;
      uint64_t mask;
      int32_t fd, pid;
      memcpy(&length, buffer + at, 4);
      memcpy(&metadata, buffer + at + 6, 2);
      memcpy(&mask, buffer + at + 8, 8);
      memcpy(&fd, buffer + at + 16, 4);
      memcpy(&pid, buffer + at + 20, 4);
      used += (size_t)snprintf(text + used, sizeof text - used, " ");
      for (size_t index = 0; index < sizeof bits / sizeof *bits; index++) {
        if (mask & bits[index].bit) used += (size_t)snprintf(text + used, sizeof text - used, "%s%s", mask & (bits[index].bit - 1) & 0x400003ce ? "|" : "", bits[index].name);
      }
      used += (size_t)snprintf(text + used, sizeof text - used, " %s%s", pid == getpid() ? "by me" : "by another", fd == -1 ? "" : " with a descriptor");
      /* A record is its header, the filesystem and a handle of whatever length the filesystem gives. */
      for (ssize_t info = at + metadata; info + 20 <= at + (ssize_t)length;) {
        uint16_t size;
        int record_fsid[2];
        memcpy(&size, buffer + info + 2, 2);
        memcpy(record_fsid, buffer + info + 4, 8);
        const struct file_handle *handle = (const struct file_handle *)(buffer + info + 12);
        const char *whose = same_handle(handle, dir) ? "the directory" : file != NULL && same_handle(handle, file) ? "the file" : "another";
        const char *kind = buffer[info] == 1 ? "FID" : buffer[info] == 2 ? "DFID_NAME" : buffer[info] == 3 ? "DFID" : "?";
        used += (size_t)snprintf(text + used, sizeof text - used, ", %s %s", kind, whose);
        if (buffer[info] == 2) used += (size_t)snprintf(text + used, sizeof text - used, " \"%s\"", (const char *)handle->f_handle + handle->handle_bytes);
        if (record_fsid[0] != fsid[0] || record_fsid[1] != fsid[1]) used += (size_t)snprintf(text + used, sizeof text - used, " of another filesystem");
        if (size == 0) break;
        info += size;
      }
      used += (size_t)snprintf(text + used, sizeof text - used, ";");
      if (length == 0) break;
      at += length;
    }
  }
  printf("%s:%s\n", after, used == 0 ? " nothing" : text);
}

/* fanotify as one without privilege has it: a group that reports handles, marks on files. */
static int use_fanotify(void) {
  union {
    struct file_handle handle;
    char room[sizeof(struct file_handle) + MAX_HANDLE_SZ];
  } of_dir, of_file;
  const char *dir = "/tmp/nuriteo-fanotify";
  int mount = 0;
  char path[128];
  const char *names[] = {"one", "two"};
  for (size_t index = 0; index < 2; index++) {
    snprintf(path, sizeof path, "%s/%s", dir, names[index]);
    unlink(path);
  }
  snprintf(path, sizeof path, "%s/sub", dir);
  rmdir(path);
  rmdir(dir);
  int fan = fanotify_init(0x200 | 0xc00 | FAN_NONBLOCK | FAN_CLOEXEC, O_RDONLY);
  if (fan < 0) {
    /* A host that keeps fanotify from its users, or has none. */
    printf("no fanotify\n");
    return 0;
  }
  if (mkdir(dir, 0755) != 0) return 1;
  int at = open(dir, O_RDONLY | O_DIRECTORY);
  struct statfs fs;
  if (statfs(dir, &fs) != 0 || handle_of(at, "", AT_EMPTY_PATH, &of_dir.handle, &mount) != 0) return 1;
  int fsid[2];
  memcpy(fsid, &fs.f_fsid, sizeof fsid);

  long result = fanotify_init(0, O_RDONLY);
  printf("a group that reports descriptors, for a user: %ld %s\n", result, named(result));
  result = fanotify_init(0x800, O_RDONLY);
  printf("names without the directory's handle: %ld %s\n", result, named(result));
  result = fanotify_init(0x200, 3);
  printf("no way to open a file: %ld %s\n", result, named(result));
  result = fanotify_mark(fan, FAN_MARK_ADD | 0x100, FAN_MODIFY, AT_FDCWD, dir);
  printf("a mark on a filesystem, for a user: %ld %s\n", result, named(result));
  result = fanotify_mark(fan, FAN_MARK_ADD, 0, AT_FDCWD, dir);
  printf("a mark that asks for nothing: %ld %s\n", result, named(result));
  result = fanotify_mark(fan, FAN_MARK_REMOVE, FAN_MODIFY, AT_FDCWD, dir);
  printf("removing a mark there is not: %ld %s\n", result, named(result));
  result = fanotify_mark(at, FAN_MARK_ADD, FAN_MODIFY, AT_FDCWD, dir);
  printf("a descriptor that is no group: %ld %s\n", result, named(result));
  result = fanotify_mark(fan, FAN_MARK_ADD | FAN_MARK_ONLYDIR, FAN_MODIFY, AT_FDCWD, "/proc/self/exe");
  printf("FAN_MARK_ONLYDIR on a file: %ld %s\n", result, named(result));

  uint64_t asked = FAN_MODIFY | FAN_ATTRIB | FAN_CLOSE_WRITE | 0x40 | 0x80 | 0x100 | 0x200 | FAN_EVENT_ON_CHILD | FAN_ONDIR;
  result = fanotify_mark(fan, FAN_MARK_ADD, asked, AT_FDCWD, dir);
  printf("a mark on a directory: %ld\n", result);
  fan_events(fan, "nothing done", &of_dir.handle, NULL, fsid);

  int fd = openat(at, "one", O_CREAT | O_WRONLY, 0644);
  if (write(fd, "x", 1) != 1) return 1;
  close(fd);
  handle_of(at, "one", 0, &of_file.handle, &mount);
  fan_events(fan, "a file made, written and closed", &of_dir.handle, &of_file.handle, fsid);
  mkdirat(at, "sub", 0755);
  fan_events(fan, "a directory made", &of_dir.handle, &of_file.handle, fsid);
  renameat(at, "one", at, "two");
  fan_events(fan, "the file renamed", &of_dir.handle, &of_file.handle, fsid);
  fchmodat(at, "two", 0600, 0);
  fan_events(fan, "its mode changed", &of_dir.handle, &of_file.handle, fsid);
  fd = openat(at, "two", O_RDONLY);
  char byte;
  if (read(fd, &byte, 1) != 1) return 1;
  close(fd);
  fan_events(fan, "read, which was not asked for", &of_dir.handle, &of_file.handle, fsid);
  unlinkat(at, "two", 0);
  fan_events(fan, "the file removed", &of_dir.handle, &of_file.handle, fsid);
  unlinkat(at, "sub", AT_REMOVEDIR);
  fan_events(fan, "the directory removed", &of_dir.handle, &of_file.handle, fsid);
  fchmod(at, 0700);
  fan_events(fan, "the mode of the marked directory changed", &of_dir.handle, &of_file.handle, fsid);

  result = fanotify_mark(fan, FAN_MARK_REMOVE, asked, AT_FDCWD, dir);
  close(openat(at, "one", O_CREAT | O_WRONLY, 0644));
  fan_events(fan, "the mark removed, and a file made", &of_dir.handle, NULL, fsid);
  printf("removing it: %ld\n", result);
  unlinkat(at, "one", 0);
  close(at);
  close(fan);
  rmdir(dir);
  return 0;
}

/* The events of a group that is given descriptors, each as its mask, the name of the file, and who
   did it. Every question is answered with `answer`. Returns how many there were. */
static int given_events(int fan, const char *after, uint32_t answer) {
  static const struct {
    unsigned bit;
    const char *name;
  } bits[] = {{0x1, "ACCESS"}, {0x2, "MODIFY"}, {0x8, "CLOSE_WRITE"}, {0x10, "CLOSE_NOWRITE"}, {0x20, "OPEN"}, {0x1000, "OPEN_EXEC"},
              {0x10000, "OPEN_PERM"}, {0x20000, "ACCESS_PERM"}, {0x40000, "OPEN_EXEC_PERM"}, {0x40000000, "ONDIR"}};
  char buffer[4096] __attribute__((aligned(8)));
  int seen = 0;
  printf("%s:", after);
  for (;;) {
    ssize_t count = read(fan, buffer, sizeof buffer);
    if (count <= 0) break;
    const struct fanotify_event_metadata *event = (const void *)buffer;
    for (; FAN_EVENT_OK(event, count); event = FAN_EVENT_NEXT(event, count)) {
      const char *between = " ";
      for (size_t index = 0; index < sizeof bits / sizeof *bits; index++) {
        if (!(event->mask & bits[index].bit)) continue;
        printf("%s%s", between, bits[index].name);
        between = "|";
      }
      char link[64], name[256];
      snprintf(link, sizeof link, "/proc/self/fd/%d", event->fd);
      ssize_t length = event->fd < 0 ? 0 : readlink(link, name, sizeof name - 1);
      name[length < 0 ? 0 : length] = 0;
      const char *last = strrchr(name, '/');
      printf(" %s by %s;", last == NULL ? "nothing" : last + 1, event->pid == getpid() ? "me" : "another");
      if (event->mask & (0x10000 | 0x20000 | 0x40000)) {
        struct fanotify_response response = {.fd = event->fd, .response = answer};
        if (write(fan, &response, sizeof response) != sizeof response) printf(" not answered;");
      }
      if (event->fd >= 0) close(event->fd);
      seen++;
    }
  }
  if (seen == 0) printf(" nothing");
  printf("\n");
  return seen;
}

/* Runs `work` in a child while the group is asked, and says what the child got. */
static void while_asked(int fan, const char *what, uint32_t answer, int (*work)(const char *), const char *path) {
  int result[2];
  if (pipe(result) != 0) exit(1);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    int got = work(path);
    if (write(result[1], &got, sizeof got) != sizeof got) _exit(1);
    _exit(0);
  }
  close(result[1]);
  for (;;) {
    struct pollfd polled[] = {{.fd = fan, .events = POLLIN}, {.fd = result[0], .events = POLLIN}};
    poll(polled, 2, -1);
    if (polled[0].revents & POLLIN) given_events(fan, what, answer);
    else if (polled[1].revents != 0) break;
  }
  int got = -1;
  if (read(result[0], &got, sizeof got) != sizeof got) got = -1;
  close(result[0]);
  waitpid(child, NULL, 0);
  printf("%s: %s\n", what, got == 0 ? "done" : got == EPERM ? "EPERM" : got == EACCES ? "EACCES" : "?");
}

static int open_only(const char *path) {
  int fd = open(path, O_RDONLY);
  return fd < 0 ? errno : 0;
}

static int open_and_read(const char *path) {
  char byte;
  int fd = open(path, O_RDONLY);
  return fd < 0 || read(fd, &byte, 1) < 0 ? errno : 0;
}

static int make_it(const char *path) {
  int fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0);
  return fd < 0 ? errno : 0;
}

static int run_it(const char *path) {
  pid_t child = fork();
  if (child == 0) {
    execl(path, path, "nothing-to-do", (char *)NULL);
    _exit(errno);
  }
  int status;
  waitpid(child, &status, 0);
  return WEXITSTATUS(status);
}

/* fanotify as root has it: groups that are given descriptors, marks on mounts, and questions. */
static int use_fanotify_as_root(void) {
  const char *dir = "/tmp/nuriteo-given", *file = "/tmp/nuriteo-given/file", *made = "/tmp/nuriteo-given/made", *program = "/tmp/nuriteo-given/program";
  mkdir(dir, 0755);
  unlink(made);
  unlink(program);
  int fd = open(file, O_CREAT | O_TRUNC | O_WRONLY, 0644);
  if (write(fd, "what is in it", 13) != 13) return 1;
  close(fd);
  struct {
    const char *name;
    unsigned flags;
  } groups[] = {{"FAN_CLASS_NOTIF", 0}, {"both classes", 0xc}, {"FAN_CLASS_CONTENT that reports handles", 0x4 | 0x200}};
  for (size_t index = 0; index < sizeof groups / sizeof *groups; index++) {
    long result = fanotify_init(groups[index].flags, O_RDONLY);
    printf("%s: %ld %s\n", groups[index].name, result < 0 ? result : 0, result < 0 ? named(result) : "made");
    if (result >= 0) close((int)result);
  }
  int fan = fanotify_init(FAN_NONBLOCK | FAN_CLOEXEC, O_RDWR | O_CLOEXEC);
  int asks = fanotify_init(FAN_NONBLOCK | FAN_CLOEXEC | FAN_CLASS_CONTENT, O_RDONLY | O_CLOEXEC);
  if (fan < 0 || asks < 0) return 1;
  long result = fanotify_mark(fan, FAN_MARK_ADD, 0x100, AT_FDCWD, dir);
  printf("names, without handles: %ld %s\n", result, named(result));
  result = fanotify_mark(fan, FAN_MARK_ADD, FAN_OPEN_PERM, AT_FDCWD, file);
  printf("a question, of one that is only told: %ld %s\n", result, named(result));
  result = fanotify_mark(asks, FAN_MARK_ADD, FAN_OPEN_PERM, AT_FDCWD, "/proc/version");
  printf("a question about /proc: %ld %s\n", result, named(result));

  uint64_t all = FAN_ACCESS | FAN_MODIFY | FAN_CLOSE | FAN_OPEN | 0x1000 | FAN_EVENT_ON_CHILD;
  result = fanotify_mark(fan, FAN_MARK_ADD, all, AT_FDCWD, dir);
  printf("a mark: %ld\n", result);
  char byte;
  fd = open(file, O_RDONLY);
  if (read(fd, &byte, 1) != 1) return 1;
  close(fd);
  given_events(fan, "read", 0);
  fd = open(file, O_RDWR);
  if (write(fd, "W", 1) != 1) return 1;
  given_events(fan, "written", 0);
  if (truncate(file, 5) != 0 || ftruncate(fd, 4) != 0) return 1;
  given_events(fan, "cut, which is done to no open file", 0);
  int again = dup(fd);
  close(fd);
  given_events(fan, "one descriptor of two closed", 0);
  close(again);
  given_events(fan, "the other", 0);
  close(open(dir, O_RDONLY | O_DIRECTORY));
  given_events(fan, "the directory, without FAN_ONDIR", 0);
  result = fanotify_mark(fan, FAN_MARK_ADD | FAN_MARK_ONLYDIR, FAN_ONDIR, AT_FDCWD, dir);
  printf("FAN_ONDIR: %ld %s\n", result, result < 0 ? named(result) : "added");
  close(open(dir, O_RDONLY | O_DIRECTORY));
  given_events(fan, "and with it", 0);
  close(open(file, O_PATH));
  given_events(fan, "O_PATH opens nothing", 0);
  fanotify_mark(fan, FAN_MARK_FLUSH, 0, AT_FDCWD, dir);
  close(open(file, O_RDONLY));
  given_events(fan, "flushed", 0);

  result = fanotify_mark(fan, FAN_MARK_ADD | FAN_MARK_MOUNT, FAN_CLOSE_WRITE, AT_FDCWD, "/tmp");
  printf("a mark on a mount: %ld\n", result);
  result = fanotify_mark(fan, FAN_MARK_ADD | FAN_MARK_MOUNT | FAN_MARK_IGNORED_MASK, FAN_CLOSE_WRITE, AT_FDCWD, "/tmp");
  close(open(file, O_RDWR));
  given_events(fan, "ignored", 0);
  fd = open(file, O_RDWR);
  if (write(fd, "W", 1) != 1) return 1;
  close(fd);
  given_events(fan, "until it is written", 0);
  fanotify_mark(fan, FAN_MARK_FLUSH | FAN_MARK_MOUNT, 0, AT_FDCWD, "/tmp");

  /* A copy of this program. */
  int from = open("/proc/self/exe", O_RDONLY);
  fd = open(program, O_CREAT | O_WRONLY, 0755);
  static char block[65536];
  for (ssize_t count; (count = read(from, block, sizeof block)) > 0;) {
    if (write(fd, block, (size_t)count) != count) return 1;
  }
  close(fd);
  close(from);
  fanotify_mark(fan, FAN_MARK_ADD, FAN_OPEN | 0x1000, AT_FDCWD, program);
  run_it(program);
  given_events(fan, "run", 0);
  close(open(program, O_RDONLY));
  given_events(fan, "opened", 0);
  close(fan);

  fanotify_mark(asks, FAN_MARK_ADD, FAN_OPEN_PERM, AT_FDCWD, file);
  while_asked(asks, "no", FAN_DENY, open_only, file);
  while_asked(asks, "yes", FAN_ALLOW, open_only, file);
  fanotify_mark(asks, FAN_MARK_REMOVE, FAN_OPEN_PERM, AT_FDCWD, file);
  fanotify_mark(asks, FAN_MARK_ADD, FAN_ACCESS_PERM, AT_FDCWD, file);
  while_asked(asks, "a read, no", FAN_DENY, open_and_read, file);
  while_asked(asks, "a read, yes", FAN_ALLOW, open_and_read, file);
  fanotify_mark(asks, FAN_MARK_REMOVE, FAN_ACCESS_PERM, AT_FDCWD, file);
  fanotify_mark(asks, FAN_MARK_ADD, FAN_OPEN_PERM | FAN_EVENT_ON_CHILD, AT_FDCWD, dir);
  while_asked(asks, "a file made with no permissions", FAN_ALLOW, make_it, made);
  fanotify_mark(asks, FAN_MARK_FLUSH, 0, AT_FDCWD, dir);
  fanotify_mark(asks, FAN_MARK_ADD, 0x40000, AT_FDCWD, program);
  while_asked(asks, "a program, no", FAN_DENY, run_it, program);
  while_asked(asks, "a program, yes", FAN_ALLOW, run_it, program);

  /* Answers to nothing. */
  struct fanotify_response response = {.fd = 99, .response = FAN_ALLOW};
  result = write(asks, &response, sizeof response);
  printf("an answer nobody asked for: %ld %s\n", result, named(result));
  response.response = 7;
  result = write(asks, &response, sizeof response);
  printf("neither yes nor no: %ld %s\n", result, named(result));
  result = write(asks, &response, 4);
  printf("half an answer: %ld %s\n", result, named(result));

  /* One that is asked and killed asks no more; a group that closes has nothing against it. */
  fanotify_mark(asks, FAN_MARK_ADD, FAN_OPEN_PERM, AT_FDCWD, file);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) _exit(open_only(file));
  struct pollfd polled = {.fd = asks, .events = POLLIN};
  poll(&polled, 1, -1);
  kill(child, SIGKILL);
  int status;
  waitpid(child, &status, 0);
  printf("killed while it waits: %d\n", WIFSIGNALED(status) ? WTERMSIG(status) : -1);
  given_events(asks, "its question", FAN_ALLOW);
  child = fork();
  if (child == 0) {
    close(asks);
    _exit(open_only(file));
  }
  poll(&polled, 1, -1);
  close(asks);
  waitpid(child, &status, 0);
  printf("the group closes: %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : -1);
  unlink(program);
  unlink(made);
  unlink(file);
  rmdir(dir);
  return 0;
}

/* The calls on keys, which libkeyutils wraps and libc does not. */
static long key_call(int operation, long second, long third, long fourth, long fifth) {
  return syscall(SYS_keyctl, operation, second, third, fourth, fifth);
}

static long add_a_key(const char *type, const char *name, const void *payload, size_t length, long ring) {
  return syscall(SYS_add_key, type, name, payload, length, ring);
}

/** Says what a call came to: its number when that is the same everywhere, and else only that there was one. */
static void key_said(const char *what, long result, int plain) {
  int failed = errno;
  if (result < 0) {
    printf("%s: errno %d\n", what, failed);
  } else if (plain) {
    printf("%s: %ld\n", what, result);
  } else {
    printf("%s: a key\n", what);
  }
}

/* `struct keyctl_dh_params` and `struct keyctl_kdf_params`, whose first member is `private` to some. */
struct dh_keys {
  int secret, prime, base;
};
struct dh_kdf {
  const char *hash;
  const char *other;
  unsigned other_length;
  unsigned spare[8];
};

static void dh_said(const char *what, const struct dh_keys *keys, size_t room, const struct dh_kdf *kdf) {
  unsigned char made[1100] = {0};
  long length = key_call(KEYCTL_DH_COMPUTE, (long)keys, room == 0 ? 0 : (long)made, (long)room, (long)kdf);
  int failed = errno;
  if (length < 0) {
    printf("%s: errno %d\n", what, failed);
    return;
  }
  printf("%s: %ld ", what, length);
  for (int at = 0; at < 8; at++) printf("%02x", made[at]);
  printf(" ");
  for (long at = length - 8; at < length; at++) printf("%02x", made[at]);
  printf("\n");
}

/** Shared secrets from keys that hold the numbers. */
static void shared_secrets(long ring) {
  unsigned char number[512];
  memset(number, 0xff, sizeof number);
  struct dh_keys keys = {.prime = (int)add_a_key("user", "prime", number, 256, ring)};
  int short_prime = (int)add_a_key("user", "short prime", number, 128, ring);
  int ring_prime = (int)add_a_key("keyring", "no prime", NULL, 0, ring);
  for (int at = 0; at < 256; at++) number[at] = (unsigned char)(at * 7 + 1);
  number[255] |= 1;
  number[0] = 0xc3;
  int other_prime = (int)add_a_key("user", "other prime", number, 256, ring);
  int long_prime = (int)add_a_key("user", "long prime", number, 251, ring);
  keys.base = (int)add_a_key("user", "base", "\2", 1, ring);
  keys.secret = (int)add_a_key("user", "secret", "\10\1", 2, ring);
  dh_said("2 to the 2049th modulo 2^2048-1", &keys, 256, NULL);
  dh_said("its length", &keys, 0, NULL);
  dh_said("no room", &keys, 255, NULL);
  struct dh_kdf kdf = {.hash = "sha256", .other = "other", .other_length = 5};
  dh_said("a key from it", &keys, 40, &kdf);
  kdf.other = NULL;
  kdf.other_length = 0;
  dh_said("with nothing besides", &keys, 32, &kdf);
  dh_said("too long a key", &keys, 1025, &kdf);
  kdf.hash = "no hash";
  dh_said("no such hash", &keys, 32, &kdf);
  kdf.hash = "sha256";
  kdf.spare[3] = 1;
  dh_said("something spare", &keys, 32, &kdf);
  for (int at = 0; at < 32; at++) number[at] = (unsigned char)(0x91 + at * 13);
  keys.secret = (int)add_a_key("user", "secret", number, 32, ring);
  keys.prime = other_prime;
  dh_said("another", &keys, 256, NULL);
  keys.prime = long_prime;
  dh_said("a length of no whole words", &keys, 256, NULL);
  keys.prime = short_prime;
  dh_said("too short a prime", &keys, 256, NULL);
  keys.prime = ring_prime;
  dh_said("a keyring", &keys, 256, NULL);
  keys.prime = 1 << 30;
  dh_said("no key", &keys, 256, NULL);
  key_said("no numbers", key_call(KEYCTL_DH_COMPUTE, 0, 0, 0, 0), 1);
}

/** What `/proc/key-users` says of the keys the user is charged for, and their bytes. */
static void key_charge(long *keys, long *bytes) {
  char line[256];
  FILE *users = fopen("/proc/key-users", "r");
  *keys = *bytes = -1;
  while (users != NULL && fgets(line, sizeof line, users) != NULL) {
    unsigned id;
    long count, most, used;
    if (sscanf(line, "%u: %*d %*d/%*d %ld/%ld %ld/", &id, &count, &most, &used) == 4 && id == getuid()) {
      *keys = count;
      *bytes = used;
    }
  }
  if (users != NULL) fclose(users);
}

/** The line `/proc/keys` has of a key, less its number and the count of who holds it. */
static void key_line(const char *what, long key) {
  char line[512], wanted[16];
  FILE *all = fopen("/proc/keys", "r");
  snprintf(wanted, sizeof wanted, "%08lx ", key);
  while (all != NULL && fgets(line, sizeof line, all) != NULL) {
    char flags[16], left[16], perm[16];
    int at = 0;
    if (strncmp(line, wanted, 9) != 0) continue;
    if (sscanf(line + 9, "%15s %*d %15s %15s %*d %*d %n", flags, left, perm, &at) < 3) continue;
    printf("%s: %s %s %s %s", what, flags, left, perm, line + 9 + at);
    fclose(all);
    return;
  }
  printf("%s: not listed\n", what);
  if (all != NULL) fclose(all);
}

static void key_described(const char *what, long key) {
  char text[128] = "";
  long length = key_call(KEYCTL_DESCRIBE, key, (long)text, sizeof text, 0);
  if (length < 0) {
    printf("%s: errno %d\n", what, errno);
    return;
  }
  char type[32], name[64];
  unsigned uid, gid, perm;
  sscanf(text, "%31[^;];%u;%u;%x;%63[^\n]", type, &uid, &gid, &perm, name);
  printf("%s: %s %s %08x, mine %d, whole %d\n", what, type, name, perm, uid == getuid() && gid == getgid(),
         length == (long)strlen(text) + 1);
}

static void *key_ring_of_a_thread(void *own) {
  long *ids = own;
  ids[0] = key_call(KEYCTL_GET_KEYRING_ID, KEY_SPEC_THREAD_KEYRING, 0, 0, 0);
  ids[1] = key_call(KEYCTL_GET_KEYRING_ID, KEY_SPEC_PROCESS_KEYRING, 0, 0, 0);
  ids[2] = key_call(KEYCTL_GET_KEYRING_ID, KEY_SPEC_SESSION_KEYRING, 0, 0, 0);
  return NULL;
}

/** Keys and keyrings: types, permissions, searches, ends, and what a fork, a thread and an exec have of them. */
static int keyrings(const char *given) {
  const long session = KEY_SPEC_SESSION_KEYRING, process = KEY_SPEC_PROCESS_KEYRING, own = KEY_SPEC_THREAD_KEYRING;
  char text[64];
  if (given != NULL) {
    /* After an exec: the session goes on, the process is a new one. */
    long key = key_call(KEYCTL_SEARCH, session, (long)"user", (long)"kept", 0);
    printf("after exec, in the session: %d\n", key == atol(given));
    key_said("after exec, the process", key_call(KEYCTL_GET_KEYRING_ID, process, 0, 0, 0), 0);
    return 0;
  }
  setvbuf(stdout, NULL, _IONBF, 0);
  key_said("a session of its own", key_call(KEYCTL_JOIN_SESSION_KEYRING, 0, 0, 0, 0), 0);

  long ring = add_a_key("keyring", "ring", NULL, 0, session);
  long key = add_a_key("user", "one", "payload", 7, ring);
  long logon = add_a_key("logon", "svc:one", "secret", 6, ring);
  long big = add_a_key("big_key", "large", "0123456789", 10, ring);
  key_described("a ring", ring);
  key_described("a user key", key);
  key_described("a logon key", logon);
  key_described("a big key", big);
  key_line("listed ring", ring);
  key_line("listed user key", key);
  key_line("listed logon key", logon);
  key_line("listed big key", big);

  key_said("no such type", add_a_key("nonesuch", "a", "b", 1, session), 0);
  key_said("a type of the kernel", add_a_key(".user", "a", "b", 1, session), 0);
  key_said("a ring of the kernel", add_a_key("keyring", ".a", NULL, 0, session), 0);
  key_said("no name", add_a_key("user", "", "b", 1, session), 0);
  key_said("no payload", add_a_key("user", "a", NULL, 0, session), 0);
  key_said("a payload nowhere", add_a_key("user", "a", NULL, 4, session), 0);
  key_said("a ring with a payload", add_a_key("keyring", "a", "b", 1, session), 0);
  key_said("a logon key of no service", add_a_key("logon", "plain", "b", 1, session), 0);
  key_said("a key in a key", add_a_key("user", "a", "b", 1, key), 0);
  key_said("a key in no ring", add_a_key("user", "a", "b", 1, 0x7fffffff), 0);
  key_said("a key in ring 0", add_a_key("user", "a", "b", 1, 0), 0);

  memset(text, 0, sizeof text);
  long got = key_call(KEYCTL_READ, key, (long)text, sizeof text, 0);
  printf("read: %ld %s\n", got, text);
  memset(text, '.', sizeof text);
  got = key_call(KEYCTL_READ, key, (long)text, 3, 0);
  printf("read into 3: %ld %.4s\n", got, text);
  key_said("read a logon key", key_call(KEYCTL_READ, logon, (long)text, sizeof text, 0), 1);
  key_said("read a big key", key_call(KEYCTL_READ, big, (long)text, sizeof text, 0), 1);
  key_said("read a ring", key_call(KEYCTL_READ, ring, 0, 0, 0), 1);
  key_said("update", key_call(KEYCTL_UPDATE, key, (long)"new", 3, 0), 1);
  key_said("update a ring", key_call(KEYCTL_UPDATE, ring, (long)"new", 3, 0), 1);
  long again = add_a_key("user", "one", "renewed", 7, ring);
  printf("adding it again updates it: %d\n", again == key);
  long other = add_a_key("keyring", "ring", NULL, 0, session);
  printf("a ring is replaced: %d\n", other != ring);

  /* Another under the same name, and links. */
  ring = add_a_key("keyring", "a", NULL, 0, session);
  long second = add_a_key("keyring", "b", NULL, 0, session);
  key = add_a_key("user", "one", "payload", 7, ring);
  key_said("link", key_call(KEYCTL_LINK, key, second, 0, 0), 1);
  key_said("link into a key", key_call(KEYCTL_LINK, key, key, 0, 0), 1);
  key_said("a ring in itself", key_call(KEYCTL_LINK, ring, ring, 0, 0), 1);
  key_said("a ring in the other", key_call(KEYCTL_LINK, second, ring, 0, 0), 1);
  key_said("and the other in it", key_call(KEYCTL_LINK, ring, second, 0, 0), 1);
  key_said("unlink", key_call(KEYCTL_UNLINK, key, second, 0, 0), 1);
  key_said("unlink again", key_call(KEYCTL_UNLINK, key, second, 0, 0), 1);
  key_said("move", key_call(KEYCTL_MOVE, key, ring, second, 0), 1);
  key_said("move with a flag nobody knows", key_call(KEYCTL_MOVE, key, ring, second, 2), 1);
  printf("found below: %d\n", key_call(KEYCTL_SEARCH, ring, (long)"user", (long)"one", 0) == key);
  key_said("not found", key_call(KEYCTL_SEARCH, ring, (long)"user", (long)"two", 0), 0);
  key_said("search for no type", key_call(KEYCTL_SEARCH, ring, (long)"nonesuch", (long)"two", 0), 0);
  long asked = syscall(SYS_request_key, "user", "one", NULL, 0);
  printf("requested: %d\n", asked == key);
  key_said("requested in vain", syscall(SYS_request_key, "user", "two", NULL, 0), 0);
  key_said("requested of no type", syscall(SYS_request_key, "nonesuch", "two", NULL, 0), 0);
  long made = syscall(SYS_request_key, "user", "made up", "how", ring);
  printf("requested with nobody to make it: %d\n", made < 0 && (errno == ENOENT || errno == ENOKEY));
  key_said("and again", syscall(SYS_request_key, "user", "made up", "how", ring), 0);
  key_said("the ring has it", key_call(KEYCTL_READ, ring, 0, 0, 0), 1);

  /* Who may. */
  key_said("bits there are not", key_call(KEYCTL_SETPERM, key, 0x40, 0, 0), 1);
  key_said("no bits of reading", key_call(KEYCTL_SETPERM, key, 0x28000000, 0, 0), 1);
  key_said("read by who has it", key_call(KEYCTL_READ, key, (long)text, sizeof text, 0), 1);
  key_said("describe it", key_call(KEYCTL_DESCRIBE, key, 0, 0, 0), 1);
  key_said("its label", key_call(KEYCTL_GET_SECURITY, key, 0, 0, 0), 1);
  key_said("update it", key_call(KEYCTL_UPDATE, key, (long)"new", 3, 0), 1);
  key_said("link it", key_call(KEYCTL_LINK, key, session, 0, 0), 1);
  key_said("no bits of finding", key_call(KEYCTL_SETPERM, key, 0x200000, 0, 0), 1);
  key_said("read by its owner", key_call(KEYCTL_READ, key, (long)text, sizeof text, 0), 1);
  key_said("search for it", key_call(KEYCTL_SEARCH, second, (long)"user", (long)"one", 0), 0);
  key_said("request it", syscall(SYS_request_key, "user", "one", NULL, 0), 0);
  key_said("all bits", key_call(KEYCTL_SETPERM, key, 0x3f3f0000, 0, 0), 1);
  key_said("to another user", key_call(KEYCTL_CHOWN, key, getuid() + 1, -1, 0), 1);
  key_said("to itself", key_call(KEYCTL_CHOWN, key, getuid(), getgid(), 0), 1);

  /* How a key ends. */
  key_said("a time", key_call(KEYCTL_SET_TIMEOUT, key, 1000, 0, 0), 1);
  key_line("listed with a time", key);
  key_said("no time", key_call(KEYCTL_SET_TIMEOUT, key, 0, 0, 0), 1);
  key_said("a second", key_call(KEYCTL_SET_TIMEOUT, key, 1, 0, 0), 1);
  usleep(1100 * 1000);
  key_said("read what expired", key_call(KEYCTL_READ, key, 0, 0, 0), 1);
  key_said("search for it", key_call(KEYCTL_SEARCH, second, (long)"user", (long)"one", 0), 0);
  key_said("request it", syscall(SYS_request_key, "user", "one", NULL, 0), 0);
  key_line("listed after its time", key);
  again = add_a_key("user", "one", "renewed", 7, second);
  printf("added again it is the same: %d\n", again == key);
  key_said("and can be read", key_call(KEYCTL_READ, key, 0, 0, 0), 1);
  key_said("revoke", key_call(KEYCTL_REVOKE, key, 0, 0, 0), 1);
  key_said("revoke again", key_call(KEYCTL_REVOKE, key, 0, 0, 0), 1);
  key_said("read what was revoked", key_call(KEYCTL_READ, key, 0, 0, 0), 1);
  key_said("search for it", key_call(KEYCTL_SEARCH, second, (long)"user", (long)"one", 0), 0);
  again = add_a_key("user", "one", "renewed", 7, second);
  printf("added again it is another: %d\n", again > 0 && again != key);
  key_said("invalidate", key_call(KEYCTL_INVALIDATE, again, 0, 0, 0), 1);
  /* Linux takes it from the rings a little later. */
  printf("it is not found: %d\n", key_call(KEYCTL_SEARCH, second, (long)"user", (long)"one", 0) < 0);
  key_said("clear", key_call(KEYCTL_CLEAR, ring, 0, 0, 0), 1);
  key_said("clear a key", key_call(KEYCTL_CLEAR, add_a_key("user", "plain", "a", 1, second), 0, 0, 0), 1);
  key_said("the ring is empty", key_call(KEYCTL_READ, ring, 0, 0, 0), 1);

  /* What a ring may be kept from. */
  key_said("restrict by a rule alone", key_call(KEYCTL_RESTRICT_KEYRING, ring, 0, (long)"x", 0), 1);
  key_said("restrict by a type of no rules", key_call(KEYCTL_RESTRICT_KEYRING, ring, (long)"user", (long)"x", 0), 1);
  key_said("restrict", key_call(KEYCTL_RESTRICT_KEYRING, ring, 0, 0, 0), 1);
  key_said("restrict again", key_call(KEYCTL_RESTRICT_KEYRING, ring, 0, 0, 0), 1);
  key_said("add to it", add_a_key("user", "one", "payload", 7, ring), 0);

  /* What is charged. */
  long keys[2], bytes[2];
  key_charge(&keys[0], &bytes[0]);
  key = add_a_key("user", "charged", "0123456789", 10, second);
  key_charge(&keys[1], &bytes[1]);
  printf("charged: %ld key, %ld bytes\n", keys[1] - keys[0], bytes[1] - bytes[0]);

  /* The rings a process has. */
  key_said("no thread ring yet", key_call(KEYCTL_GET_KEYRING_ID, own, 0, 0, 0), 0);
  long mine[3] = {key_call(KEYCTL_GET_KEYRING_ID, own, 1, 0, 0), key_call(KEYCTL_GET_KEYRING_ID, process, 1, 0, 0),
                  key_call(KEYCTL_GET_KEYRING_ID, session, 0, 0, 0)};
  key_described("the thread's", mine[0]);
  key_described("the process's", mine[1]);
  key_described("the session's", mine[2]);
  key_said("the user's", key_call(KEYCTL_GET_KEYRING_ID, KEY_SPEC_USER_KEYRING, 0, 0, 0), 0);
  key_said("a group's", key_call(KEYCTL_GET_KEYRING_ID, KEY_SPEC_GROUP_KEYRING, 0, 0, 0), 0);
  key_said("where requests go", key_call(KEYCTL_SET_REQKEY_KEYRING, KEY_REQKEY_DEFL_PROCESS_KEYRING, 0, 0, 0), 1);
  key_said("where they went", key_call(KEYCTL_SET_REQKEY_KEYRING, KEY_REQKEY_DEFL_NO_CHANGE, 0, 0, 0), 1);
  key_said("nowhere", key_call(KEYCTL_SET_REQKEY_KEYRING, 77, 0, 0, 0), 1);
  long theirs[3];
  pthread_t thread;
  pthread_create(&thread, NULL, key_ring_of_a_thread, theirs);
  pthread_join(thread, NULL);
  printf("a thread has its own ring: %d, and shares: %d %d\n", theirs[0] > 0 && theirs[0] != mine[0],
         theirs[1] == mine[1], theirs[2] == mine[2]);
  long kept = add_a_key("user", "kept", "payload", 7, session);
  int status = 0;
  pid_t child = fork();
  if (child == 0) {
    key_said("a child, the thread's", key_call(KEYCTL_GET_KEYRING_ID, own, 0, 0, 0), 0);
    key_said("a child, the process's", key_call(KEYCTL_GET_KEYRING_ID, process, 0, 0, 0), 0);
    printf("a child, the session's: %d\n", key_call(KEYCTL_GET_KEYRING_ID, session, 0, 0, 0) == mine[2]);
    key_said("a child's own session", key_call(KEYCTL_JOIN_SESSION_KEYRING, 0, 0, 0, 0), 0);
    key_said("what it had is out of reach", key_call(KEYCTL_READ, kept, 0, 0, 0), 1);
    _exit(0);
  }
  waitpid(child, &status, 0);
  printf("the parent's is as it was: %d\n", key_call(KEYCTL_GET_KEYRING_ID, session, 0, 0, 0) == mine[2]);
  long named = key_call(KEYCTL_JOIN_SESSION_KEYRING, (long)"a name of this test", 0, 0, 0);
  key_described("a named session", named);
  key_said("a name of the kernel", key_call(KEYCTL_JOIN_SESSION_KEYRING, (long)".a", 0, 0, 0), 0);

  child = fork();
  if (child == 0) {
    long taken = key_call(KEYCTL_JOIN_SESSION_KEYRING, 0, 0, 0, 0);
    /* A thread the parent joined may be on its way out still, and then the parent has two. */
    long result = -1;
    for (int tries = 0; result < 0 && tries < 200; tries++) {
      if (tries > 0) usleep(10000);
      result = key_call(KEYCTL_SESSION_TO_PARENT, 0, 0, 0, 0);
    }
    printf("given to the parent: %ld\n", result);
    add_a_key("user", "a present", "payload", 7, taken);
    _exit(0);
  }
  waitpid(child, &status, 0);
  key_said("the parent has it", key_call(KEYCTL_SEARCH, session, (long)"user", (long)"a present", 0), 0);
  key_said("a ring that outlives sessions", key_call(KEYCTL_GET_PERSISTENT, -1, session, 0, 0), 0);
  key_said("another user's", key_call(KEYCTL_GET_PERSISTENT, 0, session, 0, 0), 0);
  unsigned char able[4] = {9, 9, 9, 9};
  long known = key_call(KEYCTL_CAPABILITIES, (long)able, sizeof able, 0, 0);
  /* Less the operations on public keys, and notifications. */
  printf("able to: %ld %02x %02x %02x\n", known, able[0] & 0xf7, able[1] & 3, able[2]);

  /* What is not a key's to do. */
  key_said("instantiate without authority", key_call(KEYCTL_INSTANTIATE, kept, (long)"a", 1, 0), 1);
  key_said("negate without authority", key_call(KEYCTL_NEGATE, kept, 1, 0, 0), 1);
  key_said("reject with no error", key_call(KEYCTL_REJECT, kept, 1, 0, 0), 1);
  key_said("assume authority", key_call(KEYCTL_ASSUME_AUTHORITY, kept, 0, 0, 0), 1);
  key_said("give up authority", key_call(KEYCTL_ASSUME_AUTHORITY, 0, 0, 0, 0), 1);
  key_said("no such operation", key_call(9999, 0, 0, 0, 0), 1);
  struct iovec parts[2] = {{.iov_base = "a", .iov_len = 1}, {.iov_base = "b", .iov_len = 1}};
  key_said("nor in parts", key_call(KEYCTL_INSTANTIATE_IOV, kept, (long)parts, 2, 0), 1);
  shared_secrets(session);

  key_said("a session again", key_call(KEYCTL_JOIN_SESSION_KEYRING, 0, 0, 0, 0), 0);
  kept = add_a_key("user", "kept", "payload", 7, session);
  snprintf(text, sizeof text, "%ld", kept);
  execl("/proc/self/exe", "threads", "keys", text, (char *)NULL);
  return 1;
}

static int use_limits(void) {
  struct sigaction action = {.sa_handler = on_limit};
  sigaction(SIGXFSZ, &action, NULL);
  sigaction(SIGXCPU, &action, NULL);
  const char *path = "/tmp/threads-limited";
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  if (fd < 0) return 1;
  struct rlimit size = {.rlim_cur = 4096, .rlim_max = RLIM_INFINITY};
  printf("a limit of 4096 bytes on files: %s\n", outcome(setrlimit(RLIMIT_FSIZE, &size)));
  char block[3000] = {0};
  printf("3000 bytes: %zd\n", write(fd, block, sizeof block));
  printf("3000 more: %zd, signals %d\n", write(fd, block, sizeof block), (int)over_size);
  ssize_t more = write(fd, block, sizeof block);
  printf("at the limit: %zd %s, signals %d\n", more, strerror(errno), (int)over_size);
  /* The call is made before its signal is counted: C does not order a call's arguments. */
  const char *past = outcome(ftruncate(fd, 8192));
  printf("ftruncate past it: %s, signals %d\n", past, (int)over_size);
  printf("ftruncate inside it: %s\n", outcome(ftruncate(fd, 100)));
  close(fd);
  unlink(path);
  fflush(stdout);

  /* A child that ignores the signal of the soft limit is killed at the hard one. */
  pid_t child = fork();
  if (child == 0) {
    struct rlimit time = {.rlim_cur = 1, .rlim_max = 2};
    signal(SIGXCPU, SIG_IGN);
    if (setrlimit(RLIMIT_CPU, &time) != 0) _exit(1);
    for (volatile unsigned long spin = 0;; spin++) {
    }
  }
  int status = 0;
  waitpid(child, &status, 0);
  printf("past the hard limit: %s\n",
         WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL ? "killed" : "not killed");

  struct rlimit time = {.rlim_cur = 1, .rlim_max = RLIM_INFINITY};
  printf("a limit of a second of CPU: %s\n", outcome(setrlimit(RLIMIT_CPU, &time)));
  while (!over_time && cpu_seconds() < 5) {
    for (volatile int spin = 0; spin < 100000; spin++) {
    }
  }
  double used = cpu_seconds();
  printf("told once, after a second and before three: %s\n",
         over_time == 1 && used >= 0.9 && used < 3 ? "yes" : "no");
  getrlimit(RLIMIT_CPU, &time);
  printf("the limit is now at %ld seconds\n", (long)time.rlim_cur);
  return 0;
}

/* Calls of administration, as a user who is no administrator. */
static int administration(void) {
  struct utsname names;
  uname(&names);
  printf("a host name: %s\n", names.nodename[0] != 0 ? "yes" : "no");
  printf("sethostname: %s\n", outcome(sethostname("mine", 4)));
  printf("sethostname, too long: %s\n", outcome(sethostname("mine", 65)));
  printf("setdomainname: %s\n", outcome(setdomainname("mine", 4)));
  uname(&names);
  printf("the name stays: %s\n", strcmp(names.nodename, "mine") != 0 ? "yes" : "no");

  printf("the execution domain: %d\n", personality(0xffffffff));
  printf("set: %d\n", personality(ADDR_NO_RANDOMIZE));
  printf("kept: %s\n", personality(0xffffffff) == ADDR_NO_RANDOMIZE ? "yes" : "no");
  personality(0);

  int user = (int)geteuid();
  printf("the filesystem user is the effective one: %s\n", setfsuid(-1) == user ? "yes" : "no");
  setfsuid(0);
  printf("a user does not become root for files: %s\n", setfsuid(-1) == user ? "yes" : "no");
  printf("nor its group: %s\n", (setfsgid(0), setfsgid(-1)) == (int)getegid() ? "yes" : "no");

  printf("clearing the kernel log: %s\n", outcome(klogctl(5, NULL, 0)));
  struct rusage usage;
  printf("getrusage: %s\n", outcome(getrusage(RUSAGE_SELF, &usage)));
  printf("getrusage of the children: %s\n", outcome(getrusage(RUSAGE_CHILDREN, &usage)));
  printf("getrusage of no one: %s\n", outcome(getrusage(42, &usage)));
  printf("swapon: %s\n", outcome(swapon("/tmp/no-swap", 0)));
  printf("swapoff: %s\n", outcome(swapoff("/tmp/no-swap")));
  return 0;
}

/** An io_uring as its three system calls leave it: the rings in memory, and their entries. */
struct ring {
  int fd;
  unsigned *sq_tail, *sq_mask, *sq_array, *cq_head, *cq_tail, *cq_mask;
  struct io_uring_sqe *sqes;
  struct io_uring_cqe *cqes;
};

static int ring_enter(struct ring *ring, unsigned submit, unsigned wait) {
  return (int)syscall(SYS_io_uring_enter, ring->fd, submit, wait, wait > 0 ? IORING_ENTER_GETEVENTS : 0, NULL, 0);
}

/** The next free entry, zeroed and queued: its fields are set before the next `ring_enter`. */
static struct io_uring_sqe *ring_sqe(struct ring *ring, int opcode, int fd, uint64_t user_data) {
  unsigned tail = *ring->sq_tail;
  unsigned index = tail & *ring->sq_mask;
  struct io_uring_sqe *sqe = &ring->sqes[index];
  memset(sqe, 0, sizeof *sqe);
  sqe->opcode = (uint8_t)opcode;
  sqe->fd = fd;
  sqe->user_data = user_data;
  ring->sq_array[index] = index;
  __atomic_store_n(ring->sq_tail, tail + 1, __ATOMIC_RELEASE);
  return sqe;
}

/** Takes the completions there are and prints them in the order of their `user_data`. */
static int ring_results(struct ring *ring) {
  struct io_uring_cqe found[16];
  int count = 0;
  unsigned head = *ring->cq_head;
  while (head != __atomic_load_n(ring->cq_tail, __ATOMIC_ACQUIRE) && count < 16) {
    found[count++] = ring->cqes[head++ & *ring->cq_mask];
  }
  __atomic_store_n(ring->cq_head, head, __ATOMIC_RELEASE);
  for (int at = 1; at < count; at += 1) {
    for (int back = at; back > 0 && found[back - 1].user_data > found[back].user_data; back -= 1) {
      struct io_uring_cqe held = found[back];
      found[back] = found[back - 1];
      found[back - 1] = held;
    }
  }
  for (int at = 0; at < count; at += 1) printf("  %llu: %d\n", (unsigned long long)found[at].user_data, found[at].res);
  return count;
}

/** Makes a ring of `count` entries and maps it; -1 when there is none to have. */
static int ring_make(struct ring *made, unsigned count, struct io_uring_params *given) {
  struct io_uring_params params;
  memset(&params, 0, sizeof params);
  struct ring ring;
  ring.fd = (int)syscall(SYS_io_uring_setup, count, &params);
  if (ring.fd < 0) return -1;
  size_t sq_size = params.sq_off.array + params.sq_entries * sizeof(unsigned);
  size_t cq_size = params.cq_off.cqes + params.cq_entries * sizeof(struct io_uring_cqe);
  size_t size = sq_size > cq_size ? sq_size : cq_size;
  char *rings = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_POPULATE, ring.fd, IORING_OFF_SQ_RING);
  size_t entries = params.sq_entries * sizeof(struct io_uring_sqe);
  ring.sqes = mmap(NULL, entries, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_POPULATE, ring.fd, IORING_OFF_SQES);
  if (rings == MAP_FAILED || (void *)ring.sqes == MAP_FAILED) return perror("mmap of a ring"), -1;
  ring.sq_tail = (unsigned *)(rings + params.sq_off.tail);
  ring.sq_mask = (unsigned *)(rings + params.sq_off.ring_mask);
  ring.sq_array = (unsigned *)(rings + params.sq_off.array);
  ring.cq_head = (unsigned *)(rings + params.cq_off.head);
  ring.cq_tail = (unsigned *)(rings + params.cq_off.tail);
  ring.cq_mask = (unsigned *)(rings + params.cq_off.ring_mask);
  ring.cqes = (struct io_uring_cqe *)(rings + params.cq_off.cqes);
  *made = ring;
  *given = params;
  return 0;
}

/** `threads uring`: io_uring by its system calls, with the rings read and written here. */
static int uring(void) {
  struct io_uring_params params;
  struct ring ring;
  if (ring_make(&ring, 4, &params) != 0) {
    // A machine that keeps io_uring from its programs has nothing to compare with.
    printf("io_uring: none here\n");
    return 0;
  }
  int single = (params.features & IORING_FEAT_SINGLE_MMAP) != 0;
  printf("setup: %u and %u entries, one mapping: %s\n", params.sq_entries, params.cq_entries, single ? "yes" : "no");

  // What does not wait is complete when the call returns.
  int ends[2];
  if (pipe(ends) != 0) return perror("pipe"), 1;
  char data[16] = {0};
  struct io_uring_sqe *sqe = ring_sqe(&ring, IORING_OP_NOP, -1, 1);
  sqe = ring_sqe(&ring, IORING_OP_WRITE, ends[1], 2);
  sqe->addr = (uint64_t)(uintptr_t) "ring";
  sqe->len = 4;
  sqe->off = (uint64_t)-1;
  sqe = ring_sqe(&ring, IORING_OP_READ, ends[0], 3);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  sqe->off = (uint64_t)-1;
  int submitted = ring_enter(&ring, 3, 3);
  printf("a nop, a write and a read submitted: %d\n", submitted);
  ring_results(&ring);
  printf("read: \"%s\"\n", data);

  // A timeout completes as ETIME, when its time is up.
  struct __kernel_timespec span = {.tv_sec = 0, .tv_nsec = 20 * 1000 * 1000};
  struct timespec before, after;
  clock_gettime(CLOCK_MONOTONIC, &before);
  sqe = ring_sqe(&ring, IORING_OP_TIMEOUT, -1, 4);
  sqe->addr = (uint64_t)(uintptr_t)&span;
  sqe->len = 1;
  submitted = ring_enter(&ring, 1, 1);
  clock_gettime(CLOCK_MONOTONIC, &after);
  long long waited = (after.tv_sec - before.tv_sec) * 1000000000LL + (after.tv_nsec - before.tv_nsec);
  printf("a timeout of 20 ms submitted: %d, back after them: %s\n", submitted, waited >= 19 * 1000 * 1000 ? "yes" : "no");
  ring_results(&ring);

  // A read of an empty pipe waits; it is cancelled by the number it was submitted with.
  sqe = ring_sqe(&ring, IORING_OP_READ, ends[0], 5);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  submitted = ring_enter(&ring, 1, 0);
  int complete = ring_results(&ring);
  printf("a read of an empty pipe submitted: %d, complete: %d\n", submitted, complete);
  sqe = ring_sqe(&ring, IORING_OP_ASYNC_CANCEL, -1, 6);
  sqe->addr = 5;
  submitted = ring_enter(&ring, 1, 2);
  printf("cancelled: %d\n", submitted);
  ring_results(&ring);
  sqe = ring_sqe(&ring, IORING_OP_ASYNC_CANCEL, -1, 7);
  sqe->addr = 5;
  submitted = ring_enter(&ring, 1, 1);
  printf("cancelled again: %d\n", submitted);
  ring_results(&ring);

  // And one that is left is done when the bytes come.
  memset(data, 0, sizeof data);
  sqe = ring_sqe(&ring, IORING_OP_READ, ends[0], 8);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  submitted = ring_enter(&ring, 1, 0);
  ssize_t wrote = write(ends[1], "late", 4);
  int waited_for = ring_enter(&ring, 0, 1);
  printf("a read submitted: %d, then %zd written, waited: %d\n", submitted, wrote, waited_for);
  ring_results(&ring);
  printf("read: \"%s\"\n", data);

  // A poll is done with the events it found.
  sqe = ring_sqe(&ring, IORING_OP_POLL_ADD, ends[0], 9);
  sqe->poll32_events = POLLIN;
  submitted = ring_enter(&ring, 1, 0);
  wrote = write(ends[1], "x", 1);
  waited_for = ring_enter(&ring, 0, 1);
  unsigned head = *ring.cq_head;
  int events = ring.cqes[head & *ring.cq_mask].res;
  __atomic_store_n(ring.cq_head, head + 1, __ATOMIC_RELEASE);
  ssize_t drained = read(ends[0], data, sizeof data);
  printf("a poll submitted: %d, readable: %s, %zd byte there\n", submitted, (events & POLLIN) ? "yes" : "no", drained);

  // Sockets: a receive that waits for the send submitted after it, and an accept.
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) return perror("socketpair"), 1;
  memset(data, 0, sizeof data);
  sqe = ring_sqe(&ring, IORING_OP_RECV, pair[0], 10);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  sqe = ring_sqe(&ring, IORING_OP_SEND, pair[1], 11);
  sqe->addr = (uint64_t)(uintptr_t) "ping";
  sqe->len = 4;
  submitted = ring_enter(&ring, 2, 2);
  printf("a receive and a send submitted: %d\n", submitted);
  ring_results(&ring);
  printf("received: \"%s\"\n", data);
  struct sockaddr_un name = {.sun_family = AF_UNIX};
  snprintf(name.sun_path, sizeof name.sun_path, "/tmp/uring-%d.sock", (int)getpid());
  unlink(name.sun_path);
  int listener = socket(AF_UNIX, SOCK_STREAM, 0);
  int client = socket(AF_UNIX, SOCK_STREAM, 0);
  if (bind(listener, (struct sockaddr *)&name, sizeof name) != 0 || listen(listener, 4) != 0) return perror("listen"), 1;
  sqe = ring_sqe(&ring, IORING_OP_ACCEPT, listener, 12);
  submitted = ring_enter(&ring, 1, 0);
  int connected = connect(client, (struct sockaddr *)&name, sizeof name);
  waited_for = ring_enter(&ring, 0, 1);
  head = *ring.cq_head;
  int accepted = ring.cqes[head & *ring.cq_mask].res;
  __atomic_store_n(ring.cq_head, head + 1, __ATOMIC_RELEASE);
  wrote = write(client, "hi", 2);
  memset(data, 0, sizeof data);
  sqe = ring_sqe(&ring, IORING_OP_READ, accepted, 13);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  int read_in = ring_enter(&ring, 1, 1);
  printf("an accept submitted: %d, connect: %d, accepted a descriptor: %s\n", submitted, connected, accepted > 2 ? "yes" : "no");
  printf("read from it: %d\n", read_in);
  ring_results(&ring);
  printf("read: \"%s\"\n", data);
  unlink(name.sun_path);

  // A linked entry starts when the one before it is done, and is cancelled when that failed.
  memset(data, 0, sizeof data);
  sqe = ring_sqe(&ring, IORING_OP_WRITE, ends[1], 14);
  sqe->addr = (uint64_t)(uintptr_t) "go";
  sqe->len = 2;
  sqe->flags = IOSQE_IO_LINK;
  sqe = ring_sqe(&ring, IORING_OP_READ, ends[0], 15);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  submitted = ring_enter(&ring, 2, 2);
  printf("a write and the read linked to it: %d\n", submitted);
  ring_results(&ring);
  sqe = ring_sqe(&ring, IORING_OP_READ, 999, 16);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  sqe->flags = IOSQE_IO_LINK;
  sqe = ring_sqe(&ring, IORING_OP_NOP, -1, 17);
  sqe = ring_sqe(&ring, IORING_OP_NOP, -1, 18);
  submitted = ring_enter(&ring, 3, 3);
  printf("a read that fails, a nop linked to it and one that is not: %d\n", submitted);
  ring_results(&ring);

  // An operation there is not, a descriptor closed by the ring, and the count on an eventfd.
  int counter = eventfd(0, 0);
  int registered = (int)syscall(SYS_io_uring_register, ring.fd, IORING_REGISTER_EVENTFD, &counter, 1);
  // The one there is not comes last: Linux submits nothing after an entry it cannot start.
  sqe = ring_sqe(&ring, IORING_OP_CLOSE, ends[0], 20);
  sqe = ring_sqe(&ring, 200, -1, 19);
  submitted = ring_enter(&ring, 2, 2);
  uint64_t counted = 0;
  ssize_t got = read(counter, &counted, sizeof counted);
  printf("an eventfd registered: %d; no such operation and a close: %d\n", registered, submitted);
  ring_results(&ring);
  drained = read(ends[0], data, sizeof data);
  // How many completions one count stands for is Linux's to choose: it counts once for those it posts together.
  printf("the eventfd counted: %zd, %s; the descriptor is closed: %s\n", got, counted > 0 ? "yes" : "no", drained < 0 && errno == EBADF ? "yes" : "no");

  // A wait with a time of its own, and nothing to wait for.
  struct __kernel_timespec brief = {.tv_sec = 0, .tv_nsec = 10 * 1000 * 1000};
  struct io_uring_getevents_arg arg = {.ts = (uint64_t)(uintptr_t)&brief};
  long timed = syscall(SYS_io_uring_enter, ring.fd, 0, 1, IORING_ENTER_GETEVENTS | IORING_ENTER_EXT_ARG, &arg, sizeof arg);
  int timed_errno = errno;
  printf("a wait of 10 ms for nothing: %ld, ETIME: %s\n", timed, timed_errno == ETIME ? "yes" : "no");
  long bad = syscall(SYS_io_uring_enter, ends[1], 0, 0, 0, NULL, 0);
  int bad_errno = errno;
  printf("a pipe entered as a ring: %ld, EOPNOTSUPP: %s\n", bad, bad_errno == EOPNOTSUPP ? "yes" : "no");
  int closed = close(ring.fd);
  printf("closed: %d\n", closed);
  return 0;
}

static int ring_register(struct ring *ring, unsigned what, const void *given, unsigned count) {
  return (int)syscall(SYS_io_uring_register, ring->fd, what, given, count);
}

/** Waits for `count` completions and prints each with what its flags say, as they come. */
static void ring_flagged(struct ring *ring, unsigned count) {
  for (unsigned at = 0; at < count; at += 1) {
    unsigned head = *ring->cq_head;
    while (head == __atomic_load_n(ring->cq_tail, __ATOMIC_ACQUIRE)) {
      if (ring_enter(ring, 0, 1) < 0) return perror("io_uring_enter");
    }
    struct io_uring_cqe cqe = ring->cqes[head & *ring->cq_mask];
    __atomic_store_n(ring->cq_head, head + 1, __ATOMIC_RELEASE);
    printf("  %llu: %d", (unsigned long long)cqe.user_data, cqe.res);
    if (cqe.flags & IORING_CQE_F_BUFFER) printf(", buffer %u", cqe.flags >> IORING_CQE_BUFFER_SHIFT);
    if (cqe.flags & IORING_CQE_F_MORE) printf(", more");
    if (cqe.flags & IORING_CQE_F_NOTIF) printf(", the buffer is free");
    printf("\n");
  }
}

/** `threads ringfull`: entries that wait for one that does not complete, until no more are taken. */
static int ring_full(void) {
  enum { SIZE = 512 << 10, MOST = 1000 };
  struct io_uring_params params;
  struct ring ring;
  if (ring_make(&ring, 8, &params) < 0) return perror("io_uring_setup"), 1;
  int ends[2];
  char byte;
  char *bytes = calloc(1, SIZE);
  int sink = open("/dev/null", O_WRONLY);
  if (pipe(ends) != 0 || sink < 0 || bytes == NULL) return perror("pipe"), 1;
  struct io_uring_sqe *sqe = ring_sqe(&ring, IORING_OP_READ, ends[0], 1);
  sqe->addr = (uint64_t)(uintptr_t)&byte;
  sqe->len = 1;
  printf("a read submitted: %d\n", ring_enter(&ring, 1, 0));
  int taken = 0;
  int ret = 1;
  for (; taken < MOST && ret == 1; taken += ret == 1) {
    sqe = ring_sqe(&ring, IORING_OP_WRITE, sink, 2);
    sqe->addr = (uint64_t)(uintptr_t)bytes;
    sqe->len = SIZE;
    sqe->off = (uint64_t)-1;
    sqe->flags = IOSQE_IO_DRAIN;
    ret = ring_enter(&ring, 1, 0);
  }
  printf("writes that wait for it: more than 50, %s; then %s\n", taken > 50 ? "yes" : "no",
         ret >= 0 ? "no end" : errno == EAGAIN ? "EAGAIN" : strerror(errno));
  if (write(ends[1], "x", 1) != 1) return perror("write"), 1;
  // The one that was refused is still in the ring, and is taken now that there is room.
  int done = 0;
  int wrong = 0;
  for (int submitted = 0; done < taken + 2;) {
    int entered = ring_enter(&ring, submitted ? 0 : 1, 1);
    if (entered < 0) return perror("io_uring_enter"), 1;
    submitted += entered;
    unsigned head = *ring.cq_head;
    for (; head != __atomic_load_n(ring.cq_tail, __ATOMIC_ACQUIRE); head += 1, done += 1) {
      struct io_uring_cqe *cqe = &ring.cqes[head & *ring.cq_mask];
      wrong += cqe->res != (cqe->user_data == 1 ? 1 : SIZE);
    }
    __atomic_store_n(ring.cq_head, head, __ATOMIC_RELEASE);
  }
  printf("all are done once it is: yes, %d wrong\n", wrong);
  return 0;
}

/** `threads rings`: what io_uring has beyond single calls: what is registered, and what goes on. */
static int rings_more(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  struct io_uring_params params;
  struct ring ring, other;
  if (ring_make(&ring, 8, &params) != 0) {
    printf("io_uring: none here\n");
    return 0;
  }
  int ends[2], pair[2];
  char data[64] = {0};
  if (pipe(ends) != 0 || socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) return perror("pipe"), 1;

  printf("a receive of 20 ms at most:\n");
  struct __kernel_timespec span = {.tv_sec = 0, .tv_nsec = 20 * 1000 * 1000};
  struct io_uring_sqe *sqe = ring_sqe(&ring, IORING_OP_RECV, pair[0], 1);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  sqe->flags = IOSQE_IO_LINK;
  sqe = ring_sqe(&ring, IORING_OP_LINK_TIMEOUT, -1, 2);
  sqe->addr = (uint64_t)(uintptr_t)&span;
  sqe->len = 1;
  ring_enter(&ring, 2, 2);
  ring_results(&ring);
  printf("and of one that is in time:\n");
  ssize_t wrote = write(pair[1], "in time", 7);
  sqe = ring_sqe(&ring, IORING_OP_RECV, pair[0], 1);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  sqe->flags = IOSQE_IO_LINK;
  sqe = ring_sqe(&ring, IORING_OP_LINK_TIMEOUT, -1, 2);
  sqe->addr = (uint64_t)(uintptr_t)&span;
  sqe->len = 1;
  ring_enter(&ring, 2, 2);
  ring_results(&ring);
  printf("written %zd, read \"%s\"\n", wrote, data);

  // A message with a descriptor goes one way and comes out the other.
  memset(data, 0, sizeof data);
  struct iovec out = {.iov_base = "a message", .iov_len = 9}, in = {.iov_base = data, .iov_len = sizeof data};
  union {
    struct cmsghdr head;
    char room[CMSG_SPACE(sizeof(int))];
  } sent, got;
  memset(&sent, 0, sizeof sent);
  memset(&got, 0, sizeof got);
  struct msghdr sends = {.msg_iov = &out, .msg_iovlen = 1, .msg_control = &sent, .msg_controllen = sizeof sent};
  struct msghdr receives = {.msg_iov = &in, .msg_iovlen = 1, .msg_control = &got, .msg_controllen = sizeof got};
  sent.head.cmsg_level = SOL_SOCKET;
  sent.head.cmsg_type = SCM_RIGHTS;
  sent.head.cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(&sent.head), &ends[1], sizeof(int));
  sqe = ring_sqe(&ring, IORING_OP_RECVMSG, pair[0], 3);
  sqe->addr = (uint64_t)(uintptr_t)&receives;
  sqe->len = 1;
  sqe = ring_sqe(&ring, IORING_OP_SENDMSG, pair[1], 4);
  sqe->addr = (uint64_t)(uintptr_t)&sends;
  sqe->len = 1;
  ring_enter(&ring, 2, 2);
  printf("a message:\n");
  ring_results(&ring);
  int passed = -1;
  memcpy(&passed, CMSG_DATA(&got.head), sizeof passed);
  printf("\"%s\", a descriptor with it: %s, which works: %zd\n", data, got.head.cmsg_type == SCM_RIGHTS ? "yes" : "no",
         write(passed, "x", 1));
  close(passed);
  (void)!read(ends[0], data, 1);

  // Registered files stand for descriptors, and outlive them.
  int spare = dup(ends[1]);
  int files[3] = {ends[0], spare, -1};
  printf("files registered: %d", ring_register(&ring, IORING_REGISTER_FILES, files, 3));
  printf(", again: %s\n", ring_register(&ring, IORING_REGISTER_FILES, files, 3) < 0 && errno == EBUSY ? "EBUSY" : "?");
  close(spare);
  char *fixed = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  struct iovec buffer = {.iov_base = fixed, .iov_len = 4096};
  printf("a buffer registered: %d\n", ring_register(&ring, IORING_REGISTER_BUFFERS, &buffer, 1));
  memcpy(fixed, "registered", 10);
  sqe = ring_sqe(&ring, IORING_OP_WRITE_FIXED, 1, 5);
  sqe->addr = (uint64_t)(uintptr_t)fixed;
  sqe->len = 10;
  sqe->flags = IOSQE_FIXED_FILE | IOSQE_IO_LINK;
  sqe = ring_sqe(&ring, IORING_OP_READ_FIXED, 0, 6);
  sqe->addr = (uint64_t)(uintptr_t)fixed + 100;
  sqe->len = 100;
  sqe->flags = IOSQE_FIXED_FILE;
  sqe = ring_sqe(&ring, IORING_OP_READ_FIXED, 0, 7);
  sqe->addr = (uint64_t)(uintptr_t)fixed + 4000;
  sqe->len = 100;
  sqe->flags = IOSQE_FIXED_FILE;
  ring_enter(&ring, 3, 3);
  printf("by their places, and past the buffer:\n");
  ring_results(&ring);
  printf("read: \"%s\"\n", fixed + 100);

  // Of a file the program has mapped as well, the ring reads what was stored there.
  const char *mapped_path = "/tmp/threads-ring-mapped";
  int mapped_fd = open(mapped_path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  (void)!ftruncate(mapped_fd, 4096);
  char *mapped = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, mapped_fd, 0);
  int replaced[1] = {mapped_fd};
  struct io_uring_files_update update = {.offset = 2, .fds = (uint64_t)(uintptr_t)replaced};
  printf("the last of the files replaced: %d\n", ring_register(&ring, IORING_REGISTER_FILES_UPDATE, &update, 1));
  memcpy(mapped + 50, "stored", 6);
  sqe = ring_sqe(&ring, IORING_OP_READ, 2, 8);
  sqe->addr = (uint64_t)(uintptr_t)fixed + 300;
  sqe->len = 6;
  sqe->off = 50;
  sqe->flags = IOSQE_FIXED_FILE;
  ring_enter(&ring, 1, 1);
  ring_results(&ring);
  printf("read: \"%s\"\n", fixed + 300);
  replaced[0] = -1;
  ring_register(&ring, IORING_REGISTER_FILES_UPDATE, &update, 1);
  munmap(mapped, 4096);
  close(mapped_fd);
  unlink(mapped_path);

  // A file opened into a place has no descriptor; it is read there, and closed there.
  sqe = ring_sqe(&ring, IORING_OP_OPENAT, AT_FDCWD, 9);
  sqe->addr = (uint64_t)(uintptr_t) "/proc/sys/kernel/ostype";
  sqe->open_flags = O_RDONLY;
  sqe->file_index = 3;
  sqe->flags = IOSQE_IO_LINK;
  memset(data, 0, sizeof data);
  sqe = ring_sqe(&ring, IORING_OP_READ, 2, 10);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  // A short read breaks a link, but not this kind.
  sqe->flags = IOSQE_FIXED_FILE | IOSQE_IO_HARDLINK;
  sqe = ring_sqe(&ring, IORING_OP_CLOSE, 0, 11);
  sqe->file_index = 3;
  ring_enter(&ring, 3, 3);
  printf("opened into a place, read and closed:\n");
  ring_results(&ring);
  printf("read: %s", data);

  // One receive goes on, each time into the next buffer of a ring of them.
  const unsigned count = 4;
  struct io_uring_buf_ring *buffers = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  struct io_uring_buf_reg group = {.ring_addr = (uint64_t)(uintptr_t)buffers, .ring_entries = count, .bgid = 7};
  printf("a ring of buffers: %d\n", ring_register(&ring, IORING_REGISTER_PBUF_RING, &group, 1));
  static char rooms[4][8];
  struct io_uring_buf *slots = (struct io_uring_buf *)buffers;
  for (unsigned at = 0; at < 2; at += 1) {
    slots[at].addr = (uint64_t)(uintptr_t)rooms[at];
    slots[at].len = sizeof rooms[at];
    slots[at].bid = (uint16_t)(at + 40);
  }
  uint16_t *tail = (uint16_t *)((char *)buffers + 14);
  __atomic_store_n(tail, 2, __ATOMIC_RELEASE);
  sqe = ring_sqe(&ring, IORING_OP_RECV, pair[0], 12);
  sqe->ioprio = IORING_RECV_MULTISHOT;
  sqe->flags = IOSQE_BUFFER_SELECT;
  sqe->buf_group = 7;
  ring_enter(&ring, 1, 0);
  wrote = write(pair[1], "one", 3);
  ring_flagged(&ring, 1);
  wrote = write(pair[1], "two", 3);
  ring_flagged(&ring, 1);
  printf("received \"%.3s\" and \"%.3s\"; and with no buffer left:\n", rooms[0], rooms[1]);
  wrote = write(pair[1], "three", 5);
  ring_flagged(&ring, 1);
  slots[2].addr = (uint64_t)(uintptr_t)rooms[2];
  slots[2].len = 2;
  slots[2].bid = 42;
  __atomic_store_n(tail, 3, __ATOMIC_RELEASE);
  sqe = ring_sqe(&ring, IORING_OP_RECV, pair[0], 13);
  sqe->flags = IOSQE_BUFFER_SELECT;
  sqe->buf_group = 7;
  ring_enter(&ring, 1, 1);
  ring_flagged(&ring, 1);
  printf("the start of it: \"%.2s\"\n", rooms[2]);
  (void)!read(pair[0], data, 3);

  // A poll that goes on tells of every time there is more.
  sqe = ring_sqe(&ring, IORING_OP_POLL_ADD, ends[0], 14);
  sqe->poll32_events = POLLIN;
  sqe->len = IORING_POLL_ADD_MULTI;
  ring_enter(&ring, 1, 0);
  printf("a poll that goes on, until it is cancelled:\n");
  for (int round = 0; round < 2; round += 1) {
    wrote = write(ends[1], "x", 1);
    ring_flagged(&ring, 1);
    (void)!read(ends[0], data, 1);
  }
  sqe = ring_sqe(&ring, IORING_OP_ASYNC_CANCEL, ends[0], 15);
  sqe->cancel_flags = IORING_ASYNC_CANCEL_FD | IORING_ASYNC_CANCEL_ALL;
  ring_enter(&ring, 1, 2);
  ring_results(&ring);

  // An accept that goes on.
  struct sockaddr_un name = {.sun_family = AF_UNIX};
  snprintf(name.sun_path, sizeof name.sun_path, "/tmp/rings-%d.sock", (int)getpid());
  unlink(name.sun_path);
  int listener = socket(AF_UNIX, SOCK_STREAM, 0);
  if (bind(listener, (struct sockaddr *)&name, sizeof name) != 0 || listen(listener, 4) != 0) return perror("listen"), 1;
  sqe = ring_sqe(&ring, IORING_OP_ACCEPT, listener, 16);
  sqe->ioprio = IORING_ACCEPT_MULTISHOT;
  ring_enter(&ring, 1, 0);
  int accepted[2] = {-1, -1};
  for (int round = 0; round < 2; round += 1) {
    int client = socket(AF_UNIX, SOCK_STREAM, 0);
    if (connect(client, (struct sockaddr *)&name, sizeof name) != 0) return perror("connect"), 1;
    ring_enter(&ring, 0, 1);
    unsigned head = *ring.cq_head;
    struct io_uring_cqe cqe = ring.cqes[head & *ring.cq_mask];
    __atomic_store_n(ring.cq_head, head + 1, __ATOMIC_RELEASE);
    accepted[round] = cqe.res;
    printf("accepted: %s, more: %s\n", cqe.res >= 0 ? "yes" : "no", (cqe.flags & IORING_CQE_F_MORE) ? "yes" : "no");
    close(client);
  }
  printf("two descriptors: %s\n", accepted[0] != accepted[1] ? "yes" : "no");
  unlink(name.sun_path);
  sqe = ring_sqe(&ring, IORING_OP_ASYNC_CANCEL, -1, 22);
  sqe->addr = 16;
  ring_enter(&ring, 1, 2);
  printf("and no more:\n");
  ring_results(&ring);

  // A message to another ring is a completion there.
  if (ring_make(&other, 2, &params) != 0) return 1;
  sqe = ring_sqe(&ring, IORING_OP_MSG_RING, other.fd, 17);
  sqe->len = 1234;
  sqe->off = 99;
  ring_enter(&ring, 1, 1);
  printf("a message to another ring, and there:\n");
  ring_results(&ring);
  ring_enter(&other, 0, 1);
  ring_results(&other);

  // Entries that hold back those after them, and that are heard of only when they fail.
  memset(data, 0, sizeof data);
  sqe = ring_sqe(&ring, IORING_OP_READ, ends[0], 18);
  sqe->addr = (uint64_t)(uintptr_t)data;
  sqe->len = sizeof data;
  sqe = ring_sqe(&ring, IORING_OP_NOP, -1, 19);
  sqe->flags = IOSQE_IO_DRAIN;
  int submitted = ring_enter(&ring, 2, 0);
  int early = ring_results(&ring);
  wrote = write(ends[1], "now", 3);
  ring_enter(&ring, 0, 2);
  printf("held back: %d submitted, %d complete; after %zd bytes:\n", submitted, early, wrote);
  ring_results(&ring);
  sqe = ring_sqe(&ring, IORING_OP_NOP, -1, 20);
  sqe->flags = IOSQE_CQE_SKIP_SUCCESS;
  sqe = ring_sqe(&ring, IORING_OP_READ, -1, 21);
  sqe->flags = IOSQE_CQE_SKIP_SUCCESS;
  ring_enter(&ring, 2, 1);
  printf("heard of only when it fails:\n");
  ring_results(&ring);

  int files_gone = ring_register(&ring, IORING_UNREGISTER_FILES, NULL, 0);
  int buffers_gone = ring_register(&ring, IORING_UNREGISTER_BUFFERS, NULL, 0);
  int buffers_again = ring_register(&ring, IORING_UNREGISTER_BUFFERS, NULL, 0);
  int why_not = errno;
  printf("let go: files %d, buffers %d, again %s\n", files_gone, buffers_gone,
         buffers_again < 0 && why_not == ENXIO ? "ENXIO" : "?");
  return 0;
}

/* As the kernel has them: the C library's headers leave them out. */
struct tty_termios2 {
  unsigned iflag, oflag, cflag, lflag;
  unsigned char line, cc[19];
  unsigned ispeed, ospeed;
};
#define TTY_TCGETS2 _IOR('T', 0x2a, struct tty_termios2)
#define TTY_TCSETS2 _IOW('T', 0x2b, struct tty_termios2)

/** The speeds: one of the table, any other, and what the older request leaves of it. */
static void tty_speeds(int slave) {
  struct tty_termios2 now = {0};
  struct termios old;
  int got = ioctl(slave, TTY_TCGETS2, &now);
  printf("speeds: %d %u %u", got, now.ispeed, now.ospeed);
  now.cflag = (now.cflag & ~0x100fu) | 0x1002;
  ioctl(slave, TTY_TCSETS2, &now);
  ioctl(slave, TTY_TCGETS2, &now);
  printf("; of the table: %u %u", now.ispeed, now.ospeed);
  now.cflag = (now.cflag & ~0x100fu) | 0x1000;
  now.ospeed = 12345;
  got = ioctl(slave, TTY_TCSETS2, &now);
  ioctl(slave, TTY_TCGETS2, &now);
  printf("; any other: %d %x %u %u", got, now.cflag, now.ispeed, now.ospeed);
  now.cflag |= 0x10000000;
  now.ispeed = 777;
  ioctl(slave, TTY_TCSETS2, &now);
  ioctl(slave, TCGETS, &old);
  old.c_lflag ^= ECHO;
  ioctl(slave, TCSETS, &old);
  ioctl(slave, TTY_TCGETS2, &now);
  printf("; left by TCSETS: %x %u %u\n", now.cflag, now.ispeed, now.ospeed);
}

/** Prints bytes as they came, with what is no letter written out. */
static void tty_show(const char *data, ssize_t length) {
  putchar('"');
  for (ssize_t at = 0; at < length; at += 1) {
    unsigned char byte = (unsigned char)data[at];
    if (byte == '\n') printf("\\n");
    else if (byte == '\r') printf("\\r");
    else if (byte == '\t') printf("\\t");
    else if (byte == '\b') printf("\\b");
    else if (byte == '"' || byte == '\\') printf("\\%c", byte);
    else if (byte < 0x20 || byte >= 0x7f) printf("\\x%02x", byte);
    else putchar(byte);
  }
  putchar('"');
}

/** All that comes until nothing does for a while: a terminal passes bytes on by itself. */
static ssize_t tty_drain(int fd, char *data, size_t room) {
  size_t have = 0;
  struct pollfd ready = {.fd = fd, .events = POLLIN};
  while (have < room && poll(&ready, 1, 50) == 1 && (ready.revents & POLLIN)) {
    ssize_t got = read(fd, data + have, room - have);
    if (got <= 0) break;
    have += (size_t)got;
  }
  return (ssize_t)have;
}

static void tty_out(const char *what, int fd) {
  char data[512];
  ssize_t length = tty_drain(fd, data, sizeof data);
  printf("  %s ", what);
  tty_show(data, length);
  printf("\n");
}

/** What a program reads from its terminal: each read by itself. */
static void tty_reads(int fd, size_t room) {
  char data[256];
  printf("  read");
  struct pollfd ready = {.fd = fd, .events = POLLIN};
  for (int times = 0; times < 12 && poll(&ready, 1, 50) == 1; times += 1) {
    ssize_t got = read(fd, data, room);
    printf(" ");
    if (got < 0) {
      printf("%s", errno == EIO ? "EIO" : "an error");
      break;
    }
    tty_show(data, got);
  }
  printf("\n");
}

static int tty_pair(int *master, int *slave) {
  *master = open("/dev/ptmx", O_RDWR | O_NOCTTY);
  int unlocked = 0;
  if (*master < 0 || ioctl(*master, TIOCSPTLCK, &unlocked) != 0) return -1;
  *slave = ioctl(*master, TIOCGPTPEER, O_RDWR | O_NOCTTY);
  return *slave < 0 ? -1 : 0;
}

struct tty_case {
  const char *name;
  tcflag_t iflag, oflag, lflag;
  tcflag_t no_iflag, no_oflag, no_lflag;
  const char *typed;
  const char *printed;
  size_t room;
};

static const char *tty_result(int result) {
  if (result >= 0) return "ok";
  switch (errno) {
    case EIO: return "EIO";
    case EPERM: return "EPERM";
    case ENOTTY: return "ENOTTY";
    case EINVAL: return "EINVAL";
    case EBUSY: return "EBUSY";
    case EAGAIN: return "EAGAIN";
    case EFAULT: return "EFAULT";
    default: return "another error";
  }
}

static volatile sig_atomic_t tty_signals[65];

static void tty_signal(int number) { tty_signals[number] += 1; }

/** `threads terminals`: what a terminal makes of what is typed and printed, by its flags. */
static int terminals(void) {
  int master, slave;
  if (tty_pair(&master, &slave) != 0) return perror("a terminal"), 1;
  struct termios usual;
  tcgetattr(slave, &usual);
  // Newer C libraries put the speed of the input there, which the kernel leaves out.
  printf("flags: %x %x %x %x\n", usual.c_iflag, usual.c_oflag, usual.c_cflag & ~0x100f0000u, usual.c_lflag);
  printf("characters:");
  for (int at = 0; at < 17; at += 1) printf(" %d", usual.c_cc[at]);
  printf("\n");

  static const struct tty_case cases[] = {
      {.name = "a line", .typed = "ab\rcd\n", .printed = "one\ntwo\rthree\r\n"},
      {.name = "erased", .typed = "abc\x7f\x7fx\n"},
      {.name = "erased past the start", .typed = "a\x7f\x7f\x7f" "b\n"},
      {.name = "a tab erased", .typed = "ab\tc\x7f\x7f" "d\n"},
      {.name = "two tabs erased", .typed = "\t\t\x7f\x7f" "d\n"},
      {.name = "a tab after a control character erased", .typed = "\x01\t\x7f\x7f" "d\n"},
      {.name = "a tab after a prompt erased", .printed = "$ 12345", .typed = "\t\x7f" "d\n"},
      {.name = "a control character erased", .typed = "a\x01\x7f" "b\n"},
      {.name = "a word erased", .typed = "one two_2 - \x17" "x\n"},
      {.name = "killed", .typed = "one two\x15" "x\n"},
      {.name = "killed without ECHOKE", .no_lflag = ECHOKE, .typed = "one\x15" "x\n"},
      {.name = "killed without ECHOK and ECHOKE", .no_lflag = ECHOKE | ECHOK, .typed = "one\x15" "x\n"},
      {.name = "erased without ECHOE", .no_lflag = ECHOE, .typed = "ab\x7f" "c\n"},
      {.name = "erased with ECHOPRT", .lflag = ECHOPRT, .typed = "abc\x7f\x7f" "de\x7f\n"},
      {.name = "a word erased with ECHOPRT", .lflag = ECHOPRT, .typed = "ab cd\x17" "e\n"},
      {.name = "erased in UTF-8", .iflag = IUTF8, .typed = "a\xea\xb0\x80\x7f" "b\n"},
      {.name = "erased in bytes", .typed = "a\xea\xb0\x80\x7f" "b\n"},
      {.name = "a word erased in UTF-8", .iflag = IUTF8, .typed = "a \xea\xb0\x80\xea\xb0\x80\x17" "b\n"},
      {.name = "a tab after UTF-8 erased", .iflag = IUTF8, .typed = "\xea\xb0\x80\t\x7f" "b\n"},
      {.name = "taken literally", .typed = "a\x16\x03" "b\x16\x7f\x7f\n"},
      {.name = "an end taken literally", .typed = "a\x16\nb\n"},
      {.name = "shown again", .typed = "ab\x01" "c\x12" "d\n"},
      {.name = "without IEXTEN", .no_lflag = IEXTEN, .typed = "a b\x17\x16\x12\n"},
      {.name = "without ECHO", .no_lflag = ECHO, .typed = "ab\x7f" "c\x15" "d\n"},
      {.name = "without ECHO, with ECHONL", .lflag = ECHONL, .no_lflag = ECHO, .typed = "ab\n"},
      {.name = "without ECHOCTL", .no_lflag = ECHOCTL, .typed = "a\x01\x7f\x7f" "b\n"},
      {.name = "the end of the file", .typed = "ab\x04\x04" "c\n"},
      {.name = "the end, read by halves", .typed = "abcd\x04" "ef\n", .room = 2},
      {.name = "other ends of a line", .typed = "ab|cd;ef\n"},
      {.name = "NUL and high bytes", .typed = "a\xff\xe9\n"},
      {.name = "a signal after a part of a line", .typed = "part\x03" "b\n"},
      {.name = "the same with NOFLSH", .lflag = NOFLSH, .typed = "part\x03" "b\n"},
      {.name = "a signal after a line", .typed = "one\npart\x1c" "b\n"},
      {.name = "a stop in the middle", .typed = "ab\x13" "cd\x11" "e\n"},
      {.name = "ISTRIP", .iflag = ISTRIP, .typed = "\xe1\xe2\n"},
      {.name = "ISTRIP of a character that ends", .iflag = ISTRIP, .typed = "\xe1\x8a"},
      {.name = "IUCLC", .iflag = IUCLC, .typed = "ABc\n"},
      {.name = "IGNCR", .iflag = IGNCR, .typed = "a\rb\n"},
      {.name = "INLCR", .iflag = INLCR, .no_iflag = ICRNL, .typed = "a\nb\r\x04"},
      {.name = "INLCR and ICRNL", .iflag = INLCR, .typed = "a\nb\r\x04"},
      {.name = "PARMRK", .iflag = PARMRK, .typed = "a\xff" "b\n"},
      {.name = "PARMRK and ISTRIP", .iflag = PARMRK | ISTRIP, .typed = "a\xff" "b\n"},
      {.name = "raw", .no_lflag = ICANON | ECHO | ISIG, .no_iflag = ICRNL | IXON, .typed = "a\r\x03\x04\x11\x16" "b"},
      {.name = "raw with echo", .no_lflag = ICANON | ISIG, .no_iflag = IXON, .typed = "a\r\x03\t\x7f"},
      {.name = "raw with echo, without ECHOCTL", .no_lflag = ICANON | ISIG | ECHOCTL, .typed = "a\x03\x7f"},
      {.name = "without OPOST", .no_oflag = OPOST, .typed = "a\n", .printed = "b\nc\rd\te"},
      {.name = "without ONLCR", .no_oflag = ONLCR, .typed = "a\n", .printed = "b\nc\rd"},
      {.name = "OCRNL", .oflag = OCRNL, .printed = "a\rb\n"},
      {.name = "OCRNL without ONLCR", .oflag = OCRNL, .no_oflag = ONLCR, .printed = "a\rb\n"},
      {.name = "ONOCR", .oflag = ONOCR, .printed = "\ra\rb\n\rc"},
      {.name = "ONLRET", .oflag = ONLRET, .no_oflag = ONLCR, .printed = "ab\n\tc"},
      {.name = "ONLRET and ONOCR", .oflag = ONLRET | ONOCR, .no_oflag = ONLCR, .printed = "\nab\n\rc\r"},
      {.name = "OLCUC", .oflag = OLCUC, .typed = "ab\n", .printed = "xYz\n"},
      {.name = "XTABS", .oflag = XTABS, .typed = "a\tb\n", .printed = "\tabc\td\b\b\tx\x01\t|\n\t|"},
      {.name = "XTABS, erased", .oflag = XTABS, .typed = "a\t\x7f" "b\n"},
  };
  for (size_t at = 0; at < sizeof cases / sizeof cases[0]; at += 1) {
    const struct tty_case *one = &cases[at];
    struct termios now = usual;
    now.c_iflag = (now.c_iflag & ~one->no_iflag) | one->iflag;
    now.c_oflag = (now.c_oflag & ~one->no_oflag) | one->oflag;
    now.c_lflag = (now.c_lflag & ~one->no_lflag) | one->lflag;
    if (strncmp(one->name, "other ends", 10) == 0) {
      now.c_cc[VEOL] = '|';
      now.c_cc[VEOL2] = ';';
    }
    // A new terminal for each: what is printed leaves the column where it is.
    int from, to;
    if (tty_pair(&from, &to) != 0) return perror("a terminal"), 1;
    tcsetattr(to, TCSANOW, &now);
    printf("%s:\n", one->name);
    int prompt = strstr(one->name, "prompt") != NULL;
    if (prompt) {
      (void)!write(to, one->printed, strlen(one->printed));
      tty_out("printed", from);
    }
    if (one->typed != NULL) {
      (void)!write(from, one->typed, strlen(one->typed));
      tty_out("shown", from);
      tty_reads(to, one->room != 0 ? one->room : sizeof "a longer line than any here");
    }
    if (one->printed != NULL && !prompt) {
      (void)!write(to, one->printed, strlen(one->printed));
      tty_out("printed", from);
    }
    close(to);
    close(from);
  }

  // Ctrl-S stops what is printed, and Ctrl-Q lets it go.
  fcntl(slave, F_SETFL, O_RDWR | O_NONBLOCK);
  printf("stopped: %zd", write(master, "\x13", 1));
  poll(NULL, 0, 50);
  ssize_t wrote = write(slave, "held", 4);
  printf(", printing: %s", tty_result((int)wrote));
  struct pollfd room = {.fd = slave, .events = POLLOUT};
  printf(", writable: %d\n", poll(&room, 1, 0));
  printf("let go: %zd", write(master, "\x11", 1));
  poll(NULL, 0, 50);
  wrote = write(slave, "on", 2);
  printf(", printing: %zd\n", wrote);
  tty_out("and it is", master);
  printf("stopped again: %zd\n", write(master, "\x13z", 2));
  poll(NULL, 0, 50);
  printf("any key does not let go: %s\n", tty_result((int)write(slave, "x", 1)));
  struct termios any = usual;
  any.c_iflag |= IXANY;
  (void)!write(master, "\x11", 1);
  poll(NULL, 0, 50);
  tcsetattr(slave, TCSANOW, &any);
  (void)!write(master, "\x13y", 2);
  poll(NULL, 0, 50);
  printf("with IXANY it does: %s\n", tty_result((int)write(slave, "x", 1)));
  tcsetattr(slave, TCSANOW, &usual);
  tty_out("shown", master);
  printf("tcflow off: %s", tty_result(tcflow(slave, TCOOFF)));
  printf(", printing: %s", tty_result((int)write(slave, "x", 1)));
  (void)!write(master, "\x11", 1);
  poll(NULL, 0, 50);
  printf(", after Ctrl-Q: %s", tty_result((int)write(slave, "x", 1)));
  printf(", tcflow on: %s", tty_result(tcflow(slave, TCOON)));
  printf(", printing: %s\n", tty_result((int)write(slave, "x", 1)));
  printf("tcflow of the input: %s", tty_result(tcflow(slave, TCIOFF)));
  printf(" %s", tty_result(tcflow(slave, TCION)));
  printf(", and none there is: %s\n", tty_result(tcflow(slave, 9)));
  tty_out("it has", master);
  tcflush(slave, TCIOFLUSH);

  // Packet mode: what the master reads says what it is.
  int on = 1, off = 0, said = -1;
  printf("packets: %s", tty_result(ioctl(master, TIOCPKT, &on)));
  printf(", and it says so: %s", tty_result(ioctl(master, TIOCGPKT, &said)));
  printf(" %d; of the slave: %s\n", said, tty_result(ioctl(slave, TIOCPKT, &on)));
  (void)!write(slave, "data", 4);
  tty_out("data", master);
  struct pollfd urgent = {.fd = master, .events = POLLIN | POLLPRI};
  printf("nothing: %d\n", poll(&urgent, 1, 0));
  tcflush(slave, TCIFLUSH);
  printf("flushed: %d", poll(&urgent, 1, 0));
  printf(", urgent: %s, to read: %s\n", urgent.revents & POLLPRI ? "yes" : "no", urgent.revents & POLLIN ? "yes" : "no");
  tty_out("it says", master);
  tcflush(slave, TCOFLUSH);
  tty_out("output flushed", master);
  tcflow(slave, TCOOFF);
  tty_out("stopped", master);
  tcflow(slave, TCOON);
  tty_out("started", master);
  struct termios no_flow = usual;
  no_flow.c_iflag &= ~IXON;
  tcsetattr(slave, TCSANOW, &no_flow);
  tty_out("without Ctrl-S", master);
  tcsetattr(slave, TCSANOW, &usual);
  tty_out("with it", master);
  (void)!write(slave, "ab", 2);
  char small[1];
  ssize_t length = read(master, small, 1);
  printf("one byte read: %zd, which is %d\n", length, small[0]);
  tty_out("the data is still there", master);
  ioctl(master, TIOCPKT, &off);

  // EXTPROC: the other side edits the line.
  struct termios outside = usual;
  outside.c_lflag |= EXTPROC;
  tcsetattr(slave, TCSANOW, &outside);
  (void)!write(master, "ab\x7f\x03" "c\n", 6);
  tty_out("edited elsewhere, shown", master);
  tty_reads(slave, 64);
  tcsetattr(slave, TCSANOW, &usual);

  // The rest of the requests.
  tty_speeds(slave);
  tcsetattr(slave, TCSANOW, &usual);
  int number = -1, locked = -1, exclusive = -1, line = -1, unread = -1;
  printf("TIOCGPTLCK: %s", tty_result(ioctl(master, TIOCGPTLCK, &locked)));
  printf(" %d; of the slave: %s\n", locked, tty_result(ioctl(slave, TIOCGPTLCK, &locked)));
  printf("TIOCGPTN of the slave: %s\n", tty_result(ioctl(slave, TIOCGPTN, &number)));
  printf("TIOCGETD: %s", tty_result(ioctl(slave, TIOCGETD, &line)));
  printf(" %d", line);
  printf("; the same again: %s", tty_result(ioctl(slave, TIOCSETD, &line)));
  line = 99;
  printf("; one there is not: %s\n", tty_result(ioctl(slave, TIOCSETD, &line)));
  printf("TIOCMGET: %s", tty_result(ioctl(slave, TIOCMGET, &number)));
  printf(", tcsendbreak: %s", tty_result(tcsendbreak(slave, 0)));
  printf(", tcdrain: %s", tty_result(tcdrain(slave)));
  printf(", TIOCSBRK: %s\n", tty_result(ioctl(slave, TIOCSBRK)));
  (void)!write(master, "ab\ncd", 5);
  poll(NULL, 0, 50);
  printf("unread: %s", tty_result(ioctl(slave, FIONREAD, &unread)));
  printf(" %d", unread);
  printf(", of the master: %s", tty_result(ioctl(master, FIONREAD, &unread)));
  printf(" %d\n", unread);
  tcflush(slave, TCIOFLUSH);
  char path[64];
  ioctl(master, TIOCGPTN, &number);
  snprintf(path, sizeof path, "/dev/pts/%d", number);
  printf("exclusive: %s", tty_result(ioctl(slave, TIOCEXCL)));
  printf(" %s", tty_result(ioctl(slave, TIOCGEXCL, &exclusive)));
  printf(" %d", exclusive);
  printf(", not any more: %s", tty_result(ioctl(slave, TIOCNXCL)));
  ioctl(slave, TIOCGEXCL, &exclusive);
  printf(" %d\n", exclusive);

  // A size is told to who is in the foreground, and only when it changes.
  fcntl(slave, F_SETFL, O_RDWR);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    setsid();
    struct sigaction act = {.sa_handler = tty_signal};
    for (int signal = 1; signal < 32; signal += 1) sigaction(signal, &act, NULL);
    printf("no terminal: %s", open("/dev/tty", O_RDWR) < 0 && errno == ENXIO ? "ENXIO" : "another");
    printf(", TIOCSCTTY: %s", tty_result(ioctl(slave, TIOCSCTTY, 0)));
    printf(", again: %s\n", tty_result(ioctl(slave, TIOCSCTTY, 0)));
    int own = open("/dev/tty", O_RDWR);
    printf("/dev/tty: %s, its session and group are mine: %s %s\n", own >= 0 ? "open" : "not open",
           tcgetsid(own) == getpid() ? "yes" : "no", tcgetpgrp(own) == getpid() ? "yes" : "no");
    struct winsize size = {.ws_row = 24, .ws_col = 80};
    printf("sized: %s", tty_result(ioctl(master, TIOCSWINSZ, &size)));
    printf(", told %d", tty_signals[SIGWINCH]);
    ioctl(slave, TIOCSWINSZ, &size);
    printf(", the same again %d", tty_signals[SIGWINCH]);
    size.ws_col = 81;
    ioctl(slave, TIOCSWINSZ, &size);
    printf(", another %d\n", tty_signals[SIGWINCH]);
    // One at a time: a signal throws away what is on its way to the other end.
    tty_out("left", master);
    for (const char *key = "\x03\x1c\x1a"; *key != 0; key += 1) {
      (void)!write(master, key, 1);
      poll(NULL, 0, 100);
      tty_out("shown", master);
    }
    printf("typed SIGINT %d, SIGQUIT %d, SIGTSTP %d\n", tty_signals[SIGINT], tty_signals[SIGQUIT], tty_signals[SIGTSTP]);
    int kill_with = SIGUSR1;
    printf("TIOCSIG: %s", tty_result(ioctl(master, TIOCSIG, kill_with)));
    printf(" %s", tty_result(ioctl(master, TIOCSIG, SIGINT)));
    printf(", SIGINT %d\n", tty_signals[SIGINT]);
    // A group in the background that reads, prints with TOSTOP and sets flags.
    fflush(stdout);
    pid_t behind = fork();
    if (behind == 0) {
      setpgid(0, 0);
      signal(SIGTTIN, SIG_IGN);
      signal(SIGTTOU, SIG_IGN);
      char byte;
      printf("behind, with the signals ignored: read %s", tty_result((int)read(own, &byte, 1)));
      printf(", print %s", tty_result((int)write(own, "b", 1)));
      printf(", set %s", tty_result(tcsetattr(own, TCSANOW, &usual)));
      printf(", to the front %s", tty_result(tcsetpgrp(own, getpgrp())));
      printf(", a group there is not %s\n", tty_result(tcsetpgrp(own, 999999)));
      fflush(stdout);
      tcsetpgrp(own, getppid());
      signal(SIGTTIN, SIG_DFL);
      (void)!read(own, &byte, 1);
      printf("went on, and read nothing more: %s\n", tty_result((int)read(own, &byte, 1)));
      fflush(stdout);
      _exit(0);
    }
    setpgid(behind, behind);
    int status = 0;
    while (waitpid(behind, &status, WUNTRACED) < 0 && errno == EINTR) {}
    printf("with the usual ones it stopped by %s\n", WIFSTOPPED(status) && WSTOPSIG(status) == SIGTTIN ? "SIGTTIN" : "another");
    fflush(stdout);
    kill(-behind, SIGKILL);
    while (waitpid(behind, &status, 0) < 0 && errno == EINTR) {}

    // Who leads the session hears that the terminal is gone.
    close(master);
    poll(NULL, 0, 100);
    printf("the other end closed: SIGHUP %d, SIGCONT %d", tty_signals[SIGHUP], tty_signals[SIGCONT]);
    char byte;
    printf(", read %s", read(own, &byte, 1) == 0 ? "0" : "another");
    printf(", print %s", tty_result((int)write(own, "x", 1)));
    fflush(stdout);
    _exit(0);
  }
  close(master);
  int status = 0;
  waitpid(child, &status, 0);
  printf("; %s\n", WIFEXITED(status) && WEXITSTATUS(status) == 0 ? "ended" : "failed");
  return 0;
}

/* Linux AIO by its system calls: operations submitted to a context, their events taken from it. */
static int async_io(void) {
  aio_context_t context = 0;
  printf("io_setup: %s\n", outcome((int)syscall(SYS_io_setup, 8, &context)));
  printf("over a context that is set: %s\n", outcome((int)syscall(SYS_io_setup, 8, &context)));
  int fd = open("/tmp/threads-aio", O_RDWR | O_CREAT | O_TRUNC, 0600);
  int notify = eventfd(0, EFD_NONBLOCK);
  char text[32] = {0};
  struct iocb write_it, read_it, sync_it, *list[3] = {&write_it, &read_it, &sync_it};
  memset(&write_it, 0, sizeof write_it);
  write_it.aio_data = 1;
  write_it.aio_lio_opcode = IOCB_CMD_PWRITE;
  write_it.aio_fildes = (unsigned)fd;
  write_it.aio_buf = (unsigned long)"asynchronous";
  write_it.aio_nbytes = 12;
  write_it.aio_offset = 4;
  printf("a write submitted: %ld\n", syscall(SYS_io_submit, context, 1, list));
  struct io_event events[4];
  memset(events, 0, sizeof events);
  long got = syscall(SYS_io_getevents, context, 1, 4, events, NULL);
  printf("its event: %ld, data %llu, result %lld, the same request: %s\n", got, (unsigned long long)events[0].data,
         (long long)events[0].res, events[0].obj == (unsigned long)&write_it ? "yes" : "no");

  memset(&read_it, 0, sizeof read_it);
  read_it.aio_data = 2;
  read_it.aio_lio_opcode = IOCB_CMD_PREAD;
  read_it.aio_fildes = (unsigned)fd;
  read_it.aio_buf = (unsigned long)text;
  read_it.aio_nbytes = sizeof text - 1;
  read_it.aio_flags = IOCB_FLAG_RESFD;
  read_it.aio_resfd = (unsigned)notify;
  memset(&sync_it, 0, sizeof sync_it);
  sync_it.aio_data = 3;
  sync_it.aio_lio_opcode = IOCB_CMD_FDSYNC;
  sync_it.aio_fildes = (unsigned)fd;
  printf("a read and a sync submitted: %ld\n", syscall(SYS_io_submit, context, 2, list + 1));
  uint64_t told = 0;
  long heard = read(notify, &told, sizeof told);
  printf("the eventfd heard: %ld %llu\n", heard, (unsigned long long)told);
  memset(events, 0, sizeof events);
  got = syscall(SYS_io_getevents, context, 2, 4, events, NULL);
  printf("their events: %ld\n", got);
  for (long i = 0; i < got; i++) printf("  data %llu, result %lld\n", (unsigned long long)events[i].data, (long long)events[i].res);
  for (int i = 0; i < 4; i++) text[i] = '.';
  printf("read: \"%s\"\n", text);

  struct timespec none = {0, 0};
  printf("no event, not waiting: %ld\n", syscall(SYS_io_getevents, context, 1, 4, events, &none));
  struct timespec brief = {0, 20000000};
  printf("no event in 20 ms: %ld\n", syscall(SYS_io_getevents, context, 1, 4, events, &brief));
  printf("more at least than at most: %s\n", outcome((int)syscall(SYS_io_getevents, context, 5, 4, events, NULL)));

  struct iocb bad, *bad_list[1] = {&bad};
  memset(&bad, 0, sizeof bad);
  bad.aio_lio_opcode = IOCB_CMD_PREAD;
  bad.aio_fildes = (unsigned)-1;
  bad.aio_buf = (unsigned long)text;
  bad.aio_nbytes = 4;
  printf("a descriptor that is not open: %s\n", outcome((int)syscall(SYS_io_submit, context, 1, bad_list)));
  bad.aio_fildes = (unsigned)fd;
  bad.aio_lio_opcode = 99;
  printf("an operation there is not: %s\n", outcome((int)syscall(SYS_io_submit, context, 1, bad_list)));
  printf("nothing submitted: %ld\n", syscall(SYS_io_submit, context, 0, bad_list));
  printf("io_cancel of what is done: %s\n", outcome((int)syscall(SYS_io_cancel, context, &write_it, events)));

  // A poll waits for its file, and can be cancelled; a wait for events takes a signal mask.
  int ends[2];
  if (pipe(ends) != 0) return perror("pipe"), 1;
  struct iocb polls[2], *poll_list[2] = {&polls[0], &polls[1]};
  memset(polls, 0, sizeof polls);
  for (int i = 0; i < 2; i++) {
    polls[i].aio_data = 10 + (unsigned)i;
    polls[i].aio_lio_opcode = IOCB_CMD_POLL;
    polls[i].aio_fildes = (unsigned)ends[0];
    polls[i].aio_buf = i == 0 ? POLLIN : POLLPRI;
  }
  printf("two polls submitted: %ld\n", syscall(SYS_io_submit, context, 2, poll_list));
  printf("neither done: %ld\n", syscall(SYS_io_getevents, context, 0, 4, events, &none));
  long wrote = write(ends[1], "x", 1);
  struct timespec second = {1, 0};
  sigset_t mask;
  sigfillset(&mask);
  struct {
    const sigset_t *mask;
    size_t size;
  } keep = {&mask, 8};
  got = syscall(SYS_io_pgetevents, context, 1, 4, events, &second, &keep);
  printf("after %ld byte: %ld, data %llu, readable: %s\n", wrote, got, (unsigned long long)events[0].data,
         (events[0].res & POLLIN) ? "yes" : "no");
  int cancelled = (int)syscall(SYS_io_cancel, context, &polls[1], events);
  printf("the other cancelled: %s\n", cancelled == -1 && errno == EINPROGRESS ? "in progress" : "not in progress");
  got = syscall(SYS_io_getevents, context, 1, 4, events, &second);
  printf("its event: %ld, data %llu, result %lld\n", got, (unsigned long long)events[0].data, (long long)events[0].res);
  printf("io_destroy: %s\n", outcome((int)syscall(SYS_io_destroy, context)));
  printf("again: %s\n", outcome((int)syscall(SYS_io_destroy, context)));
  printf("events of no context: %s\n", outcome((int)syscall(SYS_io_getevents, context, 0, 4, events, &none)));
  unlink("/tmp/threads-aio");
  return 0;
}

/* What a parent and the children it forks share: memory mapped shared, with no file. */
struct together {
  pthread_mutex_t lock;
  sem_t ready;
  atomic_int counted;
  int plain;
  int word;
  char text[64];
};

static void count_together(struct together *all) {
  for (int round = 0; round < 20000; round += 1) {
    atomic_fetch_add(&all->counted, 1);
    pthread_mutex_lock(&all->lock);
    all->plain += 1;
    pthread_mutex_unlock(&all->lock);
  }
}

static int shared_memory(void) {
  const size_t page = 4096;
  struct together *all = mmap(NULL, 3 * page, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  printf("mmap: %s\n", all == MAP_FAILED ? strerror(errno) : "ok");
  if (all == MAP_FAILED) return 1;
  printf("zeros: %s\n", all->counted == 0 && all->text[0] == 0 ? "yes" : "no");
  pthread_mutexattr_t shared;
  pthread_mutexattr_init(&shared);
  pthread_mutexattr_setpshared(&shared, PTHREAD_PROCESS_SHARED);
  pthread_mutex_init(&all->lock, &shared);
  sem_init(&all->ready, 1, 0);
  int feed[2];
  if (pipe(feed) != 0) return 1;
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    strcpy(all->text, "stored by the child");
    sem_post(&all->ready);
    /* FUTEX_WAIT: until the parent stores the word and wakes whoever waits on it. */
    while (all->word == 0) syscall(SYS_futex, &all->word, 0, 0, NULL, NULL, 0);
    count_together(all);
    /* A system call reads what it writes from the shared memory. */
    if (write(feed[1], all->text, 6) != 6) _exit(2);
    pid_t grandchild = fork();
    if (grandchild == 0) {
      all->text[40] = 'g';
      _exit(0);
    }
    waitpid(grandchild, NULL, 0);
    _exit(all->word == 7 ? 0 : 1);
  }
  sem_wait(&all->ready);
  printf("the child's store: %s\n", all->text);
  all->word = 7;
  /* FUTEX_WAKE */
  syscall(SYS_futex, &all->word, 1, 1, NULL, NULL, 0);
  count_together(all);
  int status = 0;
  waitpid(child, &status, 0);
  printf("the child: %d\n", WEXITSTATUS(status));
  printf("counted together: %d and %d\n", atomic_load(&all->counted), all->plain);
  /* A system call writes what it reads into the shared memory, here across two pages. */
  char *into = (char *)all + 2 * page - 3;
  ssize_t got = read(feed[0], into, 16);
  printf("read into it: %zd \"%.*s\"\n", got, (int)got, into);
  printf("the grandchild's store: %c\n", all->text[40]);
  uint64_t wide = 0x1122334455667788;
  memcpy((char *)all + page - 5, &wide, sizeof wide);
  wide = 0;
  memcpy(&wide, (char *)all + page - 5, sizeof wide);
  printf("eight bytes across two pages: %llx\n", (unsigned long long)wide);
  /* A file that two processes each map shared: what one stores the other loads. */
  int file = open("/tmp/threads-together", O_RDWR | O_CREAT | O_TRUNC, 0600);
  if (file < 0 || ftruncate(file, (off_t)page) != 0 || pwrite(file, "from the file", 13, 0) != 13) return 1;
  fflush(stdout);
  child = fork();
  if (child == 0) {
    sem_wait(&all->ready);
    char *mine = mmap(NULL, page, PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
    if (mine == MAP_FAILED) _exit(2);
    int saw = strcmp(mine + 100, "the parent's store") == 0 && strcmp(mine, "from the file") == 0;
    strcpy(mine + 200, "the child's store");
    _exit(saw ? 0 : 1);
  }
  char *mapped = mmap(NULL, page, PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
  printf("a file mapped shared: %s\n", mapped == MAP_FAILED ? strerror(errno) : mapped);
  strcpy(mapped + 100, "the parent's store");
  sem_post(&all->ready);
  waitpid(child, &status, 0);
  printf("the child that mapped it too: %d\n", WEXITSTATUS(status));
  printf("what it stored: %s\n", mapped + 200);
  char stored[32] = "";
  printf("msync: %s\n", outcome(msync(mapped, page, MS_SYNC)));
  pread(file, stored, sizeof stored - 1, 200);
  printf("in the file: %s\n", stored);
  munmap(mapped, page);
  close(file);
  unlink("/tmp/threads-together");
  /* A System V segment two processes each attach. */
  int segment = shmget(IPC_PRIVATE, page, IPC_CREAT | 0600);
  fflush(stdout);
  child = fork();
  if (child == 0) {
    sem_wait(&all->ready);
    char *mine = shmat(segment, NULL, 0);
    if (mine == (void *)-1) _exit(2);
    int saw = strcmp(mine + 100, "the parent's store") == 0;
    strcpy(mine + 200, "the child's store");
    _exit(shmdt(mine) == 0 && saw ? 0 : 1);
  }
  char *attached = shmat(segment, NULL, 0);
  printf("shmat: %s\n", attached == (void *)-1 ? strerror(errno) : "ok");
  strcpy(attached + 100, "the parent's store");
  sem_post(&all->ready);
  waitpid(child, &status, 0);
  printf("the child that attached it too: %d\n", WEXITSTATUS(status));
  printf("what it stored: %s\n", attached + 200);
  printf("shmdt: %s\n", outcome(shmdt(attached)));
  attached = shmat(segment, NULL, SHM_RDONLY);
  printf("attached again: %s, %s\n", attached + 100, attached + 200);
  shmdt(attached);
  printf("shmctl: %s\n", outcome(shmctl(segment, IPC_RMID, NULL)));
  printf("mprotect: %s\n", outcome(mprotect(all, 3 * page, PROT_READ | PROT_WRITE)));
  printf("madvise: %s\n", outcome(madvise(all, 3 * page, MADV_DONTNEED)));
  printf("kept: %s\n", all->text);
  printf("msync: %s\n", outcome(msync(all, 3 * page, MS_SYNC)));
  printf("munmap of the last page: %s\n", outcome(munmap((char *)all + 2 * page, page)));
  printf("the rest: %c\n", all->text[40]);
  printf("munmap: %s\n", outcome(munmap(all, 2 * page)));
  return 0;
}

/* Data and the flags that say it is stored, each on a cache line of its own. */
enum { ORDER_CELLS = 256, ORDER_ROUNDS = 20000 };
struct order {
  struct { _Atomic unsigned long value; char apart[248]; } data[ORDER_CELLS], flags[ORDER_CELLS];
};

static void *publish(void *argument) {
  struct order *all = argument;
  for (unsigned long round = 1; round <= ORDER_ROUNDS; round += 1) {
    for (int index = 0; index < ORDER_CELLS; index += 1) {
      atomic_store_explicit(&all->data[index * 37 % ORDER_CELLS].value, round, memory_order_relaxed);
      atomic_store_explicit(&all->flags[index].value, round, memory_order_release);
    }
  }
  return NULL;
}

/* How often a flag was seen before the data stored ahead of it, until the last round is there. */
static long seen_early(struct order *all) {
  long early = 0;
  for (unsigned long last = 0; last < ORDER_ROUNDS;) {
    last = atomic_load(&all->flags[ORDER_CELLS - 1].value);
    for (int index = ORDER_CELLS - 1; index >= 0; index -= 1) {
      unsigned long flag = atomic_load_explicit(&all->flags[index].value, memory_order_acquire);
      early += atomic_load_explicit(&all->data[index * 37 % ORDER_CELLS].value, memory_order_relaxed) < flag;
    }
  }
  return early;
}

/* A store with release and a load with acquire are plain ones and a `fence` on riscv64: they keep their order. */
static int store_order(void) {
  const int anonymous = MAP_ANONYMOUS;
  struct order *own = mmap(NULL, sizeof *own, PROT_READ | PROT_WRITE, MAP_PRIVATE | anonymous, -1, 0);
  struct order *shared = mmap(NULL, sizeof *shared, PROT_READ | PROT_WRITE, MAP_SHARED | anonymous, -1, 0);
  if (own == MAP_FAILED || shared == MAP_FAILED) return 1;
  pthread_t thread;
  pthread_create(&thread, NULL, publish, own);
  long early = seen_early(own);
  pthread_join(thread, NULL);
  printf("flags seen before their data, by a thread: %ld\n", early);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    publish(shared);
    _exit(0);
  }
  early = seen_early(shared);
  waitpid(child, NULL, 0);
  printf("by a process: %ld\n", early);
  return 0;
}

/* The wall clock is an administrator's to set; anyone reads how it is kept. */
static int wall_clock(void) {
#ifdef __linux__
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  printf("clock_settime: %s\n", outcome(clock_settime(CLOCK_REALTIME, &now)));
  struct timespec bad = {now.tv_sec, 1000000000};
  printf("to no time at all: %s\n", outcome(clock_settime(CLOCK_REALTIME, &bad)));
  printf("of the steady clock: %s\n", outcome(clock_settime(CLOCK_MONOTONIC, &now)));
  printf("of the CPU time: %s\n", outcome(clock_settime(CLOCK_PROCESS_CPUTIME_ID, &now)));
  struct timeval day = {now.tv_sec, 0};
  printf("settimeofday: %s\n", outcome((int)syscall(SYS_settimeofday, &day, NULL)));
  day.tv_usec = 2000000;
  printf("with too many microseconds: %s\n", outcome((int)syscall(SYS_settimeofday, &day, NULL)));

  struct timex state;
  memset(&state, 0, sizeof state);
  printf("adjtimex reads: %s\n", adjtimex(&state) >= 0 ? "ok" : strerror(errno));
  // A machine whose clock is kept in step with another has one a little off.
  printf("the tick is near 10000: %s\n", state.tick >= 9000 && state.tick <= 11000 ? "yes" : "no");
  printf("its time is the wall's: %s\n", state.time.tv_sec - now.tv_sec <= 1 ? "yes" : "no");
  memset(&state, 0, sizeof state);
  state.modes = ADJ_STATUS;
  printf("adjtimex changes: %s\n", outcome(adjtimex(&state) < 0 ? -1 : 0));
  memset(&state, 0, sizeof state);
  int adjusted = clock_adjtime(CLOCK_MONOTONIC, &state);
  printf("the steady clock adjusted: %s\n", adjusted < 0 && errno == EOPNOTSUPP ? "EOPNOTSUPP" : "other");

  int timer = timerfd_create(CLOCK_REALTIME, TFD_NONBLOCK);
  struct itimerspec when = {{0, 0}, {now.tv_sec + 3600, 0}};
  int how = TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET;
  printf("a timer that hears of a set clock: %s\n", outcome(timerfd_settime(timer, how, &when, NULL)));
  uint64_t count;
  printf("nothing to hear yet: %s\n", read(timer, &count, sizeof count) < 0 && errno == EAGAIN ? "yes" : "no");
  close(timer);
#endif
  return 0;
}

static volatile sig_atomic_t io_signals;

static void on_io(int number) {
  (void)number;
  io_signals += 1;
}

/* Signal-driven I/O: a file with O_ASYNC tells its owner with SIGIO that it became ready. */
static int signal_driven(void) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_io;
  sigemptyset(&action.sa_mask);
  sigaction(SIGIO, &action, NULL);
  int ends[2];
  if (pipe(ends) != 0) return 1;
  printf("the owner at first: %d\n", fcntl(ends[0], F_GETOWN));
  int flags = fcntl(ends[0], F_GETFL);
  fcntl(ends[0], F_SETFL, flags | O_ASYNC);
  write(ends[1], "x", 1);
  printf("with no owner: %s\n", io_signals == 0 ? "quiet" : "told");
  fcntl(ends[0], F_SETOWN, getpid());
  printf("the owner is this process: %s\n", fcntl(ends[0], F_GETOWN) == getpid() ? "yes" : "no");
  write(ends[1], "x", 1);
  printf("told of the write: %s\n", io_signals > 0 ? "yes" : "no");
  fcntl(ends[0], F_SETFL, flags);
  int before = io_signals;
  write(ends[1], "x", 1);
  printf("without O_ASYNC: %s\n", io_signals == before ? "quiet" : "told");

  /* As nginx sets up the channel to a worker. */
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) return 1;
  int on = 1;
  printf("FIOASYNC on a socket: %s\n", outcome(ioctl(pair[0], FIOASYNC, &on)));
  printf("its flag is set: %s\n", fcntl(pair[0], F_GETFL) & O_ASYNC ? "yes" : "no");
  printf("F_SETOWN: %s\n", outcome(fcntl(pair[0], F_SETOWN, getpid())));
  before = io_signals;
  write(pair[1], "y", 1);
  printf("told of the message: %s\n", io_signals > before ? "yes" : "no");
  return 0;
}

static int shared_mapping(void) {
  const char *path = "/tmp/threads-shared";
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  if (fd < 0 || ftruncate(fd, 8192 + 100) != 0) return 1;
  int reader = open(path, O_RDONLY);
  errno = 0;
  void *refused = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, reader, 0);
  printf("a file open for reading: %s\n", refused == MAP_FAILED ? strerror(errno) : "mapped");
  char *map = mmap(NULL, 3 * 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (map == MAP_FAILED) return 1;
  memcpy(map, "msync...", 8);
  said("msync", msync(map, 4096, MS_SYNC));
  printf("after msync: %s\n", in_file(reader, 0));
  /* The second page is written through the descriptor and the third through the mapping. */
  if (pwrite(fd, "pwrite..", 8, 4096) != 8) return 1;
  memcpy(map + 8192, "munmap..", 8);
  /* Past the end of the file: it stays in the mapping. */
  memcpy(map + 8192 + 200, "beyond..", 8);
  close(fd);
  said("munmap", munmap(map, 3 * 4096));
  printf("after munmap: %s %s %s\n", in_file(reader, 0), in_file(reader, 4096), in_file(reader, 8192));
  struct stat status;
  fstat(reader, &status);
  printf("size %ld\n", (long)status.st_size);
  fflush(stdout);
  /* A child maps the file and leaves without unmapping it. */
  pid_t child = fork();
  if (child == 0) {
    int again = open(path, O_RDWR);
    char *theirs = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, again, 0);
    if (theirs == MAP_FAILED) _exit(1);
    memcpy(theirs, "child...", 8);
    exit(0);
  }
  int ended;
  waitpid(child, &ended, 0);
  printf("after the child exits: %s\n", in_file(reader, 0));
  unlink(path);
  return 0;
}
#endif

static int gate[2];

/* Waits for a byte on the gate, so that what it prints comes after what the writer printed. */
static void *gated(void *arg) {
  char byte;
  if (read(gate[0], &byte, 1) != 1) return NULL;
  printf("thread %s\n", (const char *)arg);
  fflush(stdout);
  return NULL;
}

static void *exits(void *arg) {
  (void)arg;
  printf("a thread exits the process\n");
  exit(3);
}

static void *counts(void *arg) {
  __atomic_add_fetch((int *)arg, 1, __ATOMIC_SEQ_CST);
  return NULL;
}

/*
 * Work for long enough that a translator makes its units one: calls of small functions, calls
 * through a pointer and a switch in a loop, which is what an interpreter's loop is made of.
 */
struct work {
  unsigned long long seed;
  unsigned long long result;
};

__attribute__((noinline)) static unsigned long long triple(unsigned long long x) { return x * 3 + 1; }
__attribute__((noinline)) static unsigned long long halve(unsigned long long x) { return (x >> 1) ^ 0x55; }
__attribute__((noinline)) static unsigned long long both(unsigned long long x, unsigned long long y) {
  return triple(x) + halve(y);
}

static void *worker(void *arg) {
  struct work *work = arg;
  unsigned long long (*const table[2])(unsigned long long) = {triple, halve};
  unsigned long long sum = work->seed;
  double real = 0.5;
  for (unsigned long long round = 0; round < 6000000; round += 1) {
    sum += both(round, sum);
    sum ^= table[round & 1](sum + round);
    switch (sum % 5) {
      case 0: sum += 7; break;
      case 1: sum = sum << 3 | sum >> 61; break;
      case 2: real = (real + (double)(sum & 15)) * 0.5; break;
      case 3: sum -= round; break;
      default: sum *= 5; break;
    }
  }
  work->result = sum + (unsigned long long)real;
  return NULL;
}

#ifdef __linux__
/* The host name, or "as before" when it is the one given. */
static const char *host_now(const char *before) {
  static struct utsname now;
  uname(&now);
  return strcmp(now.nodename, before) == 0 ? "as before" : now.nodename;
}

/* The link of a namespace, with its number left out when it is of the kind expected. */
static void ns_link(const char *what, const char *path, const char *kind, char *link, size_t size) {
  ssize_t length = readlink(path, link, size - 1);
  link[length < 0 ? 0 : length] = 0;
  size_t prefix = strlen(kind);
  int shaped = strncmp(link, kind, prefix) == 0 && link[prefix] == ':' && link[prefix + 1] == '[';
  printf("%s: %s%s\n", what, shaped ? kind : link, shaped ? ":[...]" : "");
}

/*
 * Namespaces: a process shows the ones it is in, a user makes and joins none, and root makes a
 * UTS namespace, whose names are its own, and goes into another's.
 */
/** An error by its number, which the C libraries word each in their own way. */
static const char *numbered(int result) {
  static char text[24];
  snprintf(text, sizeof text, "error %d", errno);
  return result >= 0 ? "ok" : text;
}

/*
 * A file as a journal maps it: its first page, then all of it once it is longer, a part from the
 * middle, and only to be read by another process. What is stored to one is in the others.
 */
static int mapped_twice(void) {
  enum { PAGE_OF = 4096, PAGES = 64 };
  const char *path = "threads-twice";
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  (void)!ftruncate(fd, PAGE_OF);
  (void)!pwrite(fd, "head", 4, 0);
  char *head = mmap(NULL, PAGE_OF, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  head[4] = '!';
  (void)!ftruncate(fd, PAGES * PAGE_OF);
  char *all = mmap(NULL, PAGES * PAGE_OF, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  printf("the whole of it starts \"%.5s\"\n", all);
  memcpy(head + 8, "by the first", 12);
  memcpy(all + 40 * PAGE_OF, "far in", 6);
  char *middle = mmap(NULL, 8 * PAGE_OF, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 36 * PAGE_OF);
  printf("in the whole: \"%.12s\", in the middle: \"%.6s\"\n", all + 8, middle + 4 * PAGE_OF);
  int ready[2], told[2];
  (void)!pipe(ready);
  (void)!pipe(told);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    char go;
    munmap(head, PAGE_OF);
    munmap(all, PAGES * PAGE_OF);
    munmap(middle, 8 * PAGE_OF);
    int again = open(path, O_RDONLY);
    const char *first = mmap(NULL, PAGE_OF, PROT_READ, MAP_SHARED, again, 0);
    const char *reads = mmap(NULL, PAGES * PAGE_OF, PROT_READ, MAP_SHARED, again, 0);
    printf("another process reads \"%.12s\" and \"%.6s\"\n", first + 8, reads + 40 * PAGE_OF);
    (void)!write(ready[1], "x", 1);
    (void)!read(told[0], &go, 1);
    printf("and what was stored since: \"%.5s\", \"%.5s\"\n", first + 100, reads + 50 * PAGE_OF);
    fflush(stdout);
    _exit(0);
  }
  char go;
  (void)!read(ready[0], &go, 1);
  memcpy(head + 100, "later", 5);
  memcpy(all + 50 * PAGE_OF, "later", 5);
  (void)!write(told[1], "x", 1);
  waitpid(child, NULL, 0);
  printf("one goes: %d, the first is there: \"%.12s\"\n", munmap(all, PAGES * PAGE_OF), head + 8);
  memcpy(head + 200, "last", 4);
  printf("the others go: %d %d\n", munmap(middle, 8 * PAGE_OF), munmap(head, PAGE_OF));
  char data[8] = {0};
  (void)!pread(fd, data, 4, 200);
  (void)!pread(fd, data + 4, 3, 50 * PAGE_OF);
  printf("the file has \"%s\"\n", data);
  close(fd);
  unlink(path);
  return 0;
}

/* What came with a message: who sent it, as `own` knows itself, and the descriptors. */
static void introduced(int fd, pid_t other, size_t room, size_t bytes) {
  char data[16] = {0};
  union {
    struct cmsghdr head;
    char room[256];
  } control;
  struct iovec in = {.iov_base = data, .iov_len = bytes};
  struct msghdr msg = {.msg_iov = &in, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = room};
  ssize_t got = recvmsg(fd, &msg, MSG_DONTWAIT | MSG_CMSG_CLOEXEC);
  if (got < 0) {
    printf("  error %d\n", errno);
    return;
  }
  printf("  \"%.*s\"%s:", (int)got, data, msg.msg_flags & MSG_CTRUNC ? ", control cut" : "");
  for (struct cmsghdr *one = CMSG_FIRSTHDR(&msg); one; one = CMSG_NXTHDR(&msg, one)) {
    if (one->cmsg_type == 2 /* SCM_CREDENTIALS */) {
      struct ucred who;
      memcpy(&who, CMSG_DATA(one), sizeof who);
      printf(" from %s, user %s, group %s;",
             who.pid == getpid() ? "itself" : who.pid == 0 ? "nobody" : who.pid == other ? "the child" : "another",
             who.uid == getuid() ? "own" : who.uid == 65534 ? "none" : "another",
             who.gid == getgid() ? "own" : who.gid == 65534 ? "none" : "another");
    } else if (one->cmsg_type == SCM_RIGHTS) {
      int passed;
      memcpy(&passed, CMSG_DATA(one), sizeof passed);
      printf(" a descriptor;");
      close(passed);
    } else if (one->cmsg_type == 4 /* SCM_PIDFD */) {
      int pidfd;
      memcpy(&pidfd, CMSG_DATA(one), sizeof pidfd);
      printf(" a pidfd, closed on exec %d, of something alive: %s;", fcntl(pidfd, F_GETFD),
             numbered(syscall(SYS_pidfd_send_signal, pidfd, 0, NULL, 0)));
      close(pidfd);
    } else {
      printf(" something else, %d;", one->cmsg_type);
    }
  }
  printf("\n");
}

static ssize_t introduces(int fd, const char *text, const struct ucred *claimed, int passed) {
  union {
    struct cmsghdr head;
    char room[CMSG_SPACE(sizeof(struct ucred)) + CMSG_SPACE(sizeof(int))];
  } control;
  memset(&control, 0, sizeof control);
  struct iovec out = {.iov_base = (char *)text, .iov_len = strlen(text)};
  struct msghdr msg = {.msg_iov = &out, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = sizeof control};
  struct cmsghdr *one = CMSG_FIRSTHDR(&msg);
  size_t used = 0;
  if (claimed) {
    one->cmsg_level = SOL_SOCKET;
    one->cmsg_type = 2;
    one->cmsg_len = CMSG_LEN(sizeof *claimed);
    memcpy(CMSG_DATA(one), claimed, sizeof *claimed);
    used += CMSG_SPACE(sizeof *claimed);
    one = (struct cmsghdr *)(control.room + used);
  }
  if (passed >= 0) {
    one->cmsg_level = SOL_SOCKET;
    one->cmsg_type = SCM_RIGHTS;
    one->cmsg_len = CMSG_LEN(sizeof passed);
    memcpy(CMSG_DATA(one), &passed, sizeof passed);
    used += CMSG_SPACE(sizeof passed);
  }
  msg.msg_controllen = used;
  if (used == 0) msg.msg_control = NULL;
  return sendmsg(fd, &msg, MSG_DONTWAIT);
}

/* Messages that say who sent them, and the devices' events a service manager listens for. */
static int introductions(void) {
  enum { PASSPIDFD = 76 };
  int pair[2], on = 1, off = 0;
  struct ucred own = {.pid = getpid(), .uid = getuid(), .gid = getgid()}, wrong;
  socketpair(AF_UNIX, SOCK_DGRAM, 0, pair);
  (void)!write(pair[1], "before", 6);
  setsockopt(pair[0], SOL_SOCKET, SO_PASSCRED, &on, sizeof on);
  printf("sent before anybody asked who:\n");
  introduced(pair[0], 0, 256, 16);
  (void)!write(pair[1], "plain", 5);
  introduces(pair[1], "claimed", &own, -1);
  introduces(pair[1], "both", &own, pair[0]);
  introduces(pair[1], "no room", &own, pair[0]);
  printf("datagrams:\n");
  introduced(pair[0], 0, 256, 16);
  introduced(pair[0], 0, 256, 16);
  introduced(pair[0], 0, 256, 16);
  introduced(pair[0], 0, CMSG_SPACE(sizeof own), 16);
  wrong = own;
  wrong.pid = 0x3fffffff;
  ssize_t sent = introduces(pair[1], "x", &wrong, -1);
  printf("as a process that is not there: %s\n", sent < 0 ? "refused" : "sent");
  if (sent >= 0) introduced(pair[0], 0, 256, 16);
  sent = introduces(pair[1], "x", &own, 999);
  printf("with a descriptor it has not: %s\n", numbered(sent));
  struct flock all = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
  printf("a lock on a socket: %s, ", numbered(fcntl(pair[0], F_SETLK, &all)));
  fflush(stdout);
  pid_t other = fork();
  if (other == 0) {
    int taken = fcntl(pair[0], F_SETLK, &all);
    printf("which another has: %s\n", numbered(taken));
    fflush(stdout);
    _exit(0);
  }
  waitpid(other, NULL, 0);
  int reads = setsockopt(pair[0], SOL_SOCKET, PASSPIDFD, &on, sizeof on);
  printf("a pidfd with each: %s\n", numbered(reads));
  (void)!write(pair[1], "pidfd", 5);
  introduced(pair[0], 0, 256, 16);
  close(pair[0]);
  close(pair[1]);

  socketpair(AF_UNIX, SOCK_STREAM, 0, pair);
  setsockopt(pair[0], SOL_SOCKET, SO_PASSCRED, &on, sizeof on);
  (void)!write(pair[1], "ab", 2);
  (void)!write(pair[1], "cd", 2);
  pid_t child = fork();
  if (child == 0) {
    (void)!write(pair[1], "ef", 2);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  (void)!write(pair[1], "gh", 2);
  printf("a stream stops where another begins:\n");
  introduced(pair[0], child, 256, 3);
  introduced(pair[0], child, 256, 16);
  introduced(pair[0], child, 256, 16);
  introduced(pair[0], child, 256, 16);
  introduced(pair[0], child, 256, 16);
  setsockopt(pair[0], SOL_SOCKET, SO_PASSCRED, &off, sizeof off);

  int events = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC | SOCK_NONBLOCK, 15 /* NETLINK_KOBJECT_UEVENT */);
  struct {
    unsigned short family, pad;
    unsigned pid, groups;
  } address = {.family = AF_NETLINK, .groups = 1};
  printf("devices' events: %s, ", numbered(events));
  printf("listening: %s\n", numbered(bind(events, (struct sockaddr *)&address, sizeof address)));
  char boot[2][64] = {{0}};
  for (int i = 0; i < 2; i++) {
    int fd = open("/proc/sys/kernel/random/boot_id", O_RDONLY);
    (void)!read(fd, boot[i], 63);
    close(fd);
  }
  printf("the boot has an id of %zu bytes, always the same: %s\n", strlen(boot[0]),
         strcmp(boot[0], boot[1]) == 0 ? "yes" : "no");
  return 0;
}

static int put_text(const char *path, const char *text) {
  int fd = open(path, O_WRONLY);
  if (fd < 0) return -1;
  ssize_t wrote = write(fd, text, strlen(text));
  close(fd);
  return wrote < 0 ? -1 : 0;
}

/** The sum of the Internet protocols over `length` bytes, which begins with `sum`. */
static uint16_t inet_sum(const uint8_t *bytes, size_t length, uint32_t sum) {
  for (size_t at = 0; at < length; at += 1) sum += at % 2 == 0 ? bytes[at] << 8 : bytes[at];
  while (sum >> 16 != 0) sum = (sum & 0xffff) + (sum >> 16);
  return htons((uint16_t)~sum);
}

/** The next IPv4 packet of a tunnel within a second; 0 with none. */
static size_t next_packet(int tun, uint8_t *packet, size_t room) {
  for (;;) {
    struct pollfd slot = {.fd = tun, .events = POLLIN};
    if (poll(&slot, 1, 1000) != 1) return 0;
    ssize_t length = read(tun, packet, room);
    if (length >= 20 && packet[0] == 0x45) return (size_t)length;
  }
}

/** Sends `length` bytes of a protocol into a tunnel, from who was sent `to` and back. */
static ssize_t answer_packet(int tun, const uint8_t *to, uint8_t protocol, const uint8_t *body, size_t length) {
  uint8_t packet[256] = {0x45, 0, 0, (uint8_t)(20 + length), 0, 0, 0, 0, 64, protocol};
  memcpy(packet + 12, to + 16, 4);
  memcpy(packet + 16, to + 12, 4);
  uint16_t sum = inet_sum(packet, 20, 0);
  memcpy(packet + 10, &sum, 2);
  memcpy(packet + 20, body, length);
  return write(tun, packet, 20 + length);
}

static struct sockaddr_in inet_at(const char *ip, int port) {
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons((uint16_t)port)};
  inet_pton(AF_INET, ip, &at.sin_addr);
  return at;
}

static int tun_ask(int tun, const char *name, int flags, struct ifreq *asked) {
  memset(asked, 0, sizeof *asked);
  strcpy(asked->ifr_name, name);
  asked->ifr_flags = (short)flags;
  return ioctl(tun, TUNSETIFF, asked);
}

/** What a packet is, without what differs from run to run. */
static void show_packet(const char *what, const uint8_t *packet, size_t length) {
  char from[16] = "", to[16] = "";
  if (length != 0) inet_ntop(AF_INET, packet + 12, from, sizeof from);
  if (length != 0) inet_ntop(AF_INET, packet + 16, to, sizeof to);
  printf("%s: %zu bytes of protocol %d from %s to %s, ttl %d\n", what, length, packet[9], from, to, packet[8]);
}

/** Tells the sender of `packet` that it did not arrive, by `type` and `code`. */
static void refuse_packet(int tun, const uint8_t *packet, uint8_t type, uint8_t code) {
  uint8_t said[36] = {type, code};
  memcpy(said + 8, packet, 28);
  uint16_t sum = inet_sum(said, sizeof said, 0);
  memcpy(said + 2, &sum, 2);
  answer_packet(tun, packet, IPPROTO_ICMP, said, sizeof said);
}

/** `threads tunnel`: an interface whose packets this program reads and answers, in a network of its own. */
static int tunnel(void) {
  char map[2][32];
  snprintf(map[0], sizeof map[0], "0 %d 1", geteuid());
  snprintf(map[1], sizeof map[1], "0 %d 1", getegid());
  int tun = open("/dev/net/tun", O_RDWR);
  if (tun >= 0) close(tun);
  if (tun < 0 || unshare(CLONE_NEWUSER | CLONE_NEWNET) != 0 || put_text("/proc/self/setgroups", "deny") != 0 ||
      put_text("/proc/self/uid_map", map[0]) != 0 || put_text("/proc/self/gid_map", map[1]) != 0) {
    // A machine that keeps networks and tunnels from its users has nothing to compare with.
    printf("tunnel: none here\n");
    return 0;
  }
  put_text("/proc/sys/net/ipv6/conf/all/disable_ipv6", "1");
  put_text("/proc/sys/net/ipv6/conf/default/disable_ipv6", "1");
  put_text("/proc/sys/net/ipv4/ping_group_range", "0 0");

  tun = open("/dev/net/tun", O_RDWR | O_NONBLOCK);
  uint8_t packet[2048] = {0};
  unsigned features = 0;
  ioctl(tun, TUNGETFEATURES, &features);
  printf("features: %x\n", features & (IFF_TUN | IFF_TAP | IFF_NO_PI));
  struct pollfd slot = {.fd = tun, .events = POLLIN | POLLOUT};
  poll(&slot, 1, 0);
  printf("with no interface: %x\n", slot.revents);
  int result = (int)read(tun, packet, sizeof packet);
  printf("read: %s\n", numbered(result));
  struct ifreq asked;
  result = ioctl(tun, TUNGETIFF, &asked);
  printf("asked of it: %s\n", numbered(result));
  result = tun_ask(tun, "wire%d", IFF_TUN | IFF_NO_PI, &asked);
  printf("made: %s, %s\n", numbered(result), asked.ifr_name);
  result = tun_ask(tun, "wire%d", IFF_TUN | IFF_NO_PI, &asked);
  printf("again: %s\n", numbered(result));
  ioctl(tun, TUNGETIFF, &asked);
  printf("it is: %s %x\n", asked.ifr_name, asked.ifr_flags & 0xffff);
  result = (int)read(tun, packet, sizeof packet);
  printf("read: %s\n", numbered(result));
  result = (int)write(tun, packet, 40);
  printf("no packet: %s\n", numbered(result));
  packet[0] = 0x45;
  result = (int)write(tun, packet, 40);
  printf("while it is down: %s\n", numbered(result));

  int sock = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in at = inet_at("10.7.0.1", 0);
  memcpy(&asked.ifr_addr, &at, sizeof at);
  result = ioctl(sock, SIOCSIFADDR, &asked);
  at = inet_at("255.255.255.0", 0);
  memcpy(&asked.ifr_netmask, &at, sizeof at);
  result |= ioctl(sock, SIOCSIFNETMASK, &asked);
  printf("its address: %s\n", numbered(result));
  ioctl(sock, SIOCGIFFLAGS, &asked);
  printf("up by that: %s\n", (asked.ifr_flags & IFF_UP) != 0 ? "yes" : "no");
  asked.ifr_flags |= IFF_UP;
  ioctl(sock, SIOCSIFFLAGS, &asked);

  // An echo, which the program at the other end sends back.
  int ping = socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP);
  printf("a socket for echoes: %s\n", ping < 0 ? "no" : "yes");
  uint8_t echo[16] = {8, 0, 0, 0, 0, 0, 0, 7, 'h', 'e', 'l', 'l', 'o'};
  at = inet_at("10.7.0.2", 0);
  result = (int)sendto(ping, echo, sizeof echo, 0, (struct sockaddr *)&at, sizeof at);
  printf("sent: %d\n", result);
  size_t length = next_packet(tun, packet, sizeof packet);
  show_packet("an echo", packet, length);
  if (length < 28) return 1;
  printf("type %d, number %d, sum %s\n", packet[20], packet[27], inet_sum(packet + 20, length - 20, 0) == 0 ? "right" : "wrong");
  uint8_t reply[16];
  memcpy(reply, packet + 20, sizeof reply);
  reply[0] = reply[2] = reply[3] = 0;
  uint16_t sum = inet_sum(reply, sizeof reply, 0);
  memcpy(reply + 2, &sum, 2);
  answer_packet(tun, packet, IPPROTO_ICMP, reply, sizeof reply);
  uint8_t heard[64] = {0};
  result = (int)recv(ping, heard, sizeof heard, MSG_DONTWAIT);
  printf("came back: %d, type %d, \"%s\"\n", result, heard[0], (char *)heard + 8);

  // A datagram nobody takes: who is connected is told, and who asks is told by whom.
  at = inet_at("10.7.0.2", 9);
  connect(sock, (struct sockaddr *)&at, sizeof at);
  int on = 1;
  setsockopt(sock, IPPROTO_IP, IP_RECVERR, &on, sizeof on);
  send(sock, "anyone?", 7, 0);
  length = next_packet(tun, packet, sizeof packet);
  show_packet("a datagram", packet, length);
  refuse_packet(tun, packet, 3, 3);
  result = (int)recv(sock, heard, sizeof heard, MSG_DONTWAIT);
  printf("nobody: %s\n", numbered(result));
  char control[256];
  struct iovec part = {.iov_base = heard, .iov_len = sizeof heard};
  struct msghdr told = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control};
  result = (int)recvmsg(sock, &told, MSG_ERRQUEUE | MSG_DONTWAIT);
  struct cmsghdr *first = CMSG_FIRSTHDR(&told);
  struct sock_extended_err why = {0};
  if (result >= 0 && first != NULL) memcpy(&why, CMSG_DATA(first), sizeof why);
  printf("told: %d, error %d, origin %d, type %d, code %d\n", result, why.ee_errno, why.ee_origin, why.ee_type, why.ee_code);

  // A connection that is refused.
  int stream = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  result = connect(stream, (struct sockaddr *)&at, sizeof at);
  printf("connecting: %s\n", numbered(result));
  length = next_packet(tun, packet, sizeof packet);
  const uint8_t *syn = packet + 20;
  printf("the first segment: to port %d, flags %x\n", syn[2] << 8 | syn[3], syn[13]);
  uint8_t reset[20] = {syn[2], syn[3], syn[0], syn[1], 0, 0, 0, 0, syn[4], syn[5], syn[6], syn[7], 0x50, 0x14};
  for (int byte = 11; byte >= 8 && ++reset[byte] == 0; byte -= 1) continue;
  uint32_t pseudo = IPPROTO_TCP + sizeof reset;
  for (int byte = 12; byte < 20; byte += 2) pseudo += packet[byte] << 8 | packet[byte + 1];
  sum = inet_sum(reset, sizeof reset, pseudo);
  memcpy(reset + 16, &sum, 2);
  answer_packet(tun, packet, IPPROTO_TCP, reset, sizeof reset);
  socklen_t size = sizeof result;
  getsockopt(stream, SOL_SOCKET, SO_ERROR, &result, &size);
  printf("refused: error %d\n", result);

  // A way to another network through who is at the other end.
  int far = socket(AF_INET, SOCK_DGRAM, 0);
  at = inet_at("10.8.1.1", 53);
  result = (int)sendto(far, "x", 1, 0, (struct sockaddr *)&at, sizeof at);
  printf("no way: %s\n", numbered(result));
  struct rtentry way = {.rt_flags = RTF_UP | RTF_GATEWAY};
  struct sockaddr_in parts[3] = {inet_at("10.8.0.0", 0), inet_at("10.7.0.3", 0), inet_at("255.255.0.0", 0)};
  memcpy(&way.rt_dst, &parts[0], sizeof parts[0]);
  memcpy(&way.rt_gateway, &parts[1], sizeof parts[1]);
  memcpy(&way.rt_genmask, &parts[2], sizeof parts[2]);
  way.rt_dev = asked.ifr_name;
  result = ioctl(far, SIOCADDRT, &way);
  printf("a route: %s\n", numbered(result));
  result = ioctl(far, SIOCADDRT, &way);
  printf("again: %s\n", numbered(result));
  sendto(far, "x", 1, 0, (struct sockaddr *)&at, sizeof at);
  length = next_packet(tun, packet, sizeof packet);
  show_packet("by it", packet, length);
  result = ioctl(far, SIOCDELRT, &way);
  printf("deleted: %s\n", numbered(result));
  result = ioctl(far, SIOCDELRT, &way);
  printf("again: %s\n", numbered(result));

  // The interface goes with the file, unless it is told to stay.
  result = ioctl(tun, TUNSETPERSIST, 1);
  printf("to stay: %s\n", numbered(result));
  close(tun);
  tun = open("/dev/net/tun", O_RDWR | O_NONBLOCK);
  result = tun_ask(tun, "wire0", IFF_TAP | IFF_NO_PI, &asked);
  printf("as another kind: %s\n", numbered(result));
  int other = open("/dev/net/tun", O_RDWR | O_NONBLOCK);
  result = tun_ask(tun, "wire0", IFF_TUN | IFF_NO_PI, &asked);
  printf("found again: %s\n", numbered(result));
  result = tun_ask(other, "wire0", IFF_TUN | IFF_NO_PI, &asked);
  printf("for two: %s\n", numbered(result));
  result = tun_ask(other, "lo", IFF_TUN | IFF_NO_PI, &asked);
  printf("that is no tunnel: %s\n", numbered(result));
  ioctl(tun, TUNSETPERSIST, 0);
  close(tun);
  strcpy(asked.ifr_name, "wire0");
  result = ioctl(far, SIOCGIFINDEX, &asked);
  printf("closed: %s\n", numbered(result));
  result = tun_ask(other, "tap%d", IFF_TAP, &asked);
  printf("one of frames: %s, %s\n", numbered(result), asked.ifr_name);
  ioctl(far, SIOCGIFHWADDR, &asked);
  printf("its kind: %d\n", asked.ifr_hwaddr.sa_family);
  const uint8_t chosen[6] = {2, 0, 0, 0, 0, 9};
  memcpy(asked.ifr_hwaddr.sa_data, chosen, sizeof chosen);
  result = ioctl(far, SIOCSIFHWADDR, &asked);
  memset(&asked.ifr_hwaddr, 0, sizeof asked.ifr_hwaddr);
  ioctl(far, SIOCGIFHWADDR, &asked);
  printf("its address is chosen: %s, %s\n", numbered(result), memcmp(asked.ifr_hwaddr.sa_data, chosen, 6) == 0 ? "yes" : "no");
  return 0;
}

/** What `poll` says of `fd` within a second, asked for all a reader may be told. */
static const char *news_of(int fd, int timeout) {
  struct pollfd slot = {.fd = fd, .events = POLLIN | POLLPRI};
  poll(&slot, 1, timeout);
  if (slot.revents == POLLIN) return "readable";
  if (slot.revents == (POLLIN | POLLPRI | POLLERR)) return "readable, and something new";
  return slot.revents == 0 ? "nothing" : "something else";
}

/** What is at the start of a file that stays open, without its last newline. */
static const char *read_anew(int fd) {
  static char text[256];
  ssize_t length = pread(fd, text, sizeof text - 1, 0);
  text[length <= 0 ? 0 : length - 1] = 0;
  for (char *at = text; *at != 0; at += 1) {
    if (*at == '\n') *at = ',';
  }
  return text;
}

/** Files of the kernel that say when they changed: the names, the mounts and a control group. */
static int kernel_news(void) {
  if (unshare(CLONE_NEWNS | CLONE_NEWUTS) != 0 || mount("none", "/", NULL, MS_REC | MS_PRIVATE, NULL) != 0) return 1;
  int name = open("/proc/sys/kernel/hostname", O_RDONLY);
  printf("the name: %s\n", news_of(name, 0));
  sethostname("another", 7);
  const char *said = news_of(name, 0);
  printf("another name: %s\n", said);
  said = news_of(name, 0);
  printf("again: %s\n", said);
  printf("it is: %s\n", read_anew(name));

  int mounts = open("/proc/self/mountinfo", O_RDONLY);
  printf("the mounts: %s\n", news_of(mounts, 0));
  int set = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLPRI | EPOLLET};
  int added = epoll_ctl(set, EPOLL_CTL_ADD, mounts, &event);
  printf("watched: %s\n", outcome(added));
  int found = epoll_wait(set, &event, 1, 0);
  printf("nothing yet: %d\n", found);
  mkdir("/tmp/news", 0755);
  mount("none", "/tmp/news", "tmpfs", 0, NULL);
  event.events = 0;
  found = epoll_wait(set, &event, 1, 1000);
  printf("one is mounted: %d, %x\n", found, event.events);
  found = epoll_wait(set, &event, 1, 0);
  printf("told once: %d\n", found);
  mount("none", "/tmp/news", NULL, MS_REMOUNT | MS_BIND | MS_RDONLY, NULL);
  said = news_of(mounts, 0);
  printf("one is made read-only: %s\n", said);
  umount("/tmp/news");
  said = news_of(mounts, 0);
  printf("one is taken away: %s\n", said);
  rmdir("/tmp/news");

  mkdir("/sys/fs/cgroup/news", 0755);
  int events = open("/sys/fs/cgroup/news/cgroup.events", O_RDONLY);
  printf("a group, not read yet: %s\n", news_of(events, 0));
  printf("it says: %s\n", read_anew(events));
  printf("read: %s\n", news_of(events, 0));
  int gate[2];
  if (pipe(gate) != 0) return 1;
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    char byte;
    int procs = open("/sys/fs/cgroup/news/cgroup.procs", O_WRONLY);
    if (write(procs, "0", 1) != 1) _exit(1);
    if (read(gate[0], &byte, 1) != 1) _exit(1);
    _exit(0);
  }
  struct pollfd slot = {.fd = events, .events = POLLPRI};
  poll(&slot, 1, 5000);
  said = news_of(events, 0);
  printf("a process is in it: %s\n", said);
  printf("it says: %s\n", read_anew(events));
  if (write(gate[1], "x", 1) != 1) return 1;
  int status = 0;
  waitpid(child, &status, 0);
  poll(&slot, 1, 5000);
  said = news_of(events, 0);
  printf("it ended with %d: %s\n", WEXITSTATUS(status), said);
  printf("it says: %s\n", read_anew(events));
  close(events);
  int removed = rmdir("/sys/fs/cgroup/news");
  printf("removed: %s\n", outcome(removed));
  return 0;
}

static int uts_namespace(int root) {
  char mine[64], other[64], want[64];
  ns_link("the link of a namespace", "/proc/self/ns/uts", "uts", mine, sizeof mine);
  ns_link("the one children are made in", "/proc/self/ns/pid_for_children", "pid", other, sizeof other);
  int first = open("/proc/self/ns/uts", O_RDONLY);
  struct stat st;
  fstat(first, &st);
  snprintf(want, sizeof want, "uts:[%lu]", (unsigned long)st.st_ino);
  printf("the file is the namespace: %s\n", strcmp(want, mine) == 0 ? "yes" : "no");
  long result = setns(first, CLONE_NEWNET);
  printf("into it as another kind: %ld %s\n", result, named(result));
  int plain = open("/proc/self/status", O_RDONLY);
  result = setns(plain, 0);
  printf("into a file that is none: %ld %s\n", result, named(result));
  close(plain);
  result = setns(-1, 0);
  printf("into no file: %ld %s\n", result, named(result));
  if (!root) {
    result = unshare(CLONE_NEWUTS);
    printf("a new one, for a user: %ld %s\n", result, named(result));
    result = setns(first, 0);
    printf("into one, for a user: %ld %s\n", result, named(result));
    return 0;
  }

  struct utsname before;
  uname(&before);
  int to_parent[2], to_child[2];
  if (pipe(to_parent) != 0 || pipe(to_child) != 0) return 1;
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    char byte = 0, its[64];
    result = unshare(CLONE_NEWUTS);
    printf("the child, in a new one: %ld, named %s\n", result, host_now(before.nodename));
    sethostname("inner", 5);
    printf("and renamed: %s\n", host_now(before.nodename));
    ssize_t length = readlink("/proc/self/ns/uts", its, sizeof its - 1);
    its[length < 0 ? 0 : length] = 0;
    printf("its link is another: %s\n", strcmp(its, mine) != 0 ? "yes" : "no");
    fflush(stdout);
    write(to_parent[1], &byte, 1);
    read(to_child[0], &byte, 1);
    printf("the child, renamed by the parent: %s\n", host_now(before.nodename));
    fflush(stdout);
    _exit(0);
  }
  char byte = 0, path[64];
  read(to_parent[0], &byte, 1);
  printf("the parent, meanwhile: %s\n", host_now(before.nodename));
  snprintf(path, sizeof path, "/proc/%d/ns/uts", (int)child);
  int theirs = open(path, O_RDONLY);
  result = setns(theirs, CLONE_NEWUTS);
  printf("into the child's: %ld, named %s\n", result, host_now(before.nodename));
  sethostname("both", 4);
  fflush(stdout);
  write(to_child[1], &byte, 1);
  waitpid(child, NULL, 0);
  printf("the child gone, the parent in it yet: %s\n", host_now(before.nodename));
  result = setns(first, 0);
  printf("back into the first: %ld, %s\n", result, host_now(before.nodename));
  return 0;
}
/* ptrace: a child whose calls, memory and signals its parent looks into and changes. */
#ifndef PTRACE_EVENT_STOP
#define PTRACE_EVENT_STOP 128
#endif

struct call_regs {
  long number;
  unsigned long args[3];
  long result;
};

/* The registers a system call uses, which is all that differs between the machines here. */
static int call_regs(pid_t pid, struct call_regs *call) {
#if defined(__riscv)
  /* pc in the place of x0, and then x1 to x31. */
  unsigned long regs[32];
#elif defined(__aarch64__)
  /* x0 to x30, sp, pc and pstate. */
  unsigned long regs[34];
#else
  struct user_regs_struct regs;
#endif
  struct iovec set = {&regs, sizeof regs};
  if (ptrace(PTRACE_GETREGSET, pid, (void *)1, &set) != 0 || set.iov_len != sizeof regs) return -1;
#if defined(__riscv)
  *call = (struct call_regs){(long)regs[17], {regs[10], regs[11], regs[12]}, (long)regs[10]};
#elif defined(__aarch64__)
  *call = (struct call_regs){(long)regs[8], {regs[0], regs[1], regs[2]}, (long)regs[0]};
#else
  *call = (struct call_regs){(long)regs.orig_rax, {regs.rdi, regs.rsi, regs.rdx}, (long)regs.rax};
#endif
  return 0;
}

static char traced_word[16] = "before";
static volatile int traced_signals;

static void count_traced(int signal) {
  (void)signal;
  traced_signals += 1;
}

static void traced_child(void) {
  signal(SIGUSR1, count_traced);
  ptrace(PTRACE_TRACEME, 0, 0, 0);
  raise(SIGSTOP);
  syscall(SYS_openat, AT_FDCWD, "/no/such/file", O_RDONLY);
  syscall(SYS_close, -1);
  raise(SIGUSR1);
  raise(SIGUSR2);
  pid_t made = fork();
  if (made == 0) _exit(7);
  int status = 0;
  while (waitpid(made, &status, 0) < 0 && errno == EINTR) {
  }
  int own = WIFEXITED(status) ? WEXITSTATUS(status) : 0;
  _exit(own + 10 * traced_signals + (strcmp(traced_word, "after!") == 0 ? 100 : 0));
}

/* Runs `pid` to where it is about to make call `number`; the call. */
static struct call_regs until_call(pid_t pid, long number) {
  struct call_regs call = {-1, {0}, 0};
  for (int entry = 1;; entry = !entry) {
    int status = 0;
    ptrace(PTRACE_SYSCALL, pid, 0, 0);
    if (waitpid(pid, &status, 0) != pid || !WIFSTOPPED(status) || WSTOPSIG(status) != (SIGTRAP | 0x80)) {
      printf("no system call: %x\n", status);
      exit(1);
    }
    call_regs(pid, &call);
    if (entry && call.number == number) return call;
  }
}

static int stop_of(pid_t pid) {
  int status = 0;
  if (waitpid(pid, &status, __WALL) != pid) return -1;
  return WIFSTOPPED(status) ? status >> 8 : -1 - status;
}

static int tracing(void) {
  int status = 0;
  pid_t pid = fork();
  if (pid == 0) traced_child();
  printf("stops itself: %d\n", stop_of(pid) == SIGSTOP);
  long options = PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEFORK | PTRACE_O_EXITKILL;
  printf("options: %ld\n", ptrace(PTRACE_SETOPTIONS, pid, 0, options));

  struct call_regs call = until_call(pid, SYS_openat);
  union {
    long word;
    char text[8];
  } peeked;
  errno = 0;
  peeked.word = ptrace(PTRACE_PEEKDATA, pid, call.args[1], 0);
  printf("opens at %d: %.8s (%d)\n", (int)call.args[0], peeked.text, errno);
  char name[16] = "";
  struct iovec to = {name, 14}, from = {(void *)call.args[1], 14};
  ssize_t count = process_vm_readv(pid, &to, 1, &from, 1, 0);
  printf("read %zd: %s\n", count, name);
  errno = 0;
  ptrace(PTRACE_PEEKDATA, pid, 8, 0);
  int peek = errno;
  from.iov_base = (void *)8;
  count = process_vm_readv(pid, &to, 1, &from, 1, 0);
  int read_errno = errno;
  printf("nothing there: %d, %zd %d\n", peek == EIO, count, read_errno == EFAULT);
  memcpy(peeked.text, "after!\0", 8);
  printf("changed: %ld\n", ptrace(PTRACE_POKEDATA, pid, traced_word, peeked.word));
  strcpy(name, "after");
  struct iovec there = {traced_word, 5};
  to.iov_len = 5;
  count = process_vm_writev(pid, &to, 1, &there, 1, 0);
  printf("written: %zd\n", count);
  ptrace(PTRACE_SYSCALL, pid, 0, 0);
  int stop = stop_of(pid);
  call_regs(pid, &call);
  printf("returns: %d, %ld\n", stop == (SIGTRAP | 0x80), call.result);
  call = until_call(pid, SYS_close);
  printf("closes: %d\n", (int)call.args[0]);

  siginfo_t info;
  ptrace(PTRACE_CONT, pid, 0, 0);
  stop = stop_of(pid);
  long got = ptrace(PTRACE_GETSIGINFO, pid, 0, &info);
  printf("signal: %d, %ld %d %d\n", stop == SIGUSR1, got, info.si_signo == SIGUSR1, info.si_pid == pid);
  ptrace(PTRACE_CONT, pid, 0, 0);
  printf("another: %d\n", stop_of(pid) == SIGUSR2);
  ptrace(PTRACE_CONT, pid, 0, SIGUSR1);

  printf("forks: %d\n", stop_of(pid) == (SIGTRAP | PTRACE_EVENT_FORK << 8));
  unsigned long made = 0;
  ptrace(PTRACE_GETEVENTMSG, pid, 0, &made);
  printf("the child stops: %d\n", stop_of((pid_t)made) == SIGSTOP);
  ptrace(PTRACE_CONT, pid, 0, 0);
  ptrace(PTRACE_CONT, (pid_t)made, 0, 0);
  pid_t ended = waitpid((pid_t)made, &status, __WALL);
  printf("the child ends: %d, %d\n", ended == (pid_t)made, WEXITSTATUS(status));
  stop = stop_of(pid);
  printf("told of it: %d\n", stop == SIGCHLD);
  ptrace(PTRACE_CONT, pid, 0, SIGCHLD);
  waitpid(pid, &status, 0);
  printf("ends: %d, %d\n", WIFEXITED(status), WEXITSTATUS(status));

  pid = fork();
  if (pid == 0) {
    for (;;) pause();
  }
  long seized = ptrace(PTRACE_SEIZE, pid, 0, 0);
  long running = ptrace(PTRACE_CONT, pid, 0, 0);
  printf("seized: %ld, runs: %ld %d\n", seized, running, errno == ESRCH);
  printf("again: %ld", ptrace(PTRACE_SEIZE, pid, 0, 0));
  printf(" %d\n", errno == EPERM);
  long interrupted = ptrace(PTRACE_INTERRUPT, pid, 0, 0);
  printf("interrupted: %ld, %d\n", interrupted, stop_of(pid) == (SIGTRAP | PTRACE_EVENT_STOP << 8));
  printf("detached: %ld\n", ptrace(PTRACE_DETACH, pid, 0, 0));
  kill(pid, SIGTERM);
  waitpid(pid, &status, 0);
  printf("ends by: %d\n", WIFSIGNALED(status) && WTERMSIG(status) == SIGTERM);
  return 0;
}

/* Breakpoints: the instruction that traps, and where the program counter is when it did. */
#if defined(__riscv)
/* c.ebreak, which fits over an instruction of any length. */
static const unsigned char breakpoint[] = {0x02, 0x90};
#define TRAP_NOW() __asm__ volatile(".option push\n.option norvc\nebreak\n.option pop")
#elif defined(__aarch64__)
static const unsigned char breakpoint[] = {0x00, 0x00, 0x20, 0xd4};
#define TRAP_NOW() __asm__ volatile("brk #0")
#else
static const unsigned char breakpoint[] = {0xcc};
#define TRAP_NOW() __asm__ volatile("int3")
#endif

/*
 * The first argument of the function `pid` stopped at the start of, which is at `at`, or -1 when
 * it is not there. The program counter is put there where the machine leaves it past the
 * breakpoint, and the argument becomes `next`.
 */
static long at_breakpoint(pid_t pid, unsigned long at, long next) {
#if defined(__riscv)
  unsigned long regs[32];
  unsigned long *pc = &regs[0], *argument = &regs[10];
  const unsigned long past = 0;
#elif defined(__aarch64__)
  unsigned long regs[34];
  unsigned long *pc = &regs[32], *argument = &regs[0];
  const unsigned long past = 0;
#else
  struct user_regs_struct regs;
  unsigned long *pc = (unsigned long *)&regs.rip, *argument = (unsigned long *)&regs.rdi;
  const unsigned long past = sizeof breakpoint;
#endif
  struct iovec set = {&regs, sizeof regs};
  if (ptrace(PTRACE_GETREGSET, pid, (void *)1, &set) != 0 || *pc != at + past) return -1;
  long value = (long)*argument;
  *pc = at;
  *argument = (unsigned long)next;
  return ptrace(PTRACE_SETREGSET, pid, (void *)1, &set) == 0 ? value : -1;
}

/* Whether the signal says where it came from as the machine does. */
static int says_breakpoint(pid_t pid, unsigned long at) {
  siginfo_t info;
  if (ptrace(PTRACE_GETSIGINFO, pid, 0, &info) != 0 || info.si_signo != SIGTRAP) return 0;
#if defined(__x86_64__)
  (void)at;
  return info.si_code == SI_KERNEL;
#else
  return info.si_code == TRAP_BRKPT && (unsigned long)info.si_addr == at;
#endif
}

static volatile long marked_sum;
__attribute__((noinline)) static void marked(long value) { marked_sum += value * 3; }
__attribute__((noinline)) static void marked_too(long value) { marked_sum += value * 5; }

static void breakpoint_child(void) {
  /* Often enough for a machine that translates code to have translated these. */
  for (long i = 0; i < 100000; i++) {
    marked(i);
    marked_too(i);
  }
  marked_sum = 0;
  ptrace(PTRACE_TRACEME, 0, 0, 0);
  raise(SIGSTOP);
  marked(1);
  marked_too(1);
  marked(1);
  _exit((int)marked_sum);
}

static void leave_by_signal(int signal) { _exit(signal == SIGTRAP ? 5 : 6); }

static int breakpoints(void) {
  int status = 0;
  pid_t pid = fork();
  if (pid == 0) breakpoint_child();
  printf("stops itself: %d\n", stop_of(pid) == SIGSTOP);
  unsigned long at = (unsigned long)marked;
  union {
    long word;
    unsigned char bytes[8];
  } old, planted;
  errno = 0;
  old.word = planted.word = ptrace(PTRACE_PEEKTEXT, pid, at, 0);
  printf("code: %d\n", errno == 0 && memcmp(old.bytes, (void *)at, 8) == 0);
  memcpy(planted.bytes, breakpoint, sizeof breakpoint);
  printf("planted: %ld\n", ptrace(PTRACE_POKETEXT, pid, at, planted.word));
  printf("only there: %d\n", memcmp(old.bytes, (void *)at, 8) == 0);
  ptrace(PTRACE_CONT, pid, 0, 0);
  int stop = stop_of(pid);
  printf("hit: %d, says so: %d\n", stop == SIGTRAP, says_breakpoint(pid, at));
  printf("called with: %ld\n", at_breakpoint(pid, at, 2));
  unsigned long floats[128];
  struct iovec set = {floats, sizeof floats};
  long got = ptrace(PTRACE_GETREGSET, pid, (void *)2, &set);
  long put = ptrace(PTRACE_SETREGSET, pid, (void *)2, &set);
  printf("floating-point registers: %ld %ld\n", got, put);
  printf("taken away: %ld\n", ptrace(PTRACE_POKETEXT, pid, at, old.word));

  /* The other through the file of the memory, which a page that is only read does not stop. */
  char name[64];
  snprintf(name, sizeof name, "/proc/%d/mem", (int)pid);
  int memory = open(name, O_RDWR | O_CLOEXEC);
  unsigned long other = (unsigned long)marked_too;
  ssize_t count = pread(memory, old.bytes, 8, (off_t)other);
  printf("memory read: %zd %d\n", count, memcmp(old.bytes, (void *)other, 8) == 0);
  count = pwrite(memory, breakpoint, sizeof breakpoint, (off_t)other);
  printf("memory written: %d\n", count == (ssize_t)sizeof breakpoint);
  count = pread(memory, planted.bytes, 8, 8);
  int failed = errno;
  printf("nothing there: %zd %d\n", count, failed == EIO);
  ptrace(PTRACE_CONT, pid, 0, 0);
  stop = stop_of(pid);
  printf("hit: %d, says so: %d\n", stop == SIGTRAP, says_breakpoint(pid, other));
  printf("called with: %ld\n", at_breakpoint(pid, other, 4));
  lseek(memory, (off_t)other, SEEK_SET);
  count = write(memory, old.bytes, 8);
  printf("restored: %zd, now at %d\n", count, lseek(memory, 0, SEEK_CUR) == (off_t)other + 8);
  ptrace(PTRACE_CONT, pid, 0, 0);
  waitpid(pid, &status, 0);
  printf("ends: %d, %d\n", WIFEXITED(status), WEXITSTATUS(status));
  printf("its memory is gone: %zd\n", pread(memory, old.bytes, 8, (off_t)other));
  close(memory);

  pid = fork();
  if (pid == 0) {
    struct rlimit none = {0, 0};
    setrlimit(RLIMIT_CORE, &none);
    TRAP_NOW();
    _exit(0);
  }
  waitpid(pid, &status, 0);
  printf("with no tracer it ends: %d\n", WIFSIGNALED(status) && WTERMSIG(status) == SIGTRAP);
  pid = fork();
  if (pid == 0) {
    signal(SIGTRAP, leave_by_signal);
    TRAP_NOW();
    _exit(0);
  }
  waitpid(pid, &status, 0);
  printf("or a handler runs: %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : -1);

  /* Its own memory through the file: the code of this program is not written by a store. */
  memory = open("/proc/self/mem", O_RDWR | O_CLOEXEC);
  marked_sum = 0;
  long seven = 7;
  count = pwrite(memory, &seven, sizeof seven, (off_t)(unsigned long)&marked_sum);
  printf("its own: %zd %ld\n", count, marked_sum);
  count = pread(memory, &seven, 4, (off_t)at);
  printf("its own code: %zd %d\n", count, memcmp(&seven, (void *)at, 4) == 0);
  close(memory);
  return 0;
}
/*
 * What a program may do with each of its pages. The handler allows what was refused and
 * returns, and the instruction is made again from the start.
 */
static volatile long told_at;
static volatile int told_code, told_signal, told_times;
static char *volatile allowed_page;
static volatile int allowed_as;

static void allows(int signal, siginfo_t *info, void *context) {
  (void)context;
  told_at = (long)info->si_addr;
  told_code = info->si_code;
  told_signal = signal;
  told_times += 1;
  if (allowed_page == NULL || told_times > 9) _exit(99);
  mprotect(allowed_page, 4096, allowed_as);
}

static const char *told_as(void) {
  if (told_signal == SIGSEGV && told_code == SEGV_ACCERR) return "SEGV_ACCERR";
  if (told_signal == SIGSEGV && told_code == SEGV_MAPERR) return "SEGV_MAPERR";
  if (told_signal == SIGBUS && told_code == BUS_ADRERR) return "BUS_ADRERR";
  return "something else";
}

/* `page` is `now` from here on, and `then` once the handler ran. */
static void guards(char *page, int now, int then) {
  mprotect(page, 4096, now);
  allowed_page = page;
  allowed_as = then;
  told_times = 0;
}

static const int may_read = PROT_READ, may_write = PROT_READ | PROT_WRITE, may_run = PROT_READ | PROT_EXEC;

static char *anonymous(int pages, int prot) {
  return mmap(NULL, pages * 4096, prot, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
}

/* How a child that does `work` with `page` ends. */
static const char *ends_by(void (*work)(char *), char *page) {
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    signal(SIGSEGV, SIG_DFL);
    signal(SIGBUS, SIG_DFL);
    work(page);
    _exit(0);
  }
  int status;
  waitpid(child, &status, 0);
  if (!WIFSIGNALED(status)) return "it does not";
  return WTERMSIG(status) == SIGSEGV ? "SIGSEGV" : WTERMSIG(status) == SIGBUS ? "SIGBUS" : "another signal";
}

static void stores_to(char *page) { *(volatile char *)page = 1; }

__attribute__((noinline)) static long descends(long depth) {
  volatile char room[1024];
  room[depth % 1024] = (char)depth;
  return depth < 0 ? room[7] : descends(depth + 1) + room[3];
}

static void runs_out(char *page) { *(volatile long *)page = descends(1); }

/* A thread whose stack runs out finds the guard below it, on another stack. */
static char *stack_low;
static sigjmp_buf out_of_stack;

static void ran_out(int signal, siginfo_t *info, void *context) {
  (void)signal, (void)context;
  told_at = (long)info->si_addr;
  told_code = info->si_code;
  siglongjmp(out_of_stack, 1);
}

static void *fills_its_stack(void *arg) {
  static char other[65536];
  stack_t stack = {.ss_sp = other, .ss_size = sizeof other};
  struct sigaction act = {.sa_sigaction = ran_out, .sa_flags = SA_SIGINFO | SA_ONSTACK}, old;
  pthread_attr_t attr;
  size_t size;
  void *low;
  pthread_getattr_np(pthread_self(), &attr);
  pthread_attr_getstack(&attr, &low, &size);
  pthread_attr_destroy(&attr);
  stack_low = low;
  sigemptyset(&act.sa_mask);
  sigaltstack(&stack, NULL);
  sigaction(SIGSEGV, &act, &old);
  if (sigsetjmp(out_of_stack, 1) == 0) *(volatile long *)arg = descends(1);
  sigaction(SIGSEGV, &old, NULL);
  stack.ss_flags = SS_DISABLE;
  sigaltstack(&stack, NULL);
  return NULL;
}

/* A function that does nothing and returns, as bytes. */
#if defined(__riscv)
static const uint32_t returns[] = {0x00008067};
#elif defined(__aarch64__)
static const uint32_t returns[] = {0xd65f03c0};
#else
static const uint32_t returns[] = {0xc3c3c3c3};
#endif

static const char *errno_of(long result) {
  if (result >= 0) return "ok";
  switch (errno) {
    case EFAULT: return "EFAULT";
    case EINVAL: return "EINVAL";
    case ENOMEM: return "ENOMEM";
    case EACCES: return "EACCES";
    default: return "another error";
  }
}

/* The access a line of /proc/self/maps says `page` has, until the next question. */
static const char *shown_as(const char *page) {
  static char found[5];
  char line[512];
  FILE *maps = fopen("/proc/self/maps", "r");
  strcpy(found, "none");
  while (maps != NULL && fgets(line, sizeof line, maps) != NULL) {
    unsigned long from, to;
    char access[5];
    if (sscanf(line, "%lx-%lx %4s", &from, &to, access) != 3) continue;
    if ((unsigned long)page >= from && (unsigned long)page < to) strcpy(found, access);
  }
  if (maps != NULL) fclose(maps);
  return found;
}

static int protect(void) {
  struct sigaction act = {.sa_sigaction = allows, .sa_flags = SA_SIGINFO};
  sigemptyset(&act.sa_mask);
  sigaction(SIGSEGV, &act, NULL);
  sigaction(SIGBUS, &act, NULL);
  char *page = anonymous(4, may_write);
  long result;

  /* Each width of store, load and atomic instruction. */
  guards(page, may_read, may_write);
  *(volatile int *)(page + 12) = 7;
  printf("a store to a page that is only read: %s at byte %ld, and once it is allowed the page holds %d\n", told_as(),
         told_at - (long)page, *(volatile int *)(page + 12));
  int times = 0;
  guards(page, may_read, may_write);
  *(volatile char *)(page + 1) = 1;
  times += told_times;
  guards(page, may_read, may_write);
  *(volatile short *)(page + 2) = 2;
  times += told_times;
  guards(page, may_read, may_write);
  *(volatile long *)(page + 16) = 3;
  times += told_times;
  guards(page, may_read, may_write);
  *(volatile float *)(page + 24) = 4;
  times += told_times;
  guards(page, may_read, may_write);
  *(volatile double *)(page + 32) = 5;
  times += told_times;
  printf("of 1, 2 and 8 bytes, a float and a double: %d faults, %d %d %ld %g %g\n", times, page[1],
         *(short *)(page + 2), *(long *)(page + 16), *(float *)(page + 24), *(double *)(page + 32));
  guards(page, may_read, may_write);
  int had = atomic_fetch_add((_Atomic int *)(page + 12), 10);
  printf("an atomic addition: %d fault, it was %d and is %d\n", told_times, had, *(volatile int *)(page + 12));
  long expected = 3;
  guards(page, may_read, may_write);
  int swapped = atomic_compare_exchange_strong((_Atomic long *)(page + 16), &expected, 30);
  printf("an atomic exchange: %d fault, done: %d, now %ld\n", told_times, swapped, *(volatile long *)(page + 16));
  guards(page, PROT_NONE, may_read);
  int held = *(volatile int *)(page + 12);
  printf("a load of a page with no access: %s at byte %ld, and it still holds %d\n", told_as(), told_at - (long)page,
         held);
  guards(page, PROT_NONE, may_read);
  double wide = *(volatile double *)(page + 32);
  printf("of a double: %d fault, %g\n", told_times, wide);
  guards(page, PROT_WRITE, may_read);
  held = *(volatile int *)(page + 12);
  printf("a page that may be written may be read: %d faults, %d\n", told_times, held);

  /* One access over the end of a page, the next of which is another thing. */
  guards(page + 4096, may_read, may_write);
  mprotect(page, 4096, may_write);
  long both = 0x1122334455667788;
  memset(page + 4088, 0, 16);
  guards(page + 4096, may_read, may_write);
  *(volatile long __attribute__((aligned(1))) *)(page + 4092) = both;
  long is;
  memcpy(&is, page + 4092, 8);
  printf("a store over the end of a page into one that is only read: %d fault, in the second: %s, whole: %s\n",
         told_times, told_at >= (long)page + 4096 ? "yes" : "no", is == both ? "yes" : "no");

  /* A loop that ran long before its page was taken. */
  long sum = 0;
  told_times = 0;
  for (int round = 0; round < 200000; round += 1) {
    if (round == 150000) guards(page, may_read, may_write);
    *(volatile long *)(page + 64 + round % 8 * 8) = round;
    sum += *(volatile long *)(page + 64 + round % 8 * 8);
  }
  printf("in a loop: %d fault, and the sum is %s\n", told_times, sum == 19999900000 ? "right" : "wrong");

  /* Instructions. */
  memcpy(page + 8192, returns, sizeof returns);
  __builtin___clear_cache(page + 8192, page + 8192 + sizeof returns);
  void (*function)(void) = (void (*)(void))(page + 8192);
  guards(page + 8192, may_write, may_run);
  function();
  printf("a call into a page that is not for running: %s at byte %ld, and then it returned\n", told_as(),
         told_at - (long)page - 8192);
  mprotect(page + 8192, 4096, may_read);
  guards(page + 8192, may_read, may_run);
  for (int round = 0; round < 50000; round += 1) {
    function();
    if (round == 40000) mprotect(page + 8192, 4096, may_read);
  }
  printf("taken from a function that ran often: %d faults\n", told_times);

  /* What ends a program. */
  static const char literal[] = "text";
  printf("a child that stores to a constant: %s\n", ends_by(stores_to, (char *)literal));
  mprotect(page, 4096, may_read);
  printf("to a page its parent made only readable: %s\n", ends_by(stores_to, page));
  printf("whose stack runs out: %s\n", ends_by(runs_out, page + 4096));
  pthread_t thread;
  pthread_create(&thread, NULL, fills_its_stack, page + 4096);
  pthread_join(thread, NULL);
  /* Not the code: a guard of glibc's is a mapping with no access or, since 2.42, MADV_GUARD_INSTALL's. */
  printf("a thread whose stack runs out: a fault below its stack: %s\n",
         told_at < (long)stack_low && told_at >= (long)stack_low - 4096 ? "yes" : "no");

  /* Calls with memory the program may not use so. */
  int fd = open("/dev/zero", O_RDONLY);
  result = read(fd, page, 16);
  printf("read into a page that is only read: %s\n", errno_of(result));
  mprotect(page, 4096, PROT_NONE);
  result = read(fd, page, 16);
  printf("into one with no access: %s", errno_of(result));
  int pipe_[2];
  if (pipe(pipe_) != 0) return 1;
  result = write(pipe_[1], page, 16);
  printf(", a write from it: %s", errno_of(result));
  result = open(page, O_RDONLY);
  printf(", a name there: %s\n", errno_of(result));
  mprotect(page, 4096, may_read);
  struct iovec from = {(char *)literal, 4}, to = {page, 4};
  result = process_vm_writev(getpid(), &from, 1, &to, 1, 0);
  printf("process_vm_writev to a page that is only read: %s\n", errno_of(result));
  int memory = open("/proc/self/mem", O_RDWR);
  result = pwrite(memory, "done", 4, (off_t)(long)page);
  printf("/proc/self/mem does: %ld, %.4s\n", result, page);
  close(memory);

  /* mprotect itself, and what the address space looks like. */
  /* A C library may round the address, so the kernel is asked itself. */
  result = syscall(SYS_mprotect, page + 1, 4096, may_read);
  printf("mprotect of no page's start: %s", errno_of(result));
  result = mprotect(page, 4096, 0x40);
  printf(", of no such access: %s", errno_of(result));
  munmap(page + 12288, 4096);
  result = mprotect(page + 8192, 8192, may_read);
  printf(", of what is not all mapped: %s\n", errno_of(result));
  mprotect(page + 4096, 4096, may_write);
  mprotect(page + 8192, 4096, may_run);
  printf("in /proc/self/maps: %s", shown_as(page));
  printf(" %s", shown_as(page + 4096));
  printf(" %s", shown_as(page + 8192));
  printf(" %s", shown_as(page + 12288));
  /* Some linkers put constants beside the code, where they may be run. */
  printf(", a constant may be written: %s", shown_as(literal)[1] == 'w' ? "yes" : "no");
  printf(", code %s", shown_as((const char *)protect));
  printf(", the stack %s\n", shown_as((const char *)&result));
  char *moved = mremap(page, 4096, 8 * 4096, MREMAP_MAYMOVE);
  guards(moved, may_read, may_write);
  moved[1] = 1;
  printf("moved by mremap and longer: still only read: %s\n", told_times == 1 ? "yes" : "no");
  result = read(fd, moved + 4096, 16);
  printf("and so is what was added: %s\n", errno_of(result));

  /* A file shorter than its mapping. */
  char name[] = "/tmp/protect-XXXXXX";
  int file = mkstemp(name);
  if (write(file, "abc", 3) != 3) return 1;
  char *of_file = mmap(NULL, 3 * 4096, may_write, MAP_SHARED, file, 0);
  printf("after the end of a file, on its last page: %d", of_file[4095]);
  printf(", on the next: %s\n", ends_by(stores_to, of_file + 4096));
  if (ftruncate(file, 2 * 4096) != 0) return 1;
  of_file[4096] = 9;
  printf("the file made longer: %d", of_file[4096]);
  printf(", and no further: %s\n", ends_by(stores_to, of_file + 8192));
  int reads = open(name, O_RDONLY);
  char *seen = mmap(NULL, 4096, may_read, MAP_SHARED, reads, 0);
  result = mprotect(seen, 4096, may_write);
  printf("a shared mapping of a file open for reading, made writable: %s\n", errno_of(result));
  seen = mmap(NULL, 4096, may_read, MAP_PRIVATE, reads, 0);
  result = mprotect(seen, 4096, may_write);
  printf("a private one: %s\n", errno_of(result));
  unlink(name);

  /* A mapping that grows down. */
  char *room = anonymous(1024, PROT_NONE);
  munmap(room, 1024 * 4096);
  char *grows = mmap(room + 1020 * 4096, 4096, may_write,
                     MAP_PRIVATE | MAP_ANONYMOUS | MAP_GROWSDOWN | MAP_FIXED, -1, 0);
  told_times = 0;
  allowed_page = NULL;
  for (int below = 1; below <= 64; below += 1) grows[-below * 4096] = 1;
  printf("a mapping that grows down: %d faults\n", told_times);
  return 0;
}

/*
 * Files that change while they are mapped, and shared mappings that move. Whoever has a file
 * mapped loses what it loses, at once, and finds what it gains.
 */
static void reads_of(char *page) { (void)*(volatile char *)page; }

/* `length` bytes of `of` mapped shared, to be written. */
static char *shared_of(int of, size_t length, off_t from) {
  return mmap(NULL, length, may_write, MAP_SHARED, of, from);
}

static int mapped_files(void) {
  int status;
  char name[] = "/tmp/mapped-XXXXXX";
  int file = mkstemp(name);
  char page[4096];
  for (int index = 0; index < 4; index += 1) {
    memset(page, 'a' + index, sizeof page);
    if (write(file, page, sizeof page) != sizeof page) return 1;
  }

  /* Cut inside of its second page. */
  char *all = shared_of(file, 4 * 4096, 0);
  char *own = mmap(NULL, 4 * 4096, may_write, MAP_PRIVATE, file, 0);
  char *seen = mmap(NULL, 4 * 4096, may_read, MAP_PRIVATE, file, 0);
  own[3 * 4096] = '!';
  all[4096 + 200] = 'x';
  int go[2], done[2];
  if (pipe(go) != 0 || pipe(done) != 0) return 1;
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    if (read(go[0], page, 1) != 1) _exit(1);
    page[0] = all[4096 + 99];
    page[1] = all[4096 + 100] == 0 && all[2 * 4096 - 1] == 0 ? '0' : '-';
    page[2] = seen[4096 + 100] == 0 ? '0' : '-';
    if (write(done[1], page, 3) != 3) _exit(1);
    all[2 * 4096] = 1;
    _exit(0);
  }
  if (ftruncate(file, 4096 + 100) != 0) return 1;
  if (write(go[1], "x", 1) != 1 || read(done[0], page, 3) != 3) return 1;
  waitpid(child, &status, 0);
  printf("another process after the cut: %.3s, and past it %s\n", page,
         WIFSIGNALED(status) && WTERMSIG(status) == SIGBUS ? "SIGBUS" : "nothing");
  printf("the last byte there is %c, the next %d and %d\n", all[4096 + 99], all[4096 + 100], seen[4096 + 100]);
  printf("past the cut: shared %s", ends_by(reads_of, all + 2 * 4096));
  printf(", private %s", ends_by(reads_of, seen + 2 * 4096));
  printf(", private and written %s\n", ends_by(reads_of, own + 3 * 4096));
  /* To a pipe: a file that is written from itself may grow before the bytes are looked for. */
  long result = write(go[1], all + 2 * 4096, 16);
  printf("a call given what is past it: %s\n", errno_of(result));

  /* Longer again: what was there is not. */
  if (ftruncate(file, 4 * 4096) != 0) return 1;
  printf("made longer: %d %d %d %d\n", all[2 * 4096], all[3 * 4096 + 5], seen[2 * 4096], own[3 * 4096]);
  all[3 * 4096] = 'z';
  msync(all, 4 * 4096, MS_SYNC);
  result = pread(file, page, 2, 3 * 4096);
  printf("written through it: %ld %c %d\n", result, page[0], page[1]);

  /* Another open that empties it. */
  close(open(name, O_RDWR | O_TRUNC));
  printf("emptied by another: %s\n", ends_by(reads_of, all));
  munmap(all, 4 * 4096);
  munmap(own, 4 * 4096);
  munmap(seen, 4 * 4096);

  /* The mapping outlasts the descriptor and the name. */
  if (ftruncate(file, 4 * 4096) != 0) return 1;
  int again = open(name, O_RDONLY);
  all = shared_of(file, 4 * 4096, 0);
  close(file);
  unlink(name);
  for (int fd = 400; fd < 1024; fd += 1) close(fd);
  strcpy(all + 4096, "kept");
  munmap(all, 2 * 4096);
  result = pread(again, page, 5, 4096);
  printf("its descriptor closed: %ld %s\n", result, page);
  munmap(all + 2 * 4096, 2 * 4096);
  close(again);

  /* A hole in the middle of a mapping leaves both ends the file's. */
  file = mkstemp(strcpy(name, "/tmp/mapped-XXXXXX"));
  if (ftruncate(file, 8 * 4096) != 0) return 1;
  all = shared_of(file, 3 * 4096, 0);
  munmap(all + 4096, 4096);
  all[0] = '1';
  all[2 * 4096] = '3';
  msync(all, 4096, MS_SYNC);
  msync(all + 2 * 4096, 4096, MS_SYNC);
  page[0] = page[1] = 0;
  result = pread(file, page, 1, 0) + pread(file, page + 1, 1, 2 * 4096);
  printf("around a hole: %ld %.2s\n", result, page);
  munmap(all, 3 * 4096);

  /* What was written to the file shows after MS_INVALIDATE. */
  all = shared_of(file, 4096, 0);
  if (pwrite(file, "new", 3, 100) != 3) return 1;
  result = msync(all, 4096, MS_INVALIDATE);
  printf("written to the file: %s %.3s\n", errno_of(result), all + 100);

  /* A shared mapping grows, and moves to where it is told. */
  strcpy(all + 200, "moves");
  char *longer = mremap(all, 4096, 3 * 4096, MREMAP_MAYMOVE);
  printf("longer: %s", longer == MAP_FAILED ? "no" : longer + 200);
  strcpy(longer + 2 * 4096, "more");
  result = msync(longer, 3 * 4096, MS_SYNC);
  result = pread(file, page, 5, 2 * 4096);
  printf(", its end in the file: %s\n", page);
  char *room = mmap(NULL, 8 * 4096, may_write, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  char *moved = mremap(longer, 3 * 4096, 3 * 4096, MREMAP_MAYMOVE | MREMAP_FIXED, room + 4096);
  printf("moved: %d %s %s", moved == room + 4096, moved + 200, moved + 2 * 4096);
  moved[1] = 'm';
  msync(moved, 4096, MS_SYNC);
  result = pread(file, page, 1, 1);
  printf(", still the file's: %c, where it was: %s\n", page[0], ends_by(reads_of, longer));
  char *over = mmap(room + 5 * 4096, 4096, may_write, MAP_SHARED | MAP_FIXED, file, 2 * 4096);
  printf("mapped over shared memory: %d %s\n", over == room + 5 * 4096, over == MAP_FAILED ? "" : over);
  munmap(room, 8 * 4096);

  /* Its pages in another order. */
  for (int index = 0; index < 4; index += 1)
    if (pwrite(file, &"0123"[index], 1, index * 4096) != 1) return 1;
  all = shared_of(file, 4 * 4096, 0);
  for (int index = 0; index < 4; index += 1) {
    if (syscall(SYS_remap_file_pages, all + index * 4096, 4096, 0, 3 - index, 0) != 0) printf("not remapped\n");
  }
  printf("turned around: %c%c%c%c\n", all[0], all[4096], all[2 * 4096], all[3 * 4096]);
  result = syscall(SYS_remap_file_pages, all, 4096, 1, 0, 0);
  printf("remap_file_pages with a protection: %s", errno_of(result));
  result = syscall(SYS_remap_file_pages, page, 4096, 0, 0, 0);
  printf(", of memory that is no file's: %s\n", errno_of(result));
  munmap(all, 4 * 4096);

  /* Shared memory with no file grows too, but has nothing there. */
  all = mmap(NULL, 4096, may_write, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  strcpy(all, "nobody's");
  longer = mremap(all, 4096, 2 * 4096, MREMAP_MAYMOVE);
  printf("shared memory with no file: %s, past its end %s\n", longer == MAP_FAILED ? "no" : longer,
         ends_by(reads_of, longer + 4096));
  munmap(longer, 2 * 4096);

  /* The seal against writing waits for the mappings that write. */
  int sealed = (int)syscall(SYS_memfd_create, "sealed", 2u);
  if (ftruncate(sealed, 4096) != 0) return 1;
  all = shared_of(sealed, 4096, 0);
  result = fcntl(sealed, 1033, 8);
  printf("sealed while it is mapped: %s", result < 0 && errno == EBUSY ? "EBUSY" : "another result");
  mprotect(all, 4096, may_read);
  result = fcntl(sealed, 1033, 8);
  printf(", only to be read by now: %s", result < 0 && errno == EBUSY ? "EBUSY" : "another result");
  munmap(all, 4096);
  result = fcntl(sealed, 1033, 8);
  printf(", no more: %ld", result);
  all = shared_of(sealed, 4096, 0);
  printf(", mapped again: %s\n", all == MAP_FAILED && errno == EPERM ? "EPERM" : "another result");

  /* A segment at an address the program says. */
  int segment = shmget(IPC_PRIVATE, 2 * 4096, IPC_CREAT | 0600);
  char *first = shmat(segment, NULL, 0);
  strcpy(first, "segment");
  shmdt(first);
  char *at = shmat(segment, first + 100, SHM_RND);
  printf("attached where it was: %d %s", at == first, at);
  char *twice = shmat(segment, first + 100, 0);
  printf(", at no page's start: %s", twice == (char *)-1 && errno == EINVAL ? "EINVAL" : "another result");
  twice = shmat(segment, first, 0);
  printf(", where it is: %s", twice == (char *)-1 && errno == EINVAL ? "EINVAL" : "another result");
  twice = shmat(segment, first, SHM_REMAP);
  printf(", over it: %d %s\n", twice == first, twice);
  shmctl(segment, IPC_RMID, NULL);
  shmdt(twice);
  return 0;
}

#ifndef SYS_mseal
#define SYS_mseal 462
#endif

static long seal(void *at, size_t length, unsigned long flags) { return syscall(SYS_mseal, at, length, flags); }

/* `mseal`: what is mapped stays as it is. */
static int seals(void) {
  const size_t page = 4096;
  const int both = PROT_READ | PROT_WRITE, own = MAP_PRIVATE | MAP_ANONYMOUS;
  char *at = mmap(NULL, 8 * page, both, own, -1, 0);
  char *other = mmap(NULL, 4 * page, both, own, -1, 0);
  strcpy(at + page, "kept");
  printf("mseal with flags: %s", named(seal(at, page, 1)));
  printf(", of no page's start: %s", named(seal(at + 1, page, 0)));
  printf(", of nothing: %s", named(seal(at, 0, 0)));
  munmap(at + 6 * page, page);
  printf(", over a hole: %s", named(seal(at + 4 * page, 4 * page, 0)));
  printf(", of two pages: %s", named(seal(at + page, 2 * page, 0)));
  printf(", again: %s\n", named(seal(at + page, 2 * page, 0)));
  printf("munmap: %s", named(munmap(at + page, page)));
  printf(", of more: %s", named(munmap(at, 4 * page)));
  printf(", mprotect: %s", named(mprotect(at + page, page, PROT_READ)));
  printf(", mremap longer: %s", named((long)mremap(at + page, 2 * page, 3 * page, MREMAP_MAYMOVE)));
  printf(", shorter: %s", named((long)mremap(at + page, 2 * page, page, 0)));
  printf(", elsewhere: %s", named((long)mremap(at + page, page, page, MREMAP_MAYMOVE | MREMAP_FIXED, other)));
  printf(", over it: %s", named((long)mremap(other, page, page, MREMAP_MAYMOVE | MREMAP_FIXED, at + page)));
  printf(", mmap over it: %s\n", named((long)mmap(at + page, page, both, own | MAP_FIXED, -1, 0)));
  printf("it holds: %s, and may be written: ", at + page);
  strcpy(at + page, "new");
  printf("%s", at + page);
  printf(", and given back: %s", named(madvise(at + page, page, MADV_DONTNEED)));
  printf(", then it holds %d\n", at[page]);
  strcpy(other, "constant");
  mprotect(other, 2 * page, PROT_READ);
  seal(other, page, 0);
  printf("what is only read, given back: %s", named(madvise(other, page, MADV_DONTNEED)));
  printf(", freed: %s", named(madvise(other, page, MADV_FREE)));
  printf(", and not sealed: %s", named(madvise(other + page, page, MADV_DONTNEED)));
  printf(", it holds: %s\n", other);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    printf("in a child: %s", named(munmap(at + page, page)));
    printf(", the page beside it: %s\n", named(munmap(at, page)));
    fflush(stdout);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  char *heap = (char *)syscall(SYS_brk, 0);
  syscall(SYS_brk, heap + 4 * page);
  heap += -(uintptr_t)heap % page;
  printf("of the heap: %s", named(seal(heap, page, 0)));
  long before = syscall(SYS_brk, 0);
  printf(", which gets no shorter: %s\n", syscall(SYS_brk, heap) == before ? "yes" : "no");
  return 0;
}

enum { QUERY = 0, GLOBAL = 1, PRIVATE = 8, REGISTER_PRIVATE = 16, SYNC_CORE = 32, REGISTER_SYNC_CORE = 64 };

static long barrier(int command, unsigned flags) { return syscall(SYS_membarrier, command, flags, 0); }

enum { ROUNDS = 300 };
static volatile int mine, theirs;
static int saw_mine[ROUNDS], saw_theirs[ROUNDS];
static atomic_int at_round, done_round;

/* The side that is often taken has no fence, only an order the compiler keeps. */
static void *without_fence(void *none) {
  for (int round = 0; round < ROUNDS; round++) {
    while (atomic_load(&at_round) <= round) {
    }
    theirs = 1;
    atomic_signal_fence(memory_order_seq_cst);
    saw_mine[round] = mine;
    atomic_store(&done_round, round + 1);
  }
  return none;
}

/* `membarrier`: a fence for the other threads of the process, where they are. */
static int barriers(void) {
  const long wanted = GLOBAL | PRIVATE | REGISTER_PRIVATE;
  long known = barrier(QUERY, 0);
  printf("the commands there are: %s", (known & wanted) == wanted ? "global, private and its registration" : "fewer");
  printf(", with flags: %s", named(barrier(QUERY, 1)));
  printf(", one there is not: %s\n", named(barrier(1 << 20, 0)));
  printf("private before it is registered for: %s", named(barrier(PRIVATE, 0)));
  printf(", registered: %s", named(barrier(REGISTER_PRIVATE, 0)));
  printf(", private: %s", named(barrier(PRIVATE, 0)));
  printf(", global: %s\n", named(barrier(GLOBAL, 0)));
  printf("for code, not registered for: %s", named(barrier(SYNC_CORE, 0)));
  printf(", registered: %s", named(barrier(REGISTER_SYNC_CORE, 0)));
  printf(", done: %s\n", named(barrier(SYNC_CORE, 0)));
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    printf("in a child: %s\n", named(barrier(PRIVATE, 0)));
    fflush(stdout);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  pthread_t other;
  pthread_create(&other, NULL, without_fence, NULL);
  int neither = 0;
  for (int round = 0; round < ROUNDS; round++) {
    mine = theirs = 0;
    atomic_store(&at_round, round + 1);
    mine = 1;
    barrier(PRIVATE, 0);
    saw_theirs[round] = theirs;
    while (atomic_load(&done_round) <= round) {
    }
    neither += !saw_mine[round] && !saw_theirs[round];
  }
  pthread_join(other, NULL);
  printf("rounds in which neither thread saw the other: %d\n", neither);
  return 0;
}

enum { PAGES = 8, PAGE_BYTES = 4096 };
static int faults_fd;
static char *watched;
static char filler[PAGE_BYTES] __attribute__((aligned(4096)));
/* What the thread that sees to the faults was told and did, for the first to say. */
static struct { int page, writes, protected, thread; long done; } told[16];
static atomic_int tells;
static int fault_waits_for;
static volatile sig_atomic_t came;

static void on_came(int signal) {
  (void)signal;
  came = 1;
}

static long put_page(int page, char with, unsigned long mode) {
  memset(filler, with, sizeof filler);
  struct uffdio_copy copy = {.dst = (uintptr_t)watched + page * PAGE_BYTES, .src = (uintptr_t)filler, .len = PAGE_BYTES, .mode = mode};
  long result = ioctl(faults_fd, UFFDIO_COPY, &copy);
  return result < 0 ? copy.copy == -errno ? result : -2 : copy.copy;
}

static long put_zeros(int page) {
  struct uffdio_zeropage zeros = {.range = {(uintptr_t)watched + page * PAGE_BYTES, PAGE_BYTES}};
  return ioctl(faults_fd, UFFDIO_ZEROPAGE, &zeros) < 0 ? -1 : zeros.zeropage;
}

static long protect_pages(int page, int pages, int on) {
  struct uffdio_writeprotect change = {{(uintptr_t)watched + page * PAGE_BYTES, pages * PAGE_BYTES}, on ? UFFDIO_WRITEPROTECT_MODE_WP : 0};
  return ioctl(faults_fd, UFFDIO_WRITEPROTECT, &change);
}

static long watch(int page, int pages, unsigned long mode) {
  struct uffdio_register asked = {.range = {(uintptr_t)watched + page * PAGE_BYTES, pages * PAGE_BYTES}, .mode = mode};
  return ioctl(faults_fd, UFFDIO_REGISTER, &asked);
}

static int open_faults(unsigned long features) {
  int fd = syscall(SYS_userfaultfd, O_CLOEXEC | O_NONBLOCK | UFFD_USER_MODE_ONLY);
  struct uffdio_api api = {.api = UFFD_API, .features = features};
  if (fd >= 0 && ioctl(fd, UFFDIO_API, &api) < 0) return -1;
  return fd;
}

/* Sees to as many faults as it is given. */
static void *see_to_faults(void *count) {
  for (int left = *(int *)count; left > 0; left--) {
    struct pollfd ready = {faults_fd, POLLIN, 0};
    struct uffd_msg message;
    poll(&ready, 1, -1);
    if (read(faults_fd, &message, sizeof message) != sizeof message) break;
    while (fault_waits_for && !came) usleep(1000);
    int page = (message.arg.pagefault.address - (uintptr_t)watched) / PAGE_BYTES, next = atomic_load(&tells);
    unsigned long long flags = message.arg.pagefault.flags;
    told[next].page = message.event == UFFD_EVENT_PAGEFAULT ? page : -1;
    told[next].writes = (flags & UFFD_PAGEFAULT_FLAG_WRITE) != 0;
    told[next].protected = (flags & UFFD_PAGEFAULT_FLAG_WP) != 0;
    atomic_store(&tells, next + 1);
    told[next].done = told[next].protected ? protect_pages(page, 1, 0) : page % 2 ? put_zeros(page) : put_page(page, 'a' + page, 0);
  }
  return NULL;
}

static void tell(int which) {
  printf("page %d, %s%s, put there: %ld", told[which].page, told[which].writes ? "written" : "read",
         told[which].protected ? " where it is protected" : "", told[which].done);
}

static void *touch_last(void *none) {
  watched[6 * PAGE_BYTES] += 1;
  return none;
}

static sigjmp_buf no_page;
static void on_no_page(int signal) { siglongjmp(no_page, signal); }

/* Whether a load of a page ends in `SIGBUS`. */
static const char *loads(int page) {
  struct sigaction action = {.sa_handler = on_no_page}, old;
  sigaction(SIGBUS, &action, &old);
  const char *how = "SIGBUS";
  if (sigsetjmp(no_page, 1) == 0) {
    (void)*(volatile char *)(watched + page * PAGE_BYTES);
    how = "ok";
  }
  sigaction(SIGBUS, &old, NULL);
  return how;
}

/* `userfaultfd`: a thread puts the pages in place that another misses. */
static int user_faults(void) {
  int raw = syscall(SYS_userfaultfd, UFFD_USER_MODE_ONLY | O_CLOEXEC), pipe_ends[2];
  watched = mmap(NULL, PAGES * PAGE_BYTES, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  faults_fd = raw;
  printf("a request before UFFDIO_API: %s", named(watch(0, 1, UFFDIO_REGISTER_MODE_MISSING)));
  struct uffdio_api api = {.api = 1};
  printf(", another version: %s", named(ioctl(raw, UFFDIO_API, &api)));
  api = (struct uffdio_api){.api = UFFD_API};
  printf(", this one: %s", named(ioctl(raw, UFFDIO_API, &api)));
  printf(", again: %s", named(ioctl(raw, UFFDIO_API, &(struct uffdio_api){.api = UFFD_API})));
  pipe(pipe_ends);
  printf(", of another file: %s\n", named(ioctl(pipe_ends[0], UFFDIO_API, &api)));
  close(raw);
  faults_fd = open_faults(0);
  printf("to watch with no mode: %s", named(watch(0, 4, 0)));
  printf(", what is not mapped: %s", named(ioctl(faults_fd, UFFDIO_REGISTER, &(struct uffdio_register){.range = {PAGE_BYTES, PAGE_BYTES}, .mode = UFFDIO_REGISTER_MODE_MISSING})));
  printf(", memory: %s", named(watch(0, 6, UFFDIO_REGISTER_MODE_MISSING)));
  printf(", to put a page where none is watched: %s\n", named(put_page(7, 'x', 0)));
  struct uffd_msg message;
  printf("nothing is missing yet: %s\n", named(read(faults_fd, &message, sizeof message)));
  int three = 3;
  pthread_t sees;
  pthread_create(&sees, NULL, see_to_faults, &three);
  *(volatile char *)(watched + 2 * PAGE_BYTES + 1) = '!';
  /* In this order, which the compiler is not to change. */
  char zero = *(volatile char *)(watched + 3 * PAGE_BYTES);
  char first = *(volatile char *)(watched + 4 * PAGE_BYTES);
  pthread_join(sees, NULL);
  for (int which = 0; which < 3; which++) tell(which), printf(which < 2 ? "; " : "\n");
  printf("they hold %.3s, %d and %c\n", watched + 2 * PAGE_BYTES, zero, first);
  printf("a page where one is: %s\n", named(put_page(2, 'x', 0)));
  printf("before it is missed: %ld", put_page(0, 'z', UFFDIO_COPY_MODE_DONTWAKE));
  printf(", it holds %c\n", watched[0]);
  write(pipe_ends[1], "pipe", 4);
  printf("a call that misses one: %s", named(read(pipe_ends[0], watched + PAGE_BYTES, 4)));
  printf(", and one that does not: %s\n", named(read(pipe_ends[0], watched, 1) < 0 ? -1 : 0));
  madvise(watched + 2 * PAGE_BYTES, PAGE_BYTES, MADV_DONTNEED);
  int one = 1;
  pthread_create(&sees, NULL, see_to_faults, &one);
  first = *(volatile char *)(watched + 2 * PAGE_BYTES + 1);
  pthread_join(sees, NULL);
  printf("given back: "), tell(3), printf(", it holds %c\n", first);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    printf("in a child: %c, and where its parent misses a page %d\n", watched[2 * PAGE_BYTES], watched[PAGE_BYTES]);
    fflush(stdout);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  /* A thread that waits for a page runs the handler of a signal. */
  signal(SIGUSR1, on_came);
  watch(6, 1, UFFDIO_REGISTER_MODE_MISSING);
  fault_waits_for = 1;
  pthread_t misses;
  pthread_create(&misses, NULL, touch_last, NULL);
  struct pollfd ready = {faults_fd, POLLIN, 0};
  printf("one is missed: %d", poll(&ready, 1, -1));
  pthread_kill(misses, SIGUSR1);
  while (!came) usleep(1000);
  printf(", a signal came first: %d", came);
  pthread_create(&sees, NULL, see_to_faults, &one);
  pthread_join(misses, NULL);
  pthread_join(sees, NULL);
  fault_waits_for = 0;
  printf(", it holds %c\n", watched[6 * PAGE_BYTES]);
  printf("to protect what is watched for no writes: %s", named(protect_pages(0, 1, 1)));
  watch(0, 1, UFFDIO_REGISTER_MODE_WP);
  printf(", and for them: %s", named(protect_pages(0, 1, 1)));
  printf(", read: %c\n", watched[0]);
  int before = atomic_load(&tells);
  pthread_create(&sees, NULL, see_to_faults, &one);
  *(volatile char *)(watched + 1) = 'w';
  pthread_join(sees, NULL);
  tell(before), printf(", it holds %.3s\n", watched);
  close(faults_fd);
  printf("closed: a page nobody put there holds %d\n", watched[PAGE_BYTES]);
  faults_fd = open_faults(UFFD_FEATURE_SIGBUS);
  madvise(watched, PAGES * PAGE_BYTES, MADV_DONTNEED);
  watch(0, 4, UFFDIO_REGISTER_MODE_MISSING);
  printf("with no one to wait for: %s", loads(0));
  printf(", put there: %ld", put_page(0, 's', 0));
  printf(", %s", loads(0));
  struct uffdio_poison poison = {.range = {(uintptr_t)watched + PAGE_BYTES, PAGE_BYTES}};
  printf(", poisoned: %s", named(ioctl(faults_fd, UFFDIO_POISON, &poison)));
  printf(", %s\n", loads(1));
  struct uffdio_range range = {(uintptr_t)watched, 4 * PAGE_BYTES};
  printf("no longer watched: %s", named(ioctl(faults_fd, UFFDIO_UNREGISTER, &range)));
  printf(", %s", loads(2));
  printf(", it holds %d\n", watched[2 * PAGE_BYTES]);
  return 0;
}

static const char *event_of(const struct uffd_msg *message, char *out, size_t room) {
  const char *at = watched;
  long pages = PAGE_BYTES;
#define PAGE_OF(address) (((long)(address) - (long)at) / pages)
  switch (message->event) {
  case UFFD_EVENT_PAGEFAULT:
    snprintf(out, room, "fault %llx at %ld", message->arg.pagefault.flags, PAGE_OF(message->arg.pagefault.address));
    break;
  case UFFD_EVENT_FORK:
    snprintf(out, room, "fork");
    break;
  case UFFD_EVENT_REMAP:
    snprintf(out, room, "remap %ld, %lld long", PAGE_OF(message->arg.remap.from), message->arg.remap.len / pages);
    break;
  case UFFD_EVENT_REMOVE:
  case UFFD_EVENT_UNMAP:
    snprintf(out, room, "%s %ld to %ld", message->event == UFFD_EVENT_REMOVE ? "remove" : "unmap",
             PAGE_OF(message->arg.remove.start), PAGE_OF(message->arg.remove.end));
    break;
  default:
    snprintf(out, room, "event %d", message->event);
  }
  return out;
}

/* The next message of `fd`, which it waits for. */
static int next_message(int fd, struct uffd_msg *message) {
  struct pollfd ready = {fd, POLLIN, 0};
  for (;;) {
    poll(&ready, 1, -1);
    if (read(fd, message, sizeof *message) == sizeof *message) return 0;
    if (errno != EAGAIN) return -1;
  }
}

static long copy_to(int fd, char *to, char fill) {
  static char page[2 * 65536];
  memset(page, fill, PAGE_BYTES);
  struct uffdio_copy copy = {.dst = (uintptr_t)to, .src = (uintptr_t)page, .len = PAGE_BYTES};
  long done = ioctl(fd, UFFDIO_COPY, &copy);
  return done < 0 ? done : copy.copy / PAGE_BYTES;
}

static char seen_events[16][64];
static atomic_int seen;

/* Reads `count` messages, and puts a page where one is missing. */
static void *follow(void *count) {
  for (int left = *(int *)count; left > 0; left--) {
    struct uffd_msg message;
    if (next_message(faults_fd, &message) < 0) break;
    event_of(&message, seen_events[seen], sizeof seen_events[0]);
    if (message.event == UFFD_EVENT_PAGEFAULT) {
      copy_to(faults_fd, (char *)(uintptr_t)(message.arg.pagefault.address & -(unsigned long)PAGE_BYTES), 'f');
    }
    seen++;
  }
  return NULL;
}

static void *map_watched(int flags, int fd, unsigned long mode) {
  watched = mmap(NULL, PAGES * PAGE_BYTES, PROT_READ | PROT_WRITE, flags, fd, 0);
  printf("watched: %s\n", named(watch(0, PAGES, mode)));
  return watched;
}

/* A child puts the pages in place that its parent misses, by the descriptor it has of it. */
static void see_from_outside(void) {
  faults_fd = open_faults(0);
  map_watched(MAP_PRIVATE | MAP_ANONYMOUS, -1, UFFDIO_REGISTER_MODE_MISSING | UFFDIO_REGISTER_MODE_WP);
  int lines[2], go[2];
  pipe(lines), pipe(go);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    dup2(lines[1], 1);
    char text[64];
    struct uffd_msg message;
    for (int turn = 0; turn < 3; turn++) {
      next_message(faults_fd, &message);
      printf("%s; ", event_of(&message, text, sizeof text));
      if (turn == 0) {
        printf("put there: %ld, ", copy_to(faults_fd, watched, 'c'));
        printf("again: %s, ", named(copy_to(faults_fd, watched, 'd')));
        printf("where none is watched: %s\n", named(copy_to(faults_fd, watched + PAGES * PAGE_BYTES, 'd')));
      } else if (turn == 1) {
        printf("zeros: %ld, ", put_zeros(1));
        printf("protected: %s\n", named(protect_pages(0, 1, 1)));
        write(go[1], "x", 1);
      } else {
        printf("no longer: %s\n", named(protect_pages(0, 1, 0)));
      }
    }
    fflush(stdout);
    _exit(0);
  }
  char first = watched[1], second = watched[PAGE_BYTES], gone;
  /* Until the page is protected. */
  read(go[0], &gone, 1);
  watched[2] = 'w';
  waitpid(child, NULL, 0);
  char said[1024] = {0};
  read(lines[0], said, sizeof said - 1);
  printf("%sthe parent reads %c, %d and %.4s\n", said, first, second, watched);
  close(lines[0]), close(lines[1]), close(go[0]), close(go[1]), close(faults_fd);
  munmap(watched, PAGES * PAGE_BYTES);
}

/* What a program does to memory that is watched. */
static void tell_of_events(void) {
  faults_fd = open_faults(UFFD_FEATURE_EVENT_REMAP | UFFD_FEATURE_EVENT_REMOVE | UFFD_FEATURE_EVENT_UNMAP);
  map_watched(MAP_PRIVATE | MAP_ANONYMOUS, -1, UFFDIO_REGISTER_MODE_MISSING);
  int count = 8;
  pthread_t follows;
  seen = 0;
  pthread_create(&follows, NULL, follow, &count);
  watched[0] = 'a';
  madvise(watched, 2 * PAGE_BYTES, MADV_DONTNEED);
  char again = watched[0];
  char *room = mmap(NULL, PAGES * PAGE_BYTES, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  char *moved = mremap(watched, 2 * PAGE_BYTES, 3 * PAGE_BYTES, MREMAP_MAYMOVE | MREMAP_FIXED, room);
  char kept = moved[0], missed = moved[2 * PAGE_BYTES];
  munmap(watched + 4 * PAGE_BYTES, 2 * PAGE_BYTES);
  munmap(moved, 3 * PAGE_BYTES);
  /* One where nothing is watched, which nobody is told of. */
  munmap(room + 4 * PAGE_BYTES, PAGE_BYTES);
  pthread_join(follows, NULL);
  for (int at = 0; at < seen; at++) {
    /* Where it went is anywhere. */
    int far = strstr(seen_events[at], "remap") == NULL && at >= 5 && at != 6;
    printf("%.*s%s", far ? (int)strcspn(seen_events[at], "0123456789-") : 64, seen_events[at], at + 1 < seen ? "; " : "\n");
  }
  printf("dropped, it holds %c; moved, %c and %c\n", again, kept, missed);
  close(faults_fd);
  munmap(watched, PAGES * PAGE_BYTES);
}

/* Which pages a message is of, where only some of those it was done to are watched. */
static void tell_of_parts(void) {
  faults_fd = open_faults(UFFD_FEATURE_EVENT_REMOVE | UFFD_FEATURE_EVENT_UNMAP);
  watched = mmap(NULL, PAGES * PAGE_BYTES, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  watch(1, 2, UFFDIO_REGISTER_MODE_MISSING);
  watch(5, 1, UFFDIO_REGISTER_MODE_MISSING);
  int count = 3;
  pthread_t follows;
  seen = 0;
  pthread_create(&follows, NULL, follow, &count);
  madvise(watched, PAGES * PAGE_BYTES, MADV_DONTNEED);
  munmap(watched, PAGES * PAGE_BYTES);
  pthread_join(follows, NULL);
  printf("of parts: %s; %s; %s\n", seen_events[0], seen_events[1], seen_events[2]);
  close(faults_fd);
}

/* A child's memory has a file of its own, which who follows its parent reads of. */
static void *serve_child(void *none) {
  struct uffd_msg message;
  char text[64];
  next_message(faults_fd, &message);
  printf("%s", event_of(&message, text, sizeof text));
  int theirs = message.arg.fork.ufd;
  next_message(theirs, &message);
  printf(", of the child: %s", event_of(&message, text, sizeof text));
  printf(", put there: %ld", copy_to(theirs, watched + PAGE_BYTES, 'q'));
  close(theirs);
  return none;
}

static void follow_fork(void) {
  faults_fd = open_faults(UFFD_FEATURE_EVENT_FORK);
  if (faults_fd < 0) {
    printf("to follow children: %s\n", named(-1));
    return;
  }
  map_watched(MAP_PRIVATE | MAP_ANONYMOUS, -1, UFFDIO_REGISTER_MODE_MISSING);
  put_page(0, 'p', 0);
  int ends[2];
  pipe(ends);
  fflush(stdout);
  pthread_t serves;
  pthread_create(&serves, NULL, serve_child, NULL);
  pid_t child = fork();
  if (child == 0) {
    char text[2] = {watched[0], watched[PAGE_BYTES]};
    write(ends[1], text, 2);
    /* Nobody has the file any more. */
    text[0] = '0' + watched[2 * PAGE_BYTES];
    write(ends[1], text, 1);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  pthread_join(serves, NULL);
  char text[4] = {0};
  read(ends[0], text, 3);
  printf(", it read %s\n", text);
  close(ends[0]), close(ends[1]), close(faults_fd);
  munmap(watched, PAGES * PAGE_BYTES);
}

static long go_on_with(int page) {
  struct uffdio_continue asked = {.range = {(uintptr_t)watched + page * PAGE_BYTES, PAGE_BYTES}};
  long done = ioctl(faults_fd, UFFDIO_CONTINUE, &asked);
  return done < 0 ? done : asked.mapped / PAGE_BYTES;
}

/* Memory that processes share: a page is there for one when another wrote it. */
static void watch_shared(void) {
  faults_fd = open_faults(UFFD_FEATURE_MISSING_SHMEM | UFFD_FEATURE_MINOR_SHMEM);
  map_watched(MAP_SHARED | MAP_ANONYMOUS, -1, UFFDIO_REGISTER_MODE_MISSING);
  pid_t child = fork();
  if (child == 0) {
    watched[PAGE_BYTES] = 'c';
    _exit(0);
  }
  waitpid(child, NULL, 0);
  int one = 1;
  seen = 0;
  pthread_t follows;
  pthread_create(&follows, NULL, follow, &one);
  char theirs = watched[PAGE_BYTES], missed = watched[0];
  pthread_join(follows, NULL);
  printf("shared: %s, it holds %c, and where the child wrote %c\n", seen_events[0], missed, theirs);
  close(faults_fd);
  munmap(watched, PAGES * PAGE_BYTES);

  int fd = syscall(SYS_memfd_create, "shared", 0);
  ftruncate(fd, PAGES * PAGE_BYTES);
  faults_fd = open_faults(UFFD_FEATURE_MINOR_SHMEM);
  map_watched(MAP_SHARED, fd, UFFDIO_REGISTER_MODE_MINOR);
  int lines[2];
  pipe(lines);
  fflush(stdout);
  child = fork();
  if (child == 0) {
    /* Not watched here. */
    watched[PAGE_BYTES] = 'm';
    write(lines[1], "x", 1);
    dup2(lines[1], 1);
    struct uffd_msg message;
    char text[64];
    next_message(faults_fd, &message);
    printf("%s, ", event_of(&message, text, sizeof text));
    printf("a page nobody wrote: %s, ", named(go_on_with(2)));
    printf("this one: %ld, ", go_on_with(1));
    printf("again: %s", named(go_on_with(1)));
    fflush(stdout);
    _exit(0);
  }
  char said[512] = {0};
  read(lines[0], said, 1);
  char there = watched[PAGE_BYTES];
  waitpid(child, NULL, 0);
  said[read(lines[0], said, sizeof said - 1)] = 0;
  printf("to go on with: %s, it holds %c\n", said, there);
  close(lines[0]), close(lines[1]), close(faults_fd), close(fd);
  munmap(watched, PAGES * PAGE_BYTES);
}

/* What is only read of a file, which another writes before the page is there. */
static void *write_first(void *file) {
  struct uffd_msg message;
  next_message(faults_fd, &message);
  char text[64];
  event_of(&message, seen_events[0], sizeof text);
  pwrite(*(int *)file, "Z", 1, PAGE_BYTES);
  go_on_with(1);
  return NULL;
}

/* Another mapping of the same file in the process. */
static void *write_beside(void *other) {
  struct uffd_msg message;
  next_message(faults_fd, &message);
  event_of(&message, seen_events[0], sizeof seen_events[0]);
  ((char *)other)[PAGE_BYTES + 1] = 'T';
  go_on_with(1);
  return NULL;
}

static void watch_one_of_two(void) {
  int fd = syscall(SYS_memfd_create, "twice", 0);
  ftruncate(fd, PAGES * PAGE_BYTES);
  watched = mmap(NULL, PAGES * PAGE_BYTES, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  char *other = mmap(NULL, PAGES * PAGE_BYTES, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  faults_fd = open_faults(UFFD_FEATURE_MINOR_SHMEM);
  watch(0, PAGES, UFFDIO_REGISTER_MODE_MINOR);
  other[PAGE_BYTES] = 'S';
  pthread_t writes;
  pthread_create(&writes, NULL, write_beside, other);
  char first = watched[PAGE_BYTES];
  pthread_join(writes, NULL);
  printf("by another mapping: %s, it holds %c%c\n", seen_events[0], first, watched[PAGE_BYTES + 1]);
  close(faults_fd), close(fd);
  munmap(watched, PAGES * PAGE_BYTES);
  munmap(other, PAGES * PAGE_BYTES);
}

static void watch_read_only(void) {
  int fd = syscall(SYS_memfd_create, "read", 0);
  ftruncate(fd, PAGES * PAGE_BYTES);
  watched = mmap(NULL, PAGES * PAGE_BYTES, PROT_READ, MAP_SHARED, fd, 0);
  faults_fd = open_faults(UFFD_FEATURE_MINOR_SHMEM);
  printf("read only: %s", named(watch(0, PAGES, UFFDIO_REGISTER_MODE_MINOR)));
  pwrite(fd, "A", 1, PAGE_BYTES);
  pthread_t writes;
  pthread_create(&writes, NULL, write_first, &fd);
  char there = watched[PAGE_BYTES];
  pthread_join(writes, NULL);
  printf(", %s, it holds %c\n", seen_events[0], there);
  close(faults_fd), close(fd);
  munmap(watched, PAGES * PAGE_BYTES);
}

struct scan {
  unsigned long long size, flags, start, end, walk_end, vec, vec_len, max_pages, inverted, mask, anyof, told;
};
struct region {
  unsigned long long start, end, categories;
};
#define SCAN_PAGES _IOWR('f', 16, struct scan)

static void scan(const char *what, unsigned long flags, unsigned long mask, unsigned long inverted, int room, int most) {
  int fd = open("/proc/self/pagemap", O_RDONLY);
  struct region found[8];
  struct scan asked = {.size = sizeof asked, .flags = flags, .start = (uintptr_t)watched,
                       .end = (uintptr_t)watched + PAGES * PAGE_BYTES, .vec = (uintptr_t)found, .vec_len = room,
                       .max_pages = most, .inverted = inverted, .mask = mask, .told = 1 | 2 | 4};
  int count = ioctl(fd, SCAN_PAGES, &asked), failed = errno;
  close(fd);
  errno = failed;
  printf("%s: %s", what, named(count < 0 ? -1 : 0));
  for (int at = 0; at < count; at++) {
    printf(" %lld-%lld %llx", (found[at].start - (uintptr_t)watched) / PAGE_BYTES,
           (found[at].end - (uintptr_t)watched) / PAGE_BYTES, found[at].categories);
  }
  if (count >= 0) printf(", up to %lld", (asked.walk_end - (uintptr_t)watched) / PAGE_BYTES);
  printf("\n");
}

/* Writes are found out after them, and nobody waits. */
static void find_writes(void) {
  faults_fd = open_faults(UFFD_FEATURE_WP_ASYNC);
  map_watched(MAP_PRIVATE | MAP_ANONYMOUS, -1, UFFDIO_REGISTER_MODE_WP);
  memset(watched, 'x', PAGES * PAGE_BYTES);
  scan("written", 1, 2, 0, 8, 0);
  scan("since", 1, 2, 0, 8, 0);
  watched[PAGE_BYTES] = 'y';
  watched[2 * PAGE_BYTES] = 'y';
  watched[5 * PAGE_BYTES] = 'y';
  scan("after writes", 0, 2, 0, 8, 0);
  scan("the others", 0, 2, 2, 8, 0);
  scan("with room for one", 1, 2, 0, 1, 0);
  scan("the first page", 1, 2, 0, 8, 1);
  scan("no more", 2, 2, 0, 8, 0);
  scan("a flag there is not", 8, 2, 0, 8, 0);
  close(faults_fd);
  scan("nobody asks for writes", 2, 2, 0, 8, 0);
  munmap(watched, PAGES * PAGE_BYTES);
}

/* A call waits for the page it reaches for, when the file is for those too, which is not for everyone. */
static void wait_in_a_call(void) {
  faults_fd = syscall(SYS_userfaultfd, O_CLOEXEC | O_NONBLOCK);
  if (faults_fd < 0) {
    printf("to wait in calls: %s\n", named(-1));
    return;
  }
  ioctl(faults_fd, UFFDIO_API, &(struct uffdio_api){.api = UFFD_API});
  map_watched(MAP_PRIVATE | MAP_ANONYMOUS, -1, UFFDIO_REGISTER_MODE_MISSING);
  int ends[2];
  pipe(ends);
  write(ends[1], "12345678", 8);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    struct uffd_msg message;
    for (int page = 0; page < 2; page++) {
      next_message(faults_fd, &message);
      copy_to(faults_fd, watched + page * PAGE_BYTES, 'c');
    }
    _exit(0);
  }
  long got = read(ends[0], watched + PAGE_BYTES - 4, 8);
  waitpid(child, NULL, 0);
  printf("a call over two pages: %ld, they hold %.10s\n", got, watched + PAGE_BYTES - 5);
  close(ends[0]), close(ends[1]), close(faults_fd);
  munmap(watched, PAGES * PAGE_BYTES);
}

/* All of it, or with a number one part. */
static int user_follows(const char *which) {
  void (*const parts[])(void) = {see_from_outside, tell_of_events, tell_of_parts, follow_fork, watch_shared, watch_read_only, watch_one_of_two, find_writes, wait_in_a_call};
  for (int part = 0; part < 9; part++) {
    if (which == NULL || atoi(which) == part) parts[part]();
    fflush(stdout);
  }
  return 0;
}

#define GIB (1LL << 30)

/* What a call says: what it returns, or the name of the error, of those that files have. */
static const char *result_of(long long result) {
  static char text[8][32];
  static int turn;
  char *out = text[turn++ % 8];
  if (result >= 0) snprintf(out, 32, "%lld", result);
  else if (errno == ENXIO) return "ENXIO";
  else if (errno == EFBIG) return "EFBIG";
  else if (errno == EINVAL) return "EINVAL";
  else if (errno == EOPNOTSUPP) return "EOPNOTSUPP";
  else if (errno == EPERM) return "EPERM";
  else snprintf(out, 32, "errno %d", errno);
  return out;
}

/* The size of a file, its blocks of 512 bytes, and where the data and the holes in it start. */
static void layout(const char *what, int fd) {
  struct stat status;
  fstat(fd, &status);
  printf("%s: %lld bytes, %lld blocks,", what, (long long)status.st_size, (long long)status.st_blocks);
  off_t at = 0;
  for (;;) {
    off_t data = lseek(fd, at, SEEK_DATA);
    if (data < 0) break;
    at = lseek(fd, data, SEEK_HOLE);
    printf(" %lld-%lld", (long long)data, (long long)at);
  }
  printf(" then %s\n", result_of(-1));
}

static volatile sig_atomic_t too_long;
static void file_too_long(int signal) {
  (void)signal;
  too_long++;
}

/* Files with holes, and offsets past what 31 and 32 bits count. */
static int holes(void) {
  const char *path = "/dev/shm/threads-holes";
  const int punch = FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE;
  const off_t far = 5 * GIB + 8192;
  char text[32];
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  if (fd < 0) return 1;
  layout("nothing", fd);
  printf("no data: %s", result_of(lseek(fd, 0, SEEK_DATA)));
  printf(", no hole: %s\n", result_of(lseek(fd, 0, SEEK_HOLE)));
  pwrite(fd, "head", 4, 0);
  printf("past 4 GiB: %s\n", result_of(pwrite(fd, "tail", 4, far + 100)));
  layout("two ends", fd);
  printf("from the hole, data: %s", result_of(lseek(fd, 3 * GIB, SEEK_DATA)));
  printf(", hole: %s", result_of(lseek(fd, 3 * GIB, SEEK_HOLE)));
  printf(", in the data, data: %s", result_of(lseek(fd, far + 7, SEEK_DATA)));
  printf(", hole: %s", result_of(lseek(fd, far + 7, SEEK_HOLE)));
  printf(", at the end: %s", result_of(lseek(fd, far + 104, SEEK_HOLE)));
  printf(", before the start: %s\n", result_of(lseek(fd, -1, SEEK_DATA)));
  memset(text, '-', sizeof text);
  printf("read across: %s", result_of(pread(fd, text, 16, far + 98)));
  for (int at = 0; at < 16; at++) if (text[at] == 0) text[at] = '.';
  printf(" %.16s\n", text);

  /* The position of a descriptor. */
  printf("position: %s", result_of(lseek(fd, far + 90, SEEK_SET)));
  printf(", on by 10: %s", result_of(lseek(fd, 10, SEEK_CUR)));
  printf(", read: %s", result_of(read(fd, text, 4)));
  printf(" %.4s", text);
  printf(", write: %s", result_of(write(fd, "more", 4)));
  printf(", then at %s", result_of(lseek(fd, 0, SEEK_CUR)));
  printf(", 3 GiB back from the end: %s\n", result_of(lseek(fd, -3 * GIB, SEEK_END)));
  struct iovec parts[2] = {{"ab", 2}, {"cd", 2}};
  printf("pwritev: %s", result_of(pwritev(fd, parts, 2, 2 * GIB - 2)));
  memset(text, 0, sizeof text);
  printf(", over 2 GiB: %s", result_of(pread(fd, text, 4, 2 * GIB - 2)));
  printf(" %s\n", text);
  layout("and the middle", fd);

  /* Mapped from past 4 GiB, and written through the mapping. */
  char *map = mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, far);
  char *own = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, far);
  if (map == MAP_FAILED || own == MAP_FAILED) return 1;
  printf("mapped: %.8s, privately: %.8s\n", map + 100, own + 100);
  memcpy(map + 200, "mapped", 6);
  msync(map, 8192, MS_SYNC);
  memset(text, 0, sizeof text);
  printf("before its end, read: %s", result_of(pread(fd, text, 6, far + 102)));
  printf(" %s\n", text);
  ftruncate(fd, far + 4096);
  memcpy(map + 200, "mapped", 6);
  msync(map, 8192, MS_SYNC);
  memset(text, 0, sizeof text);
  printf("stored, read: %s", result_of(pread(fd, text, 6, far + 200)));
  printf(" %s\n", text);
  munmap(map, 8192);
  munmap(own, 4096);

  /* Copies between descriptors. */
  const char *second = "/dev/shm/threads-holes-copy";
  int other = open(second, O_RDWR | O_CREAT | O_TRUNC, 0600);
  off_t from = far + 100, to = 6 * GIB;
  printf("copy_file_range: %s", result_of(copy_file_range(fd, &from, other, &to, 8, 0)));
  printf(", from %s", result_of(from));
  printf(", to %s\n", result_of(to));
  from = far + 100;
  lseek(other, 7 * GIB, SEEK_SET);
  printf("sendfile: %s", result_of(sendfile(other, fd, &from, 4)));
  printf(", from %s", result_of(from));
  printf(", at %s\n", result_of(lseek(other, 0, SEEK_CUR)));
  int ends[2];
  if (pipe(ends) != 0) return 1;
  from = 6 * GIB + 4;
  printf("splice: %s", result_of(splice(other, &from, ends[1], NULL, 4, 0)));
  to = 9 * GIB - 2;
  printf(" and %s", result_of(splice(ends[0], NULL, other, &to, 4, 0)));
  printf(", to %s\n", result_of(to));
  memset(text, 0, sizeof text);
  pread(other, text, 8, 6 * GIB);
  pread(other, text + 8, 4, 7 * GIB);
  pread(other, text + 12, 4, 9 * GIB - 2);
  printf("they hold: %s\n", text);
  layout("the copy", other);
  close(other);
  unlink(second);

  /* Holes that are made, and room that is taken. */
  char page[4096];
  memset(page, 'x', sizeof page);
  other = memfd_create("other", MFD_ALLOW_SEALING);
  for (int at = 0; at < 6; at++) pwrite(other, page, sizeof page, at * 4096);
  layout("six pages", other);
  printf("a hole of a page and its edges: %s\n", result_of(fallocate(other, punch, 4000, 4096 + 96 + 10)));
  layout("with a hole", other);
  printf("the edges: ");
  for (off_t at = 3999; at <= 8202; at += at == 4000 ? 4201 : 1) {
    char byte;
    pread(other, &byte, 1, at);
    printf("%c", byte == 0 ? '.' : byte);
  }
  printf("\na hole past the end: %s\n", result_of(fallocate(other, punch, 5 * 4096, GIB)));
  layout("without its last", other);
  printf("room past the end: %s\n", result_of(fallocate(other, FALLOC_FL_KEEP_SIZE, 0, 8 * 4096)));
  layout("with room", other);
  printf("the size it has: %s\n", result_of(ftruncate(other, 6 * 4096)));
  layout("without what is past it", other);
  printf("room and size: %s\n", result_of(fallocate(other, 0, 6 * 4096, 4096)));
  layout("a page longer", other);
  printf("shorter: %s", result_of(ftruncate(other, 100)));
  printf(", and longer: %s\n", result_of(ftruncate(other, 4 * GIB + 1)));
  layout("a hole at the end", other);
  printf("nothing that is moved: %s", result_of(fallocate(other, FALLOC_FL_COLLAPSE_RANGE, 0, 4096)));
  printf(", %s", result_of(fallocate(other, FALLOC_FL_INSERT_RANGE, 0, 4096)));
  printf(", a hole that changes the size: %s\n", result_of(fallocate(other, FALLOC_FL_PUNCH_HOLE, 0, 4096)));
  fcntl(other, F_ADD_SEALS, F_SEAL_GROW);
  printf("sealed, room: %s", result_of(fallocate(other, 0, 4 * GIB, 4096)));
  printf(", a hole: %s", result_of(fallocate(other, punch, 0, 4096)));
  fcntl(other, F_ADD_SEALS, F_SEAL_WRITE);
  printf(", sealed again: %s\n", result_of(fallocate(other, punch, 0, 4096)));
  close(other);

  /* The longest a file is, and the limit of the process. */
  const off_t most = INT64_MAX;
  printf("room past the last offset: %s", result_of(fallocate(fd, 0, most, 1)));
  printf(", before the first: %s", result_of(pwrite(fd, "x", 1, -1)));
  printf(", a size below none: %s\n", result_of(ftruncate(fd, -1)));
  struct sigaction catch = {.sa_handler = file_too_long};
  sigaction(SIGXFSZ, &catch, NULL);
  struct rlimit limit = {4 * GIB + 10, RLIM_INFINITY};
  setrlimit(RLIMIT_FSIZE, &limit);
  ftruncate(fd, 0);
  printf("up to the limit: %s", result_of(pwrite(fd, "0123456789", 10, 4 * GIB + 6)));
  printf(", signals %d", too_long);
  printf(", at it: %s", result_of(pwrite(fd, "x", 1, 4 * GIB + 10)));
  printf(", signals %d", too_long);
  printf(", a size past it: %s", result_of(truncate(path, 4 * GIB + 11)));
  printf(", signals %d", too_long);
  printf(", room past it: %s", result_of(fallocate(fd, 0, 4 * GIB, 11)));
  printf(", signals %d", too_long);
  printf(", the size it is: %s\n", result_of(truncate(path, 4 * GIB + 10)));
  layout("at the limit", fd);
  close(fd);
  unlink(path);
  return 0;
}

static int lent_global = 1;

/* A child of vfork has the memory of its parent, which waits for it: programs leave there what
 * became of their exec. */
__attribute__((noinline)) static void lend_memory(volatile int *heap, volatile char *page) {
  pid_t pid = vfork();
  if (pid == 0) {
    lent_global = 2;
    heap[70000] = 3;
    page[9000] = 'm';
    _exit(7);
  }
  int status = 0;
  waitpid(pid, &status, 0);
  printf("the child left %d, %d, %c and %d\n", lent_global, heap[70000], page[9000], WEXITSTATUS(status));
}

__attribute__((noinline)) static void lend_to_exec(void) {
  static volatile int failed;
  pid_t pid = vfork();
  if (pid == 0) {
    execl("/nonexistent", "nonexistent", (char *)NULL);
    failed = errno;
    _exit(1);
  }
  waitpid(pid, NULL, 0);
  printf("an exec that failed: %s\n", failed == ENOENT ? "ENOENT" : "other");
}

/* What is between the ends of a connection and a pipe, none of which may be lost where one of
 * them has no room. */
static void between_ends(void) {
  int ends[2], sides[2];
  pipe2(ends, O_NONBLOCK);
  socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, sides);
  static unsigned char out[4096], in[65536];
  unsigned long sent = 0, came = 0, wrong = 0, asked = 0;
  while (came < 1000000) {
    for (;;) {
      for (size_t at = 0; at < sizeof out; at++) out[at] = (unsigned char)((sent + at) % 251);
      ssize_t some = write(ends[1], out, 1000000 - sent < sizeof out ? 1000000 - sent : sizeof out);
      if (some <= 0) break;
      sent += (unsigned long)some;
    }
    while (splice(ends[0], NULL, sides[0], NULL, 50000, SPLICE_F_NONBLOCK) > 0) {
    }
    asked += errno == EAGAIN;
    ssize_t some = read(sides[1], in, 30001);
    for (ssize_t at = 0; at < some; at++) wrong += in[at] != (came + (unsigned long)at) % 251;
    if (some > 0) came += (unsigned long)some;
  }
  printf("through a pipe and a socket: %lu, %lu wrong, %s\n", came, wrong, asked > 0 ? "with waits" : "at once");
  int narrow[2];
  pipe2(narrow, O_NONBLOCK);
  fcntl(narrow[1], F_SETPIPE_SZ, 4096);
  write(narrow[1], out, 4096);
  read(narrow[0], in, 4000);
  write(sides[0], "more", 4);
  ssize_t none = splice(sides[1], NULL, narrow[1], NULL, 4, SPLICE_F_NONBLOCK);
  printf("to a page read in part: %s, ", none == -1 && errno == EAGAIN ? "EAGAIN" : "other");
  printf("and %zd are left\n", recv(sides[1], in, 9, 0));
}

static void of_a_connection(void) {
  int listener = socket(AF_INET, SOCK_STREAM, 0), one = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t length = sizeof at;
  bind(listener, (struct sockaddr *)&at, sizeof at);
  listen(listener, 1);
  getsockname(listener, (struct sockaddr *)&at, &length);
  int size = 87;
  int refused = setsockopt(one, IPPROTO_TCP, TCP_MAXSEG, &size, sizeof size);
  printf("a segment of 87: %s, ", refused == -1 && errno == EINVAL ? "EINVAL" : "other");
  size = 1000;
  printf("of 1000: %d\n", setsockopt(one, IPPROTO_TCP, TCP_MAXSEG, &size, sizeof size));
  connect(one, (struct sockaddr *)&at, sizeof at);
  int other = accept(listener, NULL, NULL);
  send(other, "0123456789", 10, 0);
  char buf[16] = "";
  ssize_t dropped = recv(one, NULL, 4, MSG_TRUNC);
  printf("dropped %zd, ", dropped);
  ssize_t some = recv(one, buf, sizeof buf, 0);
  printf("then %zd \"%s\"\n", some, buf);
  unsigned char info[104];
  length = sizeof info;
  int told = getsockopt(one, IPPROTO_TCP, TCP_INFO, info, &length);
  printf("TCP_INFO %d, state %d, ", told, info[0]);
  length = sizeof info;
  getsockopt(listener, IPPROTO_TCP, TCP_INFO, info, &length);
  printf("who listens %d\n", info[0]);
}

static int lent(void) {
  int *heap = malloc(100000 * sizeof *heap);
  char *page = mmap(NULL, 16384, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  for (int at = 0; at < 100000; at++) heap[at] = at;
  lend_memory(heap, page);
  lend_to_exec();
  between_ends();
  of_a_connection();
  return 0;
}

#endif

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  pthread_t thread;
  if (pipe(gate) != 0) return 1;
  if (strcmp(mode, "main-exits") == 0) {
    pthread_create(&thread, NULL, gated, "ran on after the first one left");
    pthread_detach(thread);
    printf("the first thread leaves\n");
    fflush(stdout);
    if (write(gate[1], "x", 1) != 1) return 1;
    pthread_exit(NULL);
  }
  if (strcmp(mode, "thread-exits") == 0) {
    pthread_create(&thread, NULL, exits, NULL);
    pthread_join(thread, NULL);
    return 9;
  }
  if (strcmp(mode, "fork") == 0) {
    int status = 0;
    pthread_create(&thread, NULL, gated, "of the parent is still there");
    pid_t pid = fork();
    if (pid == 0) {
      printf("the child runs alone\n");
      fflush(stdout);
      _exit(4);
    }
    waitpid(pid, &status, 0);
    printf("the child exited with %d\n", WEXITSTATUS(status));
    fflush(stdout);
    if (write(gate[1], "x", 1) != 1) return 1;
    pthread_join(thread, NULL);
    return 0;
  }
  if (strcmp(mode, "many") == 0) {
    pthread_t threads[16];
    int count = 0;
    for (int round = 0; round < 3; round += 1) {
      for (int index = 0; index < 16; index += 1) pthread_create(&threads[index], NULL, counts, &count);
      for (int index = 0; index < 16; index += 1) pthread_join(threads[index], NULL);
    }
    printf("joined %d threads\n", count);
    return 0;
  }
  if (strcmp(mode, "work") == 0) {
    pthread_t threads[4];
    struct work works[4];
    unsigned long long sum = 0;
    for (int index = 0; index < 4; index += 1) {
      works[index].seed = (unsigned long long)index + 1;
      pthread_create(&threads[index], NULL, worker, &works[index]);
    }
    for (int index = 0; index < 4; index += 1) {
      pthread_join(threads[index], NULL);
      sum += works[index].result;
    }
    printf("worked %llu\n", sum);
    return 0;
  }
#ifdef __linux__
  if (strcmp(mode, "timers") == 0) return timers();
  if (strcmp(mode, "missing") == 0) return missing();
  if (strcmp(mode, "ids") == 0) return ids();
  if (strcmp(mode, "mutexes") == 0) return mutexes();
  if (strcmp(mode, "shared") == 0) return shared_mapping();
  if (strcmp(mode, "files") == 0) return file_calls();
  if (strcmp(mode, "timerfd") == 0) return timer_files();
  if (strcmp(mode, "signalfd") == 0) return signal_files();
  if (strcmp(mode, "fifo") == 0) return named_pipe();
  if (strcmp(mode, "sched") == 0) return scheduling();
  if (strcmp(mode, "xattr") == 0) return attributes();
  if (strcmp(mode, "sigqueue") == 0) return queued_signals();
  if (strcmp(mode, "calls") == 0) return composed_calls();
  if (strcmp(mode, "caps") == 0) return capabilities();
  if (strcmp(mode, "traps") == 0) return traps();
  if (strcmp(mode, "protect") == 0) return protect();
  if (strcmp(mode, "mapped") == 0) return mapped_files();
  if (strcmp(mode, "seal") == 0) return seals();
  if (strcmp(mode, "barrier") == 0) return barriers();
  if (strcmp(mode, "userfault") == 0) return user_faults();
  if (strcmp(mode, "userfollow") == 0) return user_follows(argc > 2 ? argv[2] : NULL);
  if (strcmp(mode, "holes") == 0) return holes();
  if (strcmp(mode, "waits") == 0) return waits();
  if (strcmp(mode, "machine") == 0) return of_the_machine();
  if (strcmp(mode, "sigio") == 0) return signal_driven();
  if (strcmp(mode, "admin") == 0) return administration();
  if (strcmp(mode, "memlimit") == 0) return memory_limits();
  if (strcmp(mode, "uselimit") == 0) return use_limits();
  if (strcmp(mode, "interfaces") == 0) return interfaces();
  if (strcmp(mode, "seccomp") == 0) return seccomp_modes();
  if (strcmp(mode, "maps") == 0) return own_maps();
  if (strcmp(mode, "memory") == 0) return own_memory();
  if (strcmp(mode, "fanotify") == 0) return use_fanotify();
  if (strcmp(mode, "fanotify-root") == 0) return use_fanotify_as_root();
  if (strcmp(mode, "nothing-to-do") == 0) return 0;
  if (strcmp(mode, "keys") == 0) return keyrings(argc > 2 ? argv[2] : NULL);
  if (strcmp(mode, "handles") == 0) return file_handles(geteuid() == 0);
  if (strcmp(mode, "tunnel") == 0) return tunnel();
  if (strcmp(mode, "twice") == 0) return mapped_twice();
  if (strcmp(mode, "introductions") == 0) return introductions();
  if (strcmp(mode, "news") == 0) return kernel_news();
  if (strcmp(mode, "uts") == 0) return uts_namespace(geteuid() == 0);
  if (strcmp(mode, "comm") == 0) return own_comm(argc > 2);
  if (strcmp(mode, "unsupported") == 0) return unsupported_calls();
  if (strcmp(mode, "perf") == 0) return perf_counters();
  if (strcmp(mode, "filters") == 0) return classic_filters();
  if (strcmp(mode, "exclusive") == 0) return exclusive_events();
  if (strcmp(mode, "perfevents") == 0) return perf_events();
  if (strcmp(mode, "bpf") == 0) return bpf_programs();
  if (strcmp(mode, "auxv") == 0) return own_auxv();
  if (strcmp(mode, "landlock") == 0) return landlock();
  if (strcmp(mode, "newcalls") == 0) return newer_calls();
  if (strcmp(mode, "mqueue") == 0) return message_queues();
  if (strcmp(mode, "highmem") == 0) return high_memory();
  if (strcmp(mode, "farmem") == 0) return reach_far();
  if (strcmp(mode, "lent") == 0) return lent();
  if (strcmp(mode, "reserve") == 0) return reserve_far();
  if (strcmp(mode, "clock") == 0) return wall_clock();
  if (strcmp(mode, "cputimes") == 0) return cpu_times();
  if (strcmp(mode, "oneclock") == 0) return one_clock();
  if (strcmp(mode, "aio") == 0) return async_io();
  if (strcmp(mode, "uring") == 0) return uring();
  if (strcmp(mode, "rings") == 0) return rings_more();
  if (strcmp(mode, "ringfull") == 0) return ring_full();
  if (strcmp(mode, "terminals") == 0) return terminals();
  if (strcmp(mode, "together") == 0) return shared_memory();
  if (strcmp(mode, "order") == 0) return store_order();
  if (strcmp(mode, "ptrace") == 0) return tracing();
  if (strcmp(mode, "breakpoint") == 0) return breakpoints();
  if (strcmp(mode, "socketrules") == 0) return socket_rules();
  if (strcmp(mode, "callrules") == 0) return call_rules();
  if (strcmp(mode, "deep") == 0) return down(6144);
  if (strcmp(mode, "said") == 0) {
    printf("the new program: %s\n", argc > 2 ? argv[2] : "");
    return 0;
  }
#endif
  fprintf(stderr, "usage: threads main-exits|thread-exits|fork|many|work\n");
  return 2;
}
