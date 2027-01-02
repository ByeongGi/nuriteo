/*
 * The floating point packages/process-runtime/test/compute-bench.ts times: loops of a few
 * doubles, as numeric programs have them, with calls and without. As shared-bench.c, it starts
 * at `bench` with the arguments of `run` in the registers and ends with an `ecall`. Compilers
 * make one fused instruction of `a * b + c` for riscv64 where the C standard lets them, which
 * is the default of GCC and Clang; the benchmark builds it that way and with `-ffp-contract=off`.
 */
typedef unsigned long u64;

/* Five bodies that pull at each other: many registers, square roots and divisions. */
struct body {
  double x, y, z, vx, vy, vz, mass;
};
static u64 bodies(void *heap) {
  struct body *at = heap;
  for (int i = 0; i < 5; i += 1) at[i] = (struct body){i, i * 2 + 1, i * 3 - 4, 0.1 * i, 0.2, 0.3 - i, 1 + i};
  for (int step = 0; step < 1000; step += 1) {
    for (int i = 0; i < 5; i += 1)
      for (int j = i + 1; j < 5; j += 1) {
        double x = at[i].x - at[j].x, y = at[i].y - at[j].y, z = at[i].z - at[j].z;
        double square = x * x + y * y + z * z, by = 0.01 / (square * __builtin_sqrt(square));
        at[i].vx -= x * at[j].mass * by, at[i].vy -= y * at[j].mass * by, at[i].vz -= z * at[j].mass * by;
        at[j].vx += x * at[i].mass * by, at[j].vy += y * at[i].mass * by, at[j].vz += z * at[i].mass * by;
      }
    for (int i = 0; i < 5; i += 1) at[i].x += 0.01 * at[i].vx, at[i].y += 0.01 * at[i].vy, at[i].z += 0.01 * at[i].vz;
  }
  return at[0].x * 1e9;
}

/* A loop that has all it needs in registers. */
static u64 escape(void *heap) {
  u64 sum = 0;
  (void)heap;
  for (int row = 0; row < 40; row += 1)
    for (int column = 0; column < 40; column += 1) {
      double a = 0, b = 0, x = column / 20.0 - 1.5, y = row / 20.0 - 1;
      int turns = 0;
      for (; turns < 100 && a * a + b * b < 4; turns += 1) {
        double next = a * a - b * b + x;
        b = 2 * a * b + y, a = next;
      }
      sum += turns;
    }
  return sum;
}

/* A short function called for each element, as an interpreter of numbers calls its operations. */
static __attribute__((noinline)) double element(int i, int j) { return 1.0 / ((i + j) * (i + j + 1) / 2 + i + 1); }
static u64 norm(void *heap) {
  double *from = heap, *to = from + 64;
  for (int i = 0; i < 64; i += 1) from[i] = 1;
  for (int round = 0; round < 4; round += 1) {
    for (int i = 0; i < 64; i += 1) {
      to[i] = 0;
      for (int j = 0; j < 64; j += 1) to[i] += element(i, j) * from[j];
    }
    for (int i = 0; i < 64; i += 1) from[i] = to[i] * 0.5;
  }
  return from[7] * 1e9;
}

/* The same of singles, whose registers hold them boxed. */
static u64 single(void *heap) {
  float *at = heap, sum = 0;
  for (int i = 0; i < 4096; i += 1) at[i] = i * 0.5f;
  for (int i = 1; i < 4095; i += 1) sum += (at[i - 1] + at[i + 1]) * 0.25f - at[i];
  return (long)sum;
}

/* Integers and a double now and then: registers a unit has to take along for little. */
static u64 mixed(void *heap) {
  u64 *at = heap, seed = 7;
  double mean = 0;
  for (int i = 0; i < 20000; i += 1) {
    seed = seed * 6364136223846793005UL + 1442695040888963407UL;
    at[seed >> 52] += seed ^ i;
    if ((seed >> 40 & 15) == 0) mean = mean * 0.75 + (double)(long)(seed >> 33) * 0.25;
  }
  return mean;
}

/* Each sum with its own exception flags, as `fenv` has them: cleared before and looked at after. */
static u64 checked(void *heap) {
  double *at = heap;
  u64 inexact = 0;
  for (int i = 0; i < 512; i += 1) at[i] = i * 0.125 + (i % 3 == 0 ? 1e-20 : 0);
  for (int round = 0; round < 8; round += 1)
    for (int i = 1; i < 512; i += 1) {
      u64 flags;
      double sum;
      __asm__("fsflags x0\n fadd.d %0, %2, %3\n frflags %1" : "=&f"(sum), "=r"(flags) : "f"(at[i - 1]), "f"(at[i]));
      inexact += (flags & 1) + (sum > 3);
    }
  return inexact;
}

static u64 one(u64 which, void *heap) {
  switch (which) {
    case 0: return bodies(heap);
    case 1: return escape(heap);
    case 2: return norm(heap);
    case 3: return single(heap);
    case 4: return mixed(heap);
    default: return checked(heap);
  }
}

__attribute__((used)) static u64 run(u64 which, void *heap, u64 bytes, u64 rounds) {
  u64 sum = 0;
  (void)bytes;
#ifdef FLAGS
  /* From here on the program looks at its exception flags, as one that uses `fenv` does. */
  __asm__ volatile("fsflags x0");
#endif
  for (u64 round = 0; round < rounds; round += 1) sum += one(which, heap);
  return sum;
}

__asm__(".globl bench\nbench:\n  call run\n  ecall\n");
