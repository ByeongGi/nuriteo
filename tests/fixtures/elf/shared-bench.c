/*
 * The loops packages/process-runtime/test/shared-memory-bench.ts times. The
 * program starts at `bench`, not in libc: the driver sets the arguments of `run` in the
 * registers, and the `ecall` after it tells the driver that the loop is done.
 * Each goes `rounds` times over the `bytes` bytes at `at`, and the volatile accesses keep the
 * compiler from joining or dropping any.
 */
typedef unsigned long u64;
typedef unsigned char u8;

#define EACH(type, count) \
  for (u64 round = 0; round < rounds; round += 1) \
    for (u64 index = 0; index < bytes / sizeof(type); index += (count))

static u64 load64(volatile u64 *at, u64 bytes, u64 rounds) {
  u64 sum = 0;
  EACH(u64, 1) sum += at[index];
  return sum;
}

static u64 store64(volatile u64 *at, u64 bytes, u64 rounds) {
  EACH(u64, 1) at[index] = index;
  return 0;
}

static u64 load8(volatile u8 *at, u64 bytes, u64 rounds) {
  u64 sum = 0;
  EACH(u8, 1) sum += at[index];
  return sum;
}

/* A load and a store of the same word, as a counter or a reference count is. */
static u64 update64(volatile u64 *at, u64 bytes, u64 rounds) {
  EACH(u64, 1) at[index] += 1;
  return 0;
}

/* Words in no order: every access is on another page than the last. */
static u64 random64(volatile u64 *at, u64 bytes, u64 rounds) {
  u64 sum = 0, next = 1;
  EACH(u64, 1) {
    next = next * 6364136223846793005UL + 1442695040888963407UL;
    sum += at[(next >> 40) & (bytes / sizeof(u64) - 1)];
  }
  return sum;
}

/* A store with release: a `fence` and a plain store. */
static u64 release64(u64 *at, u64 bytes, u64 rounds) {
  EACH(u64, 1) __atomic_store_n(&at[index], index, __ATOMIC_RELEASE);
  return 0;
}

__attribute__((used)) u64 run(u64 which, void *at, u64 bytes, u64 rounds) {
  switch (which) {
    case 0: return load64(at, bytes, rounds);
    case 1: return store64(at, bytes, rounds);
    case 2: return load8(at, bytes, rounds);
    case 3: return update64(at, bytes, rounds);
    case 4: return release64(at, bytes, rounds);
    default: return random64(at, bytes, rounds);
  }
}

__asm__(".globl bench\nbench:\n  call run\n  ecall\n");

/* For the linker alone. */
int main(void) { return 0; }
