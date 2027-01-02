/**
 * riscv64 where a source of gVisor's tests asks for the architecture and has no arm for it: the
 * number of an architecture, the registers a call is made with, a program in machine code. What
 * is tested stays as it is. Each entry is a text that has to be in the file and what it becomes.
 */
const AUDIT = /#elif defined\(__aarch64__\)\n((?:(?!#).*\n)*?.*AUDIT_ARCH_AARCH64.*\n)#else\n#error/gu;
const audited = (text: string): string =>
  text.replace(AUDIT, (arm, body: string) =>
    arm.replace("#else\n", `#elif defined(__riscv)\n${body.replaceAll("AARCH64", "RISCV64")}#else\n`)
  );

const word = (instruction: number): string =>
  [0, 8, 16, 24].map((shift) => `'\\x${((instruction >>> shift) & 0xff).toString(16).padStart(2, "0")}'`).join(", ");
/** `li <register>, <value>` in its long form. */
const li = (register: number, value: number): number => ((value << 20) | (register << 7) | 0x13) >>> 0;
const ECALL = 0x73;
const [A0, A1, A2, A3, A7] = [10, 11, 12, 13, 17];
/** `ptrace(PTRACE_TRACEME, 0, 0, 0); kill(getpid(), SIGSTOP);` */
const TRACED = [li(A7, 117), li(A0, 0), li(A1, 0), li(A2, 0), li(A3, 0), ECALL]
  .concat([li(A7, 172), ECALL])
  .concat([li(A7, 129), li(A1, 19), ECALL]);

type Port = (text: string) => string;
/** Puts `arm` before the first `#else` or `#endif` that follows `after`. */
const arm =
  (after: string, added: string): Port =>
  (text) => {
    const from = text.indexOf(after);
    const at = text.slice(from).search(/#(?:else|endif)/u);
    if (from < 0 || at < 0) return text;
    return `${text.slice(0, from + at)}#elif defined(__riscv)\n${added}${text.slice(from + at)}`;
  };
const replace =
  (from: string, to: string): Port =>
  (text) =>
    text.replace(from, () => to);

/** The changes to each source, by its name under `test/syscalls/linux`. */
const PORTS: Readonly<Record<string, readonly Port[]>> = {
  "fault.cc": [arm("*pc = uc->uc_mcontext.pc;", "  *pc = uc->uc_mcontext.__gregs[0];\n  return 1;\n")],
  "pidfd_test.cc": [replace("#elif defined(__aarch64__)", "#elif defined(__aarch64__) || defined(__riscv)")],
  "vdso_clock_gettime.cc": [
    audited,
    arm('"__kernel_clock_gettime"', '  constexpr char kClockGettime[] = "__vdso_clock_gettime";\n')
  ],
  "seccomp.cc": [
    audited,
    // riscv64 has calls at the end of the range for architectures, and none at its beginning.
    arm("kFilteredSyscall = 259;", "constexpr uint32_t kFilteredSyscall = 244;\n"),
    arm(
      'asm volatile("svc #0"',
      `  register uint64_t a7 __asm__("a7") = sysno;
  register uint64_t a0 __asm__("a0") = arg0;
  register uint64_t a1 __asm__("a1") = arg1;
  asm volatile("ecall" : "+r"(a0) : "r"(a1), "r"(a7) : "memory");
  ret = a0;
`
    ),
    arm(
      "regs.regs[1] = to;",
      `  struct iovec iov = {};
  iov.iov_base = &regs;
  iov.iov_len = sizeof(regs);
  ASSERT_THAT(ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov),
              SyscallSucceeds());
  if (regs.a7 != kFilteredSyscall || regs.a1 != from) {
    return;
  }
  regs.a1 = to;
  ASSERT_THAT(ptrace(PTRACE_SETREGSET, pid, NT_PRSTATUS, &iov),
              SyscallSucceeds());
`
    ),
    arm(
      "uc->uc_mcontext.regs[0] = kTrapReturn;",
      `          TEST_CHECK(info->si_arch == AUDIT_ARCH_RISCV64);
          TEST_CHECK(uc->uc_mcontext.__gregs[17] == kFilteredSyscall);
          for (int i = 0; i < 6; i++) {
            TEST_CHECK(uc->uc_mcontext.__gregs[10 + i] == 0x11ul * (i + 1));
          }
          uc->uc_mcontext.__gregs[10] = kTrapReturn;
`
    )
  ],
  "exec_binary.cc": [
    replace(
      "#if !defined(__x86_64__) && !defined(__aarch64__)",
      "#if !defined(__x86_64__) && !defined(__aarch64__) && !defined(__riscv)"
    ),
    arm(
      "#define EM_TYPE EM_AARCH64",
      `#define EM_TYPE EM_RISCV
#define IP_REG(p) ((p).pc)
#define RAX_REG(p) ((p).a7)
#define RDI_REG(p) ((p).a0)
#define RETURN_REG(p) ((p).a0)
const char kPtraceCode[] = {
${TRACED.map((instruction) => `    ${word(instruction)},\n`).join("")}};
constexpr int kSyscallSize = 4;
`
    ),
    arm(
      "0 is an invalid instruction opcode on arm64.",
      "  // And on riscv64.\n  EXPECT_TRUE(WIFSIGNALED(status) && WTERMSIG(status) == SIGILL) << status;\n"
    )
  ]
};

/** The sources that change. */
export const PORTED: readonly string[] = Object.keys(PORTS);

/** The text of the source `file` with what riscv64 needs in it. */
export function ported(file: string, text: string): string {
  return (PORTS[file] ?? []).reduce((before, port, index) => {
    const after = port(before);
    if (after === before) throw new Error(`${file} does not have what its change ${index + 1} for riscv64 looks for`);
    return after;
  }, text);
}
