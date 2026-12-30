/**
 * The Go toolchain of Alpine Linux for riscv64, as Alpine built it, at `/`: `go build` compiles
 * the runtime and a program from source, and the program it makes runs. Both are Go programs,
 * which make their system calls themselves, start threads with `clone`, and reserve more
 * address space than they use.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, GO_ROOT } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();

/**
 * Go's runtime reserves over 1 GiB of addresses for the tables of its heap before it uses any,
 * which is more than a program has unless it asks.
 */
const ENV = [
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "HOME=/home/user",
  "TMPDIR=/tmp",
  "NURITEO_ADDRESS_SPACE=3840",
  "GOCACHE=/tmp/go-cache",
  "GOPATH=/tmp/go-path",
  "GOPROXY=off",
  "GOTOOLCHAIN=local",
  "GOFLAGS=-buildvcs=false",
  "CGO_ENABLED=0"
];

/** Manual pages and the like, and Go's own tests, which no program here reads. */
const LEFT_OUT = /^usr\/share\/(man|doc|info|licenses)(\/|$)|^usr\/lib\/go\/(test|api|doc|misc)(\/|$)|\/testdata\//u;

/**
 * What the runtime does without a package beyond `sync`, since each package is compiled here:
 * goroutines on several threads, a mutex, channels and `select`, maps, the collector, a panic.
 */
const PROGRAM = `package main

import (
	"sync"
	"sync/atomic"
)

type shape interface{ area() int }
type square struct{ side int }
type rectangle struct{ wide, high int }

func (s square) area() int    { return s.side * s.side }
func (r rectangle) area() int { return r.wide * r.high }

func recovered() (text string) {
	defer func() { text = recover().(error).Error() }()
	var shapes []shape
	_ = shapes[3]
	return "nothing"
}

// The runtime turns the fault of a nil pointer into a panic, in its handler for SIGSEGV.
func dereferenced() (text string) {
	defer func() { text = recover().(error).Error() }()
	var nothing *square
	return string(rune(nothing.side))
}

func main() {
	var mutex sync.Mutex
	var group sync.WaitGroup
	var atomically atomic.Int64
	total := 0
	for worker := 1; worker <= 8; worker++ {
		group.Add(1)
		go func(n int) {
			defer group.Done()
			for i := 0; i < 1000; i++ {
				mutex.Lock()
				total += n
				mutex.Unlock()
				atomically.Add(int64(n))
			}
		}(worker)
	}
	group.Wait()
	println("eight goroutines added", total, atomically.Load())

	numbers, squares, done := make(chan int), make(chan int, 4), make(chan struct{})
	go func() {
		for n := range numbers {
			squares <- n * n
		}
		close(done)
	}()
	sum, sent := 0, 0
	for sent < 10 || len(squares) > 0 {
		select {
		case numbers <- sent + 1:
			sent++
			if sent == 10 {
				close(numbers)
				numbers = nil
				<-done
			}
		case square := <-squares:
			sum += square
		}
	}
	println("squares through channels", sum)

	words := map[string]int{}
	for _, word := range []string{"the", "quick", "brown", "the", "lazy", "the"} {
		words[word]++
	}
	println("a map counted", words["the"], len(words))

	areas := 0
	for _, each := range []shape{square{3}, rectangle{2, 5}} {
		areas += each.area()
	}
	println("methods through an interface", areas)

	var kept []byte
	for i := 0; i < 300; i++ {
		kept = make([]byte, 1<<20)
		kept[i] = byte(i)
	}
	println("allocated 300 MiB a megabyte at a time, kept", len(kept)>>20)

	text := recovered()
	println("recovered from a panic:", text[:len("runtime error: index out of range")])
	println("and from a nil pointer:", dereferenced())
}
`;

const SCRIPT = `set -e
go version
go build -o program .
./program
printf 'package main\\nfunc main(){println( "formatted" )}\\n' > /tmp/unformatted.go
gofmt /tmp/unformatted.go
echo 'package main; func main() { println("built again from the cache") }' > main.go
go build -o program . && ./program
`;

const OUTPUT = `go version go1.22.10 linux/riscv64
eight goroutines added 36000 36000
squares through channels 385
a map counted 3 4
methods through an interface 19
allocated 300 MiB a megabyte at a time, kept 1
recovered from a panic: runtime error: index out of range
and from a nil pointer: runtime error: invalid memory address or nil pointer dereference
package main

func main() { println("formatted") }
built again from the cache
`;

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs `argv` with the root's PATH and returns what it printed; it must exit 0. */
async function run(as: Machine, argv: readonly string[], path: string): Promise<string> {
  const child = await spawn(as, argv, { path, env: ENV });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, `${argv.join(" ")}\n${output}`);
  return output;
}

try {
  const root = await asRoot(machine);
  const entries = alpineRoot(GO_ROOT).filter((entry) => !LEFT_OUT.test(entry.path));
  let started = performance.now();
  await installRoot(root.shell, entries);
  const size = entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.bytes.byteLength : 0), 0);
  console.log(
    `  ok root unpacked ${entries.length} entries of ${GO_ROOT.length} Alpine packages at / (${Math.round(size / 1e6)} MB, ${Math.round(performance.now() - started)} ms)`
  );
  await run(root, ["/bin/busybox", "--install", "-s"], "/bin/busybox");
  const { shell } = machine;
  await shell.chdir("/workspace");
  for (const [name, content] of [
    ["go.mod", "module program\n\ngo 1.22\n"],
    ["main.go", PROGRAM]
  ] as const) {
    const fd = await shell.openat(AT.AT_FDCWD, name, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
    await shell.write(fd, encoder.encode(content));
    await shell.close(fd);
  }

  started = performance.now();
  assert.equal(await run(machine, ["sh", "-c", SCRIPT], "/bin/sh"), OUTPUT);
  console.log(
    `  ok Go: the toolchain compiles the runtime and a program, the program runs its goroutines, and gofmt formats (${Math.round(performance.now() - started)} ms)`
  );
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("the Go toolchain of Alpine Linux as packaged: go build, the program built, gofmt");
