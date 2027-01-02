// What the kernel does with the vector registers of a riscv64 program: in signal frames, for
// threads, children and new programs, for a debugger and in a core dump, and who may have them.
// Every line says what was found; packages/process-runtime/test/elf-vectors.test.ts has what
// Linux 6.18 would (arch/riscv/kernel/signal.c, vector.c and ptrace.c).
//
//   vector-state signals | control | tasks | ptrace | dump
//   vector-state told <how often>   what a new program is told; runs itself that often
#include <elf.h>
#include <errno.h>
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/resource.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <ucontext.h>
#include <unistd.h>

typedef uint64_t u64;
enum { SET_CONTROL = 69, GET_CONTROL = 70, VECTOR_SET = 0x901, MAGIC = 0x53465457 };

// `struct __riscv_v_ext_state` after its header, and the registers.
struct saved {
  uint32_t magic, size;
  u64 vstart, vl, vtype, vcsr, vlenb, datap;
  uint8_t v[32][16];
};
struct regset {
  u64 vstart, vl, vtype, vcsr, vlenb;
  uint8_t v[32][16];
};

#define V(text) ".option push\n.option arch, +v\n" text ".option pop\n"

// Fills the registers from `in`, sets a shape, stops at an `ebreak`, and gives what is there after.
static void around(const uint8_t in[32][16], uint8_t out[32][16], u64 *vl, u64 *vcsr) {
  __asm__ volatile(V("mv t0, %[in]\nvl8re8.v v0, (t0)\naddi t0, t0, 128\nvl8re8.v v8, (t0)\n"
                     "addi t0, t0, 128\nvl8re8.v v16, (t0)\naddi t0, t0, 128\nvl8re8.v v24, (t0)\n"
                     "li t0, 5\nvsetvli zero, t0, e16, m2, ta, mu\ncsrwi vcsr, 5\n"
                     ".option norvc\nebreak\n"
                     "csrr %[vl], vl\ncsrr %[vcsr], vcsr\n"
                     "mv t0, %[out]\nvs8r.v v0, (t0)\naddi t0, t0, 128\nvs8r.v v8, (t0)\n"
                     "addi t0, t0, 128\nvs8r.v v16, (t0)\naddi t0, t0, 128\nvs8r.v v24, (t0)\n")
                   : [vl] "=&r"(*vl), [vcsr] "=&r"(*vcsr)
                   : [in] "r"(in), [out] "r"(out)
                   : "t0", "memory");
}

// All of the registers, and the shape with them.
static void spoil(void) {
  __asm__ volatile(V("vsetvli t0, zero, e8, m8, ta, ma\nvmv.v.i v0, -1\nvmv.v.i v8, -1\nvmv.v.i v16, -1\n"
                     "vmv.v.i v24, -1\ncsrwi vcsr, 0\n")
                   :
                   :
                   : "t0");
}

static void pattern(uint8_t v[32][16], int seed) {
  for (int reg = 0; reg < 32; reg += 1)
    for (int at = 0; at < 16; at += 1) v[reg][at] = (uint8_t)(reg * 16 + at + seed);
}

static struct saved *saved_in(void *context) {
  // The last eight bytes of the floating-point state, which are the last of `ucontext_t`.
  return (struct saved *)((char *)context + 952);
}

static uint8_t given[32][16], found[32][16];
static sigjmp_buf back;
static int breaks_it;

static void on_trap(int signal, siginfo_t *info, void *context) {
  (void)signal, (void)info;
  struct saved *saved = saved_in(context);
  if (saved->magic == 0) printf("no vectors in the frame, and %u after\n", saved->size);
  else {
    printf("magic %x size %u vstart %llu vl %llu vtype %llx vcsr %llu vlenb %llu\n", saved->magic, saved->size,
           (unsigned long long)saved->vstart, (unsigned long long)saved->vl, (unsigned long long)saved->vtype,
           (unsigned long long)saved->vcsr, (unsigned long long)saved->vlenb);
    printf("registers %s, at their address: %d\n", memcmp(saved->v, given, sizeof given) == 0 ? "as given" : "wrong",
           saved->datap == (u64)saved->v);
    uint32_t *end = (uint32_t *)(saved + 1);
    printf("then %u %u, and aligned: %d\n", end[0], end[1], (u64)saved->v % 16 == 0);
    memset(saved->v[9], 0x5a, 16);
    saved->vl = 3;
    spoil();
    if (breaks_it) saved->size -= 8;
  }
  ((ucontext_t *)context)->uc_mcontext.__gregs[0] += 4;
}
static void on_end(int signal) { siglongjmp(back, signal); }

static void signals(void) {
  struct sigaction action = {.sa_sigaction = on_trap, .sa_flags = SA_SIGINFO};
  sigaction(SIGTRAP, &action, NULL);
  __asm__ volatile(".option push\n.option norvc\nebreak\n.option pop\n");
  pattern(given, 0);
  u64 vl, vcsr;
  around(given, found, &vl, &vcsr);
  int wrong = 0;
  for (int reg = 0; reg < 32; reg += 1)
    for (int at = 0; at < 16; at += 1) wrong += found[reg][at] != (reg == 9 ? 0x5a : given[reg][at]);
  printf("after: %d wrong, vl %llu vcsr %llu\n", wrong, (unsigned long long)vl, (unsigned long long)vcsr);
  // A frame that is not one of Linux's ends in a fault.
  signal(SIGSEGV, on_end);
  breaks_it = 1;
  int ended = sigsetjmp(back, 1);
  if (ended == 0) around(given, found, &vl, &vcsr);
  printf("a wrong size: signal %d\n", ended);
}

static int vectors_run(void) {
  signal(SIGILL, on_end);
  int signal = sigsetjmp(back, 1);
  if (signal == 0) __asm__ volatile(V("vsetivli zero, 4, e32, m1, ta, ma\nvmv.v.i v8, 1\n"));
  return signal == 0;
}

static int set(unsigned long value) { return prctl(SET_CONTROL, value) == 0 ? 0 : errno; }

static void run_self(const char *self, const char *depth) {
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) {
    execl(self, self, "told", depth, NULL);
    _exit(126);
  }
  waitpid(child, NULL, 0);
}

static void *control_of_thread(void *unused) {
  (void)unused;
  printf("in a thread: %d\n", prctl(GET_CONTROL));
  return NULL;
}

static void control(const char *self) {
  printf("hwcap %d, smallest stack %lu\n", (getauxval(AT_HWCAP) >> ('V' - 'A') & 1) != 0,
         getauxval(51 /* AT_MINSIGSTKSZ */));
  printf("at first: %d, and run: %d\n", prctl(GET_CONTROL), vectors_run());
  printf("off: %d, 3: %d, next 3: %d, more: %d\n", set(1), set(3), set(3 << 2), set(1 << 5));
  printf("only the next off: %d, now %d\n", set(1 << 2), prctl(GET_CONTROL));
  run_self(self, "1");
  printf("all after off: %d, now %d\n", set(1 << 2 | 1 << 4), prctl(GET_CONTROL));
  run_self(self, "1");
  pthread_t thread;
  pthread_create(&thread, NULL, control_of_thread, NULL);
  pthread_join(thread, NULL);
}

static void told(const char *self, int depth) {
  printf("a new program: %d, and run: %d", prctl(GET_CONTROL), vectors_run());
  if (prctl(GET_CONTROL) % 4 == 1) printf(", on: %d, and run: %d", set(2), vectors_run());
  printf("\n");
  char less[12];
  snprintf(less, sizeof less, "%d", depth - 1);
  if (depth > 0) run_self(self, less);
}

static void *own_registers(void *at) {
  uint8_t mine[32][16], after[32][16];
  long wrong = 0;
  for (int turn = 0; turn < 2000; turn += 1) {
    u64 vl;
    pattern(mine, (int)(intptr_t)at + turn);
    __asm__ volatile(V("vl8re8.v v8, (%[in])\nvsetivli zero, 7, e8, m1, ta, ma\n"
                       "li t0, 200\n1: addi t0, t0, -1\nvadd.vi v9, v9, 1\nbnez t0, 1b\n"
                       "csrr %[vl], vl\nvs8r.v v8, (%[out])\n")
                     : [vl] "=&r"(vl)
                     : [in] "r"(mine), [out] "r"(after)
                     : "t0", "memory");
    for (int index = 0; index < 7; index += 1) mine[1][index] += 200;
    wrong += vl != 7 || memcmp(mine, after, 128) != 0;
  }
  return (void *)wrong;
}

static void tasks(void) {
  pthread_t threads[3];
  long wrong = 0;
  for (intptr_t index = 0; index < 3; index += 1) pthread_create(&threads[index], NULL, own_registers, (void *)index);
  for (int index = 0; index < 3; index += 1) {
    void *result;
    pthread_join(threads[index], &result);
    wrong += (long)result;
  }
  printf("threads: %ld wrong\n", wrong);
  fflush(stdout);
  pid_t child = fork();
  if (child == 0) _exit(own_registers((void *)9) == NULL ? 0 : 1);
  int status;
  waitpid(child, &status, 0);
  printf("child: %d\n", status);
}

static void traced(void) {
  ptrace(PTRACE_TRACEME, 0, NULL, NULL);
  __asm__ volatile(".option push\n.option norvc\nebreak\n.option pop\n");
  pattern(given, 3);
  u64 vl, vcsr;
  around(given, found, &vl, &vcsr);
  given[4][0] = 0x77;
  _exit(memcmp(given, found, sizeof given) == 0 && vl == 2 && vcsr == 1 ? 0 : 1);
}

static void debug(void) {
  pid_t child = fork();
  if (child == 0) traced();
  static struct regset set;
  static uint8_t room[4096];
  for (int stop = 0; stop < 2; stop += 1) {
    int status;
    waitpid(child, &status, 0);
    struct iovec vector = {room, sizeof room};
    long got = ptrace(PTRACE_GETREGSET, child, VECTOR_SET, &vector);
    if (got != 0) printf("stop %d: %s\n", stop, errno == EINVAL ? "EINVAL" : strerror(errno));
    else {
      memcpy(&set, room, sizeof set);
      pattern(given, 3);
      printf("stop %d: %zu bytes, vl %llu vtype %llx vcsr %llu vlenb %llu, registers %s\n", stop, vector.iov_len,
             (unsigned long long)set.vl, (unsigned long long)set.vtype, (unsigned long long)set.vcsr,
             (unsigned long long)set.vlenb, memcmp(set.v, given, sizeof given) == 0 ? "as given" : "wrong");
      struct iovec whole = {&set, sizeof set};
      set.vlenb = 32;
      printf("another vlenb: %d\n", ptrace(PTRACE_SETREGSET, child, VECTOR_SET, &whole) == 0 ? 0 : errno);
      set.vlenb = 16, set.v[4][0] = 0x77, set.vl = 2, set.vcsr = 1;
      printf("set: %ld\n", ptrace(PTRACE_SETREGSET, child, VECTOR_SET, &whole));
    }
    struct user_regs { u64 pc, x[31]; } regs;
    struct iovec general = {&regs, sizeof regs};
    ptrace(PTRACE_GETREGSET, child, NT_PRSTATUS, &general);
    regs.pc += 4;
    ptrace(PTRACE_SETREGSET, child, NT_PRSTATUS, &general);
    ptrace(PTRACE_CONT, child, NULL, NULL);
  }
  int status;
  waitpid(child, &status, 0);
  printf("the child found what was set: %d\n", status == 0);
}

// The notes of the core dump of a child that stopped at the `ebreak` of `around` with no one to see it.
static void dumped(void) {
  unlink("core");
  pid_t child = fork();
  if (child == 0) {
    struct rlimit most = {RLIM_INFINITY, RLIM_INFINITY};
    setrlimit(RLIMIT_CORE, &most);
    u64 vl, vcsr;
    pattern(given, 5);
    around(given, found, &vl, &vcsr);
    _exit(0);
  }
  int status;
  waitpid(child, &status, 0);
  printf("signal %d, a core: %d\n", WTERMSIG(status), WCOREDUMP(status) != 0);
  static _Alignas(8) uint8_t bytes[65536];
  FILE *core = fopen("core", "r");
  size_t length = core == NULL ? 0 : fread(bytes, 1, sizeof bytes, core);
  Elf64_Ehdr *head = (Elf64_Ehdr *)bytes;
  Elf64_Phdr *notes = (Elf64_Phdr *)(bytes + sizeof *head);
  if (length < sizeof *head + sizeof *notes || notes->p_type != PT_NOTE || notes->p_offset + notes->p_filesz > length) {
    printf("no notes\n");
    return;
  }
  pattern(given, 5);
  for (size_t at = notes->p_offset; at < notes->p_offset + notes->p_filesz;) {
    Elf64_Nhdr *note = (Elf64_Nhdr *)(bytes + at);
    const char *name = (const char *)(note + 1);
    const uint8_t *data = (const uint8_t *)name + ((note->n_namesz + 3) & ~3u);
    if (note->n_type == VECTOR_SET) {
      struct regset set;
      memcpy(&set, data, sizeof set);
      printf("%s: %u bytes, vl %llu vtype %llx vcsr %llu vlenb %llu, registers %s\n", name, note->n_descsz,
             (unsigned long long)set.vl, (unsigned long long)set.vtype, (unsigned long long)set.vcsr,
             (unsigned long long)set.vlenb, memcmp(set.v, given, sizeof given) == 0 ? "as given" : "wrong");
    }
    at = (size_t)(data - bytes) + ((note->n_descsz + 3) & ~3u);
  }
  fclose(core);
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (strcmp(mode, "signals") == 0) signals();
  else if (strcmp(mode, "control") == 0) control(argv[0]);
  else if (strcmp(mode, "told") == 0) told(argv[0], atoi(argv[2]));
  else if (strcmp(mode, "tasks") == 0) tasks();
  else if (strcmp(mode, "ptrace") == 0) debug();
  else if (strcmp(mode, "dump") == 0) dumped();
  else return 2;
  return 0;
}
