// As glibc has it: the definitions are the kernel's header, which musl's own copy of them gets in the way of.
#pragma once

#include <linux/prctl.h>

extern "C" int prctl(int option, ...);
