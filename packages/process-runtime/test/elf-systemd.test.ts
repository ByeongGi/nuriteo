/**
 * systemd of Debian 13 for riscv64, as Debian built it, as pid 1 of a container: namespaces of
 * its own and the control groups of the machine, as `podman run --systemd=always` gives them.
 * It boots to `multi-user.target` with the journal, the message bus and the login manager, and
 * its tools start, stop and restart a unit and read what it wrote.
 *
 * Takes about a minute, so it is run by hand. Needs `pnpm build:elf-fixtures`, and the `xz`
 * program to unpack the packages.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { debianSystemdRoot } from "../../../tooling/elf/debian.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait } from "./harness.ts";

/** Manual pages and the like, and what no program here reads. */
const LEFT_OUT =
  /^usr\/share\/(man|doc|info|lintian|common-licenses|locale|perl|zoneinfo)(\/|$)|python3|\/gconv\/|hwdb/u;

const ENV = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root", "LANG=C.UTF-8"];

/**
 * A container has no devices to follow, so udev is masked as container images mask it, and no
 * terminal to ask for a name on, so the machine has its id before the first boot.
 */
const PREPARE = `set -e
systemd-machine-id-setup > /dev/null 2>&1
ln -sf /dev/null /etc/systemd/system/systemd-udevd.service
ln -sf /usr/lib/systemd/system/multi-user.target /etc/systemd/system/default.target
mkdir -p /run /var/log/journal /etc/systemd/system/multi-user.target.wants
cat > /etc/systemd/system/hello.service <<'X'
[Unit]
Description=says hello
[Service]
ExecStart=/bin/sh -c 'echo hello from a unit; exec sleep 1000'
DynamicUser=yes
MemoryMax=64M
[Install]
WantedBy=multi-user.target
X
ln -sf ../hello.service /etc/systemd/system/multi-user.target.wants/hello.service
cat > /etc/systemd/system/bell.timer <<'X'
[Timer]
OnActiveSec=1
AccuracySec=100ms
X
cat > /etc/systemd/system/bell.service <<'X'
[Service]
Type=oneshot
ExecStart=/bin/echo the bell rang
X
cat > /etc/systemd/system/asked.socket <<'X'
[Socket]
ListenStream=/run/asked
Accept=yes
X
cat > /etc/systemd/system/asked@.service <<'X'
[Service]
ExecStart=/bin/cat /etc/hostname
StandardOutput=socket
X
echo box > /etc/hostname
`;

const BOOT = `unshare -p -f -m -u -i -C --mount-proc env -i container=podman PATH=$PATH /usr/lib/systemd/systemd --system > /tmp/console 2>&1 &
until P=$(pgrep -o -x systemd); do sleep 0.2; done
inside() { nsenter -t $P -p -m -u -i -C "$@"; }
until inside test -S /run/systemd/private; do sleep 0.5; done
echo "the system is $(inside systemctl is-system-running --wait)"
inside systemctl list-units --failed --no-legend --plain
for unit in multi-user.target dbus.service systemd-journald.service systemd-logind.service hello.service; do
  echo "$unit: $(inside systemctl is-active $unit)"
done
echo "--- a unit"
inside systemctl status hello.service --no-pager -n 0 | sed -n 's/^ *\\(Loaded\\|Active\\|CGroup\\): \\([a-z/.]*\\).*/\\1 \\2/p'
inside systemctl show -p MemoryMax hello.service
inside sh -c 'test $(stat -c %u /proc/$(systemctl show -p MainPID --value hello.service)) -ge 61184' && echo a user of its own
inside systemctl stop hello.service; inside systemctl is-active hello.service
inside systemctl start hello.service; inside systemctl is-active hello.service
echo "--- a timer and a socket"
inside systemctl start bell.timer asked.socket
inside perl -MIO::Socket::UNIX -e 'print IO::Socket::UNIX->new("/run/asked")->getline'
until inside journalctl -u bell.service -o cat --no-pager | grep "the bell rang"; do sleep 0.5; done
echo "--- what both wrote"
inside journalctl _TRANSPORT=stdout -u hello.service -o cat --no-pager
echo "--- what runs for a moment"
inside systemd-run --quiet --wait --pipe /bin/echo from systemd-run
inside busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.DBus.Peer Ping && echo the bus answers
inside journalctl --verify 2>&1 | grep -c PASS
echo "--- the end"
inside systemctl poweroff
wait; echo "systemd ended"
pgrep -x "systemd|systemd-journal|dbus-daemon" || echo with all it started
`;

const OUTPUT = `the system is running
multi-user.target: active
dbus.service: active
systemd-journald.service: active
systemd-logind.service: active
hello.service: active
--- a unit
Loaded loaded
Active active
CGroup /system.slice/hello.service
MemoryMax=67108864
a user of its own
inactive
active
--- a timer and a socket
box
the bell rang
--- what both wrote
hello from a unit
hello from a unit
--- what runs for a moment
from systemd-run
the bus answers
1
--- the end
systemd ended
with all it started
`;

const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator));
const machine = await bootMachine(undefined, [], { rv64 });
try {
  const root = await asRoot(machine);
  await installRoot(
    root.shell,
    debianSystemdRoot().filter((entry) => !LEFT_OUT.test(entry.path))
  );
  const run = async (script: string): Promise<string> => {
    const child = await spawn(root, ["sh", "-c", script], { path: "/bin/sh", env: ENV });
    const output = await drain(root, child.stdoutFd);
    assert.deepEqual(await wait(root, child.pid), { kind: "exited", code: 0 }, output);
    return output;
  };
  assert.equal(await run(PREPARE), "");
  const started = performance.now();
  assert.equal(await run(BOOT), OUTPUT);
  console.log(
    `  ok systemd boots to multi-user.target, runs units and ends (${Math.round(performance.now() - started)} ms)`
  );
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("systemd of Debian as packaged, as pid 1 of a container");
