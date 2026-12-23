/**
 * File mode changes as chmod and `mkdir -m` take them (POSIX chmod's grammar): octal (`755`,
 * `04755`) or symbolic clauses (`u+x,go-w`, `a=r`, `+X`, `g=u`). Parsed once, then applied to
 * each file's mode.
 */
import { SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";

const { S_ISUID, S_ISGID, S_ISVTX } = SYSCALL_FLAGS.mode;
const ALL = 0o7777;
const SETID = S_ISUID | S_ISGID;

type Op = { readonly op: "+" | "-" | "="; readonly perms: string; readonly copy?: "u" | "g" | "o" };
type Clause = { readonly who: number; readonly ops: readonly Op[] };

export type ModeChange =
  | { readonly kind: "octal"; readonly value: number; readonly mentioned: number }
  | { readonly kind: "symbolic"; readonly clauses: readonly Clause[] };

const WHO: Readonly<Record<string, number>> = { u: S_ISUID | 0o700, g: S_ISGID | 0o070, o: S_ISVTX | 0o007, a: ALL };

export function parseMode(text: string): ModeChange | undefined {
  if (/^[0-7]+$/.test(text)) {
    const value = parseInt(text, 8);
    if (value > ALL) return undefined;
    return { kind: "octal", value, mentioned: text.length < 5 ? (value & SETID) | S_ISVTX | 0o777 : ALL };
  }
  const clauses: Clause[] = [];
  for (const part of text.split(",")) {
    const match = /^([ugoa]*)((?:[-+=](?:[ugo]|[rwxXst]*))+)$/.exec(part);
    if (match === null) return undefined;
    const [, who = "", rest = ""] = match;
    const ops = [...rest.matchAll(/([-+=])([ugo]|[rwxXst]*)/g)].map(([, op = "+", perms = ""]): Op =>
      /^[ugo]$/.test(perms)
        ? { op: op as Op["op"], perms: "", copy: perms as "u" | "g" | "o" }
        : { op: op as Op["op"], perms }
    );
    clauses.push({ who: [...who].reduce((mask, char) => mask | (WHO[char] ?? 0), 0), ops });
  }
  return { kind: "symbolic", clauses };
}

/** Whether applying `change` consults the umask: some clause names no user class (`+x`, `=rw`). */
export function usesUmask(change: ModeChange): boolean {
  return change.kind === "symbolic" && change.clauses.some((clause) => clause.who === 0);
}

/** The permission and special bits `mode` gets from `change`. `umask` limits clauses that name no class. */
export function applyMode(change: ModeChange, mode: number, isDir: boolean, umask: number): number {
  let current = mode & ALL;
  if (change.kind === "octal") return isDir ? (current & SETID & ~change.mentioned) | change.value : change.value;
  for (const { who, ops } of change.clauses) {
    const affected = who === 0 ? ALL : who;
    const allowed = who === 0 ? ~umask & ALL : ALL;
    for (const { op, perms, copy } of ops) {
      let value = 0;
      if (copy !== undefined) {
        const bits = (current >> { u: 6, g: 3, o: 0 }[copy]) & 7;
        value = bits * 0o111;
      }
      for (const char of perms) {
        if (char === "r") value |= 0o444;
        else if (char === "w") value |= 0o222;
        else if (char === "x" || (char === "X" && (isDir || (current & 0o111) !== 0))) value |= 0o111;
        else if (char === "s") value |= SETID;
        else if (char === "t") value |= S_ISVTX;
      }
      value &= affected & allowed;
      if (op === "+") current |= value;
      else if (op === "-") current &= ~value;
      else {
        const preserved = isDir ? SETID & ~value : 0;
        current = (current & ~(affected & ~preserved)) | value;
      }
    }
  }
  return current;
}
