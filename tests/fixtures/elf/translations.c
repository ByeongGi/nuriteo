// What a translation of code must never outlive, for a machine whose processes share what the
// engine compiled (packages/process-runtime/test/elf-translations.test.ts): each mode runs code
// until it is surely translated, changes it in one of the ways there are, and runs it again.
//
//   translations code <n>     code written at a fixed address, which returns n
//   translations rewrite      the same address with other code after a flush
//   translations protect      a forked child changes its copy through mprotect, its parent does not
//   translations trace        a parent changes its stopped child's code with ptrace
//   translations twice        one file mapped at two addresses, its code relative to where it is
//   translations remap        another file's pages put over code with MAP_FIXED
#define _GNU_SOURCE
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/ptrace.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#define AT ((uint32_t *)0x30000000)
#define RET 0x00008067u
typedef long function(void);

// addi a0, zero, n
static uint32_t gives(long n) { return (uint32_t)n << 20 | 0x513; }

static void flush(void *from, size_t bytes) { syscall(259, from, (char *)from + bytes, 0L); }

static uint32_t *room(uint32_t *at, int protection) {
  uint32_t *got = mmap(at, 4096, protection, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
  if (got == MAP_FAILED) perror("mmap"), exit(1);
  return got;
}

static void writes(uint32_t *at, long n) {
  at[0] = gives(n), at[1] = RET;
  flush(at, 8);
}

// Many times what it takes to be translated, and to be one unit with its caller. Every call is checked.
static long hot(uint32_t *at) {
  function *volatile call = (function *)at;
  long first = call();
  for (long turn = 0; turn < 300000; turn += 1)
    if (call() != first) return -1;
  return first;
}

static void ended(pid_t pid) {
  int status;
  fflush(stdout);
  waitpid(pid, &status, 0);
  printf("child: %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : -1);
}

static void protect(void) {
  writes(room(AT, PROT_READ | PROT_WRITE | PROT_EXEC), 11);
  mprotect(AT, 4096, PROT_READ | PROT_EXEC);
  printf("before: %ld\n", hot(AT));
  fflush(stdout);
  pid_t pid = fork();
  if (pid == 0) {
    printf("child, the same: %ld\n", hot(AT));
    mprotect(AT, 4096, PROT_READ | PROT_WRITE);
    AT[0] = gives(12);
    mprotect(AT, 4096, PROT_READ | PROT_EXEC);
    flush(AT, 4);
    printf("child, changed: %ld\n", hot(AT));
    fflush(stdout);
    _exit(0);
  }
  ended(pid);
  printf("parent: %ld\n", hot(AT));
}

static void trace(void) {
  writes(room(AT, PROT_READ | PROT_WRITE | PROT_EXEC), 21);
  printf("before: %ld\n", hot(AT));
  fflush(stdout);
  pid_t pid = fork();
  if (pid == 0) {
    ptrace(PTRACE_TRACEME, 0, 0, 0);
    long before = hot(AT);
    raise(SIGSTOP);
    printf("child: %ld, then %ld\n", before, hot(AT));
    fflush(stdout);
    _exit(0);
  }
  int status;
  waitpid(pid, &status, 0);
  long word = (long)((uint64_t)RET << 32 | gives(22));
  printf("poked: %ld\n", ptrace(PTRACE_POKETEXT, pid, AT, word));
  ptrace(PTRACE_CONT, pid, 0, 0);
  ended(pid);
  printf("parent: %ld\n", hot(AT));
}

static int filed(const char *name, const uint32_t *code, size_t bytes) {
  int fd = open(name, O_RDWR | O_CREAT | O_TRUNC, 0700);
  if (fd < 0 || ftruncate(fd, 4096) != 0 || write(fd, code, bytes) != (ssize_t)bytes) perror(name), exit(1);
  unlink(name);
  return fd;
}

static void *mapped(int fd, void *at) {
  void *got = mmap(at, 4096, PROT_READ | PROT_EXEC, MAP_PRIVATE | MAP_FIXED, fd, 0);
  if (got == MAP_FAILED) perror("mmap"), exit(1);
  return got;
}

static void twice(void) {
  // auipc a0, 0: where it is itself.
  uint32_t code[] = {0x00000517, RET};
  int fd = filed("/tmp/translations-twice", code, sizeof code);
  uint32_t *one = mapped(fd, AT), *two = mapped(fd, AT + 4096);
  printf("one: %lx, two: %lx, one: %lx\n", hot(one), hot(two), hot(one));
}

static void remap(void) {
  uint32_t code[] = {gives(31), RET}, other[] = {gives(32), RET};
  int one = filed("/tmp/translations-one", code, sizeof code), two = filed("/tmp/translations-two", other, sizeof other);
  mapped(one, AT);
  long before = hot(AT);
  mapped(two, AT);
  flush(AT, 8);
  printf("before: %ld, after: %ld\n", before, hot(AT));
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  if (strcmp(mode, "code") == 0) {
    writes(room(AT, PROT_READ | PROT_WRITE | PROT_EXEC), atol(argv[2]));
    printf("%ld\n", hot(AT));
  } else if (strcmp(mode, "rewrite") == 0) {
    room(AT, PROT_READ | PROT_WRITE | PROT_EXEC);
    for (long n = 1; n <= 5; n += 1) writes(AT, n), printf("%ld ", hot(AT));
    printf("\n");
  } else if (strcmp(mode, "protect") == 0) protect();
  else if (strcmp(mode, "trace") == 0) trace();
  else if (strcmp(mode, "twice") == 0) twice();
  else if (strcmp(mode, "remap") == 0) remap();
  else return 2;
  return 0;
}
