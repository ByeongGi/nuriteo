// The vector extension of crates/rv64-emu (V 1.0, Zvbb, Zvbc, Zvfh), against QEMU: the program
// writes instructions itself, over all of the encodings, and runs each on registers, a shape, a
// length, a mask and a rounding mode of its own. A line is for the instructions of one operation:
// how many of them ran, how many were illegal, and a hash of all they left. vectors.expected.txt
// is what QEMU 10.0.0 printed (packages/process-runtime/test/elf-vectors.test.ts).
//
//   vectors compute     OP-V but the floating-point ones
//   vectors float       those
//   vectors memory      loads and stores, and where a fault ends one
//   vectors shape       vsetvl and its like, and the registers that say what is set
//   vectors dump <mode> <line>   each instruction of that line, for two machines to be compared
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

typedef uint64_t u64;
typedef uint32_t u32;

// What an instruction finds, and what it leaves. The offsets are those of `run`.
struct machine {
  uint8_t v[32][16];
  u64 vtype, vl, vstart, vcsr, fcsr;
  u64 x[4], f[4]; // a0 to a3 and fa0 to fa3
};

void run(struct machine *machine, const u32 *code);
__asm__(".pushsection .text\n.option push\n.option arch, +v\n.globl run\nrun:\n"
        " addi sp, sp, -32\n sd ra, 0(sp)\n sd s0, 8(sp)\n sd s1, 16(sp)\n"
        " mv s0, a0\n mv s1, a1\n csrw vstart, zero\n"
        " vl8re8.v v0, (s0)\n addi t0, s0, 128\n vl8re8.v v8, (t0)\n"
        " addi t0, s0, 256\n vl8re8.v v16, (t0)\n addi t0, s0, 384\n vl8re8.v v24, (t0)\n"
        " ld t0, 512(s0)\n ld t1, 520(s0)\n vsetvl zero, t1, t0\n"
        " ld t0, 536(s0)\n csrw vcsr, t0\n ld t0, 544(s0)\n csrw fcsr, t0\n"
        " ld a0, 552(s0)\n ld a1, 560(s0)\n ld a2, 568(s0)\n ld a3, 576(s0)\n"
        " fld fa0, 584(s0)\n fld fa1, 592(s0)\n fld fa2, 600(s0)\n fld fa3, 608(s0)\n"
        " ld t0, 528(s0)\n csrw vstart, t0\n"
        " jalr s1\n"
        " sd a0, 552(s0)\n sd a1, 560(s0)\n sd a2, 568(s0)\n sd a3, 576(s0)\n"
        " fsd fa0, 584(s0)\n fsd fa1, 592(s0)\n fsd fa2, 600(s0)\n fsd fa3, 608(s0)\n"
        " csrr t0, vstart\n sd t0, 528(s0)\n csrr t0, vcsr\n sd t0, 536(s0)\n"
        " csrr t0, fcsr\n sd t0, 544(s0)\n csrr t0, vl\n sd t0, 520(s0)\n csrr t0, vtype\n sd t0, 512(s0)\n"
        " csrw vstart, zero\n"
        " vs8r.v v0, (s0)\n addi t0, s0, 128\n vs8r.v v8, (t0)\n"
        " addi t0, s0, 256\n vs8r.v v16, (t0)\n addi t0, s0, 384\n vs8r.v v24, (t0)\n"
        " ld ra, 0(sp)\n ld s0, 8(sp)\n ld s1, 16(sp)\n addi sp, sp, 32\n ret\n"
        ".option pop\n.popsection");

static u64 state;
static u64 next(void) {
  state ^= state << 13;
  state ^= state >> 7;
  state ^= state << 17;
  return state;
}
static u32 below(u32 count) { return (u32)(next() >> 32) % count; }

static u64 hash;
static void mix(u64 value) { hash = (hash ^ value) * 0x100000001b3 + (hash >> 47); }

static const char *wanted;
static sigjmp_buf back;
static uint8_t *room;
enum { ROOM = 8192 };
// Whether a fault in the upper half of the room is to be mended, and the instruction to go on.
static int mends;
static long mended;
static void stopped(int signal) {
  if (signal == SIGSEGV && mends) {
    mends = 0, mended += 1;
    mprotect(room, ROOM, PROT_READ | PROT_WRITE);
    return;
  }
  siglongjmp(back, signal);
}

static const u64 INTEGERS[] = {0, 1, 2, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff,
                               0x7fffffffffffffff, 0x8000000000000000, 0xfffffffffffffffe, 0xffffffffffffffff,
                               0x5555555555555555, 0x0123456789abcdef, 3, 8, 15, 16, 31, 32, 63, 64};
static const u64 HALVES[] = {0, 0x8000, 0x3c00, 0xbc00, 0x7c00, 0xfc00, 0x7e00, 0x7d00, 0xfe01, 1, 0x3ff, 0x400, 0x7bff,
                             0x3800, 0x3e00, 0x4100, 0x5bff, 0x7800, 0x8001, 0x83ff, 0x0200, 0x00ff, 0x3bff, 0x4b80};
static const u64 SINGLES[] = {0, 0x80000000, 0x3f800000, 0xbf800000, 0x7f800000, 0xff800000, 0x7fc00000, 0x7fa00000,
                              0xffc00001, 1, 0x7fffff, 0x800000, 0x7f7fffff, 0x3f000000, 0x3fc00000, 0x40200000,
                              0x4effffff, 0x4f000000, 0x5f000000, 0x80000001, 0x807fffff, 0x00200000, 0x477fe000,
                              0x477ff000, 0x33000000, 0x38800000, 0x387fffff, 0x437f8000, 0x42fe0000, 0x00400000};
static const u64 DOUBLES[] = {0, 0x8000000000000000, 0x3ff0000000000000, 0xbff0000000000000, 0x7ff0000000000000,
                              0xfff0000000000000, 0x7ff8000000000000, 0x7ff4000000000000, 0xfff8000000000001, 1,
                              0xfffffffffffff, 0x10000000000000, 0x7fefffffffffffff, 0x3fe0000000000000,
                              0x3ff8000000000000, 0x4004000000000000, 0x41dfffffffc00000, 0x41e0000000000000,
                              0x43e0000000000000, 0x8000000000000001, 0x47efffffe0000000, 0x47effffff0000000,
                              0x3690000000000000, 0x3810000000000000, 0x380fffffffffffff, 0x0004000000000000};
#define COUNT(array) (sizeof(array) / sizeof((array)[0]))

static u64 number(u32 sew) {
  if (sew == 1) return HALVES[below(COUNT(HALVES))];
  if (sew == 2) return SINGLES[below(COUNT(SINGLES))];
  return DOUBLES[below(COUNT(DOUBLES))];
}

// An element: one of the edges, one of few bits, or any.
static u64 element(u32 sew, int is_float) {
  u32 what = below(4);
  if (what < 2) return is_float && sew > 0 ? number(sew) : INTEGERS[below(COUNT(INTEGERS))];
  u64 any = next();
  if (what == 3 && is_float && sew > 0) {
    // Near one in size, for sums that cancel and products that round.
    u32 exponent = sew == 1 ? 10 : sew == 2 ? 23 : 52, width = sew == 1 ? 5 : sew == 2 ? 8 : 11;
    u64 bias = (1ull << (width - 1)) - 1 - 4 + below(9);
    return (any & ((1ull << exponent) - 1)) | bias << exponent | (any >> 63) << (width + exponent);
  }
  return what == 3 ? any >> below(64) : any;
}

static void fill(struct machine *machine, u32 sew, int is_float) {
  for (u32 reg = 0; reg < 32; reg += 1) {
    // Some registers as of elements of the other widths, which instructions that widen take.
    u32 width = below(4) == 0 ? below(4) : sew > 3 ? 3 : sew;
    for (u32 at = 0; at < 16; at += 1u << width) {
      u64 value = element(width, is_float);
      memcpy(&machine->v[reg][at], &value, 1u << width);
    }
  }
  // The mask: any bits, few, or all but few.
  u64 mask[2] = {next(), next()};
  if (below(4) == 0) mask[0] &= next() & next(), mask[1] &= next() & next();
  memcpy(machine->v[0], mask, 16);
}

static u32 *stubs;
enum { STUBS = 256, FEW = 40 };
static long ran, refused;

static void begin(void) {
  hash = 0xcbf29ce484222325;
  ran = refused = 0;
  state = 0x9e3779b97f4a7c15;
}
static void end(const char *name) {
  if (wanted == NULL) printf("%s: %ld ran, %ld illegal, %016llx\n", name, ran, refused, (unsigned long long)hash);
}

static u64 hash_of(const void *data, size_t size) {
  u64 kept = hash;
  hash = 0xcbf29ce484222325;
  for (size_t at = 0; at < size; at += 8) {
    u64 word;
    memcpy(&word, (const char *)data + at, 8);
    mix(word);
  }
  u64 found = hash;
  hash = kept;
  return found;
}

static void dump(const char *when, const struct machine *machine) {
  printf("  %s vtype %llx vl %llu vstart %llu vcsr %llx fcsr %llx", when, (unsigned long long)machine->vtype,
         (unsigned long long)machine->vl, (unsigned long long)machine->vstart, (unsigned long long)machine->vcsr,
         (unsigned long long)machine->fcsr);
  for (int index = 0; index < 4; index += 1)
    printf(" %llx/%llx", (unsigned long long)machine->x[index], (unsigned long long)machine->f[index]);
  printf("\n");
  for (int reg = 0; reg < 32; reg += 1) {
    printf(reg % 4 == 0 ? "   v%-2d" : " ", reg);
    for (int at = 15; at >= 0; at -= 1) printf("%02x", machine->v[reg][at]);
    if (reg % 4 == 3) printf("\n");
  }
}

// Runs one instruction, which stands in its stub, and takes note of all it left.
static void one(const char *name, struct machine *machine, const u32 *stub, int of_memory) {
  int shown = wanted != NULL && strcmp(wanted, name) == 0;
  struct machine before = *machine;
  if (shown) {
    printf("%08x\n", stub[0]);
    dump("with", &before);
  }
  int signal = sigsetjmp(back, 0);
  if (signal == 0) {
    run(machine, stub);
    ran += 1;
    mix(hash_of(machine, sizeof *machine));
    if (of_memory) mix(hash_of(room, ROOM));
  } else {
    refused += 1;
    mix((u64)signal);
  }
  if (shown) {
    printf(" %s\n", signal == 0 ? "ran" : signal == SIGILL ? "illegal" : "faulted");
    if (signal == 0) dump("left", machine);
  }
}

// A register for a group of this size: one that may begin it, most times.
static u32 group(int lmul) {
  u32 reg = below(32);
  return lmul > 0 && below(16) != 0 ? reg & -(1u << lmul) : reg;
}

static void shape(struct machine *machine, u32 *sew, int *lmul) {
  // SEW and LMUL there are, and now and then ones there are not.
  do {
    *sew = below(4);
    *lmul = (int)below(7) - 3;
  } while ((int)*sew > 3 + *lmul && below(64) != 0);
  machine->vtype = (u64)(*lmul & 7) | *sew << 3 | (next() & 0xc0);
  u64 most = *lmul >= 0 ? (16ull >> *sew) << *lmul : (16ull >> *sew) >> -*lmul;
  u32 how = below(8);
  machine->vl = how < 4 ? most : how == 4 && below(4) == 0 ? 0 : most == 0 ? 0 : below((u32)most + 1);
  machine->vstart = below(16) == 0 && most != 0 ? below((u32)most + 1) : 0;
}

static void scalars(struct machine *machine, u32 sew, int is_float) {
  for (int index = 0; index < 4; index += 1) {
    machine->x[index] = element(3, 0);
    u64 value = element(sew, 1);
    // Boxed in ones, as a register holds a narrower number, or hardly ever not.
    machine->f[index] = sew < 3 && below(16) != 0 ? value | ~0ull << (8u << sew) : value;
  }
  machine->vcsr = below(8);
  machine->fcsr = is_float ? (below(64) == 0 ? below(8) : below(5)) << 5 : 0;
}

// The instructions of OP-V with this funct3 and funct6; `unary` is the operation in the place of
// the second operand, or 32 for any.
static void arithmetic(u32 funct3, u32 funct6, u32 unary, int times) {
  static const char *const KINDS[] = {"vv", "fvv", "mvv", "vi", "vx", "fvf", "mvx"};
  int is_float = funct3 == 1 || funct3 == 5;
  char name[40];
  if (unary < 32) snprintf(name, sizeof name, "%s %02x.%02x", KINDS[funct3], funct6, unary);
  else snprintf(name, sizeof name, "%s %02x", KINDS[funct3], funct6);
  begin();
  for (int done = 0; done < times;) {
    static struct machine machines[STUBS];
    // Where the first few are all illegal there is no such instruction.
    if (done >= FEW && ran == 0) break;
    int count = done == 0 ? FEW : times - done < STUBS ? times - done : STUBS;
    for (int index = 0; index < count; index += 1) {
      struct machine *machine = &machines[index];
      u32 sew;
      int lmul;
      shape(machine, &sew, &lmul);
      fill(machine, sew, is_float);
      scalars(machine, sew, is_float);
      // Operands of this size, or one of them twice as large, for those that widen and narrow.
      u32 wide = below(3);
      u32 vd = group(lmul + (wide == 1)), vs2 = group(lmul + (wide == 2)), vs1 = group(lmul);
      if (funct3 == 4 || funct3 == 5 || funct3 == 6) vs1 = 10 + below(4);
      if (funct3 == 3) vs1 = below(32);
      if (unary < 32) vs1 = unary;
      // To a register that is not an integer one of the program's.
      if ((funct3 == 1 || funct3 == 2) && funct6 == 0x10) vd = 10 + below(4);
      if ((funct3 == 5 || funct3 == 6) && funct6 == 0x10 && below(8) != 0) vs2 = 0;
      int all = below(3) != 0;
      // With a mask these are reserved, and QEMU runs them as if they had none.
      if (funct3 == 2 && funct6 >= 0x17 && funct6 < 0x20) all = 1;
      if ((funct6 == 0x17 || (funct6 == 0x14 && unary == 0x11)) && below(8) != 0) vs2 = all || funct6 == 0x14 ? 0 : vs2;
      stubs[index * 2] = 0x57 | vd << 7 | funct3 << 12 | vs1 << 15 | vs2 << 20 | (u32)all << 25 | funct6 << 26;
    }
    syscall(259, stubs, stubs + STUBS * 2, 0L);
    for (int index = 0; index < count; index += 1) one(name, &machines[index], &stubs[index * 2], 0);
    done += count;
  }
  end(name);
}

static int has_unary(u32 funct3, u32 funct6) {
  if (funct3 == 2) return funct6 == 0x10 || funct6 == 0x12 || funct6 == 0x14;
  return funct3 == 1 && (funct6 == 0x10 || funct6 == 0x12 || funct6 == 0x13);
}

static void all_of(u32 funct3) {
  for (u32 funct6 = 0; funct6 < 64; funct6 += 1) {
    if (!has_unary(funct3, funct6)) arithmetic(funct3, funct6, 32, 400);
    else
      for (u32 unary = 0; unary < 32; unary += 1) arithmetic(funct3, funct6, unary, 200);
  }
}

// Loads and stores of one width of the encoding and one way to address, of any number of fields.
// With `across` they cross into memory that is there only after a fault.
static void accesses(u32 store, u32 width, u32 how, u32 unit, int across, int times) {
  static const char *const WAYS[] = {"unit", "unordered", "stride", "ordered"};
  char name[40];
  snprintf(name, sizeof name, "%s %u %s", store ? "store" : "load", width < 5 ? 8u : 8u << (width - 4), WAYS[how]);
  if (how == 0) snprintf(name + strlen(name), 8, " %02x", unit);
  if (across) strcat(name, " across");
  begin();
  mended = 0;
  for (int done = 0; done < times;) {
    static struct machine machines[STUBS];
    int count = times - done < STUBS ? times - done : STUBS;
    for (int index = 0; index < count; index += 1) {
      struct machine *machine = &machines[index];
      u32 sew, eew = width < 5 ? 0 : width - 4;
      int lmul;
      shape(machine, &sew, &lmul);
      fill(machine, sew, 0);
      scalars(machine, sew, 0);
      // Indices that stay in the room.
      if (how & 1)
        for (u32 reg = 1; reg < 32; reg += 1)
          for (u32 at = 0; at < 16; at += 1u << eew) {
            u64 value = eew == 0 ? next() & 0xff : next() & 0x7f8;
            memcpy(&machine->v[reg][at], &value, 1u << eew);
          }
      u32 fields = below(3) == 0 ? below(8) : how == 0 && unit == 8 ? (1u << below(4)) - 1 : 0;
      u32 vd = how == 0 && unit == 8 ? below(32) & ~fields : group(lmul);
      if (!(how & 1) && lmul + (int)eew - (int)sew > lmul && unit != 8) vd = group(lmul + (int)eew - (int)sew);
      u32 second = how == 0 ? unit : how == 2 ? 11 : group(lmul + (int)eew - (int)sew);
      machine->x[0] = (u64)room + 2048 + (below(4) == 0 ? below(64) : below(16) * 8);
      // Its last bytes, past which nothing is mapped: a load of the first fault only ends there.
      // QEMU 10.0.0 fails an assertion at some that cross pages, so there are none of those here:
      // of whole registers and those of the first fault with a `vstart` or with an element across
      // the end, and of the latter with several fields.
      // Nor is there one of whole registers from past their last element.
      if (unit == 8) machine->vstart %= (fields + 1) * 16 >> eew;
      u32 step = unit == 16 || unit == 8 ? 1u << eew : 1;
      if (how == 0 && below(8) == 0 && ((unit != 16 || fields == 0) && ((unit != 16 && unit != 8) || machine->vstart == 0))) machine->x[0] = (u64)room + ROOM - below(160) / step * step;
      if (across) machine->x[0] = (u64)room + ROOM / 2 - below(64);
      machine->x[1] = below(4) == 0 ? (u64)(int64_t)((int)below(33) - 16) : (u64)((int64_t)((int)below(9) - 4) * 8);
      // Strides of a whole group stay in the room.
      u32 all = below(3) != 0;
      stubs[index * 2] = (store ? 0x27u : 0x07u) | vd << 7 | width << 12 | 10u << 15 | second << 20 | all << 25 |
                         how << 26 | (u32)(below(64) == 0) << 28 | fields << 29;
    }
    syscall(259, stubs, stubs + STUBS * 2, 0L);
    for (int index = 0; index < count; index += 1) {
      if (across) mprotect(room + ROOM / 2, ROOM / 2, PROT_NONE), mends = 1;
      one(name, &machines[index], &stubs[index * 2], !across);
      if (across) {
        mends = 0;
        mprotect(room, ROOM, PROT_READ | PROT_WRITE);
        mix(hash_of(room, ROOM));
      }
    }
    done += count;
  }
  mix((u64)mended);
  end(name);
}

static void memory(void) {
  static const u32 WIDTHS[] = {0, 5, 6, 7};
  for (u32 at = 0; at < ROOM; at += 1) room[at] = (uint8_t)(at * 167 + (at >> 8));
  for (u32 store = 0; store < 2; store += 1)
    for (u32 width = 0; width < 4; width += 1) {
      for (u32 unit = 0; unit < 32; unit += 1)
        accesses(store, WIDTHS[width], 0, unit, 0, unit == 0 || unit == 8 || unit == 11 || unit == 16 ? 400 : 8);
      for (u32 how = 1; how < 4; how += 1) accesses(store, WIDTHS[width], how, 0, 0, 400);
      for (u32 how = 0; how < 4; how += 1) accesses(store, WIDTHS[width], how, 0, 1, 200);
    }
}

#define CSR(name, bits, get, set)                                                                                 \
  do {                                                                                                         \
    begin();                                                                                                   \
    for (int index = 0; index < 64; index += 1) {                                                              \
      u64 value = element(3, 0) & (bits), old = 0, now = 0;                                                             \
      int signal = sigsetjmp(back, 0);                                                                         \
      if (signal == 0) {                                                                                       \
        __asm__ volatile(".option push\n.option arch, +v\n" set get ".option pop" : [old] "=&r"(old),          \
                         [now] "=&r"(now) : [value] "r"(value));                                               \
        ran += 1, mix(old), mix(now);                                                                          \
      } else refused += 1;                                                                                     \
    }                                                                                                          \
    __asm__ volatile(".option push\n.option arch, +v\ncsrw vstart, zero\ncsrw vcsr, zero\n.option pop");       \
    end(name);                                                                                                 \
  } while (0)

static void shapes(void) {
  static const char *const NAMES[] = {"vsetvli", "vsetivli", "vsetvl"};
  for (int which = 0; which < 3; which += 1) {
    begin();
    for (int done = 0; done < 4096; done += STUBS) {
      static struct machine machines[STUBS];
      for (int index = 0; index < STUBS; index += 1) {
        struct machine *machine = &machines[index];
        u32 sew;
        int lmul;
        shape(machine, &sew, &lmul);
        memset(machine->v, 0, sizeof machine->v);
        scalars(machine, sew, 0);
        machine->x[0] = below(2) == 0 ? below(140) : next() >> below(64);
        // A `vtype` of few bits set beyond the eight there are.
        machine->x[1] = below(8) == 0 ? next() : below(256) | (below(8) == 0 ? 1ull << below(64) : 0);
        u32 rd = below(4) == 0 ? 0 : 12, rs1 = which == 1 ? below(32) : below(4) == 0 ? 0 : 10;
        u32 high = which == 2 ? 0x80000000 | 11u << 20 | (below(32) == 0 ? below(32) << 25 : 0)
                   : which == 1 ? 0xc0000000 | below(1024) << 20
                                : (below(8) == 0 ? below(2048) : below(256)) << 20;
        stubs[index * 2] = 0x57 | rd << 7 | 7u << 12 | rs1 << 15 | high;
      }
      syscall(259, stubs, stubs + STUBS * 2, 0L);
      for (int index = 0; index < STUBS; index += 1) one(NAMES[which], &machines[index], &stubs[index * 2], 0);
    }
    end(NAMES[which]);
  }
#define BOTH(csr, bits) CSR(csr, bits, "csrr %[now], " csr "\n", "csrrw %[old], " csr ", %[value]\n")
  BOTH("vstart", ~0ull);
  BOTH("vxsat", ~0ull);
  // Two bits; what more is written should be zero, and QEMU keeps it.
  BOTH("vxrm", 3);
  BOTH("vcsr", ~0ull);
  // The others are only read; vlenb is the same on both machines.
  CSR("vl written", ~0ull, "", "li %[now], 0\ncsrrw %[old], vl, %[value]\n");
  CSR("vlenb", ~0ull, "", "li %[now], 0\ncsrr %[old], vlenb\n");
  CSR("vxsat of vcsr", ~0ull, "csrr %[now], vxsat\n", "csrrw %[old], vcsr, %[value]\n");
  CSR("vxrm of vcsr", ~0ull, "csrr %[now], vxrm\n", "csrrw %[old], vcsr, %[value]\n");
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  if (strcmp(mode, "dump") == 0 && argc > 3) mode = argv[2], wanted = argv[3];
  setvbuf(stdout, NULL, _IOLBF, 0);
  struct sigaction action = {.sa_handler = stopped, .sa_flags = SA_NODEFER};
  sigaction(SIGILL, &action, NULL);
  sigaction(SIGSEGV, &action, NULL);
  sigaction(SIGBUS, &action, NULL);
  stubs = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  for (int index = 0; index < STUBS; index += 1) stubs[index * 2 + 1] = 0x00008067;
  // At one address on every machine: registers have it, and so the hashes.
  room = mmap((void *)0x20000000, ROOM + 65536, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
  mprotect(room, ROOM, PROT_READ | PROT_WRITE);
  if (strcmp(mode, "compute") == 0) all_of(0), all_of(3), all_of(4), all_of(2), all_of(6);
  else if (strcmp(mode, "float") == 0) all_of(1), all_of(5);
  else if (strcmp(mode, "memory") == 0) memory();
  else if (strcmp(mode, "shape") == 0) shapes();
  else {
    fprintf(stderr, "usage: vectors compute|float|memory|shape|dump <mode> <line>\n");
    return 2;
  }
  return 0;
}
