/**
 * Programs of Ubuntu 26.04 for riscv64, as Ubuntu built them, at `/`. They are for processors of
 * the RVA23 profile: the dynamic linker and the C library have vector instructions in the code
 * every program runs, and look for no way around them.
 *
 * Run by hand, as it fetches 43 MB: `pnpm test:elf-ubuntu`. Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { ubuntuRoot } from "../../../tooling/elf/ubuntu.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait } from "./harness.ts";

const SCRIPT = `set -e
. /etc/os-release; echo "$PRETTY_NAME, bash \${BASH_VERSION%%(*}, $(getconf GNU_LIBC_VERSION), $(uname -m)"
echo "--- coreutils"
cd /tmp; mkdir some; printf 'b 2\\na 1\\nc 3\\n' > some/list; sort some/list | head -1; wc -l < some/list; ls some
cat /usr/bin/bash | sha256sum | cut -c1-16; sha256sum /usr/bin/bash | cut -c1-16
echo "--- perl"
perl -e 'my %h = (a => 1, b => 2); print join(",", map {"$_=$h{$_}"} sort keys %h), " ", lc("ÄB") =~ /b/ ? "b" : "", "\\n"; my $text = "x" x 100000 . "needle"; print index($text, "needle"), "\\n"'
echo "--- packages"
apt --version
dpkg --version | head -1 | sed 's/ version.*//'
dpkg -s bash | grep -E '^(Package|Status|Architecture)'
dpkg -l | grep -c '^ii'
apt-cache policy bash | head -1
echo "--- python"
python3 program.py
`;

const PYTHON = `import sys, hashlib, json, re, zlib, threading, subprocess, decimal, math, struct
print(sys.version_info[:2], sys.platform)
data = bytes(range(256)) * 4096
print(hashlib.sha256(data).hexdigest()[:16], hashlib.md5(data).hexdigest()[:16], zlib.crc32(data))
text = "the quick brown fox " * 5000 + "needle"
print(text.find("needle"), text.count("fox"), len(text.split()), text.encode().rfind(b"quick"), len(re.findall(r"\\bq\\w+", text)))
print(json.loads(json.dumps({"a": [1, 2.5, None], "b": "한글"})), decimal.Decimal(1) / 7)
numbers = [math.sin(i) for i in range(20000)]
print(round(math.fsum(numbers), 9), sorted(numbers)[0] < -0.999, struct.pack("<d", sum(x * x for x in numbers)).hex()[-4:])
totals = []
threads = [threading.Thread(target=lambda n=n: totals.append(sum(range(n)))) for n in (100000, 200000)]
[thread.start() for thread in threads]; [thread.join() for thread in threads]
print(sorted(totals), subprocess.run(["sh", "-c", "echo a child"], capture_output=True, text=True).stdout.strip())
`;

const OUTPUT = `Ubuntu 26.04.1 LTS, bash 5.3.9, glibc 2.43, riscv64
--- coreutils
a 1
3
list
fccb79199ea8bad4
fccb79199ea8bad4
--- perl
a=1,b=2 b
100000
--- packages
apt 3.2.0 (riscv64)
Debian 'dpkg' package management program
Package: bash
Status: install ok installed
Architecture: riscv64
86
bash:
--- python
(3, 14) linux
fbbab289f7f94b25 c35cc7d8d91728a0 80798773
100000 5000 20001 99984 5000
{'a': [1, 2.5, None], 'b': '한글'} 0.1428571428571428571428571429
-0.120024545 True c340
[4999950000, 19999900000] a child
`;

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
for (const translate of [true, false]) {
  const machine = await bootMachine(undefined, [], { rv64: { ...rv64, translate } });
  try {
    const root = await asRoot(machine);
    const bytes = new TextEncoder().encode(PYTHON);
    await installRoot(root.shell, [...ubuntuRoot(), { kind: "file", path: "tmp/program.py", mode: 0o644, bytes }]);
    const started = performance.now();
    const child = await spawn(root, ["bash", "-c", SCRIPT], {
      path: "/usr/bin/bash",
      env: ["PATH=/usr/bin:/usr/sbin:/bin", "HOME=/root", "LANG=C.UTF-8"]
    });
    const output = await drain(root, child.stdoutFd);
    const status = await wait(root, child.pid);
    assert.equal(output, OUTPUT);
    assert.deepEqual(status, { kind: "exited", code: 0 });
    const by = translate ? "translated" : "interpreted";
    console.log(
      `  ok ${by}: bash, coreutils, perl, apt, dpkg and python3 (${Math.round(performance.now() - started)} ms)`
    );
  } catch (failure) {
    throw await explain(machine, failure);
  } finally {
    await shutdown(machine);
  }
}
console.log("Ubuntu 26.04 runs");
