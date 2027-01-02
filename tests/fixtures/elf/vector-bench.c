// What vector instructions are worth here: each loop with and without them, by turns, in thread
// CPU time; and the C library's string functions, for a library that has them with vectors and one
// that has not. Run by packages/process-runtime/test/vector-bench.ts.
//
//   vector-bench loops | library
#include <riscv_vector.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

enum { BYTES = 4096, COUNT = 1024, ROUNDS = 401 };
static char from[BYTES + 64], to[BYTES + 64];
static double x[COUNT], y[COUNT];
static uint32_t u[COUNT], w[COUNT];
static volatile size_t out;

static double now(void) {
  struct timespec at;
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &at);
  return at.tv_sec * 1e6 + at.tv_nsec / 1e3;
}

// So that a loop stays the loop it is written as, and runs each time.
#define KEEP __asm__ volatile("" ::: "memory")
#define LOOP __attribute__((noinline)) static void

LOOP copy_words(size_t n) {
  const char *s = from;
  char *d = to;
  for (; n >= 8; d += 8, s += 8, n -= 8) {
    *(uint64_t *)d = *(const uint64_t *)s;
    KEEP;
  }
  for (; n > 0; n--) {
    *d++ = *s++;
    KEEP;
  }
}
LOOP copy_vectors(size_t n) {
  const uint8_t *s = (const uint8_t *)from;
  uint8_t *d = (uint8_t *)to;
  for (size_t vl; n > 0; d += vl, s += vl, n -= vl) {
    vl = __riscv_vsetvl_e8m8(n);
    __riscv_vse8_v_u8m8(d, __riscv_vle8_v_u8m8(s, vl), vl);
  }
}
LOOP length_words(size_t n) {
  (void)n;
  const uint64_t *p = (const uint64_t *)from;
  for (;; p++) {
    uint64_t v = *p;
    KEEP;
    if (((v - 0x0101010101010101u) & ~v & 0x8080808080808080u) != 0) break;
  }
  const char *end = (const char *)p;
  while (*end != 0) end++;
  out = (size_t)(end - from);
}
LOOP length_vectors(size_t n) {
  (void)n;
  const uint8_t *p = (const uint8_t *)from;
  for (;;) {
    size_t vl;
    vuint8m1_t v = __riscv_vle8ff_v_u8m1(p, &vl, __riscv_vsetvlmax_e8m1());
    long at = __riscv_vfirst_m_b8(__riscv_vmseq_vx_u8m1_b8(v, 0, vl), vl);
    if (at >= 0) {
      out = (size_t)(p - (const uint8_t *)from) + (size_t)at;
      return;
    }
    p += vl;
  }
}
LOOP axpy_words(size_t n) {
  for (size_t i = 0; i < n; i++) {
    y[i] = __builtin_fma(1.5, x[i], y[i]);
    KEEP;
  }
}
LOOP axpy_vectors(size_t n) {
  for (size_t i = 0, vl; i < n; i += vl) {
    vl = __riscv_vsetvl_e64m1(n - i);
    vfloat64m1_t sum = __riscv_vle64_v_f64m1(y + i, vl);
    __riscv_vse64_v_f64m1(y + i, __riscv_vfmacc_vf_f64m1(sum, 1.5, __riscv_vle64_v_f64m1(x + i, vl), vl), vl);
  }
}
LOOP mix_words(size_t n) {
  for (size_t i = 0; i < n; i++) {
    w[i] = w[i] * 3 + u[i];
    KEEP;
  }
}
LOOP mix_vectors(size_t n) {
  for (size_t i = 0, vl; i < n; i += vl) {
    vl = __riscv_vsetvl_e32m1(n - i);
    vuint32m1_t v = __riscv_vmul_vx_u32m1(__riscv_vle32_v_u32m1(w + i, vl), 3, vl);
    __riscv_vse32_v_u32m1(w + i, __riscv_vadd_vv_u32m1(v, __riscv_vle32_v_u32m1(u + i, vl), vl), vl);
  }
}

// Through pointers the compiler knows nothing of.
static void *(*volatile libc_memcpy)(void *, const void *, size_t) = memcpy;
static void *(*volatile libc_memset)(void *, int, size_t) = memset;
static size_t (*volatile libc_strlen)(const char *) = strlen;
static int (*volatile libc_memcmp)(const void *, const void *, size_t) = memcmp;
static void *(*volatile libc_memchr)(const void *, int, size_t) = memchr;
static int (*volatile libc_strcmp)(const char *, const char *) = strcmp;
LOOP do_memcpy(size_t n) { libc_memcpy(to, from, n); }
LOOP do_memset(size_t n) { libc_memset(to, 1, n); }
LOOP do_strlen(size_t n) { out = libc_strlen(from + BYTES - n); }
LOOP do_memcmp(size_t n) { out = (size_t)libc_memcmp(to, from, n); }
LOOP do_memchr(size_t n) { out = (size_t)libc_memchr(from, 'y', n); }
LOOP do_strcmp(size_t n) { out = (size_t)libc_strcmp(to + BYTES - n, from + BYTES - n); }

static int by_size(const void *a, const void *b) {
  double d = *(const double *)a - *(const double *)b;
  return d < 0 ? -1 : d > 0;
}
static double median(double *took) {
  // Of the later half: translated by then.
  qsort(took + ROUNDS / 2, ROUNDS - ROUNDS / 2, sizeof *took, by_size);
  return took[ROUNDS / 2 + (ROUNDS - ROUNDS / 2) / 2];
}

typedef void (*Loop)(size_t);
static void compare(const char *name, size_t n, const Loop *loops, int count) {
  static double took[2][ROUNDS];
  int turns = n < 256 ? 2000 : 200;
  for (int round = 0; round < ROUNDS; round++)
    for (int which = 0; which < count; which++) {
      double start = now();
      for (int turn = 0; turn < turns; turn++) loops[which](n);
      took[which][round] = (now() - start) / turns * 1000;
    }
  printf("%s %zu", name, n);
  for (int which = 0; which < count; which++) printf(" %.0f", median(took[which]));
  printf("\n");
}

int main(int argc, char **argv) {
  memset(from, 'x', BYTES);
  memcpy(to, from, sizeof to);
  for (int i = 0; i < COUNT; i++) x[i] = i, u[i] = (uint32_t)i;
  if (argc > 1 && strcmp(argv[1], "library") == 0) {
    const struct { const char *name; Loop loop; } all[] = {
      {"memcpy", do_memcpy}, {"memcmp", do_memcmp}, {"memchr", do_memchr},
      {"strlen", do_strlen}, {"strcmp", do_strcmp}, {"memset", do_memset}};
    for (size_t at = 0; at < sizeof all / sizeof *all; at++)
      for (size_t n = 16; n <= BYTES; n *= 16) compare(all[at].name, n, &all[at].loop, 1);
    return 0;
  }
  compare("copy", BYTES, (const Loop[]){copy_words, copy_vectors}, 2);
  compare("copy", 40, (const Loop[]){copy_words, copy_vectors}, 2);
  compare("length", BYTES, (const Loop[]){length_words, length_vectors}, 2);
  compare("axpy", COUNT, (const Loop[]){axpy_words, axpy_vectors}, 2);
  compare("multiply-add", COUNT, (const Loop[]){mix_words, mix_vectors}, 2);
  return 0;
}
