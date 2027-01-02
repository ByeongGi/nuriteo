// As glibc has it: the header of a frame is the kernel's, which musl's own copy of it gets in the way of.
#pragma once

#include <linux/if_ether.h>
#include <net/if_arp.h>
