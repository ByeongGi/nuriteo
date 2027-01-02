/*
 * eBPF programs for a control group, as clang compiles them and libbpf loads them: where the
 * processes of the group connect to is counted by port, port 9 is refused, and who connects to
 * port 1111 comes to port 2222.
 */
#define SEC(name) __attribute__((section(name), used))
#define MAP(name, value) int(*name)[value]

typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned long long u64;

enum { HASH = 1, ANY = 0 };

/* struct bpf_sock_addr, up to what is used of it. */
struct address {
  u32 user_family;
  u32 user_ip4;
  u32 user_ip6[4];
  u32 user_port;
};

struct {
  MAP(type, HASH);
  MAP(max_entries, 16);
  u32 *key;
  u64 *value;
} ports SEC(".maps");

static void *(*const lookup)(void *map, const void *key) = (void *)1;
static long (*const update)(void *map, const void *key, const void *value, u64 flags) = (void *)2;

SEC("cgroup/connect4")
int connected(struct address *to) {
  u32 port = __builtin_bswap16((u16)to->user_port);
  u64 *count = lookup(&ports, &port);
  if (count) {
    __sync_fetch_and_add(count, 1);
  } else {
    u64 first = 1;
    update(&ports, &port, &first, ANY);
  }
  if (port == 1111) to->user_port = __builtin_bswap16(2222);
  return port != 9;
}

char _license[] SEC("license") = "GPL";
