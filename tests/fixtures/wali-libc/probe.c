// A portable C program for the WALI host's tests: each subcommand uses one part of libc and
// prints what it saw. Built against wali-musl for the kernel and with the host's compiler for
// this machine, so a test compares the two outputs. Nothing here may print what differs
// between machines: no ids, inode numbers, times or addresses.
//
//   probe <args|env|upper|cat|files|mem|signal|pipe|socket|spawn|sigstate|shell|jump|fork|threads|time|format|exit|atexit|abort> ...
#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int run_cat(const char *path) {
  char buffer[4096];
  FILE *file = fopen(path, "r");
  if (file == NULL) {
    printf("cat: %s: %s\n", path, strerror(errno));
    return 1;
  }
  for (size_t got; (got = fread(buffer, 1, sizeof buffer, file)) > 0;) fwrite(buffer, 1, got, stdout);
  fclose(file);
  return 0;
}

static int by_name(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

static int run_files(void) {
  struct stat st;
  char link[64];
  char *names[16];
  int count = 0;
  // A call and what it left behind are never arguments of one printf: their order is unspecified.
  int result;
  umask(022);
  printf("mkdir %d\n", mkdir("d", 0755));
  result = mkdir("d", 0755);
  printf("mkdir again %d %s\n", result, strerror(errno));
  FILE *file = fopen("d/a.txt", "w");
  fprintf(file, "%s %d\n", "written", 42);
  printf("fclose %d\n", fclose(file));
  printf("chmod %d\n", chmod("d/a.txt", 0640));
  result = stat("d/a.txt", &st);
  printf("stat %d", result);
  printf(" regular %d mode %o size %ld\n", S_ISREG(st.st_mode), (unsigned)(st.st_mode & 0777), (long)st.st_size);
  printf("rename %d\n", rename("d/a.txt", "d/b.txt"));
  printf("symlink %d\n", symlink("b.txt", "d/link"));
  ssize_t length = readlink("d/link", link, sizeof link - 1);
  link[length < 0 ? 0 : length] = 0;
  printf("readlink %s\n", link);
  result = lstat("d/link", &st);
  printf("lstat %d link %d\n", result, S_ISLNK(st.st_mode));
  printf("truncate %d\n", truncate("d/b.txt", 7));
  run_cat("d/link");
  printf("\naccess %d", access("d/b.txt", R_OK));
  result = access("d/none", F_OK);
  printf(", missing %d %s\n", result, strerror(errno));
  DIR *dir = opendir("d");
  for (struct dirent *entry; (entry = readdir(dir)) != NULL && count < 16;) names[count++] = strdup(entry->d_name);
  closedir(dir);
  qsort(names, (size_t)count, sizeof names[0], by_name);
  for (int index = 0; index < count; index += 1) printf("entry %s\n", names[index]);
  result = unlink("d/link");
  printf("unlink %d %d\n", result, unlink("d/b.txt"));
  printf("rmdir %d\n", rmdir("d"));
  result = stat("d", &st);
  printf("stat gone %d %s\n", result, strerror(errno));
  return 0;
}

static int run_mem(void) {
  size_t total = 0;
  char *blocks[64];
  for (int index = 0; index < 64; index += 1) {
    size_t size = (size_t)(index + 1) * 40000;
    blocks[index] = malloc(size);
    memset(blocks[index], index + 1, size);
    total += size;
  }
  int kept = 1;
  for (int index = 0; index < 64; index += 1) {
    size_t size = (size_t)(index + 1) * 40000;
    kept &= blocks[index][0] == index + 1 && blocks[index][size - 1] == index + 1;
  }
  printf("allocated %zu, contents kept %d\n", total, kept);
  char *grown = realloc(blocks[0], 8u << 20);
  printf("realloc kept %d\n", grown[0] == 1 && grown[39999] == 1);
  free(grown);
  for (int index = 1; index < 64; index += 1) free(blocks[index]);
  unsigned char *zeros = calloc(1, 3u << 20);
  int clean = 1;
  for (size_t at = 0; at < 3u << 20; at += 1) clean &= zeros[at] == 0;
  printf("calloc after free is zero %d\n", clean);
  free(zeros);
  return 0;
}

static volatile sig_atomic_t taken;
static void on_signal(int signal) { taken = signal; }
static volatile sig_atomic_t from_self;
static void on_info(int signal, siginfo_t *info, void *context) {
  taken = signal;
#ifdef __APPLE__
  // macOS drops the sender of a signal that was pending while blocked.
  int sender = info->si_pid == getpid() || info->si_pid == 0;
#else
  int sender = info->si_pid == getpid();
#endif
  from_self = info->si_signo == signal && sender && context != NULL;
}

static int run_signal(void) {
  struct sigaction action, old;
  sigset_t block, pending;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_signal;
  sigemptyset(&action.sa_mask);
  printf("sigaction %d\n", sigaction(SIGUSR1, &action, &old));
  printf("old is default %d\n", old.sa_handler == SIG_DFL);
  int raised = raise(SIGUSR1);
  printf("raise %d, taken %d\n", raised, taken == SIGUSR1);
  sigaction(SIGUSR1, NULL, &old);
  printf("old is ours %d\n", old.sa_handler == on_signal);

  sigemptyset(&block);
  sigaddset(&block, SIGUSR2);
  action.sa_flags = SA_SIGINFO;
  action.sa_sigaction = on_info;
  printf("sigaction %d, block %d\n", sigaction(SIGUSR2, &action, NULL), sigprocmask(SIG_BLOCK, &block, NULL));
  taken = 0;
  kill(getpid(), SIGUSR2);
  sigpending(&pending);
  printf("blocked: taken %d, pending %d\n", taken, sigismember(&pending, SIGUSR2));
  sigprocmask(SIG_UNBLOCK, &block, NULL);
  printf("unblocked: taken %d, siginfo says us %d\n", taken == SIGUSR2, (int)from_self);

  printf("ignore %d\n", signal(SIGTERM, SIG_IGN) == SIG_DFL);
  printf("kill ignored %d\n", kill(getpid(), SIGTERM));
  printf("was ignored %d\n", signal(SIGTERM, SIG_DFL) == SIG_IGN);
  printf("dying\n");
  fflush(stdout);
  raise(SIGTERM);
  printf("survived\n");
  return 0;
}

static int run_pipe(void) {
  int ends[2];
  char buffer[16];
  printf("pipe %d\n", pipe(ends));
  struct pollfd waiting = {ends[0], POLLIN, 0};
  printf("poll empty %d\n", poll(&waiting, 1, 0));
  printf("write %zd\n", write(ends[1], "ping", 4));
  int ready = poll(&waiting, 1, -1);
  printf("poll ready %d, readable %d\n", ready, (waiting.revents & POLLIN) != 0);
  ssize_t got = read(ends[0], buffer, sizeof buffer);
  printf("read %zd %.*s\n", got, (int)got, buffer);
  printf("nonblock %d\n", fcntl(ends[0], F_SETFL, fcntl(ends[0], F_GETFL) | O_NONBLOCK));
  got = read(ends[0], buffer, 1);
  printf("read empty %zd %s\n", got, errno == EAGAIN ? "EAGAIN" : strerror(errno));
  close(ends[1]);
  printf("read closed %zd\n", read(ends[0], buffer, 1));
  FILE *out = fdopen(dup(1), "w");
  printf("isatty %d\n", isatty(1));
  fflush(stdout);
  fprintf(out, "through a duplicate\n");
  fclose(out);
  return 0;
}

static int run_time(void) {
  struct timespec before, after, nap = {0, 20000000};
  clock_gettime(CLOCK_MONOTONIC, &before);
  printf("nanosleep %d\n", nanosleep(&nap, NULL));
  clock_gettime(CLOCK_MONOTONIC, &after);
  long elapsed = (long)(after.tv_sec - before.tv_sec) * 1000000000 + after.tv_nsec - before.tv_nsec;
  printf("slept at least 20 ms %d\n", elapsed >= 20000000);
  time_t now = time(NULL);
  printf("after 2026 %d\n", now > 1767225600);
  time_t fixed = 1700000000;
  char text[64];
  strftime(text, sizeof text, "%Y-%m-%d %H:%M:%S", gmtime(&fixed));
  printf("gmtime %s\n", text);
  return 0;
}

static int run_format(void) {
  char cwd[256];
  printf("%5d|%-5d|%05d|%x|%o|%c|%10.3f|%e|%g\n", 42, 42, 42, 255, 8, 'z', 3.14159265, 12345.678, 0.0001);
  printf("%ld %lld %zu %s %.3s|\n", 1L << 40, 1LL << 62, sizeof(long long), "text", "truncated");
  printf("sqrt %.6f pow %.1f floor %.1f\n", sqrt(2.0), pow(2.0, 10.0), floor(-1.5));
  printf("strtol %ld strtod %.2f atoi %d\n", strtol("0x1f", NULL, 16), strtod("2.5e1", NULL), atoi("-17"));
  printf("toupper %c, strstr %s, snprintf %d\n", toupper('a'), strstr("haystack", "st"), snprintf(NULL, 0, "%d", 12345));
  printf("chdir %d\n", chdir("/"));
  printf("getcwd %s\n", getcwd(cwd, sizeof cwd));
  // stdout is flushed first: when the two libcs flush it on their own differs.
  fflush(stdout);
  fprintf(stderr, "to stderr\n");
  return 0;
}

/** A listener at `addr`, a client that connects to it, and a message each way. */
static void exchange(const char *label, int domain, struct sockaddr *addr, socklen_t length) {
  char buffer[32];
  struct sockaddr_storage peer;
  socklen_t peer_length = sizeof peer;
  int one = 1;
  int listener = socket(domain, SOCK_STREAM, 0);
  printf("%s: reuse %d", label, setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one));
  printf(" bind %d", bind(listener, addr, length));
  printf(" listen %d", listen(listener, 4));
  // The port the system chose, for the client.
  printf(" getsockname %d\n", getsockname(listener, addr, &length));
  int client = socket(domain, SOCK_STREAM, 0);
  printf("%s: connect %d", label, connect(client, addr, length));
  int served = accept(listener, (struct sockaddr *)&peer, &peer_length);
  printf(" accept %d family matches %d\n", served >= 0, peer.ss_family == domain);
  printf("%s: send %zd", label, send(client, "request", 7, 0));
  ssize_t got = recv(served, buffer, sizeof buffer, 0);
  printf(" recv %zd %.*s", got, (int)(got < 0 ? 0 : got), buffer);
  printf(" reply %zd", write(served, "response", 8));
  got = read(client, buffer, sizeof buffer);
  printf(" read %zd %.*s\n", got, (int)(got < 0 ? 0 : got), buffer);
  int type = 0;
  socklen_t type_length = sizeof type;
  int option = getsockopt(client, SOL_SOCKET, SO_TYPE, &type, &type_length);
  printf("%s: SO_TYPE %d stream %d", label, option, type == SOCK_STREAM);
  printf(" shutdown %d", shutdown(client, SHUT_WR));
  printf(" end of stream %zd\n", recv(served, buffer, sizeof buffer, 0));
  close(client);
  close(served);
  close(listener);
}

static int run_socket(void) {
  int pair[2];
  char buffer[16];
  printf("socketpair %d\n", socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
  printf("send %zd", send(pair[0], "ping", 4, 0));
  ssize_t got = recv(pair[1], buffer, sizeof buffer, 0);
  printf(" recv %zd %.*s\n", got, (int)(got < 0 ? 0 : got), buffer);
  struct pollfd waiting = {pair[0], POLLIN, 0};
  printf("poll quiet %d", poll(&waiting, 1, 0));
  send(pair[1], "!", 1, 0);
  printf(" poll ready %d\n", poll(&waiting, 1, 1000));
  close(pair[0]);
  close(pair[1]);

  struct sockaddr_un local;
  memset(&local, 0, sizeof local);
  local.sun_family = AF_UNIX;
  strcpy(local.sun_path, "probe.sock");
  exchange("unix", AF_UNIX, (struct sockaddr *)&local, sizeof local);
  printf("unlink %d\n", unlink("probe.sock"));

  struct sockaddr_in loopback;
  memset(&loopback, 0, sizeof loopback);
  loopback.sin_family = AF_INET;
  loopback.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  exchange("tcp", AF_INET, (struct sockaddr *)&loopback, sizeof loopback);
  printf("a port was chosen %d\n", ntohs(loopback.sin_port) != 0);

  int refused = socket(AF_INET, SOCK_STREAM, 0);
  loopback.sin_port = htons(1);
  int result = connect(refused, (struct sockaddr *)&loopback, sizeof loopback);
  printf("connect to a closed port %d %s\n", result, strerror(errno));
  result = socket(9999, SOCK_STREAM, 0);
  printf("socket of no family %d %s\n", result, errno == EAFNOSUPPORT ? "EAFNOSUPPORT" : strerror(errno));
  return 0;
}

/** Whether a signal is blocked, and whether another is ignored: what a spawned child inherits. */
static int run_sigstate(void) {
  sigset_t mask;
  struct sigaction term, user;
  sigprocmask(SIG_BLOCK, NULL, &mask);
  sigaction(SIGTERM, NULL, &term);
  sigaction(SIGUSR2, NULL, &user);
  printf("USR1 blocked %d, TERM ignored %d, USR2 ignored %d\n", sigismember(&mask, SIGUSR1),
         term.sa_handler == SIG_IGN, user.sa_handler == SIG_IGN);
  return 0;
}

static void report(const char *label, int spawned, pid_t pid) {
  int status = 0;
  if (spawned != 0) {
    printf("%s: not spawned: %s\n", label, strerror(spawned));
    return;
  }
  pid_t reaped = waitpid(pid, &status, 0);
  printf("%s: reaped ours %d", label, reaped == pid);
  if (WIFEXITED(status)) printf(", exit %d\n", WEXITSTATUS(status));
  else if (WIFSIGNALED(status)) printf(", signal %d\n", WTERMSIG(status));
  else printf(", status %x\n", status);
}

/** Spawns this program, at `self`, in each way a caller would. */
static int run_spawn(char *self) {
  extern char **environ;
  pid_t pid;
  int spawned;
  char buffer[256];
  // Children write to the same pipe; nothing may sit in this buffer when they do.
  setvbuf(stdout, NULL, _IONBF, 0);

  char *plain[] = {"probe", "args", "from", "a child", NULL};
  spawned = posix_spawn(&pid, self, NULL, NULL, plain, environ);
  report("inherited stdout", spawned, pid);

  char *env_args[] = {"probe", "env", "GREETING", "ONLY", NULL};
  char *env[] = {"ONLY=the child's", NULL};
  spawned = posix_spawn(&pid, self, NULL, NULL, env_args, env);
  report("its own environment", spawned, pid);

  char *code[] = {"probe", "exit", "7", NULL};
  spawned = posix_spawn(&pid, self, NULL, NULL, code, environ);
  report("exit code", spawned, pid);

  char *aborts[] = {"probe", "abort", NULL};
  spawned = posix_spawn(&pid, self, NULL, NULL, aborts, environ);
  report("abort", spawned, pid);

  spawned = posix_spawn(&pid, "./no-such-program", NULL, NULL, plain, environ);
  report("missing program", spawned, pid);

  // File actions: the child's stdin is a file it opens, its stdout a pipe this process reads.
  int ends[2];
  posix_spawn_file_actions_t actions;
  char *upper[] = {"probe", "upper", NULL};
  pipe(ends);
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 0, "notes.txt", O_RDONLY, 0);
  posix_spawn_file_actions_adddup2(&actions, ends[1], 1);
  posix_spawn_file_actions_addclose(&actions, ends[0]);
  posix_spawn_file_actions_addclose(&actions, ends[1]);
  spawned = posix_spawn(&pid, self, &actions, NULL, upper, environ);
  posix_spawn_file_actions_destroy(&actions);
  close(ends[1]);
  size_t total = 0;
  for (ssize_t got; (got = read(ends[0], buffer + total, sizeof buffer - 1 - total)) > 0;) total += (size_t)got;
  buffer[total] = 0;
  close(ends[0]);
  printf("through a pipe: %s", buffer);
  report("file actions", spawned, pid);

  // Attributes: the child starts with a mask of its own, and one ignored signal back at default.
  posix_spawnattr_t attributes;
  sigset_t mask, defaults;
  char *state[] = {"probe", "sigstate", NULL};
  signal(SIGTERM, SIG_IGN);
  signal(SIGUSR2, SIG_IGN);
  spawned = posix_spawn(&pid, self, NULL, NULL, state, environ);
  report("ignored signals are inherited", spawned, pid);
  sigemptyset(&mask);
  sigaddset(&mask, SIGUSR1);
  sigemptyset(&defaults);
  sigaddset(&defaults, SIGTERM);
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setsigmask(&attributes, &mask);
  posix_spawnattr_setsigdefault(&attributes, &defaults);
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  spawned = posix_spawn(&pid, self, NULL, &attributes, state, environ);
  posix_spawnattr_destroy(&attributes);
  report("mask and defaults", spawned, pid);
  signal(SIGTERM, SIG_DFL);
  signal(SIGUSR2, SIG_DFL);

  // posix_spawnp finds the program by name in PATH.
  char *slash = strrchr(self, '/');
  char path[512];
  snprintf(path, sizeof path, "/nowhere:%.*s", (int)(slash - self), self);
  setenv("PATH", path, 1);
  spawned = posix_spawnp(&pid, slash + 1, NULL, NULL, plain, environ);
  report("by name on PATH", spawned, pid);
  spawned = posix_spawnp(&pid, "no-such-program", NULL, NULL, plain, environ);
  report("missing name", spawned, pid);
  return 0;
}

/** `system` and `popen`: /bin/sh by way of posix_spawn. */
static int run_shell(void) {
  char line[128];
  setvbuf(stdout, NULL, _IONBF, 0);
  int status = system("echo from the shell; exit 3");
  printf("system exited %d with %d\n", WIFEXITED(status), WEXITSTATUS(status));
  FILE *out = popen("echo read from popen", "r");
  printf("popen %d\n", out != NULL);
  if (out == NULL) return 1;
  while (fgets(line, sizeof line, out) != NULL) printf("line: %s", line);
  status = pclose(out);
  printf("pclose exit %d\n", WEXITSTATUS(status));
  FILE *in = popen("tr a-z A-Z", "w");
  fprintf(in, "written to popen\n");
  status = pclose(in);
  printf("pclose exit %d\n", WEXITSTATUS(status));
  return 0;
}

static jmp_buf out_of_the_dive;
static sigjmp_buf out_of_the_handler;

static void dive(int depth, int value) {
  char frame[128];
  memset(frame, depth, sizeof frame);
  if (depth == 0) longjmp(out_of_the_dive, value);
  dive(depth - 1, value);
  printf("not reached %d\n", frame[0]);
}

static void jump_out(int signal) { siglongjmp(out_of_the_handler, signal); }

static int run_jump(void) {
  volatile int rounds = 0;
  int came_back = setjmp(out_of_the_dive);
  printf("setjmp %d on round %d\n", came_back, (int)rounds);
  if (rounds < 3) {
    rounds += 1;
    dive(200, rounds * 10);
  }
  jmp_buf zero;
  volatile int jumped = 0;
  came_back = setjmp(zero);
  if (!jumped) {
    jumped = 1;
    longjmp(zero, 0);
  }
  printf("a jump with 0 arrives as %d\n", came_back);
  // Out of a signal handler, as an interpreter's interrupt does.
  signal(SIGUSR1, jump_out);
  volatile int handled = 0;
  came_back = sigsetjmp(out_of_the_handler, 1);
  if (came_back != 0) handled += 1;
  // The second time shows the jump left the signal unblocked, as the saved mask says.
  if (handled < 2) {
    raise(SIGUSR1);
    printf("not reached\n");
  }
  sigset_t mask;
  sigprocmask(SIG_BLOCK, NULL, &mask);
  printf("out of the handler %d times, still blocked %d\n", (int)handled, sigismember(&mask, SIGUSR1));
  char *block = malloc(1000);
  printf("still allocating %d\n", block != NULL);
  free(block);
  return 0;
}

/** fork and exec, the way a program written for Unix starts a child. Everything is in one
 *  function: where fork is an emulation, its caller has to be running still at the exec. */
static int run_fork(char *self) {
  int status;
  setvbuf(stdout, NULL, _IONBF, 0);

  pid_t pid = fork();
  if (pid == 0) {
    execl(self, "probe", "args", "from", "fork's child", (char *)NULL);
    _exit(126);
  }
  pid_t reaped = waitpid(pid, &status, 0);
  printf("exec: a pid %d, reaped ours %d, exit %d\n", pid > 0, reaped == pid, WEXITSTATUS(status));

  // The child sends its output down a pipe and moves to another directory first.
  int ends[2];
  char buffer[256];
  pipe(ends);
  pid = fork();
  if (pid == 0) {
    close(ends[0]);
    dup2(ends[1], 1);
    dup2(ends[1], 2);
    close(ends[1]);
    chdir("/");
    execl(self, "probe", "format", (char *)NULL);
    _exit(126);
  }
  close(ends[1]);
  size_t total = 0;
  for (ssize_t got; (got = read(ends[0], buffer + total, sizeof buffer - 1 - total)) > 0;) total += (size_t)got;
  buffer[total] = 0;
  close(ends[0]);
  waitpid(pid, &status, 0);
  char *last = strstr(buffer, "getcwd");
  printf("redirected: exit %d, %s", WEXITSTATUS(status), last == NULL ? "nothing\n" : last);

  // A failed exec: the child reports errno through a close-on-exec pipe and leaves.
  int notify[2];
  int failure = 0;
  pipe(notify);
  fcntl(notify[1], F_SETFD, FD_CLOEXEC);
  pid = fork();
  if (pid == 0) {
    close(notify[0]);
    execl("./no-such-program", "none", (char *)NULL);
    int code = errno;
    write(notify[1], &code, sizeof code);
    _exit(127);
  }
  close(notify[1]);
  ssize_t told = read(notify[0], &failure, sizeof failure);
  close(notify[0]);
  waitpid(pid, &status, 0);
  printf("failed exec: told %zd %s, exit %d\n", told, strerror(failure), WEXITSTATUS(status));

  // The same pipe when exec succeeds: it closes, and the parent reads end of file.
  pipe(notify);
  fcntl(notify[1], F_SETFD, FD_CLOEXEC);
  pid = fork();
  if (pid == 0) {
    close(notify[0]);
    execl(self, "probe", "exit", "4", (char *)NULL);
    _exit(127);
  }
  close(notify[1]);
  told = read(notify[0], &failure, sizeof failure);
  close(notify[0]);
  waitpid(pid, &status, 0);
  printf("good exec: told %zd, exit %d\n", told, WEXITSTATUS(status));

  // A child that leaves without exec.
  pid = fork();
  if (pid == 0) _exit(5);
  waitpid(pid, &status, 0);
  printf("no exec: exited %d with %d\n", WIFEXITED(status), WEXITSTATUS(status));

  // Signals set up between fork and exec reach the program.
  signal(SIGTERM, SIG_IGN);
  signal(SIGUSR2, SIG_IGN);
  pid = fork();
  if (pid == 0) {
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGUSR1);
    sigprocmask(SIG_BLOCK, &mask, NULL);
    signal(SIGTERM, SIG_DFL);
    execl(self, "probe", "sigstate", (char *)NULL);
    _exit(126);
  }
  waitpid(pid, &status, 0);
  sigset_t ours;
  sigprocmask(SIG_BLOCK, NULL, &ours);
  struct sigaction term;
  sigaction(SIGTERM, NULL, &term);
  printf("the parent keeps its own: USR1 blocked %d, TERM ignored %d\n", sigismember(&ours, SIGUSR1),
         term.sa_handler == SIG_IGN);
  signal(SIGTERM, SIG_DFL);
  signal(SIGUSR2, SIG_DFL);

  // vfork and a search of PATH.
  char *slash = strrchr(self, '/');
  char path[512];
  snprintf(path, sizeof path, "/nowhere:%.*s", (int)(slash - self), self);
  setenv("PATH", path, 1);
  pid = vfork();
  if (pid == 0) {
    execlp(slash + 1, "probe", "args", "by name", (char *)NULL);
    _exit(126);
  }
  waitpid(pid, &status, 0);
  printf("vfork and execlp: exit %d\n", WEXITSTATUS(status));
  return 0;
}

enum { WORKERS = 4, ROUNDS = 20000 };
static pthread_mutex_t counter_lock = PTHREAD_MUTEX_INITIALIZER;
static long counter;
static _Thread_local int own = 7;

static void *count(void *arg) {
  long id = (long)arg;
  own += (int)id;
  // Memory from the allocator every thread shares, kept across the loop.
  char *block = malloc(100000);
  memset(block, (int)id, 100000);
  for (int round = 0; round < ROUNDS; round += 1) {
    pthread_mutex_lock(&counter_lock);
    counter += 1;
    pthread_mutex_unlock(&counter_lock);
  }
  long kept = block[0] == id && block[99999] == id && own == 7 + id;
  free(block);
  return (void *)(id * 10 + kept);
}

static pthread_mutex_t turn_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t turn_changed = PTHREAD_COND_INITIALIZER;
static int turn;
static char said[64];

/** Waits for its turn on a condition variable, then passes it on: the order is forced. */
static void *speak(void *arg) {
  int mine = (int)(long)arg;
  pthread_mutex_lock(&turn_lock);
  while (turn != mine) pthread_cond_wait(&turn_changed, &turn_lock);
  said[mine] = (char)('a' + mine);
  turn += 1;
  pthread_cond_broadcast(&turn_changed);
  pthread_mutex_unlock(&turn_lock);
  return NULL;
}

static void *through_a_pipe(void *arg) {
  int *ends = arg;
  char buffer[32];
  ssize_t got = read(ends[0], buffer, sizeof buffer);
  write(ends[1 + 2], buffer, (size_t)got);
  return NULL;
}

static int lock_bytes(int fd, int command, short type, off_t start, off_t length) {
  struct flock lock = {.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = length};
  return fcntl(fd, command, &lock);
}

static void lock_query(int fd, short type, off_t start, off_t length) {
  struct flock lock = {.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = length};
  int result = fcntl(fd, F_GETLK, &lock);
  if (lock.l_type == F_UNLCK) {
    printf("  query %d+%d: %d, free\n", (int)start, (int)length, result);
    return;
  }
  printf("  query %d+%d: %d, %s lock at %d+%d held by the parent: %d\n", (int)start, (int)length, result,
         lock.l_type == F_WRLCK ? "a write" : "a read", (int)lock.l_start, (int)lock.l_len, lock.l_pid == getppid());
}

/* The child of run_lock: what another process sees of the parent's locks. */
static int run_lock_child(const char *mode) {
  int fd = open("locked.txt", O_RDWR);
  setvbuf(stdout, NULL, _IONBF, 0);
  if (strcmp(mode, "try") == 0) {
    int result = lock_bytes(fd, F_SETLK, F_WRLCK, 5, 1);
    int refused = result == -1 && (errno == EAGAIN || errno == EACCES);
    printf("  write lock inside the parent's: %d, refused: %d\n", result, refused);
    lock_query(fd, F_WRLCK, 0, 10);
    lock_query(fd, F_WRLCK, 20, 10);
    lock_query(fd, F_RDLCK, 20, 10);
    lock_query(fd, F_WRLCK, 10, 10);
    printf("  read lock beside the parent's read lock: %d\n", lock_bytes(fd, F_SETLK, F_RDLCK, 25, 1));
    result = lock_bytes(fd, F_SETLK, F_WRLCK, 25, 1);
    printf("  write lock there: %d\n", result);
    printf("  write lock on free bytes to the end: %d\n", lock_bytes(fd, F_SETLK, F_WRLCK, 100, 0));
    return 0;
  }
  if (strcmp(mode, "wait") == 0) {
    printf("  child waits for byte 0\n");
    int result = lock_bytes(fd, F_SETLKW, F_WRLCK, 0, 1);
    printf("  child has byte 0: %d\n", result);
    return 0;
  }
  printf("  write lock after the parent closed another descriptor: %d\n", lock_bytes(fd, F_SETLK, F_WRLCK, 0, 10));
  return 0;
}

/* POSIX record locks between this process and children it spawns. */
static int run_lock(char *self) {
  extern char **environ;
  pid_t pid;
  int status;
  setvbuf(stdout, NULL, _IONBF, 0);
  int fd = open("locked.txt", O_RDWR | O_CREAT | O_TRUNC, 0644);
  int result = lock_bytes(fd, F_SETLK, F_WRLCK, 0, 10);
  printf("write lock 0+10: %d\n", result);
  result = lock_bytes(fd, F_SETLK, F_RDLCK, 20, 10);
  printf("read lock 20+10: %d\n", result);
  lock_query(fd, F_WRLCK, 0, 0);

  char *try[] = {"probe", "lock-child", "try", NULL};
  posix_spawn(&pid, self, NULL, NULL, try, environ);
  waitpid(pid, &status, 0);
  printf("child exited %d; its locks went with it: %d\n", WEXITSTATUS(status), lock_bytes(fd, F_SETLK, F_WRLCK, 100, 0));

  char *wait[] = {"probe", "lock-child", "wait", NULL};
  posix_spawn(&pid, self, NULL, NULL, wait, environ);
  struct timespec pause = {.tv_sec = 0, .tv_nsec = 300 * 1000 * 1000};
  nanosleep(&pause, NULL);
  printf("parent unlocks byte 0\n");
  lock_bytes(fd, F_SETLK, F_UNLCK, 0, 1);
  waitpid(pid, &status, 0);
  printf("child exited %d\n", WEXITSTATUS(status));

  // The whole file again, then close another descriptor of it: the locks go.
  printf("write lock on everything: %d\n", lock_bytes(fd, F_SETLK, F_WRLCK, 0, 0));
  close(open("locked.txt", O_RDONLY));
  char *after[] = {"probe", "lock-child", "after", NULL};
  posix_spawn(&pid, self, NULL, NULL, after, environ);
  waitpid(pid, &status, 0);
  printf("child exited %d\n", WEXITSTATUS(status));
  close(fd);
  unlink("locked.txt");
  return 0;
}

static int run_threads(void) {
  pthread_t workers[WORKERS];
  void *result;
  for (long id = 1; id <= WORKERS; id += 1) {
    int failed = pthread_create(&workers[id - 1], NULL, count, (void *)id);
    if (failed != 0) {
      printf("pthread_create: %s\n", strerror(failed));
      return 1;
    }
  }
  for (long id = 1; id <= WORKERS; id += 1) {
    pthread_join(workers[id - 1], &result);
    printf("thread %ld returned %ld\n", id, (long)result);
  }
  printf("counter %ld, the main thread's own %d\n", counter, own);

  for (long id = 0; id < WORKERS; id += 1) pthread_create(&workers[id], NULL, speak, (void *)(WORKERS - 1 - id));
  for (long id = 0; id < WORKERS; id += 1) pthread_join(workers[id], NULL);
  printf("in turn: %s\n", said);

  // A thread blocked in read is woken by this thread's write, and answers on a second pipe.
  int ends[4];
  char buffer[32];
  pipe(ends);
  pipe(ends + 2);
  pthread_create(&workers[0], NULL, through_a_pipe, ends);
  write(ends[1], "to a thread", 11);
  ssize_t got = read(ends[2], buffer, sizeof buffer);
  pthread_join(workers[0], NULL);
  printf("echoed %.*s\n", (int)got, buffer);
  return 0;
}

static void last_words(void) { printf("atexit ran\n"); }

int main(int argc, char **argv) {
  const char *command = argc > 1 ? argv[1] : "";
  if (strcmp(command, "args") == 0) {
    for (int index = 2; index < argc; index += 1) printf("%s\n", argv[index]);
    return 0;
  }
  if (strcmp(command, "env") == 0) {
    for (int index = 2; index < argc; index += 1) {
      const char *value = getenv(argv[index]);
      printf("%s=%s\n", argv[index], value == NULL ? "(unset)" : value);
    }
    return 0;
  }
  if (strcmp(command, "upper") == 0) {
    for (int byte; (byte = getchar()) != EOF;) putchar(toupper(byte));
    return 0;
  }
  if (strcmp(command, "cat") == 0) return run_cat(argv[2]);
  if (strcmp(command, "files") == 0) return run_files();
  if (strcmp(command, "mem") == 0) return run_mem();
  if (strcmp(command, "signal") == 0) return run_signal();
  if (strcmp(command, "pipe") == 0) return run_pipe();
  if (strcmp(command, "socket") == 0) return run_socket();
  if (strcmp(command, "spawn") == 0) return run_spawn(argv[2]);
  if (strcmp(command, "sigstate") == 0) return run_sigstate();
  if (strcmp(command, "shell") == 0) return run_shell();
  if (strcmp(command, "jump") == 0) return run_jump();
  if (strcmp(command, "fork") == 0) return run_fork(argv[2]);
  if (strcmp(command, "threads") == 0) return run_threads();
  if (strcmp(command, "lock") == 0) return run_lock(argv[2]);
  if (strcmp(command, "lock-child") == 0) return run_lock_child(argv[2]);
  if (strcmp(command, "time") == 0) return run_time();
  if (strcmp(command, "format") == 0) return run_format();
  if (strcmp(command, "exit") == 0) exit(atoi(argv[2]));
  if (strcmp(command, "atexit") == 0) {
    // Buffered output and an atexit handler, with main returning: both must come out.
    atexit(last_words);
    for (int index = 0; index < 3; index += 1) printf("line %d\n", index);
    return 5;
  }
  if (strcmp(command, "abort") == 0) {
    printf("before abort\n");
    fflush(stdout);
    abort();
  }
  printf("usage: probe <command>\n");
  return 2;
}
