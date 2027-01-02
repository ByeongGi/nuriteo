// Included before every source of gVisor's tests. First what glibc's headers declare and musl's do not, then what
// gVisor's own headers define for each architecture it runs on, of which riscv64 is not one.
#pragma once

// The numbers of the system calls: the tests know those of other architectures by themselves, and stop compiling
// for one they do not know.
#include <sys/syscall.h>

#include <asm/ptrace.h>
#include <signal.h>
#include <stddef.h>
#include <sys/wait.h>
#include <ucontext.h>

typedef union sigval sigval_t;
typedef struct sigevent sigevent_t;
typedef int __ptrace_request;

#ifndef W_EXITCODE
#define W_EXITCODE(ret, sig) ((ret) << 8 | (sig))
#endif
#ifndef MSG_COPY
#define MSG_COPY 040000
#endif

namespace gvisor::testing {

// Of test_util.h: what a huge page is, in Sv39 as on the others.
inline constexpr size_t kHugePageSize = 1 << 21;

// Of signal_util.h: an access that faults, and how a handler steps over it.
inline void Fault() { asm volatile(".option push\n.option norvc\nsd zero, 0(zero)\n.option pop" : : : "memory"); }
inline void FixupFault(ucontext_t* context) { context->uc_mcontext.__gregs[0] += 4; }

}  // namespace gvisor::testing

// Of fpsig_fork.cc and fpsig_nested.cc: a floating-point register that a call may change, as x86-64's xmm0 is.
#define GET_FP0(var) asm volatile("fmv.x.d %0, ft0" : "=r"(var))
#define SET_FP0(var) asm volatile("fmv.d.x ft0, %0" : : "r"(var) : "ft0")
