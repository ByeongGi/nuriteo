// A portable C program for the WALI host's tests: each subcommand uses one part of libc and
// prints what it saw. Built against wali-musl for the kernel and with the host's compiler for
// this machine, so a test compares the two outputs. Nothing here may print what differs
// between machines: no ids, inode numbers, times or addresses.
//
//   probe <args|env|upper|cat|files|mem|signal|pipe|socket|time|format|exit|atexit|abort> ...
#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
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
