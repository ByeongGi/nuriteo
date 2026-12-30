/**
 * The Rust toolchain of Debian 13 for riscv64, as Debian built it, at `/`: rustc compiles a
 * program with the LLVM it loads and has gcc link it, cargo builds a package that depends on
 * another and runs its tests, and what they make runs. gcc compiles a C program against glibc.
 *
 * Needs `pnpm build:elf-fixtures`, and the `xz` program to unpack the packages.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { debianRustRoot } from "../../../tooling/elf/debian.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();

/**
 * Debian names the linker `cc` when the package is configured, which nothing here does: rustc
 * and cargo are told to use gcc. cargo has no registry to reach.
 */
const ENV = [
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "HOME=/home/user",
  "TMPDIR=/tmp",
  "LANG=C.UTF-8",
  "NURITEO_ADDRESS_SPACE=3840",
  "CARGO_HOME=/tmp/cargo",
  "CARGO_NET_OFFLINE=true",
  "CARGO_TARGET_RISCV64GC_UNKNOWN_LINUX_GNU_LINKER=gcc"
];

/** Manual pages and the like, which no program here reads. */
const LEFT_OUT = /^usr\/share\/(man|doc|info|lintian|common-licenses|locale)(\/|$)/u;

const FILES: readonly (readonly [string, string])[] = [
  [
    "threads.c",
    `#include <pthread.h>
#include <stdio.h>
static void *run(void *value) { *(int *)value *= 2; return 0; }
int main(void) {
  int value = 21;
  pthread_t thread;
  pthread_create(&thread, 0, run, &value);
  pthread_join(thread, 0);
  printf("gcc against glibc: %d\\n", value);
  return 0;
}
`
  ],
  [
    "single.rs",
    `use std::collections::BTreeMap;
use std::thread;
fn main() {
    let words = "the quick brown fox jumps over the lazy dog";
    let mut counts = BTreeMap::new();
    for word in words.split(' ') { *counts.entry(word.len()).or_insert(0) += 1; }
    let handles: Vec<_> = (1..=4u64).map(|n| thread::spawn(move || (1..=n * 100000).sum::<u64>())).collect();
    let total: u64 = handles.into_iter().map(|handle| handle.join().unwrap()).sum();
    println!("rustc: {:?} {}", counts, total);
}
`
  ],
  [
    "package/Cargo.toml",
    `[package]
name = "package"
version = "0.1.0"
edition = "2021"
[dependencies]
shapes = { path = "shapes" }
`
  ],
  [
    "package/shapes/Cargo.toml",
    `[package]
name = "shapes"
version = "0.1.0"
edition = "2021"
`
  ],
  [
    "package/shapes/src/lib.rs",
    `pub trait Shape { fn area(&self) -> f64; }
pub struct Square(pub f64);
pub struct Circle(pub f64);
impl Shape for Square { fn area(&self) -> f64 { self.0 * self.0 } }
impl Shape for Circle { fn area(&self) -> f64 { std::f64::consts::PI * self.0 * self.0 } }
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_square() { assert_eq!(Square(3.0).area(), 9.0); }
    #[test]
    fn a_circle() { assert!((Circle(1.0).area() - 3.14159).abs() < 1e-4); }
}
`
  ],
  [
    "package/src/main.rs",
    `use shapes::{Circle, Shape, Square};
fn main() {
    let all: Vec<Box<dyn Shape>> = vec![Box::new(Square(2.0)), Box::new(Circle(1.0))];
    let total: f64 = all.iter().map(|shape| shape.area()).sum();
    let text = std::fs::read_to_string("Cargo.toml").unwrap();
    println!("cargo: areas {:.3}, the manifest has {} lines", total, text.lines().count());
    std::panic::set_hook(Box::new(|_| {}));
    let caught = std::panic::catch_unwind(|| { let empty: Vec<u8> = Vec::new(); empty[3] });
    println!("a panic unwound and was caught: {}", caught.is_err());
}
`
  ]
];

const SCRIPT = `set -e
gcc -O1 threads.c -o threads && ./threads
rustc --version | cut -d' ' -f1,2
rustc -C linker=gcc -C opt-level=1 single.rs -o single && ./single
cd package
cargo build --quiet
./target/debug/package
cargo test --quiet -p shapes 2>&1 | grep 'test result' | sed 's/; finished.*//'
cargo build --quiet --release
./target/release/package | head -1
`;

const OUTPUT = `gcc against glibc: 42
rustc 1.85.1
rustc: {3: 4, 4: 2, 5: 3} 150000500000
cargo: areas 7.142, the manifest has 6 lines
a panic unwound and was caught: true
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
cargo: areas 7.142, the manifest has 6 lines
`;

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs `argv` and returns what it printed; it must exit 0. */
async function run(as: Machine, argv: readonly string[], path: string): Promise<string> {
  const child = await spawn(as, argv, { path, env: ENV });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, `${argv.join(" ")}\n${output}`);
  return output;
}

try {
  const root = await asRoot(machine);
  const entries = debianRustRoot().filter((entry) => !LEFT_OUT.test(entry.path));
  let started = performance.now();
  await installRoot(root.shell, entries);
  const size = entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.bytes.byteLength : 0), 0);
  console.log(
    `  ok root unpacked ${entries.length} entries of Debian packages at / (${Math.round(size / 1e6)} MB, ${Math.round(performance.now() - started)} ms)`
  );
  const { shell } = machine;
  await shell.chdir("/workspace");
  for (const directory of ["package", "package/src", "package/shapes", "package/shapes/src"]) {
    await shell.mkdirat(AT.AT_FDCWD, directory, 0o755);
  }
  for (const [name, content] of FILES) {
    const fd = await shell.openat(AT.AT_FDCWD, name, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
    await shell.write(fd, encoder.encode(content));
    await shell.close(fd);
  }

  started = performance.now();
  assert.equal(await run(machine, ["bash", "-c", SCRIPT], "/usr/bin/bash"), OUTPUT);
  console.log(
    `  ok Rust: rustc compiles and gcc links a program, cargo builds a package with a dependency and runs its tests (${Math.round(performance.now() - started)} ms)`
  );
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("the Rust toolchain of Debian as packaged: gcc, rustc, cargo build, cargo test");
