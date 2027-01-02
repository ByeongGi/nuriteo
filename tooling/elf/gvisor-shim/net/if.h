// The structures are the kernel's header, which musl's own copy of them gets in the way of: what
// is included beside this one brings it in as well. The functions are the C library's.
#pragma once

#include <sys/socket.h>

#include <linux/if.h>

#define IF_NAMESIZE IFNAMSIZ

#ifdef __cplusplus
extern "C" {
#endif
struct if_nameindex {
  unsigned int if_index;
  char* if_name;
};
unsigned int if_nametoindex(const char*);
char* if_indextoname(unsigned int, char*);
struct if_nameindex* if_nameindex(void);
void if_freenameindex(struct if_nameindex*);
#ifdef __cplusplus
}
#endif
