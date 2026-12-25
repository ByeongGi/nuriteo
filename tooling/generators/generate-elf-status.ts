/**
 * Writes docs/design/riscv64-syscalls.md: every system call of riscv64 Linux with whether a
 * riscv64 program can make it here. The ELF host's table of calls says which it passes on or
 * does itself; packages/protocol/syscalls.json says what the kernel does with those it has.
 *
 * `--check` fails when the file is not what this would write.
 */
import fs from "node:fs";
import path from "node:path";

import { ELF_CALLS, ELF_IOCTLS } from "../../packages/process-runtime/src/elf/host.ts";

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

const cell = (text: string | undefined): string => (text ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
const counts = new Map<string, number>();
for (const row of rows) counts.set(support(row), (counts.get(support(row)) ?? 0) + 1);

const text = `<!-- 이 파일은 tooling/generators/generate-elf-status.ts가 만든다. 손으로 고치지 않는다. 출처: packages/process-runtime/src/elf/host.ts의 호출 표, packages/protocol/syscalls.json. -->

# riscv64 리눅스 시스템 콜 지원 현황

riscv64 리눅스 프로그램이 부르는 시스템 콜마다 여기서 무엇을 받는지 적은 표다. \`pnpm generate:elf-status\`가 만들고 \`pnpm check:elf-status\`가 최신인지 확인한다.

- **커널**: 실행기가 가상 커널에 넘기고 커널이 처리한다. 비고는 커널의 호출 표가 적은 제한이다.
- **실행기**: 가상 커널에 그 호출이 없고 실행기(ELF 호스트)가 처리한다. 메모리 호출(\`mmap\`, \`brk\`)과 프로세스를 만드는 호출(\`clone\`, \`execve\`)이 그렇고, 다른 호출 여럿으로 풀어 하는 것(\`sendfile\`, \`splice\`)과 아무 일도 하지 않고 성공하는 것(\`mlock\`, \`readahead\`)도 여기에 든다.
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

\`fcntl\` 명령, \`prctl\` 옵션, 소켓 옵션처럼 인자로 갈리는 나머지는 이 표에 없다. 커널의 호출 표(\`packages/protocol/syscall-status.md\`)와 설계 문서(\`docs/design/virtual-kernel.md\`)가 적는다.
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
