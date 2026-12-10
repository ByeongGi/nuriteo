import { SYSCALL_FLAGS } from "../syscall-abi.ts";
import type { Siginfo } from "./generated.ts";

/** How a child changed state, from a `wait4` status word or a `waitid` siginfo. */
export type WaitStatus =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: number; readonly core: boolean }
  | { readonly kind: "stopped"; readonly signal: number }
  | { readonly kind: "continued" };

export function WIFEXITED(status: number): boolean {
  return (status & 0x7f) === 0;
}

export function WEXITSTATUS(status: number): number {
  return (status >> 8) & 0xff;
}

/** glibc's test: the low seven bits hold a signal, neither 0 (exited) nor 0x7f (stopped). */
export function WIFSIGNALED(status: number): boolean {
  return (((((status & 0x7f) + 1) << 24) >> 24) >> 1) > 0;
}

export function WTERMSIG(status: number): number {
  return status & 0x7f;
}

export function WCOREDUMP(status: number): boolean {
  return (status & 0x80) !== 0;
}

export function WIFSTOPPED(status: number): boolean {
  return (status & 0xff) === 0x7f;
}

export function WSTOPSIG(status: number): number {
  return WEXITSTATUS(status);
}

export function WIFCONTINUED(status: number): boolean {
  return status === 0xffff;
}

/** Decodes a `wait4` status word. */
export function waitStatus(status: number): WaitStatus {
  if (WIFEXITED(status)) return { kind: "exited", code: WEXITSTATUS(status) };
  if (WIFSTOPPED(status)) return { kind: "stopped", signal: WSTOPSIG(status) };
  if (WIFCONTINUED(status)) return { kind: "continued" };
  if (WIFSIGNALED(status)) return { kind: "signaled", signal: WTERMSIG(status), core: WCOREDUMP(status) };
  throw new RangeError(`0x${status.toString(16)} is not a wait status`);
}

const CLD = SYSCALL_FLAGS.signal;

/** Decodes the siginfo `waitid` fills, or `undefined` when `WNOHANG` found no child (`si_pid` 0). */
export function childStatus(info: Siginfo): WaitStatus | undefined {
  if (info.si_pid === 0) return undefined;
  switch (info.si_code) {
    case CLD.CLD_EXITED:
      return { kind: "exited", code: info.si_status };
    case CLD.CLD_KILLED:
    case CLD.CLD_DUMPED:
      return { kind: "signaled", signal: info.si_status, core: info.si_code === CLD.CLD_DUMPED };
    case CLD.CLD_STOPPED:
    case CLD.CLD_TRAPPED:
      return { kind: "stopped", signal: info.si_status };
    case CLD.CLD_CONTINUED:
      return { kind: "continued" };
    default:
      throw new RangeError(`si_code ${info.si_code} is not a child state change`);
  }
}
