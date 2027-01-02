// Every instruction crates/rv64-emu has past RV64GC, on edge values and pseudo-random ones. A
// line has an instruction and a hash of all it gave, so the output of two machines is the same
// when they agree; extensions.expected.txt is what QEMU 10.0.0 printed (see there).
//
//   extensions int      the integer extensions
//   extensions float    Zfa and Zfh, in every rounding mode, with the exception flags
//   extensions quiet    the same to nearest even by a program that never looks at fcsr
//   extensions memory   loads, stores, cache blocks, hints and may-be-operations
//   extensions decode   which encodings near those of the extensions are instructions at all
//   extensions probe    what the machine says it has, and whether an instruction of each runs
//   extensions dump <mode> <instruction>   the operands and the result of each time it ran
//
// Each loop runs often enough to be translated on the way.
#include <errno.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

typedef uint64_t u64;

static const char *wanted;
static u64 hash;
static const char *name;

static void begin(const char *what) {
  name = what;
  hash = 0xcbf29ce484222325;
}
static inline void mix(u64 value) { hash = (hash ^ value) * 0x100000001b3 + (hash >> 47); }
static void end(const char *suffix) {
  if (wanted == NULL) printf("%s%s %016llx\n", name, suffix, (unsigned long long)hash);
}
static inline void note(u64 a, u64 b, u64 c, u64 value, u64 flags) {
  mix(value);
  mix(flags);
  if (wanted != NULL && strcmp(wanted, name) == 0)
    printf("%016llx %016llx %016llx -> %016llx %llx\n", (unsigned long long)a, (unsigned long long)b,
           (unsigned long long)c, (unsigned long long)value, (unsigned long long)flags);
}

static u64 state;
static u64 next(void) {
  state ^= state << 13;
  state ^= state >> 7;
  state ^= state << 17;
  return state;
}

static const u64 EDGES[] = {0, 1, 2, 31, 32, 33, 63, 64, 0x7f, 0x80, 0xff, 0x100, 0x7fff, 0x8000, 0xffff,
                            0x7fffffff, 0x80000000, 0xffffffff, 0x100000000, 0x7fffffffffffffff,
                            0x8000000000000000, 0xffffffff80000000, 0xffffffff7fffffff, 0xfffffffffffffffe,
                            0xffffffffffffffff, 0x0123456789abcdef, 0x00ff00ff00ff0080, 0x1000000000000001};
#define COUNT(array) (sizeof(array) / sizeof((array)[0]))
#define RANDOM 2000

// Operand `index` of the sweep: all pairs of edges, then random ones, some of few bits.
static int operands(unsigned index, u64 *a, u64 *b) {
  unsigned edges = COUNT(EDGES);
  if (index < edges * edges) {
    *a = EDGES[index / edges];
    *b = EDGES[index % edges];
    return 1;
  }
  if (index >= edges * edges + RANDOM) return 0;
  *a = next();
  *b = next();
  if (index % 4 == 1) *a >>= *b & 63;
  if (index % 4 == 2) *b >>= *a & 63;
  return 1;
}

#define TWO(text)                                                                \
  do {                                                                           \
    u64 a, b, r;                                                                 \
    begin(text);                                                                 \
    state = 0x9e3779b97f4a7c15;                                                  \
    for (unsigned index = 0; operands(index, &a, &b); index += 1) {              \
      asm volatile(text " %0, %1, %2" : "=r"(r) : "r"(a), "r"(b));               \
      note(a, b, 0, r, 0);                                                       \
      /* The destination may be an operand, or both the same register. */        \
      r = a;                                                                     \
      asm volatile(text " %0, %0, %1" : "+r"(r) : "r"(b));                       \
      note(a, b, 1, r, 0);                                                       \
      r = b;                                                                     \
      asm volatile(text " %0, %1, %0" : "+r"(r) : "r"(a));                       \
      note(a, b, 2, r, 0);                                                       \
      asm volatile(text " %0, %1, %1" : "=r"(r) : "r"(a));                       \
      note(a, a, 3, r, 0);                                                       \
      asm volatile(text " %0, %1, zero" : "=r"(r) : "r"(a));                     \
      note(a, 0, 4, r, 0);                                                       \
    }                                                                            \
    end("");                                                                     \
  } while (0)

#define ONE(text)                                                   \
  do {                                                              \
    u64 a, b, r;                                                    \
    begin(text);                                                    \
    state = 0x9e3779b97f4a7c15;                                     \
    for (unsigned index = 0; operands(index, &a, &b); index += 1) { \
      asm volatile(text " %0, %1" : "=r"(r) : "r"(a ^ b));          \
      note(a ^ b, 0, 0, r, 0);                                      \
    }                                                               \
    end("");                                                        \
  } while (0)

#define SHIFT(text, by)                                                \
  do {                                                                 \
    u64 a, b, r;                                                       \
    begin(text);                                                       \
    state = 0x9e3779b97f4a7c15;                                        \
    for (unsigned index = 0; operands(index, &a, &b); index += 1) {    \
      asm volatile(text " %0, %1, %2" : "=r"(r) : "r"(a ^ b), "i"(by)); \
      note(a ^ b, by, 0, r, 0);                                        \
    }                                                                  \
    end(" " #by);                                                      \
  } while (0)
#define SHIFTS_32(text) \
  SHIFT(text, 0);       \
  SHIFT(text, 1);       \
  SHIFT(text, 13);      \
  SHIFT(text, 31)
#define SHIFTS(text) \
  SHIFTS_32(text);   \
  SHIFT(text, 32);   \
  SHIFT(text, 45);   \
  SHIFT(text, 63)

// A compressed instruction that changes one register.
#define SHORT(text)                                                 \
  do {                                                              \
    u64 a, b;                                                       \
    begin(text);                                                    \
    state = 0x9e3779b97f4a7c15;                                     \
    for (unsigned index = 0; operands(index, &a, &b); index += 1) { \
      register u64 r asm("a0") = a ^ b;                             \
      asm volatile(text " a0" : "+r"(r));                           \
      note(a ^ b, 0, 0, r, 0);                                      \
    }                                                               \
    end("");                                                        \
  } while (0)

static void integers(void) {
  TWO("sh1add"); TWO("sh2add"); TWO("sh3add");
  TWO("add.uw"); TWO("sh1add.uw"); TWO("sh2add.uw"); TWO("sh3add.uw");
  SHIFTS("slli.uw");
  TWO("andn"); TWO("orn"); TWO("xnor");
  ONE("clz"); ONE("ctz"); ONE("cpop"); ONE("clzw"); ONE("ctzw"); ONE("cpopw");
  TWO("min"); TWO("minu"); TWO("max"); TWO("maxu");
  ONE("sext.b"); ONE("sext.h"); ONE("zext.h");
  TWO("rol"); TWO("ror"); TWO("rolw"); TWO("rorw");
  SHIFTS("rori"); SHIFTS_32("roriw");
  ONE("orc.b"); ONE("rev8"); ONE("brev8");
  TWO("bset"); TWO("bclr"); TWO("binv"); TWO("bext");
  SHIFTS("bseti"); SHIFTS("bclri"); SHIFTS("binvi"); SHIFTS("bexti");
  TWO("clmul"); TWO("clmulh"); TWO("clmulr");
  TWO("pack"); TWO("packh"); TWO("packw");
  TWO("czero.eqz"); TWO("czero.nez");
  SHORT("c.zext.b"); SHORT("c.sext.b"); SHORT("c.zext.h"); SHORT("c.sext.h"); SHORT("c.zext.w"); SHORT("c.not");
  u64 a, b;
  begin("c.mul");
  state = 0x9e3779b97f4a7c15;
  for (unsigned index = 0; operands(index, &a, &b); index += 1) {
    register u64 x asm("a0") = a;
    register u64 y asm("a1") = b;
    asm volatile("c.mul a0, a1" : "+r"(x) : "r"(y));
    note(a, b, 0, x, 0);
  }
  end("");
}

// Bit patterns by width, where things change: both zeros, the ends of the subnormal and the
// normal numbers, one and its neighbours, halves, the ends of the integers, infinity and NaNs.
static const u64 HALVES[] = {0x0000, 0x8000, 0x0001, 0x8001, 0x03ff, 0x0400, 0x8400, 0x3c00, 0xbc00, 0x3c01, 0x3bff,
                             0x3800, 0x3801, 0x3e00, 0x4100, 0xc100, 0x4300, 0x63ff, 0x6400, 0x7800, 0x7bff, 0xfbff,
                             0x7c00, 0xfc00, 0x7e00, 0x7c01, 0xfe01, 0x3555};
static const u64 SINGLES[] = {0x00000000, 0x80000000, 0x00000001, 0x807fffff, 0x00800000, 0x3f800000, 0xbf800000,
                              0x3f800001, 0x3f000000, 0xbf000000, 0x3fc00000, 0x40200000, 0xc0200000, 0x33800000,
                              0x33800001, 0x387fc000, 0x387fe000, 0x38800000, 0x477fe000, 0x477ff000, 0x4b000001,
                              0x4f000000, 0xcf000000, 0x5f000000, 0x7f7fffff, 0x7f800000, 0xff800000, 0x7fc00000,
                              0x7f800001, 0xffc00001};
static const u64 DOUBLES[] = {
    0x0000000000000000, 0x8000000000000000, 0x0000000000000001, 0x800fffffffffffff, 0x0010000000000000,
    0x3ff0000000000000, 0xbff0000000000000, 0x3ff0000000000001, 0x3fe0000000000000, 0xbfe0000000000000,
    0x3ff8000000000000, 0x4004000000000000, 0xc004000000000000, 0x3e70000000000000, 0x3e70000000000001,
    0x3f0ffc0000000000, 0x3f0ffe0000000000, 0x40effc0000000000, 0x40effe0000000000, 0x41dfffffffc00000,
    0x41dfffffffe00000, 0x41e0000000000000, 0xc1e0000000000000, 0xc1e0000000200000, 0x41f0000000000000,
    0x41efffffffe00000, 0x43e0000000000000, 0x4330000000000001, 0x4340000000000001, 0x47efffffe0000000,
    0x7fefffffffffffff, 0x7ff0000000000000, 0xfff0000000000000, 0x7ff8000000000000, 0x7ff0000000000001,
    0xfff8000000000001};

static u64 box(u64 bits, int width) { return width == 64 ? bits : bits | (~0ull << width); }

// Operands for a format of `width` bits, in the registers' form.
static int floats(unsigned index, int width, u64 *a, u64 *b, u64 *c) {
  const u64 *edges = width == 16 ? HALVES : width == 32 ? SINGLES : DOUBLES;
  unsigned count = width == 16 ? COUNT(HALVES) : width == 32 ? COUNT(SINGLES) : COUNT(DOUBLES);
  if (index < count * count) {
    *a = box(edges[index / count], width);
    *b = box(edges[index % count], width);
    *c = box(edges[(index * 7 + index / count) % count], width);
    return 1;
  }
  index -= count * count;
  if (index >= RANDOM) return 0;
  *a = box(next(), width);
  *b = box(next(), width);
  *c = box(next(), width);
  // Near each other, so that sums cancel and comparisons are close.
  if (index % 4 == 1) *b = *a ^ (next() & 3);
  // Not boxed.
  if (index % 16 == 2) *a = next();
  if (index % 16 == 6) *b = next();
  // With a small exponent: doubles and singles that a narrower format has too.
  if (index % 4 == 3) {
    if (width == 64) *a = (next() & 0x800fffffffffffff) | (0x3e0ull + next() % 0x60) << 52;
    if (width == 32) *a = box((next() & 0x807fffff) | (0x60 + next() % 0x40) << 23, 32);
  }
  return 1;
}

static int quiet;
static inline void mode(unsigned rounding) {
  if (!quiet) asm volatile("fsrm %0" : : "r"((u64)rounding));
}
static inline void clear(void) {
  if (!quiet) asm volatile("fsflags zero");
}
static inline u64 flags(void) {
  u64 raised = 0;
  if (!quiet) asm volatile("frflags %0" : "=r"(raised));
  return raised;
}
static const char *const MODES[] = {" rne", " rtz", " rdn", " rup", " rmm"};
#define ROUNDINGS for (unsigned rounding = 0; rounding < (quiet ? 1 : 5); rounding += 1)

#define SWEEP(text, width, ...)                                              \
  ROUNDINGS {                                                                \
    u64 a, b, c, r = 0;                                                      \
    begin(text);                                                             \
    mode(rounding);                                                          \
    state = 0x2545f4914f6cdd1d;                                              \
    for (unsigned index = 0; floats(index, width, &a, &b, &c); index += 1) { \
      double x, y, z, d;                                                     \
      asm volatile("fmv.d.x %0, %1" : "=f"(x) : "r"(a));                     \
      asm volatile("fmv.d.x %0, %1" : "=f"(y) : "r"(b));                     \
      asm volatile("fmv.d.x %0, %1" : "=f"(z) : "r"(c));                     \
      (void)y, (void)z, (void)d;                                             \
      clear();                                                               \
      __VA_ARGS__;                                                           \
      note(a, b, c, r, flags());                                             \
    }                                                                        \
    end(quiet ? "" : MODES[rounding]);                                       \
  }
#define RESULT asm volatile("fmv.x.d %0, %1" : "=r"(r) : "f"(d))
#define F1(text, width) SWEEP(text, width, asm volatile(text " %0, %1" : "=f"(d) : "f"(x)); RESULT)
#define F2(text, width) SWEEP(text, width, asm volatile(text " %0, %1, %2" : "=f"(d) : "f"(x), "f"(y)); RESULT)
#define F3(text, width) \
  SWEEP(text, width, asm volatile(text " %0, %1, %2, %3" : "=f"(d) : "f"(x), "f"(y), "f"(z)); RESULT)
#define TO_X(text, width) SWEEP(text, width, asm volatile(text " %0, %1" : "=r"(r) : "f"(x)))
#define TO_ZERO(text, width) SWEEP(text, width, asm volatile(text " %0, %1, rtz" : "=r"(r) : "f"(x)))
#define COMPARE(text, width) SWEEP(text, width, asm volatile(text " %0, %1, %2" : "=r"(r) : "f"(x), "f"(y)))

#define FROM_X(text)                                                  \
  ROUNDINGS {                                                         \
    u64 a, b, r;                                                      \
    begin(text);                                                      \
    mode(rounding);                                                   \
    state = 0x9e3779b97f4a7c15;                                       \
    for (unsigned index = 0; operands(index, &a, &b); index += 1) {   \
      double d;                                                       \
      /* Half precision ends at 65504: more of the small ones. */     \
      u64 from = index % 2 == 0 ? a ^ b : (u64)((int64_t)(a ^ b) >> 46); \
      clear();                                                        \
      asm volatile(text " %0, %1" : "=f"(d) : "r"(from));             \
      RESULT;                                                         \
      note(from, 0, 0, r, flags());                                   \
    }                                                                 \
    end(quiet ? "" : MODES[rounding]);                                \
  }

#define LOADED(text, value)                                       \
  do {                                                            \
    double d;                                                     \
    u64 r;                                                        \
    asm volatile(text " %0, " value : "=f"(d));                   \
    RESULT;                                                       \
    note(0, 0, 0, r, 0);                                          \
  } while (0)
#define CONSTANTS(text)                                                                                          \
  begin(text);                                                                                                   \
  LOADED(text, "-1.0"); LOADED(text, "min"); LOADED(text, "1.52587890625e-05"); LOADED(text, "3.0517578125e-05"); \
  LOADED(text, "0.00390625"); LOADED(text, "0.0078125"); LOADED(text, "0.0625"); LOADED(text, "0.125");           \
  LOADED(text, "0.25"); LOADED(text, "0.3125"); LOADED(text, "0.375"); LOADED(text, "0.4375");                    \
  LOADED(text, "0.5"); LOADED(text, "0.625"); LOADED(text, "0.75"); LOADED(text, "0.875");                        \
  LOADED(text, "1.0"); LOADED(text, "1.25"); LOADED(text, "1.5"); LOADED(text, "1.75");                           \
  LOADED(text, "2.0"); LOADED(text, "2.5"); LOADED(text, "3.0"); LOADED(text, "4.0");                             \
  LOADED(text, "8.0"); LOADED(text, "16.0"); LOADED(text, "128.0"); LOADED(text, "256.0");                        \
  LOADED(text, "32768.0"); LOADED(text, "65536.0"); LOADED(text, "inf"); LOADED(text, "nan");                     \
  end("")

#define ZFA(letter, width)                                                                    \
  CONSTANTS("fli." letter);                                                                   \
  F2("fminm." letter, width); F2("fmaxm." letter, width);                                     \
  F1("fround." letter, width); F1("froundnx." letter, width);                                 \
  COMPARE("fleq." letter, width); COMPARE("fltq." letter, width)

static void floating(void) {
  ZFA("s", 32);
  ZFA("d", 64);
  ZFA("h", 16);
  TO_ZERO("fcvtmod.w.d", 64);
  F2("fadd.h", 16); F2("fsub.h", 16); F2("fmul.h", 16); F2("fdiv.h", 16); F1("fsqrt.h", 16);
  F3("fmadd.h", 16); F3("fmsub.h", 16); F3("fnmadd.h", 16); F3("fnmsub.h", 16);
  F2("fsgnj.h", 16); F2("fsgnjn.h", 16); F2("fsgnjx.h", 16);
  F2("fmin.h", 16); F2("fmax.h", 16);
  COMPARE("feq.h", 16); COMPARE("flt.h", 16); COMPARE("fle.h", 16); TO_X("fclass.h", 16); TO_X("fmv.x.h", 16);
  F1("fcvt.s.h", 16); F1("fcvt.d.h", 16); F1("fcvt.h.s", 32); F1("fcvt.h.d", 64);
  TO_X("fcvt.w.h", 16); TO_X("fcvt.wu.h", 16); TO_X("fcvt.l.h", 16); TO_X("fcvt.lu.h", 16);
  TO_ZERO("fcvt.w.h", 16); TO_ZERO("fcvt.wu.h", 16); TO_ZERO("fcvt.l.h", 16); TO_ZERO("fcvt.lu.h", 16);
  FROM_X("fcvt.h.w"); FROM_X("fcvt.h.wu"); FROM_X("fcvt.h.l"); FROM_X("fcvt.h.lu"); FROM_X("fmv.h.x");
  // And what F and D have, which goes through the same code now.
  F2("fadd.s", 32); F2("fmul.s", 32); F2("fdiv.s", 32); F1("fsqrt.s", 32); F3("fmadd.s", 32); F3("fnmsub.s", 32);
  F2("fmin.s", 32); F2("fmax.s", 32); F1("fcvt.d.s", 32); F1("fcvt.s.d", 64); TO_X("fclass.s", 32);
  F2("fadd.d", 64); F2("fsub.d", 64); F2("fmul.d", 64); F2("fdiv.d", 64); F1("fsqrt.d", 64); F3("fmadd.d", 64);
  F2("fmin.d", 64); F2("fmax.d", 64); COMPARE("feq.d", 64); COMPARE("flt.d", 64); COMPARE("fle.d", 64);
  TO_X("fclass.d", 64); TO_ZERO("fcvt.w.d", 64); TO_ZERO("fcvt.lu.d", 64);
  F2("fsub.s", 32); F3("fmsub.s", 32); F3("fnmadd.s", 32); F3("fmsub.d", 64); F3("fnmsub.d", 64); F3("fnmadd.d", 64);
  F2("fsgnj.s", 32); F2("fsgnjn.s", 32); F2("fsgnjx.s", 32); F1("fneg.s", 32); F1("fabs.s", 32); F1("fmv.s", 32);
  F2("fsgnj.d", 64); F2("fsgnjn.d", 64); F2("fsgnjx.d", 64); F1("fneg.d", 64); F1("fabs.d", 64);
  COMPARE("feq.s", 32); COMPARE("flt.s", 32); COMPARE("fle.s", 32); TO_X("fmv.x.w", 32);
  TO_X("fcvt.w.s", 32); TO_X("fcvt.wu.s", 32); TO_X("fcvt.l.s", 32); TO_X("fcvt.lu.s", 32);
  TO_ZERO("fcvt.w.s", 32); TO_ZERO("fcvt.wu.s", 32); TO_ZERO("fcvt.l.s", 32); TO_ZERO("fcvt.lu.s", 32);
  TO_X("fcvt.w.d", 64); TO_X("fcvt.wu.d", 64); TO_X("fcvt.l.d", 64); TO_X("fcvt.lu.d", 64);
  TO_ZERO("fcvt.wu.d", 64); TO_ZERO("fcvt.l.d", 64);
  FROM_X("fcvt.s.w"); FROM_X("fcvt.s.wu"); FROM_X("fcvt.s.l"); FROM_X("fcvt.s.lu"); FROM_X("fmv.w.x");
  FROM_X("fcvt.d.w"); FROM_X("fcvt.d.wu"); FROM_X("fcvt.d.l"); FROM_X("fcvt.d.lu");
}

static sigjmp_buf back;
static uintptr_t faulted;
static void caught(int signal, siginfo_t *info, void *context) {
  (void)context;
  faulted = (uintptr_t)info->si_addr;
  siglongjmp(back, signal);
}

static void mix_bytes(const unsigned char *bytes, size_t count) {
  for (size_t index = 0; index < count; index += 1) mix(bytes[index]);
}

static void memories(void) {
  static unsigned char buffer[4096] __attribute__((aligned(4096)));
  begin("c.lbu c.lhu c.lh");
  for (unsigned index = 0; index < sizeof buffer; index += 1) buffer[index] = (unsigned char)(index * 167 + 13);
  for (unsigned index = 0; index + 8 < sizeof buffer; index += 1) {
    register u64 at asm("a0") = (u64)(buffer + index);
    register u64 r asm("a1");
    asm volatile("c.lbu a1, 0(a0)" : "=r"(r) : "r"(at)); mix(r);
    asm volatile("c.lbu a1, 1(a0)" : "=r"(r) : "r"(at)); mix(r);
    asm volatile("c.lbu a1, 2(a0)" : "=r"(r) : "r"(at)); mix(r);
    asm volatile("c.lbu a1, 3(a0)" : "=r"(r) : "r"(at)); mix(r);
    asm volatile("c.lhu a1, 0(a0)" : "=r"(r) : "r"(at)); mix(r);
    asm volatile("c.lhu a1, 2(a0)" : "=r"(r) : "r"(at)); mix(r);
    asm volatile("c.lh a1, 0(a0)" : "=r"(r) : "r"(at)); mix(r);
    asm volatile("c.lh a1, 2(a0)" : "=r"(r) : "r"(at)); mix(r);
  }
  end("");
  begin("c.sb c.sh");
  for (unsigned index = 0; index + 8 < sizeof buffer; index += 5) {
    register u64 at asm("a0") = (u64)(buffer + index);
    register u64 r asm("a1") = index * 0x9e3779b97f4a7c15;
    asm volatile("c.sb a1, 0(a0)\n c.sh a1, 2(a0)\n c.sb a1, 1(a0)" : : "r"(r), "r"(at) : "memory");
    r >>= 32;
    asm volatile("c.sb a1, 3(a0)\n c.sh a1, 0(a0)\n c.sb a1, 2(a0)" : : "r"(r), "r"(at + 4) : "memory");
    asm volatile("c.sh a1, 0(a0)" : : "r"(r), "r"(at) : "memory");
  }
  mix_bytes(buffer, sizeof buffer);
  end("");
  begin("flh fsh");
  for (unsigned index = 0; index + 8 < sizeof buffer; index += 3) {
    double d;
    u64 r;
    asm volatile("flh %0, 3(%1)" : "=f"(d) : "r"(buffer + index));
    RESULT;
    mix(r);
    asm volatile("fsh %0, 5(%1)" : : "f"(d), "r"(buffer + index) : "memory");
  }
  mix_bytes(buffer, sizeof buffer);
  end("");
  begin("cbo.zero");
  for (unsigned round = 0; round < 2000; round += 1) {
    // Any address in the block names it.
    buffer[round * 97 % sizeof buffer] = (unsigned char)(round + 1);
    asm volatile("cbo.zero (%0)" : : "r"(buffer + round * 1031 % sizeof buffer) : "memory");
    if (round % 100 == 7) memset(buffer + round, 0xa5, 777);
    if (round % 100 == 9) mix_bytes(buffer, sizeof buffer);
  }
  mix_bytes(buffer, sizeof buffer);
  end("");
  begin("prefetch ntl pause mop wrs");
  for (unsigned round = 0; round < 1000; round += 1) {
    u64 a = round + 1, b = 5;
    asm volatile("prefetch.r 0(zero)\n prefetch.w 32(%0)\n prefetch.i 64(%0)\n pause" : : "r"(buffer));
    asm volatile("ntl.p1\n ntl.all\n c.ntl.s1\n c.ntl.pall\n ld zero, 0(%0)" : : "r"(buffer));
    asm volatile("mop.r.0 %0, %0" : "+r"(a));
    mix(a);
    asm volatile("mop.r.31 %0, %1" : "=r"(a) : "r"(b));
    mix(a);
    asm volatile("mop.rr.7 %0, %0, %0" : "+r"(b));
    mix(b);
    a = round;
    asm volatile("mv ra, %0\n c.mop.1\n mv %0, ra\n mv t0, %0\n c.mop.5\n mv %0, t0" : "+r"(a) : : "ra", "t0");
    mix(a);
    // With no reservation there is nothing to wait for.
    asm volatile("lr.w %0, (%1)\n sc.w %0, %0, (%1)\n wrs.sto\n wrs.nto" : "=&r"(a) : "r"(buffer) : "memory");
    mix(a);
  }
  end("");

  // A cache block that may only be read, or not even that.
  unsigned char *page = mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  page[4096 + 64] = 9;
  mprotect(page + 4096, 4096, PROT_READ);
  struct sigaction action = {.sa_sigaction = caught, .sa_flags = SA_SIGINFO};
  sigaction(SIGSEGV, &action, NULL);
  for (unsigned at = 4095; at <= 4096 + 69; at += 70) {
    int signal = sigsetjmp(back, 1);
    if (signal == 0) asm volatile("cbo.zero (%0)" : : "r"(page + at) : "memory");
    if (signal == 0) printf("cbo.zero at %u: done\n", at);
    else printf("cbo.zero at %u: signal %d at %d\n", at, signal, (int)(faulted - (uintptr_t)page));
  }
  printf("and the byte there is %d\n", page[4096 + 64]);
}

// Whether the instruction `bits` of `length` bytes runs, rather than being an illegal one. Its
// pointers are all to memory it may use, and it writes only registers that are not in use.
static uint32_t *code;
static unsigned char scratch[4096] __attribute__((aligned(4096)));
static int runs(uint32_t bits, int length) {
  if (length == 2) bits = (bits & 0xffff) | 0x8082u << 16; // and then c.jr ra
  code[0] = bits;
  code[1] = 0x00008067; // jalr zero, 0(ra)
  asm volatile("fence.i");
  if (sigsetjmp(back, 1) != 0) return 0;
  asm volatile(
      "mv s0, %1\n mv s1, %1\n mv a0, %1\n mv a1, %1\n mv a2, %1\n mv a3, %1\n mv a4, %1\n mv a5, %1\n"
      "jalr ra, 0(%0)"
      : : "r"(code), "r"(scratch + 2048)
      : "ra", "s0", "s1", "a0", "a1", "a2", "a3", "a4", "a5", "fa0", "memory");
  return 1;
}

// Tries `count` encodings: `base` with the bits of the number, lowest first, where `mask` has ones.
static void decode(const char *what, uint32_t base, uint32_t mask, int length) {
  begin(what);
  unsigned legal = 0;
  for (uint32_t number = 0; number < 1u << __builtin_popcount(mask); number += 1) {
    uint32_t bits = base, left = number;
    for (int place = 0; place < 32; place += 1)
      if (mask >> place & 1) {
        bits |= (left & 1) << place;
        left >>= 1;
      }
    // cbo.inval: a machine may let programs have it, and Linux has it not do so.
    if (bits == (0x200f | 11 << 15)) continue;
    int ran = runs(bits, length);
    legal += (unsigned)ran;
    mix((u64)ran);
    if (wanted != NULL && strcmp(wanted, what) == 0) printf("%08x %d\n", bits, ran);
  }
  if (wanted == NULL) printf("%s: %u are instructions, %016llx\n", what, legal, (unsigned long long)hash);
}

static void mapped(void) {
  code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  struct sigaction action = {.sa_sigaction = caught, .sa_flags = SA_SIGINFO};
  sigaction(SIGILL, &action, NULL);
}

static void decoding(void) {
  mapped();
  const uint32_t from_a1 = 11 << 15, to_a0 = 10 << 7, and_a2 = 12 << 20;
  decode("OP", 0x33 | from_a1 | to_a0 | and_a2, 0xfe007000, 4);
  decode("OP-32", 0x3b | from_a1 | to_a0 | and_a2, 0xfe007000, 4);
  decode("OP-32 of one", 0x3b | from_a1 | to_a0, 0xfe007000, 4);
  decode("OP-IMM slli", 0x13 | from_a1 | to_a0 | 1 << 12, 0xfff00000, 4);
  decode("OP-IMM srli", 0x13 | from_a1 | to_a0 | 5 << 12, 0xfff00000, 4);
  decode("OP-IMM-32", 0x1b | from_a1 | to_a0, 0xfff07000, 4);
  decode("LOAD-FP", 0x07 | from_a1 | to_a0, 0x00007000, 4);
  decode("STORE-FP", 0x27 | from_a1 | and_a2, 0x00007000, 4);
  decode("MADD", 0x43 | from_a1 | to_a0 | and_a2, 0x0600700c, 4);
  decode("OP-FP", 0x53 | from_a1 | to_a0, 0xfff07000, 4);
  decode("cache blocks", 0x0f | 2 << 12 | from_a1, 0xfff00000, 4);
  decode("may-be-operations", 0x73 | 4 << 12 | from_a1 | to_a0, 0xfff00000, 4);
  decode("short, of bytes and halfwords", 0x8000, 0x1ffc, 2);
  decode("short, arithmetic", 0x9c01, 0x03fc, 2);
  decode("short, lui of nothing", 0x6001, 0x0f80, 2);
}

// The extensions `riscv_hwprobe` has a bit for and an instruction of each, `rd` a0, `rs1` a1 and `rs2` a2.
static const struct {
  const char *name;
  int bit;
  uint32_t instruction;
} PROBED[] = {
    {"v", 2, 0x0005f557},        // vsetvli a0, a1, e8
    {"zba", 3, 0x20c5a533},      // sh1add
    {"zbb", 4, 0x0ac5c533},      // min
    {"zbs", 5, 0x28c59533},      // bset
    {"zicboz", 6, 0x0045a00f},   // cbo.zero
    {"zbc", 7, 0x0ac5a533},      // clmulr
    {"zbkb", 8, 0x6875d513},     // brev8
    {"zbkc", 9, 0x0ac5b533},     // clmulh
    {"zbkx", 10, 0x28c5c533},    // xperm8
    {"zknd", 11, 0x3ac58533},    // aes64ds
    {"zkne", 12, 0x32c58533},    // aes64es
    {"zknh", 13, 0x10059513},    // sha256sum0
    {"zksed", 14, 0x30c58533},   // sm4ed
    {"zksh", 15, 0x10859513},    // sm3p0
    {"zvbb", 17, 0x4ac52557},    // vbrev.v, of the shape above
    {"zfh", 27, 0x04c58553},     // fadd.h
    {"zfhmin", 28, 0xe4058553},  // fmv.x.h
    {"zfa", 32, 0xf0158553},     // fli.s
    {"zacas", 34, 0x28c5a52f},   // amocas.w
    {"zicond", 35, 0x0ec5d533},  // czero.eqz
    {"zimop", 42, 0x81c5c573},   // mop.r.0
    {"zca", 43, 0x4505},         // c.li a0, 1
    {"zcb", 44, 0x9d75},         // c.not a0
    {"zcd", 45, 0x2188},         // c.fld fa0, 0(a1)
    {"zcmop", 47, 0x6281},       // c.mop.5
    {"zawrs", 48, 0x01d00073},   // wrs.sto
    {"zfbfmin", 52, 0x44858553}, // fcvt.bf16.s
    {"zicbom", 55, 0x0015a00f},  // cbo.clean
    {"zaamo", 56, 0x00c5a52f},   // amoadd.w
    {"zalrsc", 57, 0x1005a52f},  // lr.w
    {"zabha", 58, 0x00c5852f},   // amoadd.b
};

static void probing(void) {
  struct {
    long long key;
    u64 value;
  } pairs[] = {{4, 0}, {6, 0}, {12, 0}, {9, 0}};
  syscall(258, pairs, COUNT(pairs), 0, NULL, 0);
  mapped();
  u64 left = pairs[0].value;
  for (unsigned index = 0; index < COUNT(PROBED); index += 1) {
    uint32_t instruction = PROBED[index].instruction;
    int told = pairs[0].value >> PROBED[index].bit & 1;
    left &= ~(1ull << PROBED[index].bit);
    printf("%s: %s, %s\n", PROBED[index].name, told ? "told" : "not told",
           runs(instruction, (instruction & 3) == 3 ? 4 : 2) ? "runs" : "does not run");
  }
  printf("and of hints, and F, D and C: %llx\n", (unsigned long long)left);
  printf("blocks of %llu and %llu bytes, accesses across a boundary: %llu\n", (unsigned long long)pairs[1].value,
         (unsigned long long)pairs[2].value, (unsigned long long)pairs[3].value);
  // Zeroes a block, as the machine said how long one is.
  unsigned char *page = scratch;
  memset(page, 7, sizeof scratch);
  asm volatile("cbo.zero (%0)" : : "r"(page + 1024) : "memory");
  unsigned zeros = 0;
  for (unsigned at = 0; at < sizeof scratch; at += 1) zeros += page[at] == 0;
  printf("cbo.zero zeroed %u bytes\n", zeros);
  printf("AT_HWCAP: %lx\n", getauxval(AT_HWCAP));
  printf("PR_RISCV_SET_ICACHE_FLUSH_CTX: %d, of a thing there is not: %d\n", prctl(71, 0, 0), prctl(71, 2, 0) == -1 && errno == EINVAL);
  printf("PR_RISCV_V_GET_CONTROL: %d\n", prctl(70) == -1 && errno == EINVAL);
}

int main(int argc, char **argv) {
  const char *which = argc > 1 ? argv[1] : "";
  if (strcmp(which, "dump") == 0 && argc > 3) {
    which = argv[2];
    wanted = argv[3];
  }
  if (strcmp(which, "int") == 0) integers();
  else if (strcmp(which, "memory") == 0) memories();
  else if (strcmp(which, "decode") == 0) decoding();
  else if (strcmp(which, "probe") == 0) probing();
  else if (strcmp(which, "float") == 0 || strcmp(which, "quiet") == 0) {
    quiet = which[0] == 'q';
    floating();
  } else return 2;
  return 0;
}
