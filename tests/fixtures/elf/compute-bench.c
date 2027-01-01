/*
 * The programs packages/process-runtime/test/compute-bench.ts times: small pieces of what
 * compute-heavy programs do, each with its own mix of loads, stores and arithmetic. As
 * shared-bench.c, it starts at `bench` with the arguments of `run` in the registers and ends
 * with an `ecall`. `heap` is `HEAP` bytes of memory that may be read and written.
 */
typedef unsigned long u64;
typedef unsigned int u32;
typedef unsigned char u8;

static u64 seed;
static u64 next(void) {
  seed = seed * 6364136223846793005UL + 1442695040888963407UL;
  return seed >> 33;
}

/* Comparisons and swaps through recursion. */
static void quicksort(u32 *at, long low, long high) {
  while (low < high) {
    u32 pivot = at[(low + high) / 2];
    long left = low, right = high;
    while (left <= right) {
      while (at[left] < pivot) left += 1;
      while (at[right] > pivot) right -= 1;
      if (left <= right) {
        u32 kept = at[left];
        at[left++] = at[right];
        at[right--] = kept;
      }
    }
    if (right - low < high - left) {
      quicksort(at, low, right);
      low = left;
    } else {
      quicksort(at, left, high);
      high = right;
    }
  }
}
static u64 sort(void *heap) {
  u32 *at = heap;
  for (long index = 0; index < 20000; index += 1) at[index] = next();
  quicksort(at, 0, 19999);
  return at[777];
}

/* Doubles, in the order that is hard on the cache. */
static u64 matrix(void *heap) {
  enum { N = 48 };
  double(*a)[N] = heap, (*b)[N] = a + N, (*c)[N] = b + N;
  for (int i = 0; i < N; i += 1)
    for (int j = 0; j < N; j += 1) a[i][j] = i + j, b[i][j] = i - j;
  for (int i = 0; i < N; i += 1)
    for (int j = 0; j < N; j += 1) {
      double sum = 0;
      for (int k = 0; k < N; k += 1) sum += a[i][k] * b[k][j];
      c[i][j] = sum;
    }
  return (u64)c[7][9];
}

/* Arithmetic on a small state and a table of constants. */
static const u32 K[16] = {0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
                          0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174};
#define ROR(x, n) ((x) >> (n) | (x) << (32 - (n)))
static u64 hash(void *heap) {
  u32 *data = heap, state[8] = {1, 2, 3, 4, 5, 6, 7, 8};
  for (int index = 0; index < 4096; index += 1) data[index] = index * 2654435761u;
  for (int block = 0; block < 4096; block += 16) {
    u32 w[64], v[8];
    for (int t = 0; t < 16; t += 1) w[t] = data[block + t];
    for (int t = 16; t < 64; t += 1)
      w[t] = w[t - 16] + w[t - 7] + (ROR(w[t - 15], 7) ^ ROR(w[t - 15], 18)) + (ROR(w[t - 2], 17) ^ ROR(w[t - 2], 19));
    for (int t = 0; t < 8; t += 1) v[t] = state[t];
    for (int t = 0; t < 64; t += 1) {
      u32 one = v[7] + (ROR(v[4], 6) ^ ROR(v[4], 11)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + K[t & 15] + w[t];
      u32 two = (ROR(v[0], 2) ^ ROR(v[0], 13)) + ((v[0] & v[1]) ^ (v[0] & v[2]));
      v[7] = v[6], v[6] = v[5], v[5] = v[4], v[4] = v[3] + one, v[3] = v[2], v[2] = v[1], v[1] = v[0], v[0] = one + two;
    }
    for (int t = 0; t < 8; t += 1) state[t] += v[t];
  }
  return state[0];
}

/* Small objects in lists behind a table: what allocators, maps and interpreters do. */
struct node {
  struct node *next;
  u64 key, value;
  u32 hits, kind;
};
static u64 map(void *heap) {
  struct node **table = heap, *nodes = (struct node *)(table + 1024);
  u64 used = 0, sum = 0;
  for (int index = 0; index < 1024; index += 1) table[index] = 0;
  for (int round = 0; round < 30000; round += 1) {
    u64 key = next() % 4096;
    struct node **slot = &table[key * 2654435761u >> 7 & 1023], *node = *slot;
    while (node && node->key != key) node = node->next;
    if (!node) {
      node = &nodes[used++];
      node->key = key, node->value = round, node->hits = 0, node->kind = key & 3, node->next = *slot;
      *slot = node;
    }
    node->hits += 1;
    sum += node->value + node->kind;
  }
  return sum;
}

/* Bytes: a compressor's search for matches. */
static u64 pack(void *heap) {
  u8 *in = heap, *out = in + 65536;
  u32 *last = (u32 *)(out + 131072);
  for (int index = 0; index < 65536; index += 1) in[index] = "the quick brown fox "[(index + (next() % 40 == 0)) % 20];
  for (int index = 0; index < 4096; index += 1) last[index] = 0;
  u64 to = 0;
  for (u32 at = 1; at < 65000;) {
    u32 four = in[at] | in[at + 1] << 8 | in[at + 2] << 16 | (u32)in[at + 3] << 24;
    u32 slot = four * 2654435761u >> 20, from = last[slot], length = 0;
    last[slot] = at;
    while (length < 200 && in[from + length] == in[at + length]) length += 1;
    if (from && length >= 4) {
      out[to++] = 255, out[to++] = length, out[to++] = at - from, out[to++] = (at - from) >> 8;
      at += length;
    } else out[to++] = in[at++];
  }
  return to;
}

/* A bytecode interpreter: a dispatch, a stack in memory, and a frame that is called again and again. */
static u64 machine(void *heap) {
  static const u8 code[] = {0, 1, 2, 3, 4, 1, 5, 2, 3, 6, 7};
  u64 *stack = heap, top = 0, one = 1, two = 2;
  for (int round = 0; round < 40000; round += 1) {
    for (const u8 *pc = code;;) {
      switch (*pc++) {
        case 0: stack[top++] = one; break;
        case 1: stack[top++] = two; break;
        case 2: top -= 1, stack[top - 1] += stack[top]; break;
        case 3: stack[top] = stack[top - 1], top += 1; break;
        case 4: top -= 1, stack[top - 1] *= stack[top]; break;
        case 5: stack[top - 1] ^= 0x5555; break;
        case 6: one = stack[--top]; break;
        default: two = stack[top - 1] & 1023, top = 0; goto done;
      }
    }
  done:;
  }
  return one + two;
}

__attribute__((noinline)) static u64 fib(u64 n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }

__attribute__((used)) u64 run(u64 which, void *heap, u64 bytes, u64 rounds) {
  u64 sum = 0;
  for (seed = 1; rounds > 0; rounds -= 1) {
    switch (which) {
      case 0: sum += sort(heap); break;
      case 1: sum += matrix(heap); break;
      case 2: sum += hash(heap); break;
      case 3: sum += map(heap); break;
      case 4: sum += pack(heap); break;
      case 5: sum += machine(heap); break;
      default: sum += fib(24); break;
    }
  }
  return sum;
}

__asm__(".globl bench\nbench:\n  call run\n  ecall\n");

/* For the linker alone. */
int main(void) { return 0; }
