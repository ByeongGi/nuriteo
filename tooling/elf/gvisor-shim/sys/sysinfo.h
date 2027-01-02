// As glibc has it: the structure is the kernel's header, which musl's own copy of it gets in the way of.
#pragma once

#include <linux/sysinfo.h>

extern "C" {
int sysinfo(struct sysinfo*);
int get_nprocs_conf(void);
int get_nprocs(void);
long get_phys_pages(void);
long get_avphys_pages(void);
}
