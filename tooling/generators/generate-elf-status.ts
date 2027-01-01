/**
 * Writes docs/design/riscv64-syscalls.md: every system call of riscv64 Linux with whether a
 * riscv64 program can make it here. The ELF host's table of calls says which it passes on or
 * does itself; packages/protocol/syscalls.json says what the kernel does with those it has. The
 * options that a call takes as an argument are read from the `match` of the kernel's source that
 * tells them apart.
 *
 * `--check` fails when the file is not what this would write.
 */
import fs from "node:fs";
import path from "node:path";

import { ELF_CALLS, ELF_IOCTLS, ELF_PRCTLS } from "../../packages/process-runtime/src/elf/host.ts";
import { FCNTL, PRCTL, SOCKET, type Options } from "./linux-options.ts";

type Entry = { readonly name: string; readonly nr: number; readonly status: string; readonly doc?: string };

const OUT = path.resolve("docs/design/riscv64-syscalls.md");
const table = JSON.parse(fs.readFileSync(path.resolve("packages/protocol/syscalls.json"), "utf8")) as {
  readonly syscalls: readonly Entry[];
};

/** Calls of riscv64 Linux that the kernel's table, taken from aarch64, does not list. */
const ONLY_HERE: readonly (readonly [number, string])[] = [
  [258, "riscv_hwprobe"],
  [259, "riscv_flush_icache"],
  [292, "io_pgetevents"],
  [451, "cachestat"],
  [452, "fchmodat2"],
  [453, "map_shadow_stack"],
  [454, "futex_wake"],
  [455, "futex_wait"],
  [456, "futex_requeue"],
  [457, "statmount"],
  [458, "listmount"],
  [459, "lsm_get_self_attr"],
  [460, "lsm_set_self_attr"],
  [461, "lsm_list_modules"]
];

/** The first number of the calls that are this kernel's own, which no Linux program makes. */
const EXTENSIONS = 0x8000;

const handled = new Set(ELF_CALLS);
const linux = table.syscalls.filter((call) => call.nr < EXTENSIONS);
const listed = new Set(linux.map((call) => call.nr));
const rows = [
  ...linux.map((call) => ({ ...call, known: true })),
  ...ONLY_HERE.filter(([nr]) => !listed.has(nr)).map(([nr, name]) => ({ nr, name, status: "enosys", known: false }))
].sort((a, b) => a.nr - b.nr);

/** What a program that makes the call gets. */
function support(row: { readonly nr: number; readonly status: string }): string {
  if (!handled.has(row.nr)) return "없음";
  return row.status === "implemented" ? "커널" : "실행기";
}

/** The source of the function that begins with `head` in a file of the kernel, without comments. */
function kernelFunction(file: string, head: string): string {
  const source = fs.readFileSync(path.resolve("crates/system-core/src", file), "utf8").replaceAll(/\/\/.*$/gmu, "");
  const start = source.indexOf(head);
  if (start < 0) throw new Error(`${file} has no \`${head}\`: tell generate-elf-status.ts where it went`);
  // rustfmt closes a function at the indentation it began with.
  const indent = /[ ]*$/u.exec(source.slice(0, start))?.[0] ?? "";
  const end = source.indexOf(`\n${indent}}\n`, start);
  return source.slice(start, end);
}

type Arm = { readonly pattern: string; readonly refusal: string | undefined };

/** The arms of every `match` in `body` that take a value whatever else holds, or do something with it. */
function arms(body: string): Arm[] {
  // An arm of many alternatives has one on each line.
  const lines = body.replaceAll(/\s*\n\s*\|\s/gu, " | ").matchAll(/^\s*(.+?)( if .+?)? =>(.*)$/gmu);
  return [...lines].flatMap(([, pattern = "", guard, result = ""]) => {
    const refusal = /^ (?:return )?Err\(Errno::(\w+)\),$/u.exec(result)?.[1];
    // What is refused under a condition has another arm for when it does not hold.
    return guard !== undefined && refusal !== undefined ? [] : [{ pattern, refusal }];
  });
}

/** The names in `text` that `pattern` captures. */
const names = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map(([, name = ""]) => name);

/** `found`, once it is certain that the code was read right: there is something, and Linux has all of it. */
function known(what: string, found: Iterable<string>, options: Options): ReadonlySet<string> {
  const set = new Set(found);
  const strange = [...set].filter((name) => !(name in options));
  if (set.size === 0 || strange.length > 0)
    throw new Error(`${what} read from the kernel's source: ${strange.join(", ") || "none"}, not in linux-options.ts`);
  return set;
}

const fcntls = known(
  "fcntl commands",
  [
    ...arms(kernelFunction("abi/types.rs", "pub fn decode(cmd: i64, arg: i64)")).map(({ pattern }) => pattern),
    // The locks, which the runner makes another call of: what is let through to the file.
    kernelFunction("syscall/fd.rs", "pub(super) fn fcntl_lock(").split("self.file(fd)")[0] ?? ""
  ].flatMap((text) => names(text, /fcntl::(F_\w+)/gu)),
  FCNTL
);

/** An option is an `i32` in the kernel's source; what an option takes, an `i64`. */
const optionNames = new Set(
  names(fs.readFileSync(path.resolve("crates/system-core/src/syscall/cred.rs"), "utf8"), /^const (PR_\w+): i32 =/gmu)
);
const prctls = known(
  "prctl options",
  [
    ...arms(kernelFunction("syscall/cred.rs", "pub(super) fn prctl("))
      .flatMap(({ pattern }) => names(pattern, /\b(PR_\w+)/gu))
      .filter((name) => optionNames.has(name)),
    ...ELF_PRCTLS
  ],
  PRCTL
);

/** The level of the arms of `sockopt.rs` by the name of its `Level`; an arm without one is of the socket itself. */
const LEVELS: Readonly<Record<string, string>> = {
  Socket: "SOL_SOCKET",
  Ip: "IPPROTO_IP",
  Tcp: "IPPROTO_TCP",
  Ipv6: "IPPROTO_IPV6"
};

/** What the functions at `heads` do with each option they know, by level and name: an errno when that is all they give. */
function socketOptions(...heads: readonly string[]): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const { pattern, refusal } of heads.flatMap((head) => arms(kernelFunction("syscall/sockopt.rs", head)))) {
    // Levels go with options in pairs, each side of which may name more than one.
    for (const part of pattern.includes("(") ? names(pattern, /\(([^()]*)\)/gu) : [pattern]) {
      const options = names(part, /so::(\w+)/gu);
      if (options.length === 0) continue;
      const levels = names(part, /Level::(\w+)/gu);
      for (const level of (levels.length === 0 ? ["Socket"] : levels).map((name) => LEVELS[name] ?? ""))
        for (const name of known(heads.join(), options, SOCKET[level] ?? {}))
          found.set(`${level} ${name}`, refusal === undefined ? "커널" : `\`${refusal}\``);
    }
  }
  return found;
}

const cell = (text: string | undefined): string => (text ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");

/** The options that `wanted` picks, each with its number, which is what `/proc/unsupported` shows. */
const list = (options: Options, wanted: (name: string) => boolean): string =>
  Object.entries(options)
    .filter(([name]) => wanted(name))
    .map(([name, number]) => `\`${name}\`(${number})`)
    .join(", ");

const [setters, getters] = [
  socketOptions("pub(super) fn setsockopt(", "fn membership("),
  socketOptions("pub(super) fn getsockopt(")
];
const hasOption = (level: string, name: string): boolean =>
  setters.has(`${level} ${name}`) || getters.has(`${level} ${name}`);
const socketRows = Object.entries(SOCKET).flatMap(([level, options]) =>
  Object.entries(options)
    .filter(([name]) => hasOption(level, name))
    .map(([name, number]) => {
      const [set, get] = [setters, getters].map((calls) => calls.get(`${level} ${name}`) ?? "없음");
      return `| \`${level}\` | ${number} | \`${name}\` | ${set} | ${get} |`;
    })
);

const counts = new Map<string, number>();
for (const row of rows) counts.set(support(row), (counts.get(support(row)) ?? 0) + 1);

const text = `<!-- 이 파일은 tooling/generators/generate-elf-status.ts가 만든다. 손으로 고치지 않는다. 출처: packages/process-runtime/src/elf/host.ts의 호출 표, packages/protocol/syscalls.json. -->

# riscv64 리눅스 시스템 콜 지원 현황

riscv64 리눅스 프로그램이 부르는 시스템 콜마다 여기서 무엇을 받는지 적은 표다. \`pnpm generate:elf-status\`가 만들고 \`pnpm check:elf-status\`가 최신인지 확인한다.

- **커널**: 실행기가 가상 커널에 넘기고 커널이 처리한다. 비고는 커널의 호출 표가 적은 제한이다.
- **실행기**: 가상 커널에 그 호출이 없고 실행기(ELF 호스트)가 처리한다. 메모리 호출(\`mmap\`, \`brk\`)과 프로세스를 만드는 호출(\`clone\`, \`execve\`)이 그렇고, 다른 호출 여럿으로 풀어 하는 것(\`sendfile\`, \`splice\`)과 아무 일도 하지 않고 성공하는 것(\`readahead\`)도 여기에 든다.
- **없음**: \`ENOSYS\`다.

| 받는 것 | 호출 수 |
|---|---|
${["커널", "실행기", "없음"].map((kind) => `| ${kind} | ${counts.get(kind) ?? 0} |`).join("\n")}

## 시스템 콜

| 번호 | 이름 | 받는 것 | 비고 |
|---|---|---|---|
${rows.map((row) => `| ${row.nr} | \`${row.name}\` | ${support(row)} | ${cell("doc" in row ? row.doc : undefined)} |`).join("\n")}

## ioctl 요청

실행기가 넘기는 요청이다. 그 밖의 요청은 \`ENOTTY\`다.

${ELF_IOCTLS.map((name) => `\`${name}\``).join(", ")}

## fcntl 명령

커널이 아는 명령이다. 레코드 잠금(\`F_GETLK\`와 \`F_OFD_GETLK\` 따위)은 실행기가 \`nuriteo_fcntl_lock\`으로 넘긴다.

${list(FCNTL, (name) => fcntls.has(name))}

없는 명령이다. \`EINVAL\`이다.

${list(FCNTL, (name) => !fcntls.has(name))}

## prctl 옵션

지원하는 옵션이다. ${ELF_PRCTLS.map((name) => `\`${name}\``).join(", ")}은 실행기가 커널의 다른 호출로 하고, 나머지는 커널의 \`prctl\`이 한다.

${list(PRCTL, (name) => prctls.has(name))}

없는 옵션이다. \`EINVAL\`이다. 다른 아키텍처에만 있는 옵션은 적지 않았다.

${list(PRCTL, (name) => !prctls.has(name))}

## 소켓 옵션

커널이 아는 옵션이다. 에러 이름이 적힌 칸은 언제나 그 에러를 받고, **없음**은 \`ENOPROTOOPT\`다.

| 수준 | 번호 | 이름 | \`setsockopt\` | \`getsockopt\` |
|---|---|---|---|---|
${socketRows.join("\n")}

없는 옵션이다. 여기에 없는 수준(\`IPPROTO_UDP\` 따위)의 옵션도 모두 없다.

${Object.entries(SOCKET)
  .map(([level, options]) => `- \`${level}\`: ${list(options, (name) => !hasOption(level, name))}`)
  .join("\n")}
`;

if (process.argv.includes("--check")) {
  const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : "";
  if (current !== text) {
    console.error(`${path.relative(process.cwd(), OUT)} is out of date: run pnpm generate:elf-status`);
    process.exit(1);
  }
  console.log("riscv64 syscall table is up to date");
} else {
  fs.writeFileSync(OUT, text);
  console.log("riscv64 syscall table generated");
}
