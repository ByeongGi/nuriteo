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
//   translations beside       new functions put next to old ones, which stay
//   translations toggles      a page that is written and run by turns, never both at once
//   translations patches      a call that is pointed elsewhere, over and over
//   translations fence        code changed on one processor, which says so with fence.i alone
//   translations order        an atomic instruction that is ordered is so for what comes after it
//   translations threads      code another thread is in the middle of: what it reads of the
//                             program's data after a flush never comes with the code from before
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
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

#define RWX (PROT_READ | PROT_WRITE | PROT_EXEC)

// jal ra, by: to `by` bytes from the instruction.
static uint32_t calls(long by) {
  uint32_t at = (uint32_t)by;
  return (at >> 20 & 1) << 31 | (at >> 1 & 0x3ff) << 21 | (at >> 11 & 1) << 20 | (at >> 12 & 0xff) << 12 | 0xef;
}

static void beside(void) {
  room(AT, RWX);
  long wrong = 0, sum = 0;
  for (long n = 0; n < 100; n += 1) {
    writes(AT + n * 2, n);
    wrong += hot(AT + n * 2) != n;
    // And one from before, which is as it was.
    sum += ((function *)(AT + n / 2 * 2))();
  }
  printf("wrong: %ld, sum: %ld\n", wrong, sum);
}

static void toggles(void) {
  room(AT, PROT_READ | PROT_WRITE);
  long wrong = 0;
  for (long n = 0; n < 300; n += 1) {
    mprotect(AT, 4096, PROT_READ | PROT_WRITE);
    // One that is new, and every third time the first one changed.
    AT[2 + n * 2] = gives(n), AT[3 + n * 2] = RET;
    if (n % 3 == 0) AT[0] = gives(n), AT[1] = RET;
    mprotect(AT, 4096, PROT_READ | PROT_EXEC);
    flush(AT, 4096);
    for (long turn = 0; turn < 2000; turn += 1) {
      wrong += ((function *)AT)() != n - n % 3;
      wrong += ((function *)(AT + 2 + n * 2))() != n;
      wrong += ((function *)(AT + 2 + n / 2 * 2))() != n / 2;
    }
  }
  printf("wrong: %ld\n", wrong);
}

static void patches(void) {
  room(AT, RWX);
  writes(AT + 64, 1), writes(AT + 128, 2);
  // addi sp, sp, -16; sd ra, 8(sp); the call; ld ra, 8(sp); addi sp, sp, 16; ret
  uint32_t code[] = {0xff010113, 0x00113423, 0, 0x00813083, 0x01010113, RET};
  memcpy(AT, code, sizeof code);
  long wrong = 0;
  for (long n = 0; n < 5000; n += 1) {
    // In the end it stays as it is.
    long to = n < 4000 ? n % 2 : 1;
    AT[2] = calls((to ? 128 : 64) * 4 - 8);
    flush(AT + 2, 4);
    for (long turn = 0; turn < 600; turn += 1) wrong += ((function *)AT)() != to + 1;
  }
  printf("wrong: %ld\n", wrong);
}

static void fence(void) {
  room(AT, RWX);
  long wrong = 0;
  for (long n = 0; n < 500; n += 1) {
    AT[0] = gives(n), AT[1] = RET;
    __asm__ volatile(".4byte 0x0000100f" ::: "memory");
    for (long turn = 0; turn < 1000; turn += 1) wrong += ((function *)AT)() != n;
  }
  printf("wrong: %ld\n", wrong);
}

// long watch(struct watched *): loops inside one unit until told to stop, and returns how often
// the number in its code was less than the one it had read from memory before.
struct watched { _Atomic long told, stop, turns; };
extern uint32_t watch[], watch_number[], watch_end[];
__asm__(".pushsection .text\n.option push\n.option norvc\n.balign 4\n"
        "watch: mv t3, a0\n li a0, 0\n"
        "1: ld t0, 0(t3)\n fence r, rw\n"
        "watch_number: addi t1, zero, 0\n"
        " slt t2, t1, t0\n add a0, a0, t2\n"
        " ld t4, 16(t3)\n addi t4, t4, 1\n sd t4, 16(t3)\n"
        " ld t2, 8(t3)\n beqz t2, 1b\n ret\n"
        "watch_end:\n.option pop\n.popsection");

static void *watches(void *watched) { return (void *)((long (*)(void *))AT)(watched); }

static void threads(void) {
  room(AT, RWX);
  memcpy(AT, watch, (char *)watch_end - (char *)watch);
  flush(AT, 4096);
  static struct watched watched;
  pthread_t thread;
  pthread_create(&thread, 0, watches, &watched);
  uint32_t *number = AT + (watch_number - watch);
  for (long n = 1; n <= 2000; n += 1) {
    // Until it went round once more, for it to be in the loop, translated.
    long turns = atomic_load(&watched.turns);
    while (atomic_load(&watched.turns) < turns + (n < 20 ? 200000 : 1)) usleep(0);
    __atomic_store_n(number, (uint32_t)n << 20 | 0x313, __ATOMIC_RELAXED);
    flush(number, 4);
    atomic_store(&watched.told, n);
  }
  atomic_store(&watched.stop, 1);
  void *stale;
  pthread_join(thread, &stale);
  printf("stale: %ld\n", (long)stale);
}

// Two threads that each say they are there and then look whether the other is: one of them sees
// the other, which is how a lock is given back without losing who waits for it.
enum { CELLS = 256, ROUNDS = 3000 };
struct cell { long value; char apart[248]; };
static struct cell here[2][CELLS], there[2][CELLS];
static _Atomic long phases[2];
static int kind;
static long neither;

static long swapped(long *own, const long *other, long value) {
  long old, seen;
  if (kind == 0)
    __asm__ volatile("amoswap.d.aqrl %0, %3, (%2)\n ld %1, 0(%4)"
                     : "=&r"(old), "=&r"(seen) : "r"(own), "r"(value), "r"(other) : "memory");
  else
    __asm__ volatile("1: lr.d.aqrl %0, (%2)\n sc.d.aqrl %0, %3, (%2)\n bnez %0, 1b\n ld %1, 0(%4)"
                     : "=&r"(old), "=&r"(seen) : "r"(own), "r"(value), "r"(other) : "memory");
  return seen;
}

// Goes on when the other thread is as far.
static void meet(long me, long phase) {
  atomic_store(&phases[me], phase);
  while (atomic_load(&phases[1 - me]) < phase);
}

static void *says(void *argument) {
  long me = (long)argument;
  for (long round = 1; round <= ROUNDS; round += 1) {
    meet(me, round * 2);
    for (int index = 0; index < CELLS; index += 1)
      there[me][index].value = swapped(&here[me][index].value, &here[1 - me][index].value, round);
    meet(me, round * 2 + 1);
    for (int index = 0; index < CELLS && me == 0; index += 1)
      neither += there[0][index].value < round && there[1][index].value < round;
  }
  return 0;
}

static void order(void) {
  for (kind = 0; kind < 2; kind += 1) {
    pthread_t thread;
    atomic_store(&phases[0], 0), atomic_store(&phases[1], 0);
    memset(here, 0, sizeof here);
    pthread_create(&thread, 0, says, (void *)1);
    says((void *)0);
    pthread_join(thread, 0);
    printf("%s: %ld\n", kind == 0 ? "amoswap" : "lr and sc", neither);
  }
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
  else if (strcmp(mode, "beside") == 0) beside();
  else if (strcmp(mode, "toggles") == 0) toggles();
  else if (strcmp(mode, "patches") == 0) patches();
  else if (strcmp(mode, "fence") == 0) fence();
  else if (strcmp(mode, "order") == 0) order();
  else if (strcmp(mode, "threads") == 0) threads();
  else return 2;
  return 0;
}
