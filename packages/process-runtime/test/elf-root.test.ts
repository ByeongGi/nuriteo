/**
 * A distribution's root file system at `/`: packages of Alpine Linux for riscv64, as Alpine
 * built them, unpacked by root where they belong (`/bin`, `/lib`, `/usr`), and then used by
 * a user with no path given to anything.
 *
 * - The dynamic linker is at `/lib/ld-musl-riscv64.so.1`, where every program names it.
 * - busybox makes its own links as root, and its shell runs a pipeline of its tools.
 * - gcc compiles and links a C program, finding `cc1`, `as`, `ld`, the headers, `crt1.o` and
 *   libc by itself; make runs it from a Makefile; the result runs.
 * - strace shows the calls of a pipeline and of a process it attaches to.
 * - gdb stops a program at a breakpoint, looks at it, changes a variable, steps, watches a
 *   variable another thread changes, attaches to a program that runs, and reads a core dump.
 * - perf counts what a program runs and samples where it is.
 * - bpftool loads a program clang made, which says where a control group may connect to.
 * - unshare, nsenter, ip and bubblewrap make containers: a user's own, and root's with a network.
 * - crun runs an OCI bundle, for root and for a user, and sees to one that goes on by itself.
 * - keyctl asks for keys, and the kernel has request-key make them.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { Winsize } from "../../protocol/src/sys/index.ts";
import {
  alpineRoot,
  CONTAINER_PACKAGES,
  DEBUG_PACKAGES,
  E2FS_PACKAGES,
  FIO_PACKAGES,
  GCC_ROOT,
  GIT_PACKAGES,
  GNU_PACKAGES,
  KEY_PACKAGES,
  LINK_PACKAGES,
  NAMESPACE_PACKAGES,
  OPENRC_PACKAGES,
  PERF_PACKAGES,
  SQUASHFS_PACKAGES,
  TRACE_PACKAGES,
  TUNNEL_PACKAGES,
  URING_PACKAGES,
  SCREEN_PACKAGES,
  VIM_PACKAGES,
  WATCH_PACKAGES
} from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import {
  asRoot,
  bootMachine,
  drain,
  explain,
  hostProcess,
  installRoot,
  Lines,
  shutdown,
  spawn,
  wait,
  type Machine
} from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/user", "TMPDIR=/tmp"];

/** What gcc does not need to compile C: the link-time optimizer, plugin headers, and manual pages. */
const LEFT_OUT = /(^|\/)(lto1|lto-dump)$|\/plugin\/|^usr\/share\/(?!(git-core|vim|terminfo|gdb)(\/|$))/u;

/** Says who runs it and whether its C library trusts the environment. */
const WHO = `#include <stdio.h>
#include <stdlib.h>
#include <sys/auxv.h>
#include <unistd.h>

int main(void) {
  const char *kept = secure_getenv("KEPT");
  printf("user %d as %d, secure %lu, the variable is %s\\n", (int)getuid(), (int)geteuid(),
         getauxval(AT_SECURE), kept ? kept : "not trusted");
  FILE *made = fopen("/etc/made-by-who", "w");
  printf("writes where root does: %s\\n", made ? "yes" : "no");
  return 0;
}
`;

/** Builds it at a path of the root file system and, with the same bits, on /tmp, which is \`nosuid\`. */
const MARKED = `set -e
mkdir -p /usr/local/bin
gcc -D_GNU_SOURCE -o /usr/local/bin/who /tmp/who.c
chmod 4755 /usr/local/bin/who
cp /usr/local/bin/who /tmp/who
chmod 4755 /tmp/who
`;

/**
 * The programs of `NAMESPACE_PACKAGES` that are used, in a directory of their own: busybox has an
 * `unshare`, an `nsenter` and an `ip` too, and the other steps are of its programs.
 */
const NAMESPACE_BIN = "opt/namespaces";
/** Where GNU's coreutils and tar are, beside those of busybox that the other steps use. */
const GNU_BIN = "opt/gnu";
const NAMESPACE_PROGRAM = /^(usr\/bin\/(unshare|nsenter|bwrap)|bin\/(mount|umount|findmnt)|sbin\/ip)$/u;

/** Runs a program on a terminal of its own and prints what comes from there. */
const ON_A_TERMINAL = `#include <pty.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
  int fd, status;
  pid_t pid = forkpty(&fd, NULL, NULL, NULL);
  if (pid == 0) {
    execvp(argv[1], argv + 1);
    _exit(127);
  }
  char buf[512];
  for (ssize_t n; (n = read(fd, buf, sizeof buf)) > 0;) fwrite(buf, 1, n, stdout);
  waitpid(pid, &status, 0);
  return WEXITSTATUS(status);
}
`;

/** An OCI bundle of busybox, with what `crun spec` says of a container but for the command. */
const BUNDLE = `exec 2>&1; C="crun --root $B-run"
mkdir -p $B/rootfs/bin $B/rootfs/lib $B/rootfs/proc $B/rootfs/sys $B/rootfs/dev; cd $B
cp /bin/busybox rootfs/bin; cp /lib/ld-musl-riscv64.so.1 rootfs/lib
for p in sh id cat mknod head wc hostname touch tty echo sleep; do ln -s busybox rootfs/bin/$p; done
ln -s ld-musl-riscv64.so.1 rootfs/lib/libc.musl-riscv64.so.1
crun spec $SPEC; mv config.json spec.json
entry() { sed "s/\\"terminal\\": true/\\"terminal\\": $2/; s#\\"sh\\"#\\"sh\\", \\"-c\\", \\"$1\\"#" spec.json > config.json; }
entry 'id -u; hostname; echo pid $$ of /proc/[0-9]*; cat /proc/self/cgroup; mknod /dev/disk b 259 0; head -c3 /dev/zero | wc -c; touch /new; exit 3' false
$C run one; echo "ended: $?"
entry 'tty; cat /etc/passwd || echo none' true
/tmp/on-a-terminal $C run two | tr -d '\\r' | sed 's#pts/[0-9]*#pts/N#'
`;
const BUNDLE_OUTPUT = `0
crun
pid 1 of /proc/1
0::/
mknod: /dev/disk: Operation not permitted
3
touch: /new: Read-only file system
ended: 3
/dev/pts/N
cat: can't open '/etc/passwd': No such file or directory
none
`;

/** What root does with a container that goes on by itself, and with the control group it is in. */
const MANAGED = `entry 'while :; do echo >> /dev/shm/n; sleep 0.05; done' false
status() { $C state two | grep -o '"status": "[a-z]*"'; }
count() { wc -l < /proc/$P/root/dev/shm/n; }
passes() { for t in $(seq 100); do N=$(count 2> /dev/null); test "\${N:-0}" -gt "$1" && return; sleep 0.05; done; echo "stays at $1"; }
$C create two; status; P=$(cat /sys/fs/cgroup/two/cgroup.procs); $C start two; passes 2; status
$C exec two sh -c 'echo "in $(hostname), with 1 $(cat /proc/1/comm)"'
$C pause two; status; grep frozen /sys/fs/cgroup/two/cgroup.events; a=$(count); sleep 0.4; test "$(count)" = "$a" && echo held
$C resume two; passes $a; status; $C update --pids-limit 10 two; cat /sys/fs/cgroup/two/pids.max
$C kill two KILL; while test -d /proc/$P/root/dev; do sleep 0.05; done; status; $C delete two; $C list | wc -l
ls -d /sys/fs/cgroup/two; true
`;
const MANAGED_OUTPUT = `"status": "created"
"status": "running"
in crun, with 1 sh
"status": "paused"
frozen 1
held
"status": "running"
10
"status": "stopped"
1
ls: /sys/fs/cgroup/two: No such file or directory
`;

/** Hands a part of the control groups to the user whose shell is in /tmp/shell, as an administrator does. */
const DELEGATED = `G=/sys/fs/cgroup; echo "+cpu +memory +pids" > $G/cgroup.subtree_control
while ! test -s /tmp/shell; do sleep 0.05; done; read P OWNER < /tmp/shell
mkdir $G/user $G/user/shell; chown $OWNER $G/user $G/user/cgroup.procs $G/user/cgroup.subtree_control $G/user/shell $G/user/shell/cgroup.procs
echo $P > $G/user/shell/cgroup.procs
`;

/** What the user does with a container there: its limits, and holding it. */
const ROOTLESS_MANAGED = `G=/sys/fs/cgroup/user; echo $$ $(id -u) > /tmp/shell
while test "$(cat /proc/self/cgroup)" = 0::/; do sleep 0.05; done; cat /proc/self/cgroup
echo "+cpu +memory +pids" > $G/cgroup.subtree_control; echo 1 > $G/pids.max
# It counts until it is told to stay: a shell that cannot fork ends, and pid 1 may not be the one
# that meets the limit.
entry 'while ! test -e /dev/shm/stay; do echo >> /dev/shm/n; sleep 0.05; done; exec sleep 1000' false
LIMITS='"cgroupsPath": "/user/box", "resources": { "pids": { "limit": 5 }, "memory": { "limit": 33554432 }, "cpu": { "quota": 50000, "period": 100000 } }'
sed -i "s#\\"linux\\": {#\\"linux\\": { $LIMITS,#" config.json
status() { $C state two | grep -o '"status": "[a-z]*"'; }
count() { wc -l < /proc/$P/root/dev/shm/n; }
passes() { for t in $(seq 100); do N=$(count 2> /dev/null); test "\${N:-0}" -gt "$1" && return; sleep 0.05; done; echo "stays at $1"; }
$C create two; P=$(cat $G/box/cgroup.procs); $C start two; passes 2; status
(cd $G/box; grep . pids.max memory.max cpu.max)
$C pause two; status; a=$(count); sleep 0.4; test "$(count)" = "$a" && echo held
$C resume two; passes $a; status
touch /proc/$P/root/dev/shm/stay; while test "$(cat /proc/$P/comm)" != sleep; do sleep 0.05; done
$C exec two sh -c 'for i in 1 2 3 4 5 6; do sleep 1 & done; wait'; cat $G/box/pids.events; grep '^oom_kill ' $G/box/memory.events
$C kill two KILL; while test -d /proc/$P/root/dev; do sleep 0.05; done; status; $C delete two
ls $G | grep -c box; true
`;
const ROOTLESS_MANAGED_OUTPUT = `0::/user/shell
sh: can't create /sys/fs/cgroup/user/pids.max: Permission denied
"status": "running"
pids.max:5
memory.max:33554432
cpu.max:50000 100000
"status": "paused"
held
"status": "running"
sh: can't fork: Resource temporarily unavailable
max 1
oom_kill 0
"status": "stopped"
0
`;

/** Limits that hold a program back: memory it may not use, and time it does not get. */
const HELD_BACK = `cd /sys/fs/cgroup; echo "+cpu +memory +pids" > cgroup.subtree_control; mkdir mem cpu; echo 24M > mem/memory.max
within() { sh -c 'echo $$ > '$1'/cgroup.procs; exec awk "$1"' x "$2"; echo "ends with $?"; }
within mem 'BEGIN { print length(sprintf("%1000000s", "x")) }'
within mem 'BEGIN { s = "x"; while (length(s) < 200000000) s = s s; print length(s) }'
grep oom mem/memory.events; echo "10000 100000" > cpu/cpu.max
within cpu 'BEGIN { for (i = 0; i < 300000; i++) n += i; print n }'
awk '/^nr_throttled/ { print "throttled", ($2 > 0) } /^usage/ { used = $2 } /^nr_periods/ { print "a tenth", (used < ($2 + 2) * 20000) }' cpu/cpu.stat
rmdir mem cpu
`;
const HELD_BACK_OUTPUT = `1000000
ends with 0
Killed
ends with 137
oom 1
oom_kill 1
oom_group_kill 0
44999850000
ends with 0
a tenth 1
throttled 1
`;

/** A user without any rights: root in a user namespace, and there over what is made in it. */
const ROOTLESS = `exec 2>&1
PATH=/${NAMESPACE_BIN}:$PATH
unshare -U id -u
unshare -Ur sh -c 'id -u; id -g; cat /proc/self/uid_map | xargs; cat /proc/self/setgroups
  touch /tmp/mine; stat -c "%u %u %n" /tmp/mine /etc/passwd; chown 5 /tmp/mine; hostname other'
stat -c "%u %n" /tmp/mine
echo "-- mounts"
unshare -Urm sh -c 'mount -t tmpfs none /home && echo kept > /home/file && cat /home/file'
ls /home/file
echo "-- a pid namespace"
unshare -Urmpf --mount-proc sh -c 'echo "pid $$"; echo /proc/[0-9]*; umount /proc; umount /proc 2> /dev/null || echo locked'
echo "-- uts, time and cgroup"
unshare -Uru sh -c 'hostname inside; hostname'
test "$(hostname)" != inside && echo "not outside"
test "$(unshare -UrT --boottime 1000000 cut -d. -f1 /proc/uptime)" -ge 1000000 && echo "booted long ago"
unshare -UrC cat /proc/self/cgroup
echo "-- bubblewrap"
bwrap --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp --unshare-all --uid 0 --gid 0 sh -c '
  id -u; ls /tmp | wc -l; ls /dev | xargs; touch /etc/new 2> /dev/null || echo "read-only"
  echo /proc/[0-9]*'
`;
const ROOTLESS_OUTPUT = `65534
0
0
0 1000 1
deny
0 0 /tmp/mine
65534 65534 /etc/passwd
chown: /tmp/mine: Invalid argument
hostname: sethostname: Operation not permitted
1000 /tmp/mine
-- mounts
kept
ls: /home/file: No such file or directory
-- a pid namespace
pid 1
/proc/1
locked
-- uts, time and cgroup
inside
not outside
booted long ago
0::/
-- bubblewrap
0
0
core fd full null ptmx pts random shm stderr stdin stdout tty urandom zero
read-only
/proc/1 /proc/2
`;

/**
 * Connects with nc as soon as the other side, which was just started, listens. A busy machine
 * takes longer than any fixed sleep, and a server nobody came to would wait for ever. `inside`
 * is the command that enters the namespace to connect from.
 */
const connect = (to: string, inside = ""): string => soon(`${inside} nc ${to} < /dev/null 2> /dev/null`);
/** Waits until a command succeeds, but not for ever: what follows says what is missing. */
const soon = (command: string): string =>
  `n=0; until ${command}; do n=$((n + 1)); [ $n -lt 200 ] || break; sleep 0.1; done`;
/** Until a server listens on a port, without going to it. */
const listening = (port: number): string =>
  soon(`grep -q ":${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A" /proc/net/tcp`);
/**
 * Answers the first who comes. When nobody does the test fails for that, and does not hang.
 * `inside` enters the namespace to listen in, and not before `timeout`: busybox's leaves a process
 * that watches the time for a second after, which would keep the namespace.
 */
const serve = (at: string, inside = ""): string => `timeout 60 ${inside} nc -l -p ${at}`;

/** A network namespace: its loopback is down at first, and its servers are its own. */
const OWN_NETWORK = `exec 2>&1
PATH=/${NAMESPACE_BIN}:$PATH
unshare -Urn sh -c '
  ls /sys/class/net
  nc -w 1 127.0.0.1 7000 < /dev/null 2> /dev/null || echo "loopback is down"
  ip link set lo up; ip -o -4 addr | tr -s " " | cut -d " " -f 2-4
  (echo from inside | ${serve("7000 -s 127.0.0.1")}) &
  ${listening(7000)}; touch /tmp/listening
  ${soon("[ -e /tmp/asked ]")}
  ${connect("127.0.0.1 7000")}; wait' &
${soon("[ -e /tmp/listening ]")}
nc -w 1 127.0.0.1 7000 < /dev/null 2> /dev/null || echo "not reached from outside"
touch /tmp/asked; wait; rm /tmp/listening /tmp/asked
`;
const OWN_NETWORK_OUTPUT = `lo
loopback is down
lo inet 127.0.0.1/8
not reached from outside
from inside
`;

/** What a runtime does as root: a network namespace at the other end of a `veth` pair. */
const VETH = `exec 2>&1
PATH=/${NAMESPACE_BIN}:$PATH
unshare -n sleep 60 & there=$!
${soon('[ "$(readlink /proc/$there/ns/net)" != "$(readlink /proc/$$/ns/net)" ]')}
ip link add outer type veth peer name inner
ip link set inner netns $there
ip addr add 10.9.0.1/24 dev outer; ip link set outer up
nsenter -t $there -n sh -c 'ip addr add 10.9.0.2/24 dev inner; ip link set inner up; ls /sys/class/net | xargs'
(echo over the pair | ${serve("80", "nsenter -t $there -n")}) &
${connect("10.9.0.2 80")}
kill $there; wait
ls /sys/class/net | xargs
`;

/**
 * Two namespaces at a bridge, a third behind a veth pair of its own, and the rules of a firewall
 * between them, by iproute2, iputils and nft. Linux prints the same.
 */
const NETWORKS = `exec 2>&1; export PATH=/${NAMESPACE_BIN}:$PATH:/usr/sbin:/sbin
mkdir -p /var/run; N="ip netns exec"
ip netns add left; ip netns add right; ip netns list | cut -d ' ' -f 1 | sort | xargs
ip link add br0 type bridge; ip addr add 10.5.0.1/24 dev br0; ip addr add fd05::1/64 dev br0 nodad; ip link set br0 up
for at in 2:left 3:right; do n=\${at%:*}; ns=\${at#*:}
  ip link add port$n type veth peer name eth0 netns $ns; ip link set port$n master br0 up; ip -n $ns link set lo up
  ip -n $ns addr add 10.5.0.$n/24 dev eth0; ip -n $ns addr add fd05::$n/64 dev eth0 nodad; ip -n $ns link set eth0 up; ip -n $ns route add default via 10.5.0.1; done
echo "-- the bridge"
ping() { from=$1; shift; $N $from ping -c 1 -W 1 "$@" > /tmp/said; grep -o "1 received" /tmp/said || echo "no answer"; }
ping left 10.5.0.3; ping right fd05::2; ping left 10.5.0.9; ip -n left neigh show 10.5.0.3 | cut -d ' ' -f 1-4
(echo over TCP | ${serve("80", "$N right")}) & ${connect("10.5.0.3 80", "$N left")}; wait
echo "-- another network"
ip netns add out; ip link add v0 type veth peer name eth0 netns out; ip addr add 192.168.7.1/24 dev v0; ip link set v0 up; ip -n out addr add 192.168.7.2/24 dev eth0; ip -n out link set eth0 up
ip -n left route get 192.168.7.2 | head -1 | cut -d ' ' -f 1-5; ping left 192.168.7.2; echo 1 > /proc/sys/net/ipv4/ip_forward
ping left 192.168.7.2
nft -f - <<'R'
table ip nat {
  chain pre { type nat hook prerouting priority dstnat; fib daddr type local tcp dport 8080 dnat to 10.5.0.3:80; }
  chain out { type nat hook output priority dstnat; fib daddr type local tcp dport 8080 dnat to 10.5.0.3:80; }
  chain post { type nat hook postrouting priority srcnat; ip saddr 10.5.0.0/24 ip daddr != 10.5.0.0/24 masquerade; }
}
table inet fw {
  set shut { type inet_service; flags interval; elements = { 90-99 }; }
  chain forward { type filter hook forward priority filter; policy accept; ct state established,related accept; tcp dport @shut counter reject with tcp reset; icmp type echo-request counter; }
}
R
echo "-- rules"; ping left 192.168.7.2
(echo by the published port | ${serve("80", "$N right")}) & ${connect("192.168.7.1 8080", "$N out")}; wait
(echo from the host too | ${serve("80", "$N right")}) & ${connect("192.168.7.1 8080")}; wait
$N left nc -w 2 192.168.7.2 95 < /dev/null 2> /dev/null || echo refused
nft list chain inet fw forward | grep counter | sed 's/^\\s*//; s/bytes [0-9]*/bytes N/'; nft list set inet fw shut | grep elements | xargs
nft add rule inet fw forward jump nowhere 2>&1 | head -1
nft flush ruleset; echo 0 > /proc/sys/net/ipv4/ip_forward
ip link del br0; ip link del v0; ip netns del left; ip netns del right; ip netns del out; ip netns list | wc -l
`;
const NETWORKS_OUTPUT = `left right
-- the bridge
1 received
1 received
no answer
10.5.0.3 dev eth0 lladdr
over TCP
-- another network
192.168.7.2 via 10.5.0.1 dev eth0
no answer
no answer
-- rules
1 received
by the published port
from the host too
refused
tcp dport @shut counter packets 1 bytes N reject with tcp reset
icmp type echo-request counter packets 1 bytes N
elements = { 90-99 }
Error: Could not process rule: No such file or directory
0
`;

/**
 * What is next to a link: tcpdump and arping at one end of a pair, a VLAN and a macvlan on top
 * of it, and the rules `iptables` makes of nftables with its own modules.
 */
const LINKS = `exec 2>&1; export PATH=/${NAMESPACE_BIN}:$PATH:/usr/sbin:/sbin
mkdir -p /var/run; N="ip netns exec"; ip netns add far
ip link add v0 type veth peer name eth0 netns far; ip addr add 10.6.0.1/24 dev v0; ip link set v0 up
ip -n far addr add 10.6.0.2/24 dev eth0; ip -n far link set eth0 up; ip -n far link set lo up
echo "-- seen"
tcpdump -lnt -i v0 -c 4 > /tmp/links-seen 2> /tmp/links-dump & dump=$!
for t in $(seq 50); do grep -q listening /tmp/links-dump && break; sleep 0.1; done
ping -c 1 -W 2 10.6.0.2 | grep -o "1 received"; wait $dump; sed 's/id [0-9]*/id N/; s/is-at [0-9a-f:]*/is-at MAC/' /tmp/links-seen
arping -c 1 -I v0 10.6.0.2 | grep -o "Received 1 response"
echo "-- on top"
for at in 1: 2:far; do n=\${at%:*}; ns=\${at#*:}; run=\${ns:+$N $ns}; dev=eth0; test $n = 1 && dev=v0
  $run ip link add link $dev name v5 type vlan id 5; $run ip addr add 10.55.0.$n/24 dev v5; $run ip link set v5 up; done
tcpdump -lnte -i v0 -c 1 vlan 5 and icmp > /tmp/links-seen 2> /tmp/links-dump & dump=$!
for t in $(seq 50); do grep -q listening /tmp/links-dump && break; sleep 0.1; done
ping -c 1 -W 2 10.55.0.2 | grep -o "1 received"; wait $dump; grep -o "vlan 5, p 0, ethertype IPv4" /tmp/links-seen
ip netns add own; ip link add link v0 name m0 type macvlan mode bridge; ip link set m0 netns own; ip -n own addr add 10.6.0.3/24 dev m0; ip -n own link set m0 up
$N own ping -c 1 -W 2 10.6.0.2 | grep -o "1 received"
ip link add x0 type vxlan id 5 dev v0 dstport 4789 2>&1 | head -1
echo "-- iptables"
iptables -t nat -A OUTPUT -p tcp -d 10.6.0.1 --dport 8080 -j DNAT --to-destination 10.6.0.2:80
iptables -A OUTPUT -p tcp -m multiport --dports 90,91 -m conntrack --ctstate NEW -m comment --comment shut -j REJECT --reject-with tcp-reset
(echo by another port | ${serve("80", "$N far")}) & ${connect("10.6.0.1 8080")}; wait $!
nc -w 2 10.6.0.2 90 < /dev/null 2> /dev/null || echo refused
iptables-save | grep -- '^-A'; iptables -F; iptables -t nat -F
ip link del v0; ip link show v5 2>&1; ip netns del far; ip netns del own
`;
const LINKS_OUTPUT = `-- seen
1 received
ARP, Request who-has 10.6.0.2 tell 10.6.0.1, length 28
ARP, Reply 10.6.0.2 is-at MAC, length 28
IP 10.6.0.1 > 10.6.0.2: ICMP echo request, id N, seq 1, length 64
IP 10.6.0.2 > 10.6.0.1: ICMP echo reply, id N, seq 1, length 64
Received 1 response
-- on top
1 received
vlan 5, p 0, ethertype IPv4
1 received
RTNETLINK answers: Not supported
-- iptables
by another port
refused
-A OUTPUT -p tcp -m multiport --dports 90,91 -m conntrack --ctstate NEW -m comment --comment shut -j REJECT --reject-with tcp-reset
-A OUTPUT -d 10.6.0.1/32 -p tcp -m tcp --dport 8080 -j DNAT --to-destination 10.6.0.2:80
Device "v5" does not exist.
`;

/**
 * pasta, as podman gives a user's containers their network: what goes out by it and what comes in.
 * Who asks does not end its side first: this pasta then sends what it has again and again, which
 * its version 2025_03_20 mends.
 */
const PASTA = `exec 2>&1; export PATH=/${NAMESPACE_BIN}:$PATH; mkdir /tmp/through; cd /tmp/through
seq 1 400000 > big; md5sum < big; (printf 'HTTP/1.0 200 OK\\r\\n\\r\\n'; cat big) > page
cat > serve <<'IN'
while [ ! -e done ]; do ${serve("$1")} < page > /dev/null; done
IN
cat > ask <<'IN'
n=0; until wget -q -T 5 -O got.$$ http://$1 2> /dev/null && cmp -s big got.$$; do n=$((n + 1)); [ $n -lt 100 ] || break; sleep 0.1; done; md5sum < got.$$
IN
sh serve 7071 2> /dev/null & pasta --config-net -q -- sh -c 'ip -4 -o addr show eth0 | tr -s " " | cut -d " " -f 4; sh ask 10.0.2.2:7071'
pasta --config-net -q -t 7070 -- sh serve 7070 2> /dev/null & sh ask 127.0.0.1:7070
touch done; killall nc; wait; cd ..; rm -r through
`;

/** slirp4netns at the other end of a tap interface: a user's network, with no rights outside it. */
const TUNNELS = `exec 2>&1; export PATH=/${NAMESPACE_BIN}:$PATH:/usr/sbin:/sbin
mkdir -p /var/run
ip netns add lone
ip netns exec lone sleep 60 & sleep 0.3
slirp4netns --configure --mtu=1500 --disable-host-loopback --netns-type=path /var/run/netns/lone tap0 > /tmp/slirp 2>&1 & slirp=$!
for t in $(seq 50); do ip -n lone route 2> /dev/null | grep -q default && break; sleep 0.1; done
ip -n lone route | cut -d ' ' -f 1-5
ip netns exec lone ping -c 1 -W 2 10.0.2.2 | grep -o "1 received"
ip -n lone tuntap list | cut -d ' ' -f 1,2
kill $slirp; wait $slirp; ip -n lone link show tap0 2> /dev/null || echo "gone with it"
ip netns del lone; killall sleep; wait
`;
const TUNNELS_OUTPUT = `default via 10.0.2.2 dev tap0
10.0.2.0/24 dev tap0 proto kernel
1 received
tap0: tap
gone with it
`;

/**
 * Two layers of an image, packed and unpacked by tar with a whiteout and an opaque directory in
 * the upper one, and util-linux's mount to put them together; then files are changed, removed
 * and moved, and what the upper layer holds is looked at. Linux prints the same.
 */
const LAYERS = `export PATH=/${GNU_BIN}:/${NAMESPACE_BIN}:$PATH; exec 2>&1; set -e; mkdir /tmp/ov; cd /tmp/ov
mkdir -p make/1/etc/conf.d make/1/bin make/1/opt make/2/etc/conf.d make/2/opt one two up work all
echo one > make/1/etc/name; echo a > make/1/etc/conf.d/a; echo old > make/1/opt/old; echo tool > make/1/bin/tool
chmod 4755 make/1/bin/tool; ln make/1/bin/tool make/1/bin/again; ln -s name make/1/etc/link; chown 12:34 make/1/opt
echo b > make/2/etc/conf.d/b; mknod make/2/etc/name c 0 0; echo new > make/2/opt/new
setfattr -n trusted.overlay.opaque -v y make/2/opt
T="tar --xattrs --xattrs-include=trusted.*"; $T -C make/1 -c . | $T -C one -xp; $T -C make/2 -c . | $T -C two -xp
stat -c '%F %t:%T' two/etc/name; mount -t overlay overlay -o lowerdir=two:one all
find all | sort | xargs; cat all/etc/link || true; touch all/x || true; umount all
mount -t overlay overlay -o lowerdir=two:one,upperdir=up,workdir=work all
stat -f -c %T all; findmnt -n -o FSTYPE,SOURCE /tmp/ov/all
echo three > all/etc/name; cat all/etc/link; echo more >> all/bin/tool; stat -c '%a %h %n' all/bin/tool all/bin/again; cat all/bin/again
rm -r all/etc/conf.d; mkdir all/etc/conf.d; ls -A all/etc/conf.d | wc -l
mv all/opt all/moved; ls all/moved; stat -c %u:%g one/opt; ls all
cp -a all/etc all/copy; diff -r all/etc all/copy && echo same; ln all/etc/name all/hard; stat -c %h all/hard
find up | sort | xargs stat -c '%F %n'
umount all; find one two -type f | sort | xargs; cat one/bin/tool
mount -t overlay overlay -o lowerdir=two:one,upperdir=up,workdir=work all; cat all/etc/name; ls all all/moved | xargs; umount all
mount -t overlay overlay -o lowerdir=nowhere:one all || echo refused
cd /; rm -r /tmp/ov
`;
const LAYERS_OUTPUT = `character special file 0:0
all all/bin all/bin/again all/bin/tool all/etc all/etc/conf.d all/etc/conf.d/a all/etc/conf.d/b all/etc/link all/opt all/opt/new
cat: all/etc/link: No such file or directory
touch: cannot touch 'all/x': Read-only file system
overlayfs
overlay overlay
three
4755 1 all/bin/tool
4755 2 all/bin/again
tool
0
new
12:34
bin
etc
moved
same
2
directory up
directory up/bin
regular file up/bin/tool
directory up/copy
directory up/copy/conf.d
symbolic link up/copy/link
regular file up/copy/name
directory up/etc
directory up/etc/conf.d
regular file up/etc/name
regular file up/hard
directory up/moved
regular file up/moved/new
character special file up/opt
one/bin/again one/bin/tool one/etc/conf.d/a one/etc/name one/opt/old two/etc/conf.d/b two/opt/new
tool
three
all: bin copy etc hard moved all/moved: new
mount: /tmp/ov/all: special device overlay does not exist.
       dmesg(1) may have more information after failed mount system call.
refused
`;

const HELLO = `#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct point { double x, y; };

static int by_x(const void *a, const void *b) {
  const struct point *p = a, *q = b;
  return (p->x > q->x) - (p->x < q->x);
}

int main(int argc, char **argv) {
  struct point points[4] = {{3, 4}, {1, 1}, {2, 0}, {0, 2}};
  qsort(points, 4, sizeof points[0], by_x);
  double total = 0;
  for (int index = 0; index < 4; index += 1) total += hypot(points[index].x, points[index].y);
  char *copy = strdup(argc > 1 ? argv[1] : "nobody");
  printf("hello %s, %.3f from %s\\n", copy, total, __VERSION__);
  free(copy);
  return 0;
}
`;

const MAKEFILE = `CFLAGS = -O2 -Wall
hello: hello.o
\t$(CC) -o $@ $^ -lm
clean:
\trm -f hello hello.o
`;

/** A repository's life: made, committed to, changed, branched, merged, packed, cloned. */
/** `ulimit -v` takes KiB: 64 MiB of address space, under which a buffer of 128 MiB cannot be had. */
const LIMITED = `ulimit -v
(ulimit -v 65536; ulimit -v; dd if=/dev/zero of=/dev/null bs=128M count=1 2>&1; echo "under the limit: $?")
dd if=/dev/zero of=/dev/null bs=128M count=1 2> /dev/null; echo "without: $?"
`;

const GIT_SESSION = `set -e
git init -q -b main repo
cd repo
git config user.name Tester
git config user.email tester@example.com
cp ../hello.c .
git add hello.c
git commit -q -m first
echo '// more' >> hello.c
git status --short
git diff --stat
git commit -q -am second
git checkout -q -b side HEAD~1
echo side > note
git add note
git commit -q -m 'on the side'
git checkout -q main
git merge -q --no-edit side
git log --format=%s --first-parent
git log --format=%s -n 1 side
git rev-list --count HEAD
git branch --list
git gc -q
git count-objects -v | grep -E '^(count|in-pack|packs)'
git fsck --strict
cd ..
git clone -q repo copy
git -C copy log --format=%s -n 1
git -C copy show --stat --format= HEAD~1 | head -n 1
`;

const GIT_OUTPUT = [
  " M hello.c",
  " hello.c | 1 +",
  " 1 file changed, 1 insertion(+)",
  "Merge branch 'side'",
  "second",
  "first",
  "on the side",
  "4",
  "* main",
  "  side",
  "count: 0",
  // Four commits, the tree of each, and three files.
  "in-pack: 11",
  "packs: 1",
  "Merge branch 'side'",
  " hello.c | 1 +",
  ""
].join("\n");

/** What gdb debugs; the test names lines of it. */
const DEBUGGED = `#include <stdio.h>
int total = 3;
int scale(int value) {
  int x = value * 2;
  int y = x + 1;
  return x * 10 + y - y;
}
int main(void) {
  int first = scale(total);
  printf("first %d\\n", first);
  return 0;
}
`;

const WATCHED = `#include <pthread.h>
#include <stdio.h>
#include <unistd.h>
int shared;
volatile unsigned long spins;
void *loop(void *arg) {
  int mine = 0;
  for (int i = 0; i < 3; i++) mine += i;
  shared = mine;
  return arg;
}
int main(int argc, char **argv) {
  while (argc > 1) {
    spins++;
  }
  shared = 1;
  pthread_t thread;
  pthread_create(&thread, 0, loop, 0);
  pthread_join(thread, 0);
  printf("shared %d\\n", shared);
  return 0;
}
`;

/** Ends by its own fault three calls deep, while another thread waits. */
const CRASHES = `#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
int global = 41;
static void *idle(void *arg) { pause(); return arg; }
int deep(int level, int *where) {
  char *heap = malloc(100);
  sprintf(heap, "level %d", level);
  if (level == 0) *where = 1;
  return deep(level - 1, where) + 1;
}
int main(void) {
  pthread_t thread;
  pthread_create(&thread, 0, idle, 0);
  usleep(100000);
  global++;
  return deep(2, (int *)0x40);
}
`;

/** What `keyctl` says of the keys it asks for. */
const KEYS = `hello
hello
HELLO
request_key: Key was rejected by service
request_key: Key was rejected by service
request_key: Required key not available
 keys in keyring:
: --alswrv  1000  1000 user: said:one
: --alswrv  1000  1000 user: piped:two
: --alswrv  1000  1000 user: never:three
: --alswrv  1000  1000 user: other:four
`;

/**
 * What perf takes samples of: in one function three times as long as in the other. They take
 * turns, for a machine that is busy for a while to slow down both.
 */
const SAMPLED = `volatile unsigned long x;
__attribute__((noinline)) void hot(void) { for (long i = 0; i < 900000; i++) x += i; }
__attribute__((noinline)) void warm(void) { for (long i = 0; i < 300000; i++) x += i; }
int main(void) { for (int turn = 0; turn < 100; turn++) { hot(); warm(); } return 0; }
`;

const fixtures = requireElfFixtures();
/** Types into programs that draw whole screens and prints what tmux shows of them. */
const SCREENS = `mkdir -p /tmp/scr && cd /tmp/scr && export HOME=/tmp/scr TERM=xterm PS1='$ '
seq 1 200 | sed 's/^/line /' > long
t() { tmux -f /dev/null "$@"; }
upto() { i=0; until eval "$1"; do i=$((i + 1)); [ $i -gt 1200 ] && echo "never: $1" && break; sleep 0.05; done; }
see() { want=$1; upto 't capture-pane -p | grep -qF -- "$want"'; }
prompt() { upto '[ "$(t capture-pane -p | grep . | tail -1)" = "$ " ] || [ "$(t capture-pane -p | grep . | tail -1)" = "$" ]'; }
alone() { upto '[ "$(t list-windows | wc -l)" -eq 1 ]'; t list-windows -F '#{window_panes}'; }
still() { was=; now=$(t capture-pane -p); until [ "$was" = "$now" ]; do was=$now; sleep 0.3; now=$(t capture-pane -p); done; }
shot() { see "$2"; still; echo "== $1"; t capture-pane -p | sed 's/ *$//' | uniq; }
t new-session -d -x 60 -y 12 'less long; echo over; cat'
shot 'less' 'line 11'
t send-keys /line\\ 57 Enter; shot 'searched' 'line 60'
t send-keys G; shot 'its end' '(END)'
t resize-window -x 40 -y 7; shot 'made smaller' 'line 195'
t send-keys g; shot 'its start' 'line 6'
t send-keys q; shot 'left' 'over'
t kill-server
t new-session -d -x 60 -y 14 'nano -I note; echo over; cat'
see 'New File'; t send-keys 'hello from nano' Enter 'two words' Left Left Left; shot 'nano' 'two words'
t send-keys C-k C-u C-u; shot 'cut and pasted' 'two words'
t send-keys C-o; see 'File Name to Write'; t send-keys Enter; shot 'written' 'Wrote 3 lines'
t send-keys C-x; see over; t kill-server; cat note
t new-session -d -x 60 -y 12 'vim -u NONE -N long; echo over; cat'
shot 'vim' 'line 1'
t send-keys 5Gdd:split Enter; see 'line 6'; t send-keys C-w j :set\\ number Enter G; shot 'split' '200'
t send-keys C-w k ix C-v C-a BSpace BSpace Escape :%s/line/LINE/ Enter; shot 'replaced' 'substitutions'
t send-keys :q! Enter :q! Enter; see over; t kill-server
t new-session -d -x 60 -y 12 'bash --norc --noprofile'
prompt; t send-keys 'echo one two three' C-a M-f M-f C-w 'TWO ' C-e ' four' Enter; shot 'readline' 'three four'
t send-keys C-r one; shot 'searched back' 'reverse'; t send-keys C-g C-l; prompt
t send-keys 'echo begun; sleep 100' Enter; upto 't capture-pane -p | grep -q "^begun"'; sleep 1; t send-keys C-z; see Stopped; prompt
t send-keys 'bg; jobs; fg' Enter; see Running; sleep 1; t send-keys C-c; prompt; t send-keys 'echo "gone: $?"' Enter; shot 'jobs' 'gone: 130'
t send-keys C-l; prompt; t send-keys 'stty -a | head -7' Enter; shot 'its terminal' 'werase'
t send-keys C-l; prompt; t send-keys 'read -r -p "in: " a; echo begun; cat -v; echo ended' Enter; upto 't capture-pane -p | grep -q "^in:"'
t send-keys 'abc' BSpace 'd e' C-w C-v C-c Enter; upto 't capture-pane -p | grep -q "^begun"'; t send-keys x C-d; sleep 1; t send-keys y Enter; upto '[ "$(t capture-pane -p | grep -c "^xy")" -eq 2 ]'
t send-keys C-d; upto 't capture-pane -p | grep -q "^ended"'; prompt; t send-keys 'echo "$a" | cat -v' Enter; shot 'read and cat' 'abd ^C'
t kill-server
t new-session -d -x 60 -y 12 'sh'
t split-window -h 'echo right; cat'; t split-window -v 'stty size; tty | sed s/[0-9]*$//; cat'
prompt_of() { upto '[ -n "$(t capture-pane -p -t '$1' | grep .)" ]'; }; prompt_of 0; prompt_of 1; prompt_of 2; upto '[ "$(t list-panes -F "#{pane_current_command}" | grep -c cat)" -eq 2 ]'; t list-panes -F '#{pane_width}x#{pane_height} #{pane_current_command}'
sleep 1; t select-pane -t 0; t send-keys 'stty size' Enter; shot 'split' '12 30'
t new-window 'htop -d 5'; see F2Setup; echo '== htop'; t capture-pane -p | tail -1; t send-keys F10; alone
t new-window 'top -d 1'; see 'Mem:'; t send-keys q; alone
t kill-server; upto '! t ls >/dev/null 2>&1'; t ls 2>&1 | head -1 | cut -c1-20
screen -dmS s sh; upto 'screen -ls | grep -q Detached'
look() { rm -f hard; screen -S s -X hardcopy /tmp/scr/hard; sleep 0.1; grep -q -- "$1" hard 2>/dev/null; }
upto 'look "^[$]"'; screen -S s -X stuff 'stty size; echo in $TERM^M'; upto 'look "^in " && [ "$(grep -c "^[$]" hard)" -eq 2 ]'
echo '== screen'; sed 's/ *$//' hard | uniq
screen -ls | grep -o '(Detached)'; screen -S s -X quit; upto 'screen -ls | grep -q "No Sockets"'; screen -ls | grep -o 'No Sockets'
`;

/** What Alpine 3.20 on Linux 7.2 printed for `SCREENS`. */
const SCREENS_SHOWN = `== less
line 1
line 2
line 3
line 4
line 5
line 6
line 7
line 8
line 9
line 10
line 11
long
== searched
line 57
line 58
line 59
line 60
line 61
line 62
line 63
line 64
line 65
line 66
line 67
:
== its end
line 190
line 191
line 192
line 193
line 194
line 195
line 196
line 197
line 198
line 199
line 200
(END)
== made smaller
line 190
line 191
line 192
line 193
line 194
line 195
:
== its start
line 1
line 2
line 3
line 4
line 5
line 6
:
== left
over

== nano
  GNU nano 8.0                note                Modified
hello from nano
two words

^G Help     ^O Write Out^F Where Is ^K Cut      ^T Execute
^X Exit     ^R Read File^\\ Replace  ^U Paste    ^J Justify
== cut and pasted
  GNU nano 8.0                note                Modified
hello from nano
two words

^G Help     ^O Write Out^F Where Is ^K Cut      ^T Execute
^X Exit     ^R Read File^\\ Replace  ^U Paste    ^J Justify
== written
  GNU nano 8.0                note
hello from nano
two words

                     [ Wrote 3 lines ]
^G Help     ^O Write Out^F Where Is ^K Cut      ^T Execute
^X Exit     ^R Read File^\\ Replace  ^U Paste    ^J Justify
hello from nano
two words
two words
== vim
line 1
line 2
line 3
line 4
line 5
line 6
line 7
line 8
line 9
line 10
line 11
"long" 200L, 1692B
== split
line 3
line 4
line 6
line 7
line 8
long [+]
196 line 197
197 line 198
198 line 199
199 line 200
long [+]
:set number
== replaced
LINE 196
LINE 197
LINE 198
LINE 199
LINE 200
long [+]
196 LINE 197
197 LINE 198
198 LINE 199
199 LINE 200
long [+]
199 substitutions on 199 lines
== readline
$ echo TWO  two three four
TWO two three four
$

== searched back
$ echo TWO  two three four
TWO two three four
(failed reverse-i-search)\`one': echo TWO  two three four

== jobs
$ echo begun; sleep 100
begun
^Z
[1]+  Stopped                 sleep 100
$ bg; jobs; fg
[1]+ sleep 100 &
[1]+  Running                 sleep 100 &
sleep 100
^C
$ echo "gone: $?"
gone: 130
$
== its terminal
speed 38400 baud; rows 12; columns 60; line = 0;
intr = ^C; quit = ^\\; erase = ^?; kill = ^U; eof = ^D; eol =
 <undef>;
eol2 = <undef>; swtch = <undef>; start = ^Q; stop = ^S; susp
 = ^Z; rprnt = ^R;
werase = ^W; lnext = ^V; flush = ^O; min = 1; time = 0;
-parenb -parodd -cmspar cs8 -hupcl -cstopb cread -clocal -cr
tscts
-ignbrk -brkint -ignpar -parmrk -inpck -istrip -inlcr -igncr
 icrnl ixon -ixoff
-iuclc -ixany -imaxbel iutf8
$
== read and cat
$ read -r -p "in: " a; echo begun; cat -v; echo ended
in: abd ^C
begun
xy
ended
$ echo "$a" | cat -v
abd ^C
$

30x12 sh
29x6 cat
29x5 cat
== split
$ stty size
12 30
$

== htop
F1Help  F2Setup F3SearchF4FilterF5Tree  F6SortByF7Nice -F8Ni
3
3
no server running on
== screen
$ stty size; echo in unknown
24 80
in unknown
$

(Detached)
No Sockets
`;

const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
// No built-in programs: every program of this machine is the distribution's.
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
  const packages = [
    ...GCC_ROOT,
    ...GIT_PACKAGES,
    ...VIM_PACKAGES,
    ...SCREEN_PACKAGES,
    ...E2FS_PACKAGES,
    ...OPENRC_PACKAGES,
    ...URING_PACKAGES,
    ...FIO_PACKAGES,
    ...TRACE_PACKAGES,
    ...DEBUG_PACKAGES,
    ...SQUASHFS_PACKAGES,
    ...CONTAINER_PACKAGES,
    ...KEY_PACKAGES,
    ...WATCH_PACKAGES,
    ...TUNNEL_PACKAGES,
    ...LINK_PACKAGES,
    ...PERF_PACKAGES
  ];
  const entries = [
    ...alpineRoot(packages).filter((entry) => !LEFT_OUT.test(entry.path)),
    { kind: "dir", path: "opt", mode: 0o755 } as const,
    { kind: "dir", path: NAMESPACE_BIN, mode: 0o755 } as const,
    ...alpineRoot(NAMESPACE_PACKAGES).flatMap((entry) => {
      if (/^(usr\/lib\/libmnl|lib\/lib(mount|smartcols))/u.test(entry.path)) return [entry];
      if (!NAMESPACE_PROGRAM.test(entry.path)) return [];
      return [{ ...entry, path: `${NAMESPACE_BIN}/${entry.path.split("/").at(-1)}` }];
    }),
    ...alpineRoot(["gmp", "jansson", "libnftnl", "nftables", "iputils-ping", "iputils-arping"]).flatMap((entry) => {
      if (entry.path.startsWith("usr/lib/")) return [entry];
      if (!/bin\/(nft|ping|arping)$/u.test(entry.path)) return [];
      return [{ ...entry, path: `${NAMESPACE_BIN}/${entry.path.split("/").at(-1)}` }];
    }),
    { kind: "dir", path: GNU_BIN, mode: 0o755 } as const,
    ...alpineRoot(GNU_PACKAGES).flatMap((entry) => {
      if (/^(usr\/)?lib\//u.test(entry.path)) return [entry];
      if (!/^(usr\/)?s?bin\//u.test(entry.path) || entry.path === "usr/bin/tar") return [];
      const path = `${GNU_BIN}/${entry.path.split("/").at(-1)}`;
      return [entry.kind === "symlink" ? { ...entry, path, target: "coreutils" } : { ...entry, path }];
    })
  ];
  let started = performance.now();
  await installRoot(root.shell, entries);
  const size = entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.bytes.byteLength : 0), 0);
  console.log(
    `  ok root unpacked ${entries.length} entries of ${packages.length} Alpine packages at / (${Math.round(size / 1e6)} MB, ${Math.round(performance.now() - started)} ms)`
  );

  // Alpine's busybox takes its own path from its first argument.
  await run(root, ["/bin/busybox", "--install", "-s"], "/bin/busybox");
  const { shell } = machine;
  await shell.chdir("/workspace");
  assert.equal(
    await run(
      machine,
      ["sh", "-c", "id -u; ls /bin | wc -l; echo three two one | tr ' ' '\\n' | sort | head -n 1; readlink /bin/sh"],
      "/bin/sh"
    ),
    "1000\n85\none\n/bin/busybox\n"
  );
  console.log("  ok busybox made its links as root; a user's shell runs a pipeline of them");

  for (const [name, content] of [
    ["hello.c", HELLO],
    ["Makefile", MAKEFILE]
  ] as const) {
    const fd = await shell.openat(AT.AT_FDCWD, name, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
    await shell.write(fd, encoder.encode(content));
    await shell.close(fd);
  }
  started = performance.now();
  const built = await run(machine, ["sh", "-c", "gcc -O1 hello.c -o direct -lm && ./direct gcc"], "/bin/sh");
  assert.equal(built, "hello gcc, 10.414 from 13.2.1 20240309\n");
  console.log(
    `  ok gcc compiles, assembles and links a C program, and it runs (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(
    await run(machine, ["sh", "-c", "make && ./hello make && make && make clean && ls"], "/bin/sh"),
    [
      "cc -O2 -Wall   -c -o hello.o hello.c",
      "cc -o hello hello.o -lm",
      "hello make, 10.414 from 13.2.1 20240309",
      "make: 'hello' is up to date.",
      "rm -f hello hello.o",
      "Makefile",
      "direct",
      "hello.c",
      ""
    ].join("\n")
  );
  console.log(
    `  ok make builds it from a Makefile, knows when it is up to date, and cleans (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  // A limit the shell sets on itself reaches the programs it runs: dd cannot have its buffer.
  assert.equal(
    await run(machine, ["sh", "-c", LIMITED], "/bin/sh"),
    "unlimited\n65536\ndd: out of memory\nunder the limit: 1\nwithout: 0\n"
  );
  console.log("  ok ulimit -v in the shell bounds the memory of the programs it starts");

  assert.equal(await run(machine, ["sh", "-c", GIT_SESSION], "/bin/sh"), GIT_OUTPUT);
  console.log(
    `  ok git makes a repository, commits, shows what changed, branches, merges and packs (${Math.round(performance.now() - started)} ms)`
  );

  // vim on a terminal: it draws the whole screen, and what is typed goes into the file.
  started = performance.now();
  const terminal = await hostProcess(machine.client);
  const { sys } = terminal;
  const master = await sys.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0);
  await sys.ioctl(master, "TIOCSPTLCK", new Uint8Array(4));
  const slave = `/dev/pts/${new DataView((await sys.ioctl(master, "TIOCGPTN")).buffer).getInt32(0, true)}`;
  await sys.ioctl(master, "TIOCSWINSZ", Winsize.encode({ ws_row: 24, ws_col: 80, ws_xpixel: 0, ws_ypixel: 0 }));
  const screen = new Lines(terminal.reader, master);
  const type = (text: string): Promise<number> => sys.write(master, encoder.encode(text));
  const vim = await sys.nuriteo_spawn(AT.AT_FDCWD, "/usr/bin/vim", {
    argv: ["vim", "note.txt"],
    envp: [...ENV, "TERM=xterm"],
    setsid: true,
    actions: [
      { kind: "open", fd: 0, path: slave, flags: O.O_RDWR, mode: 0 },
      { kind: "dup2", from: 0, to: 1 },
      { kind: "dup2", from: 0, to: 2 },
      { kind: "chdir", path: "/workspace" }
    ]
  });
  const opened = await screen.until('"note.txt" [New]', 30_000);
  assert.ok(opened.includes("\x1b[?1049h"), "vim switches to the other screen");
  await type("ihello from vim\x1b");
  await screen.until("hello from vim", 10_000);
  await type(":s/vim/the editor/\r");
  await screen.until("the editor", 10_000);
  await type(":wq\r");
  assert.deepEqual(await wait(terminal, vim), { kind: "exited", code: 0 });
  assert.equal(await run(machine, ["cat", "/workspace/note.txt"], "/bin/cat"), "hello from the editor\n");
  console.log(
    `  ok vim draws a full screen on a terminal, edits what is typed and writes the file (${Math.round(performance.now() - started)} ms)`
  );

  // Programs that draw whole screens, each in a tmux, whose own screen is what they made of it.
  started = performance.now();
  assert.equal(await run(root, ["sh", "-c", SCREENS], "/bin/sh"), SCREENS_SHOWN);
  console.log(
    `  ok less, nano, vim, bash with readline, tmux, htop, top and screen show what they do on Linux (${Math.round(performance.now() - started)} ms)`
  );

  // busybox's mount and umount: a tmpfs covers a directory, shows in /proc/mounts, stays while a
  // shell is in it, and gives the directory back.
  const MOUNTS = `mkdir -p /mnt/a && echo under > /mnt/a/under
mount -t tmpfs -o mode=755,size=1m scratch /mnt/a && echo in > /mnt/a/file && ls /mnt/a
grep /mnt/a /proc/mounts
df /mnt/a | tail -1 | awk '{ print $1, $6 }'
cd /mnt/a && umount /mnt/a 2>&1; cd /
mount -o remount,ro,nosuid /mnt/a && grep /mnt/a /proc/mounts
echo more > /mnt/a/more 2>&1; rm /mnt/a/file 2>&1; cat /mnt/a/file
mount -o remount,rw /mnt/a && echo more > /mnt/a/more && cat /mnt/a/more
umount /mnt/a && ls /mnt/a
mount -t tmpfs -o ro,noexec scratch /mnt/a && grep /mnt/a /proc/mounts && umount /mnt/a
mount -t btrfs none /mnt/a 2>&1
true
`;
  assert.equal(
    await run(root, ["sh", "-c", MOUNTS], "/bin/sh"),
    `file
scratch /mnt/a tmpfs rw,relatime,size=1024k,mode=755 0 0
scratch /mnt/a
umount: can't unmount /mnt/a: Resource busy
scratch /mnt/a tmpfs ro,nosuid,relatime,size=1024k,mode=755 0 0
sh: can't create /mnt/a/more: Read-only file system
rm: can't remove '/mnt/a/file': Read-only file system
in
more
under
scratch /mnt/a tmpfs ro,noexec,relatime 0 0
mount: mounting none on /mnt/a failed: No such device
`
  );
  assert.equal(
    await run(machine, ["sh", "-c", "mount -t tmpfs none /tmp 2>&1; true"], "/bin/sh"),
    "mount: permission denied (are you root?)\n"
  );
  console.log("  ok root mounts a tmpfs with mount and takes it away with umount; a user cannot");

  // keyutils: the kernel starts request-key for a key that is not there, which goes by its rules.
  started = performance.now();
  await run(
    root,
    [
      "sh",
      "-c",
      `mkdir -p /etc/request-key.d; cat > /etc/request-key.d/test.conf <<'EOF'
create user said:* * /bin/keyctl instantiate %k %c %S
create user piped:* * |/usr/bin/tr a-z A-Z
create user never:* * /bin/keyctl reject %k 30 rejected %S
EOF`
    ],
    "/bin/sh"
  );
  assert.equal(
    await run(
      machine,
      [
        "sh",
        "-c",
        `keyctl session - sh -c '
keyctl print $(keyctl request2 user said:one hello)
keyctl print $(keyctl request user said:one)
keyctl print $(keyctl request2 user piped:two hello)
keyctl request2 user never:three hello; keyctl request user never:three
keyctl request2 user other:four hello; keyctl list @s | sed "s/^ *[0-9]*//"
' 2>&1 | grep -v ^Joined; true`
      ],
      "/bin/sh"
    ),
    KEYS
  );
  await run(root, ["rm", "/etc/request-key.d/test.conf"], "/bin/rm");
  console.log(
    `  ok keyctl asks for keys, which request-key makes as its configuration says (${Math.round(performance.now() - started)} ms)`
  );

  // strace: a pipeline with every process of it, the table of calls, and a process that sleeps.
  started = performance.now();
  const traced = await run(
    machine,
    ["sh", "-c", "cd /tmp && strace -f -o t sh -c 'echo hi | cat' && cat t && rm t"],
    "/bin/sh"
  );
  assert.match(traced, /^hi\n/u);
  const first = /^(\d+) +execve\("\/bin\/sh", \["sh", "-c", "echo hi \| cat"\], 0x[0-9a-f]+ .*\) = 0$/mu.exec(traced);
  assert.ok(first !== null, traced);
  assert.match(traced, /^\d+ +pipe2\(\[\d+, \d+\], 0\) += 0$/mu);
  // A call may be in two parts, with another process's calls between them.
  assert.match(traced, /^\d+ +execve\("\/bin\/cat", \["cat"\], 0x/mu);
  // Two children: one writes what the other reads.
  const writer = /^(\d+) +write\(1, "hi\\n", 3/mu.exec(traced)?.[1];
  const reader = /^(\d+) +(?:read\(0, "hi\\n"|<\.\.\. read resumed> ?"hi\\n").* = 3$/mu.exec(traced)?.[1];
  assert.ok(writer !== undefined && reader !== undefined, traced);
  const all = new Set([first[1], writer, reader]);
  assert.equal(all.size, 3, traced);
  for (const pid of all) {
    assert.match(traced, new RegExp(`^${pid} +\\+\\+\\+ exited with 0 \\+\\+\\+$`, "mu"));
  }
  const counted = await run(machine, ["sh", "-c", "strace -c ls / 2>&1"], "/bin/sh");
  assert.match(counted, /^workspace$/mu);
  assert.match(counted, /^ +[\d.]+ +[\d.]+ +\d+ +2 +getdents64$/mu);
  assert.match(counted, /^100\.00 .* total$/mu);
  // The sleep goes on after strace lets go of it, for the time it had left. On a busy machine it
  // may be over before, and then a longer one is asked.
  const attached = await run(
    machine,
    [
      "sh",
      "-c",
      `exec 2> /dev/null; cd /tmp; for s in 4 20 60; do
  sleep $s & slept=$!; ${soon('[ "$(cat /proc/$slept/comm)" = sleep ]')}; strace -o p -p $slept 2> said & tracer=$!
  ${soon('grep -q "^[a-z_]*sleep\\|^restart" p')}; kill $tracer; wait $tracer
  grep -q "detached" p && break; done
cat said p; wait $slept; echo slept: $?; rm said p`
    ],
    "/bin/sh"
  );
  assert.match(attached, /^strace: Process \d+ attached\nstrace: Process \d+ detached\n/u);
  assert.match(attached, /^(?:restart_syscall|nanosleep)\(.*<detached \.\.\.>$/mu);
  assert.match(attached, /^slept: 0$/mu);
  assert.equal(
    await run(
      machine,
      ["sh", "-c", "strace -o /dev/null -e inject=openat:error=EACCES cat /etc/passwd 2>&1; echo $?"],
      "/bin/sh"
    ),
    "cat: can't open '/etc/passwd': Permission denied\n1\n"
  );
  console.log(
    `  ok strace follows a pipeline, counts calls, attaches to a process and lets go, and makes a call fail (${Math.round(performance.now() - started)} ms)`
  );

  // gdb: a breakpoint, what is there, a variable changed, and the program run on from it.
  started = performance.now();
  const gdb = async (program: string, ...commands: readonly string[]): Promise<string> =>
    run(machine, ["gdb", "-nx", "-q", "-batch", ...commands.flatMap((it) => ["-ex", it]), program], "/usr/bin/gdb");
  for (const [name, content] of [
    ["debugged.c", DEBUGGED],
    ["watched.c", WATCHED]
  ] as const) {
    const fd = await shell.openat(AT.AT_FDCWD, `/tmp/${name}`, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
    await shell.write(fd, encoder.encode(content));
    await shell.close(fd);
  }
  await run(
    machine,
    ["sh", "-c", "cd /tmp && gcc -g -O0 -o debugged debugged.c && gcc -g -O0 -o watched watched.c"],
    "/bin/sh"
  );
  // gdb's scripts are compiled at its start unless that is kept beside them, which root can do.
  await run(root, ["gdb", "-nx", "-q", "-batch"], "/usr/bin/gdb");
  const session = await gdb(
    "/tmp/debugged",
    "break scale",
    "run",
    "bt",
    "info registers pc",
    "print x = 0",
    "next",
    "print x",
    "set var x=7",
    "step",
    "finish",
    "continue"
  );
  for (const expected of [
    /^Breakpoint 1, scale \(value=3\) at debugged\.c:4$/mu,
    /^#0 +scale \(value=3\) at debugged\.c:4\n#1 +0x[0-9a-f]+ in main \(\) at debugged\.c:9$/mu,
    /^pc +0x[0-9a-f]+\t0x[0-9a-f]+ <scale\+\d+>$/mu,
    /^\$1 = 0\n5\t +int y = x \+ 1;\n\$2 = 6\n6\t +return x \* 10 \+ y - y;$/mu,
    /^Value returned is \$3 = 70$/mu,
    // The variable it changed is what the program computed with.
    /^first 70\n\[Inferior 1 \(process \d+\) exited normally\]$/mu
  ]) {
    assert.match(session, expected);
  }
  // A watchpoint is a step at a time here, in the thread that comes to the breakpoint.
  const watched = await gdb("/tmp/watched", "break loop", "run", "watch shared", "continue", "bt 1", "continue");
  assert.match(watched, /^Thread 2 "watched" hit Breakpoint 1, loop \(arg=0x0\) at watched\.c:7$/mu);
  assert.match(watched, /hit Watchpoint 2: shared\n\nOld value = 1\nNew value = 3\n/u);
  assert.match(watched, /^#0 +loop \(arg=0x0\) at watched\.c:10$/mu);
  assert.match(watched, /^shared 3$/mu);
  // A program that computes without a system call is stopped, and goes on when gdb is gone.
  const attachedTo = await run(
    machine,
    [
      "sh",
      "-c",
      `cd /tmp && { ./watched on & } && sleep 1
gdb -nx -q -batch -p $! -ex 'print spins > 0' -ex 'set var argc=1' -ex detach 2>&1; wait $!; echo ended $?; rm debugged* watched*`
    ],
    "/bin/sh"
  );
  assert.match(attachedTo, /^\$1 = 1$/mu);
  assert.match(attachedTo, /^shared 3$/mu);
  assert.match(attachedTo, /^ended 0$/mu);
  console.log(
    `  ok gdb breaks, steps, changes a variable, watches one in a thread and attaches (${Math.round(performance.now() - started)} ms)`
  );

  // perf: what nothing here counts is said so, and the samples are where the program was.
  started = performance.now();
  await run(
    machine,
    ["sh", "-c", `cd /tmp && cat > sampled.c <<'EOF'\n${SAMPLED}EOF\ngcc -O1 -o sampled sampled.c`],
    "/bin/sh"
  );
  const counts = await run(
    machine,
    ["sh", "-c", "cd /tmp && perf stat -x, -e instructions:u,cycles:u,task-clock,cache-misses ./sampled 2>&1"],
    "/bin/sh"
  );
  const countOf = (event: string): string | undefined =>
    counts
      .split("\n")
      .find((line) => line.split(",")[2] === event)
      ?.split(",")[0];
  // Five instructions a turn or so, and those of the dynamic linker.
  const instructions = Number(countOf("instructions:u"));
  assert.ok(instructions > 480_000_000 && instructions < 1_200_000_000, counts);
  assert.equal(countOf("cycles:u"), countOf("instructions:u"));
  assert.ok(Number(countOf("task-clock")) > 0, counts);
  assert.equal(countOf("cache-misses"), "<not supported>", counts);
  for (const event of ["cycles", "cpu-clock"]) {
    const reported = await run(
      machine,
      [
        "sh",
        "-c",
        `cd /tmp && perf record -q -F 1000 -e ${event} -o samples ./sampled 2> /dev/null && perf report -i samples --stdio 2> /dev/null; rm samples`
      ],
      "/bin/sh"
    );
    const shareOf = (name: string): number =>
      Number(new RegExp(`^ +([\\d.]+)% +sampled +sampled +\\[\\.\\] ${name}`, "mu").exec(reported)?.[1]);
    // Three times as much, by 150 samples or more: that it would seem half of it is more than
    // four standard deviations of such a count away.
    assert.ok(shareOf("hot") > 1.5 * shareOf("warm") && shareOf("warm") > 5, reported);
  }
  // With its frame pointers a program says who called what: `hot` and `warm` are below `main`.
  const chains = await run(
    machine,
    [
      "sh",
      "-c",
      "cd /tmp && gcc -O1 -fno-omit-frame-pointer -fno-optimize-sibling-calls -o sampled sampled.c && perf record -q -g -F 1000 -e cpu-clock -o samples ./sampled 2> /dev/null && perf script -i samples -F ip,sym 2> /dev/null; rm samples"
    ],
    "/bin/sh"
  );
  const stacks = chains
    .split("\n\n")
    .map((stack) => [...stack.matchAll(/^\s*[\da-f]+ (\S+)/gmu)].map(([, name]) => name ?? ""))
    .filter(([first]) => first === "hot" || first === "warm");
  const called = stacks.filter(([, caller]) => caller === "main");
  assert.ok(stacks.length > 50 && called.length > 0.9 * stacks.length, chains.slice(0, 2000));
  console.log(
    `  ok perf stat counts instructions, and perf record finds the function a program is in most, and who called it (${Math.round(performance.now() - started)} ms)`
  );

  // bpftool: a program that counts, refuses and changes where a control group connects to.
  started = performance.now();
  const object = await shell.openat(AT.AT_FDCWD, "/tmp/connect.o", O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC, 0o644);
  await shell.write(object, fs.readFileSync(fixtures.connect));
  await shell.close(object);
  const connected = await run(
    root,
    [
      "sh",
      "-c",
      `export PATH=$PATH:/usr/sbin; group=/sys/fs/cgroup/connects pins=/sys/fs/bpf
mkdir $group
bpftool prog load /tmp/connect.o $pins/connected pinmaps $pins 2> /dev/null; echo loaded $?
bpftool prog show name connected | sed -n 's/^[0-9]*: \\([a-z_]*\\) .*/\\1/p'
bpftool cgroup attach $group connect4 pinned $pins/connected multi; echo attached $?
(echo moved | ${serve("2222 -s 127.0.0.1")}) & ${listening(2222)}
sh -c "echo 0 > $group/cgroup.procs; nc -w 10 127.0.0.1 1111 < /dev/null; nc 127.0.0.1 9 || echo refused"
bpftool map dump pinned $pins/ports
bpftool cgroup detach $group connect4 pinned $pins/connected; echo detached $?
rm $pins/* /tmp/connect.o; umount $pins; umount $pins; bpftool prog show name connected; rmdir $group && echo gone`
    ],
    "/bin/sh"
  );
  for (const line of [
    "loaded 0",
    "cgroup_sock_addr",
    "attached 0",
    "moved",
    "refused",
    "Found 2 elements",
    "detached 0",
    "gone"
  ]) {
    assert.ok(connected.split("\n").includes(line), `${line} in ${connected}`);
  }
  assert.match(connected, /^key: 09 00 00 00 {2}value: 01 00 00 00/mu);
  assert.match(connected, /^key: 57 04 00 00 {2}value: 01 00 00 00/mu);
  console.log(
    `  ok bpftool loads an eBPF program that says where a control group connects to (${Math.round(performance.now() - started)} ms)`
  );

  // A core dump: none by the default limit, and with one what gdb reads the end from.
  started = performance.now();
  const source = await shell.openat(AT.AT_FDCWD, "/tmp/crashes.c", O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC, 0o644);
  await shell.write(source, encoder.encode(CRASHES));
  await shell.close(source);
  const crashed = await run(
    machine,
    [
      "sh",
      "-c",
      `mkdir /tmp/crashed && cd /tmp/crashed && gcc -g -O0 -o crashes ../crashes.c
./crashes 2>&1; echo "status $?"; ls; ulimit -c unlimited; ./crashes 2>&1; echo "status $?"; ls
gdb -nx -q -batch -ex bt -ex 'print $_siginfo._sifields._sigfault.si_addr' -ex 'print heap' -ex 'print global' -ex 'info threads' ./crashes core 2>&1
cd /tmp; rm -r crashed crashes.c`
    ],
    "/bin/sh"
  );
  assert.ok(
    crashed.startsWith(
      "Segmentation fault\nstatus 139\ncrashes\nSegmentation fault (core dumped)\nstatus 139\ncore\ncrashes\n"
    ),
    crashed
  );
  for (const expected of [
    /^Program terminated with signal SIGSEGV, Segmentation fault\.$/mu,
    /^#0 +0x[0-9a-f]+ in deep \(level=0, where=0x40\) at \.\.\/crashes\.c:10\n#1 .* in deep \(level=1, .*\n#2 .* in deep \(level=2, .*\n#3 .* in main \(\) at \.\.\/crashes\.c:18$/mu,
    /^\$1 = \(void \*\) 0x40\n\$2 = 0x[0-9a-f]+ "level 0"\n\$3 = 42$/mu,
    /^\* 1 +LWP \d+ .* in deep .*\n +2 +LWP \d+ /mu
  ]) {
    assert.match(crashed, expected);
  }
  console.log(
    `  ok a program that crashes leaves a core, from which gdb shows where and why (${Math.round(performance.now() - started)} ms)`
  );

  // Tools that watch files: busybox's inotifyd names each event of a directory, and tail -f
  // follows a file as it grows.
  const WATCH = `cd /tmp && mkdir watched && echo first > grows
(/sbin/inotifyd - watched:cdmnyDM > events 2>&1 &) ; (tail -f grows > followed 2>&1 &)
sleep 1; echo a > watched/one; mv watched/one watched/two; echo b >> watched/two; rm watched/two; echo second >> grows
sleep 2; tr '\\t' ' ' < events; cat followed; pkill tail; pkill inotifyd; true
`;
  assert.equal(
    await run(machine, ["sh", "-c", WATCH], "/bin/sh"),
    `n watched one
c watched one
m watched one
y watched two
c watched two
d watched two
first
second
`
  );
  console.log("  ok inotifyd tells of a file made, written, renamed and removed; tail -f follows a file");

  // What a developer has watch a tree: inotifywait, fsnotifywait, which asks fanotify, entr,
  // which runs make again when a source changes, and the tail of GNU coreutils on a log that is
  // rotated. What they say is what they say on Linux.
  const WATCHERS = `mkdir -p /tmp/w/tree/sub && cd /tmp/w
ready() { n=0; until grep -q "$1" "$2" || [ $n = 200 ]; do sleep 0.1; n=$((n+1)); done; }
echo "-- inotifywait"
inotifywait -m -r --format '%w%f %e' tree > seen 2>&1 & W=$!
ready established seen
echo a > tree/one; sleep 0.5
mv tree/one tree/sub/two; cat tree/sub/two > /dev/null; chmod 600 tree/sub/two; sleep 0.5
mkdir tree/new; sleep 1; echo b > tree/new/three; sleep 1
kill $W; wait $W 2> /dev/null; grep -v '^\\[fid' seen
echo "-- until something happens"
(sleep 1; echo > tree/late) & inotifywait -q -e create tree; wait
inotifywait -q -t 1 -e create tree; echo "status $?"
echo "-- fsnotifywait"
fsnotifywait -m --format '%w%f %e' -e create -e move -e close_write tree > seen 2>&1 & W=$!
ready established seen
echo a > tree/four; mkdir tree/dir; mv tree/four tree/five; sleep 1
kill $W; wait $W 2> /dev/null; grep -v '^\\[fid' seen
echo "-- entr"
printf 'out: in\\n\\t@cp in out; echo made from $$(cat in)\\n' > Makefile
echo first > in
(echo in | entr -n make > built 2>&1 & echo $! > pid); ready first built
sleep 1.1; echo second > in; ready second built; kill $(cat pid); cat built
echo "-- tail"
echo one > log
(PATH=/${GNU_BIN}:$PATH coreutils --coreutils-prog=tail -F log > followed 2>&1 & echo $! > pid); ready one followed
echo two >> log; ready two followed; mv log log.1; ready inaccessible followed; echo three > log; ready three followed
echo four >> log; ready four followed
kill $(cat pid); cat followed
echo "-- tail of busybox"
(busybox tail -f log > followed 2>&1 & echo $! > pid); ready four followed
echo five >> log; ready five followed; kill $(cat pid); cat followed
`;
  assert.equal(
    await run(root, ["sh", "-c", WATCHERS], "/bin/sh"),
    `-- inotifywait
Setting up watches.  Beware: since -r was given, this may take a while!
Watches established.
tree/one CREATE
tree/one OPEN
tree/one MODIFY
tree/one CLOSE_WRITE,CLOSE
tree/one MOVED_FROM
tree/sub/two MOVED_TO
tree/sub/two OPEN
tree/sub/two ACCESS
tree/sub/two CLOSE_NOWRITE,CLOSE
tree/sub/two ATTRIB
tree/new CREATE,ISDIR
tree/new OPEN,ISDIR
tree/new ACCESS,ISDIR
tree/new CLOSE_NOWRITE,CLOSE,ISDIR
tree/new/three CREATE
tree/new/three OPEN
tree/new/three MODIFY
tree/new/three CLOSE_WRITE,CLOSE
-- until something happens
tree/ CREATE late
status 2
-- fsnotifywait
Setting up watches.
Watches established.
/tmp/w/tree/four CREATE
/tmp/w/tree/four CLOSE_WRITE,CLOSE
/tmp/w/tree/dir CREATE,ISDIR
/tmp/w/tree/four MOVED_FROM
/tmp/w/tree/five MOVED_TO
-- entr
made from first
made from second
-- tail
one
two
coreutils: 'log' has become inaccessible: No such file or directory
coreutils: 'log' has appeared;  following new file
three
four
-- tail of busybox
three
four
five
`
  );
  console.log(
    "  ok inotifywait, fsnotifywait, entr with make and tail, GNU's and busybox's, tell of the same as on Linux"
  );

  // What ps, top and free read: a process is named as it was called, a link of busybox by the
  // link and a script by its file, and the memory programs hold is counted as used.
  const LOOK = `sleep 30 & sleep 1
ps -o stat,comm | grep -c '^S  *sleep$'; cat /proc/$!/comm; kill $!
printf '#!/bin/sh\\nread name < /proc/$$/comm; echo $name\\n' > /tmp/a-script; chmod +x /tmp/a-script; /tmp/a-script
free | awk '/^Mem:/ { print ($3 > 0 && $6 > 0 && $2 == $3 + $4 + $6) ? "counted" : "not counted" }'
top -b -n 1 | grep -c '^CPU:'; awk '{ print NF }' /proc/loadavg
`;
  assert.equal(await run(machine, ["sh", "-c", LOOK], "/bin/sh"), "1\nsleep\na-script\ncounted\n1\n5\n");
  console.log("  ok ps names a process as it was called; free counts what programs hold; top reads the CPUs");

  // unshare and nsenter of busybox: a shell in a new UTS namespace has a host name of its own,
  // which another command sees by going in. And ionice: an I/O priority is kept and inherited.
  const APART = `rm -f /tmp/apart
unshare -u sh -c 'hostname inner; hostname; echo $$ > /tmp/apart; exec sleep 30' &
while [ ! -s /tmp/apart ]; do sleep 0.1; done
nsenter -t $(cat /tmp/apart) -u hostname; kill $(cat /tmp/apart); wait; hostname
test "$(unshare -i readlink /proc/self/ns/ipc)" != "$(readlink /proc/self/ns/ipc)" && echo an IPC namespace apart
ionice -c 2 -n 3 ionice; ionice -c 3 ionice; ionice
`;
  assert.equal(
    await run(root, ["sh", "-c", APART], "/bin/sh"),
    "inner\ninner\nnuriteo\nan IPC namespace apart\nbest-effort: prio 3\nidle\nnone: prio 0\n"
  );
  console.log("  ok unshare gives a shell a host name of its own and nsenter goes in; ionice sets a priority");

  // mount --bind shows a directory in a second place: one file by two names, read-only by
  // one of them alone; --rbind brings what is mounted below, and --move takes the mount away.
  const BOUND = `mkdir -p /tmp/a/in /tmp/b /tmp/c; echo hi > /tmp/a/in/f
mount --bind /tmp/a /tmp/b; echo more >> /tmp/b/in/f; cat /tmp/a/in/f
grep -c ' /tmp/b tmpfs ' /proc/mounts; cd /tmp/b/in; pwd -P; cd /
mount -o remount,bind,ro /tmp/b; touch /tmp/b/x 2>&1; touch /tmp/a/x; ls /tmp/b
mv /tmp/a/x /tmp/b/y 2>&1; umount /tmp/b; ls /tmp/b | wc -l
mount -t tmpfs none /tmp/a/in; echo deep > /tmp/a/in/g
mount --rbind /tmp/a /tmp/b; mount --move /tmp/b /tmp/c; cat /tmp/c/in/g; ls /tmp/b | wc -l
umount /tmp/c/in /tmp/c /tmp/a/in; cat /tmp/a/in/f; true
`;
  assert.equal(
    await run(root, ["sh", "-c", BOUND], "/bin/sh"),
    "hi\nmore\n1\n/tmp/b/in\ntouch: /tmp/b/x: Read-only file system\nin\nx\n" +
      "mv: can't create '/tmp/b/y': Read-only file system\n0\ndeep\n0\nhi\nmore\n"
  );
  console.log("  ok mount --bind shows a directory in a second place, read-only there alone; --rbind and --move");

  // A new root as a container or an installer makes it: /proc, /sys and the devices mounted
  // in it, and a shell whose root it is, which sees its own mounts and does not leave by `..`.
  const NEWROOT = `mkdir -p /tmp/r/bin /tmp/r/lib /tmp/r/proc /tmp/r/sys /tmp/r/dev /tmp/r/pts
cp /bin/busybox /tmp/r/bin/; cp -P /lib/ld-musl-riscv64.so.1 /lib/libc.musl-riscv64.so.1 /tmp/r/lib/
mount -t proc proc /tmp/r/proc; mount -t sysfs sys /tmp/r/sys; mount -t devtmpfs dev /tmp/r/dev
mount -t devpts -o gid=5,mode=620 devpts /tmp/r/pts; grep -c /tmp/r /proc/mounts
busybox chroot /tmp/r /bin/busybox sh -c 'cd /proc/self/../..; /bin/busybox pwd; echo x > /dev/null
/bin/busybox cat /proc/mounts; /bin/busybox ls /sys; /bin/busybox readlink /proc/self/exe'
umount /tmp/r/pts /tmp/r/dev /tmp/r/sys /tmp/r/proc; ls /tmp/r/proc | wc -l; grep -c /tmp/r /proc/mounts; true
`;
  assert.equal(
    await run(root, ["sh", "-c", NEWROOT], "/bin/sh"),
    "4\n/\nproc /proc proc rw,relatime 0 0\nsys /sys sysfs rw,relatime 0 0\n" +
      "dev /dev devtmpfs rw,relatime 0 0\ndevpts /pts devtmpfs rw,relatime 0 0\nblock\nbus\nclass\ndev\ndevices\nfs\n/bin/busybox\n0\n0\n"
  );
  console.log("  ok a new root gets /proc, /sys and the devices mounted in it, and chroot runs a shell there");

  // Mounting that spreads, by util-linux: a peer has what is mounted in a shared mount, as does
  // a slave, which gives nothing back; unshare makes a namespace of slaves, or of peers.
  // /proc is bound with what is mounted on it, and a file of it is hidden.
  const SPREAD = `export PATH=/${NAMESPACE_BIN}:$PATH; mkdir -p /tmp/s/a /tmp/s/b /tmp/s/c; cd /tmp/s
mount -t tmpfs scratch a; mount --make-shared a; mkdir a/x a/y; mount --bind a b; mount --bind a c; mount --make-slave c
mount -t tmpfs deep a/x; echo in > a/x/f; cat b/x/f c/x/f; mount -t tmpfs deep c/y; echo own > c/y/f; ls a/y b/y | xargs
for at in a b c a/y; do findmnt -n -o SOURCE,FSTYPE,PROPAGATION -M /tmp/s/$at | tr -s ' '; done
unshare -m --propagation slave sh -c 'umount a/x; mount -t tmpfs mine a/y; echo inside > a/y/f'; ls a/x a/y | xargs
unshare -m --propagation unchanged sh -c 'mount -t tmpfs mine a/y; echo inside > a/y/f'; cat b/y/f
umount a/x; umount a/y; ls b/x b/y c/x | xargs; umount c/y c b a
mkdir p; mount --rbind /proc p; mount --bind p/sys p/sys; mount -o remount,bind,ro p/sys
echo no 2> /dev/null > p/sys/kernel/hostname || echo "read-only"; mount --bind /dev/null p/meminfo; wc -c < p/meminfo
test $(wc -c < /proc/meminfo) -gt 0 && echo whole; findmnt -n -l -o TARGET,FSROOT -R /tmp/s/p | tr -s ' '; umount -R p; cd /; rm -r /tmp/s; true
`;
  assert.equal(
    await run(root, ["sh", "-c", SPREAD], "/bin/sh"),
    "in\nin\na/y: b/y:\nscratch tmpfs shared\nscratch tmpfs shared\nscratch tmpfs private,slave\n" +
      "a/x: f a/y:\ninside\nb/x: b/y: c/x:\nread-only\n0\nwhole\n" +
      "/tmp/s/p /\n/tmp/s/p/sys /sys\n/tmp/s/p/meminfo /null\n"
  );
  console.log("  ok what is mounted spreads to peers and slaves, and /proc is bound with what is on it");

  // util-linux mounts with the calls that work on descriptors, as strace sees: the options of the
  // filesystem go to fsconfig and those of the mount to mount_setattr, which it first asks for
  // with nothing to change, and a bind is a cloned tree.
  const STEPS = `export PATH=/${NAMESPACE_BIN}:$PATH; mkdir -p /tmp/n/a /tmp/n/b; cd /tmp/n
calls() { strace -f -qq -o t -e trace=fsopen,fsconfig,fsmount,open_tree,move_mount,mount_setattr,mount "$@"; sed 's/^[0-9]* *//; s/(.*) *= */ /; s/^\\([a-z_]* [0-9]\\).*/\\1/' t | cut -d' ' -f1 | uniq | xargs; }
calls mount -t tmpfs -o nosuid,mode=700 scratch a; stat -c %a a; grep -c "^scratch /tmp/n/a tmpfs rw,nosuid" /proc/mounts
echo in > a/f; calls mount --bind -o ro a b; cat b/f; echo no 2> /dev/null > b/f || echo "read-only"
mount -t tmpfs -o nonsense=1 scratch b 2> /dev/null || echo refused; umount b a; cd /; rm -r /tmp/n; true
`;
  assert.equal(
    await run(root, ["sh", "-c", STEPS], "/bin/sh"),
    "fsopen mount_setattr fsconfig fsmount mount_setattr move_mount\n700\n1\nopen_tree mount_setattr move_mount\nin\nread-only\nrefused\n"
  );
  console.log("  ok mount makes a filesystem step by step and binds a cloned tree, as strace shows");

  // A mount namespace as a container runtime makes one: what a shell mounts after unshare -m
  // is its own, pivot_root makes a directory its root, and the old root is let go.
  const CONTAINED = `mkdir -p /tmp/c/bin /tmp/c/lib /tmp/c/proc /tmp/c/old /tmp/seen
cp /bin/busybox /tmp/c/bin/; cp -P /lib/ld-musl-riscv64.so.1 /lib/libc.musl-riscv64.so.1 /tmp/c/lib/
unshare -m sh -c 'mount -t tmpfs none /tmp/seen; echo in > /tmp/seen/f; ls /tmp/seen
mount --bind /tmp/c /tmp/c; cd /tmp/c; busybox pivot_root . old; cd /; /bin/busybox ls /
/bin/busybox mount -t proc proc /proc; /bin/busybox ls /old/tmp/seen; /bin/busybox umount -l /old
/bin/busybox cat /proc/mounts; /bin/busybox ls /old | /bin/busybox wc -l; echo made > /made'
ls /tmp/seen | wc -l; grep -c seen /proc/mounts; cat /tmp/c/made
test "$(unshare -m readlink /proc/self/ns/mnt)" != "$(readlink /proc/self/ns/mnt)" && echo apart; true
`;
  assert.equal(
    await run(root, ["sh", "-c", CONTAINED], "/bin/sh"),
    "f\nbin\nlib\nold\nproc\nf\n" +
      "tmpfs / tmpfs rw,nosuid,nodev,relatime 0 0\nproc /proc proc rw,relatime 0 0\n0\n0\n0\nmade\napart\n"
  );
  console.log("  ok unshare -m gives a shell mounts of its own; pivot_root makes a directory its root");

  // Control groups by the shell: mkdir makes one, a pid written to cgroup.procs moves a shell
  // in, and pids.max stops its fork.
  const GROUPS = `cd /sys/fs/cgroup; cat cgroup.controllers; echo "+pids +memory +cpu" > cgroup.subtree_control
mkdir job; cat job/cgroup.controllers job/pids.max job/cgroup.events; cat /proc/self/cgroup
sh -c 'echo $$ > /sys/fs/cgroup/job/cgroup.procs; cat /proc/self/cgroup
grep populated /sys/fs/cgroup/job/cgroup.events; echo 1 > /sys/fs/cgroup/job/pids.max; cat /proc/self/cgroup 2>&1; true'
grep populated job/cgroup.events; rmdir job; ls | grep -c job; grep -c "^cgroup2 /sys/fs/cgroup " /proc/mounts; true
`;
  assert.equal(
    await run(root, ["sh", "-c", GROUPS], "/bin/sh"),
    "cpu memory pids\ncpu memory pids\nmax\npopulated 0\nfrozen 0\n0::/\n0::/job\n" +
      "populated 1\nsh: can't fork: Resource temporarily unavailable\npopulated 0\n0\n1\n"
  );
  console.log("  ok a control group is made with mkdir, takes a shell in, and stops the fork over pids.max");
  assert.equal(await run(root, ["sh", "-c", HELD_BACK], "/bin/sh"), HELD_BACK_OUTPUT);
  console.log("  ok a program over memory.max is killed, and one over cpu.max waits for its next period");

  // A filesystem in a file: mke2fs of e2fsprogs makes an ext4 and an ext2 image of a tree, and
  // mount puts each on a directory through a loop device, which umount frees: one to write, as
  // elf-ext.test.ts does at length, and one to read. An
  // image with what came after ext2 is not mounted as ext2.
  const IMAGES = `export PATH=$PATH:/sbin:/usr/sbin
mkdir -p /tmp/tree/sub /mnt/img; echo hello > /tmp/tree/hello; seq 1 20000 > /tmp/tree/sub/nums; ln -s hello /tmp/tree/link
mke2fs -q -t ext4 -d /tmp/tree /tmp/e4.img 2M >/dev/null 2>&1; mount /tmp/e4.img /mnt/img 2>&1
ls /mnt/img; cat /mnt/img/link; md5sum < /mnt/img/sub/nums; seq 1 20000 | md5sum; grep /mnt/img /proc/mounts
echo x > /mnt/img/new; cat /mnt/img/new; losetup -a; umount /mnt/img; losetup -a | wc -l
mke2fs -q -t ext2 -d /tmp/tree /tmp/e2.img 1M >/dev/null 2>&1; mount -t ext4 -o ro,loop /tmp/e2.img /mnt/img
wc -l < /mnt/img/sub/nums; grep /mnt/img /proc/mounts; umount /mnt/img
mount -t ext2 -o ro /tmp/e4.img /mnt/img; ls /mnt/img | wc -l; losetup -a | wc -l; true
`;
  assert.equal(
    await run(root, ["sh", "-c", IMAGES], "/bin/sh"),
    "hello\nlink\nlost+found\nsub\nhello\n" +
      "e071f707df7bbeee2a6a1eb48011ddd0  -\ne071f707df7bbeee2a6a1eb48011ddd0  -\n" +
      "/dev/loop0 /mnt/img ext4 rw,relatime 0 0\nx\n" +
      "/dev/loop0: 0 /tmp/e4.img\n0\n20000\n/dev/loop0 /mnt/img ext4 ro,relatime 0 0\n" +
      "mount: mounting /dev/loop0 on /mnt/img failed: Invalid argument\n0\n0\n"
  );
  console.log("  ok mke2fs makes ext4 and ext2 images, and mount shows each through a loop device");

  // A tmpfs of eight megabytes: dd fills it and is told so, and df shows what there is; then
  // what is deleted can be written again. Memory files have an end without any option too.
  const FILLED = `mkdir /tmp/full; mount -t tmpfs -o size=8m,nr_inodes=5 none /tmp/full; cd /tmp/full
dd if=/dev/zero of=f bs=64k 2>&1 | head -n 3; df -k . | tail -n 1 | xargs; echo more > g; mkdir a b c 2>&1
df -i . | tail -n 1 | xargs; dd if=/dev/zero of=f bs=64k count=9 conv=notrunc 2>&1 | head -n 1
rm f; df -k . | tail -n 1 | xargs; echo more > g; cat g; grep /tmp/full /proc/mounts
mount -o remount,size=1m .; df -k . | tail -n 1 | xargs; cd /; umount /tmp/full; rmdir /tmp/full
`;
  assert.equal(
    await run(root, ["sh", "-c", FILLED], "/bin/sh"),
    "dd: error writing 'f': No space left on device\n129+0 records in\n128+0 records out\n" +
      "none 8192 8192 0 100% /tmp/full\nsh: write error: No space left on device\n" +
      "mkdir: can't create directory 'c': No space left on device\nnone 5 5 0 100% /tmp/full\n9+0 records in\n" +
      "none 8192 0 8192 0% /tmp/full\nmore\nnone /tmp/full tmpfs rw,relatime,size=8192k,nr_inodes=5 0 0\n" +
      "none 1024 4 1020 0% /tmp/full\n"
  );
  console.log("  ok dd fills a tmpfs up to its size, df shows it, and what is deleted is free again");

  // The same with a squashfs, the image a distribution is often shipped as, of each compression
  // that is read; of another mount says so.
  const SQUASHED = `export PATH=$PATH:/sbin:/usr/sbin; echo more > /tmp/tree/more; chmod 4750 /tmp/tree/hello
for c in gzip zstd lz4 xz; do
  mksquashfs /tmp/tree /tmp/$c.img -comp $c -quiet -no-progress > /dev/null 2>&1
  mount -t squashfs -o loop,ro /tmp/$c.img /mnt/img || continue
  ls /mnt/img | xargs; cat /mnt/img/link; md5sum < /mnt/img/sub/nums; stat -c '%a %s' /mnt/img/hello
  grep /mnt/img /proc/mounts; echo x > /mnt/img/new; umount /mnt/img
done; losetup -a | wc -l; true
`;
  const squashed =
    "hello link more sub\nhello\ne071f707df7bbeee2a6a1eb48011ddd0  -\n4750 6\n" +
    "/dev/loop0 /mnt/img squashfs ro,relatime 0 0\nsh: can't create /mnt/img/new: Read-only file system\n";
  assert.equal(
    await run(root, ["sh", "-c", SQUASHED], "/bin/sh"),
    `${squashed.repeat(3)}mount: mounting /dev/loop0 on /mnt/img failed: Invalid argument\n0\n`
  );
  console.log("  ok mksquashfs makes images with gzip, zstd and lz4, and mount shows each, read-only");

  started = performance.now();
  assert.equal(await run(root, ["sh", "-c", LAYERS], "/bin/sh"), LAYERS_OUTPUT);
  console.log(
    `  ok layers that tar unpacked are mounted as an overlay, and its changes are as Linux stores them (${Math.round(performance.now() - started)} ms)`
  );

  // ipcs lists what System V IPC holds, by the commands that walk every object; a new IPC
  // namespace has none of it, and ipcrm removes by key.
  // A PID namespace: the shell in it is pid 1 and sees only what is in it, and busybox's init
  // boots as pid 1, runs its inittab, adopts an orphan and goes down by its own poweroff.
  const NUMBERED = `unshare -p -f --mount-proc sh -c 'ls /proc > /tmp/pids; echo "pid $$ of $PPID, $(grep -c "^[0-9]" /tmp/pids) seen"; kill -9 1; sleep 3 & echo "then $!"; ps -o pid,ppid,comm | grep sleep'
cat > /etc/inittab <<'X'
::sysinit:/bin/sh -c 'echo "sysinit by $PPID" >> /tmp/init.log'
::wait:/bin/sh -c '(sleep 1; echo "an orphan of $PPID" >> /tmp/init.log) &'
::once:/bin/sh -c 'sleep 2; echo "halt asked" >> /tmp/init.log; busybox poweroff'
::shutdown:/bin/sh -c 'echo "going down" >> /tmp/init.log'
X
unshare -p -f --mount-proc /sbin/init > /dev/null 2>&1 < /dev/null; echo "init ended: $?"; cat /tmp/init.log; rm /etc/inittab; true`;
  assert.equal(
    await run(root, ["sh", "-c", NUMBERED], "/bin/sh"),
    "pid 1 of 0, 2 seen\nthen 4\n    4     1 sleep\ninit ended: 130\nsysinit by 1\nan orphan of 1\nhalt asked\ngoing down\n"
  );
  console.log("  ok a PID namespace numbers from 1; busybox init boots in one as pid 1 and powers off");

  // The boot of a distribution: busybox's init as pid 1 of a PID namespace runs OpenRC through
  // its runlevels, which mounts what it needs, sets the host name and starts a service under
  // start-stop-daemon; rc-status sees it, and poweroff stops it and takes the namespace down.
  // The system log and cron are the distribution's own services; the log is of the group wheel,
  // which comes with a package that is not in this root.
  const BOOTED = `export PATH=$PATH:/sbin:/usr/sbin; touch /etc/fstab; echo box > /etc/hostname
grep -q ^wheel: /etc/group || echo wheel:x:10:root >> /etc/group
cat > /etc/init.d/ticker <<'X'
#!/sbin/openrc-run
description="writes a line every second"
command="/bin/sh"
command_args="-c 'while :; do echo tick >> /tmp/ticks; sleep 1; done'"
command_background=true
pidfile="/run/ticker.pid"
depend() { need localmount; }
X
chmod +x /etc/init.d/ticker
for s in procfs devfs sysfs; do rc-update -q add $s sysinit; done
for s in hostname bootmisc localmount; do rc-update -q add $s boot; done
rc-update -q add syslog boot; rc-update -q add crond default
mkdir -p /etc/crontabs /var/spool/cron /var/log; ln -sfn /etc/crontabs /var/spool/cron/crontabs
rc-update -q add ticker default; rc-update -q add killprocs shutdown; rc-update -q add mount-ro shutdown
cat > /etc/inittab <<'X'
::sysinit:/sbin/openrc sysinit
::sysinit:/sbin/openrc boot
::wait:/sbin/openrc default
::once:/bin/sh -c 'sleep 3; rc-status default > /tmp/status 2>&1; rc-service ticker status >> /tmp/status 2>&1; hostname >> /tmp/status; logger -t boot up; rc-service crond restart > /dev/null 2>&1; rc-service crond status >> /tmp/status 2>&1; rc-service syslog stop > /dev/null 2>&1; rc-service syslog status >> /tmp/status 2>&1; grep -c "boot: up" /var/log/messages >> /tmp/status; busybox poweroff'
::shutdown:/sbin/openrc shutdown
X
unshare -p -f -u -m --mount-proc /sbin/init > /tmp/boot.log 2>&1 < /dev/null; echo "init ended: $?"
grep -E "is starting up|Setting hostname|(Starting|Stopping) ticker|Killing remaining|poweroff" /tmp/boot.log | tr -d '\\r' | sed -e 's/^ *\\** *//' -e 's/ Linux.*//'
tr -s ' ' < /tmp/status; test -s /tmp/ticks && echo ticked; hostname | grep -c box
ps -o comm | grep -c sleep; rm /etc/inittab /etc/fstab; true`;
  assert.equal(
    await run(root, ["sh", "-c", BOOTED], "/bin/sh"),
    "init ended: 130\nOpenRC 0.54 is starting up\nSetting hostname ... [ ok ]\nStarting ticker ... [ ok ]\n" +
      "Stopping ticker ... [ ok ]\nKilling remaining processes ... [ ok ]\nRequesting system poweroff\n" +
      "Runlevel: default\n crond [ started ]\n ticker [ started ]\n * status: started\nbox\n" +
      " * status: started\n * status: stopped\n1\nticked\n0\n0\n"
  );
  console.log("  ok busybox init boots OpenRC as pid 1: runlevels, a service started and stopped, poweroff");

  // A program built here against liburing, as the distribution packages it, uses io_uring.
  const RINGS = `cat > /tmp/ur.c <<'X'
#include <liburing.h>
#include <stdio.h>
#include <unistd.h>
int main(void) {
  struct io_uring ring;
  int r = io_uring_queue_init(8, &ring, 0);
  printf("queue_init: %d\\n", r);
  int p[2];
  if (pipe(p)) return 1;
  char buf[16] = {0};
  struct io_uring_sqe *s = io_uring_get_sqe(&ring);
  io_uring_prep_write(s, p[1], "liburing", 8, 0);
  io_uring_sqe_set_data64(s, 1);
  s = io_uring_get_sqe(&ring);
  io_uring_prep_read(s, p[0], buf, sizeof buf, 0);
  io_uring_sqe_set_data64(s, 2);
  r = io_uring_submit_and_wait(&ring, 2);
  printf("submitted: %d\\n", r);
  struct io_uring_cqe *c;
  for (int i = 0; i < 2; i++) {
    io_uring_wait_cqe(&ring, &c);
    printf("  %llu: %d\\n", (unsigned long long)c->user_data, c->res);
    io_uring_cqe_seen(&ring, c);
  }
  printf("read: %s\\n", buf);
  struct __kernel_timespec ts = {0, 10000000};
  r = io_uring_wait_cqe_timeout(&ring, &c, &ts);
  printf("wait with a timeout: %d\\n", r);
  s = io_uring_get_sqe(&ring);
  io_uring_prep_timeout(s, &ts, 0, 0);
  io_uring_sqe_set_data64(s, 3);
  r = io_uring_submit(&ring);
  io_uring_wait_cqe(&ring, &c);
  printf("a timeout: submitted %d\\n  %llu: %d\\n", r, (unsigned long long)c->user_data, c->res);
  io_uring_cqe_seen(&ring, c);
  s = io_uring_get_sqe(&ring);
  io_uring_prep_read(s, p[0], buf, sizeof buf, 0);
  io_uring_sqe_set_data64(s, 4);
  r = io_uring_submit(&ring);
  int peeked = io_uring_peek_cqe(&ring, &c);
  if (write(p[1], "x", 1) != 1) return 1;
  io_uring_wait_cqe(&ring, &c);
  printf("a read that waits: submitted %d, peek %d\\n  %llu: %d\\n", r, peeked, (unsigned long long)c->user_data, c->res);
  io_uring_cqe_seen(&ring, c);
  struct io_uring_probe *probe = io_uring_get_probe_ring(&ring);
  printf("probe: read %d, accept %d, a made-up operation %d\\n", io_uring_opcode_supported(probe, IORING_OP_READ), io_uring_opcode_supported(probe, IORING_OP_ACCEPT), io_uring_opcode_supported(probe, 200));
  io_uring_free_probe(probe);
  io_uring_queue_exit(&ring);
  printf("exit\\n");
  return 0;
}
X
gcc -O1 -D_GNU_SOURCE -o /tmp/ur /tmp/ur.c -luring && /tmp/ur; true`;
  assert.equal(
    await run(root, ["sh", "-c", RINGS], "/bin/sh"),
    "queue_init: 0\nsubmitted: 2\n  1: 8\n  2: 8\nread: liburing\nwait with a timeout: -62\n" +
      "a timeout: submitted 1\n  3: -62\na read that waits: submitted 1, peek -11\n  4: 1\n" +
      "probe: read 1, accept 1, a made-up operation 0\nexit\n"
  );
  console.log("  ok gcc builds a program against liburing, which reads, writes, waits and times out through a ring");

  // fio keeps many reads and writes of a file under way, and checks what it reads.
  const FIO = `cd /tmp
try() {
  name=$1; shift
  fio --name=$name --filename=/tmp/fio.data --size=512k --bs=4k --rw=randrw --iodepth=16 --verify=crc32c \\
    --verify_fatal=1 --thread "$@" > /tmp/fio.out 2>&1
  echo "$name: $?, $(grep -c 'err= 0' /tmp/fio.out) without an error"
  grep -q 'err= 0' /tmp/fio.out || cat /tmp/fio.out
  rm -f /tmp/fio.data
}
try rings --ioengine=io_uring
try registered --ioengine=io_uring --fixedbufs=1 --registerfiles=1
try polled --ioengine=io_uring --sqthread_poll=1
try aio --ioengine=libaio
true`;
  assert.equal(
    await run(root, ["sh", "-c", FIO], "/bin/sh"),
    ["rings", "registered", "polled", "aio"].map((name) => `${name}: 0, 1 without an error\n`).join("")
  );
  console.log("  ok fio reads, writes and verifies a file through io_uring, its registered buffers and files, and AIO");

  const IPCS = `cat > /tmp/mk.c <<'X'
#include <sys/ipc.h>
#include <sys/msg.h>
#include <sys/sem.h>
#include <sys/shm.h>
int main(void) {
  struct { long type; char text[5]; } message = {1, "hello"};
  int queue = msgget(0x11, IPC_CREAT | 0644);
  msgsnd(queue, &message, 5, 0);
  return semget(0x22, 3, IPC_CREAT | 0600) < 0 || shmget(0x33, 8192, IPC_CREAT | 0640) < 0;
}
X
gcc /tmp/mk.c -o /tmp/mk && /tmp/mk
ipcs | awk '/^0x/ { print $1, $3, $4, $5, $6 }'
ipcs -u | grep -E 'used space|pages allocated|allocated semaphores'
unshare -i ipcs | grep -c '^0x'
ipcrm -Q 0x11 -S 0x22 -M 0x33; ipcs | grep -c '^0x'; true
`;
  assert.equal(
    await run(root, ["sh", "-c", IPCS], "/bin/sh"),
    "0x00000011 root 644 5 1\n0x00000033 root 640 8192 0\n0x00000022 root 600 3 \n" +
      "used space = 5 bytes\npages allocated 2\nallocated semaphores = 3\n0\n0\n"
  );
  console.log("  ok ipcs lists the queues, segments and sets with what they hold; ipcrm removes them");

  // What the tools of administration read: the interfaces, /proc/sys, /proc/net and /sys.
  assert.equal(
    await run(
      machine,
      [
        "sh",
        "-c",
        "/sbin/ip -o addr | awk '{print $2, $3, $4}'; /sbin/ifconfig | grep -c 'RX packets'; /sbin/sysctl -n kernel.ostype net.core.somaxconn; " +
          'mount | grep -c \'^sysfs on /sys\'; test "0-$(($(nproc) - 1))" = "$(cat /sys/devices/system/cpu/online)" && echo counted'
      ],
      "/bin/sh"
    ),
    `lo inet 127.0.0.1/8
lo inet6 ::1/128
eth0 inet 10.0.2.15/24
eth0 inet6 fd00::15/64
2
Linux
4096
1
counted
`
  );
  console.log("  ok ip, ifconfig and sysctl show the interfaces and the kernel's settings; /sys counts the CPUs");

  // A set-user-ID program: root compiles one and marks it, and a user who runs it is root in it.
  await run(root, ["sh", "-c", `cat > /tmp/who.c <<'EOF'\n${WHO}EOF\n${MARKED}`], "/bin/sh");
  assert.equal(
    await run(machine, ["sh", "-c", "KEPT=yes /usr/local/bin/who; KEPT=yes /tmp/who"], "/bin/sh"),
    `user 1000 as 0, secure 1, the variable is not trusted
writes where root does: yes
user 1000 as 1000, secure 0, the variable is yes
writes where root does: no
`
  );
  console.log("  ok a set-user-ID program runs as root for a user, and not from a nosuid mount");

  // A container runtime: crun makes what it makes for podman of a bundle, for root with a control
  // group and a program that says which devices it may use, and for a user without.
  started = performance.now();
  const terminalProgram = `cat > /tmp/pty.c <<'EOF'\n${ON_A_TERMINAL}EOF\ngcc -o /tmp/on-a-terminal /tmp/pty.c`;
  await run(root, ["sh", "-c", terminalProgram], "/bin/sh");
  const managed = `B=/tmp/bundle; SPEC=\n${BUNDLE}${MANAGED}`;
  assert.equal(await run(root, ["sh", "-c", managed], "/bin/sh"), BUNDLE_OUTPUT + MANAGED_OUTPUT);
  const rootless = `B=/tmp/mine; SPEC=--rootless\n${BUNDLE}${ROOTLESS_MANAGED}`;
  const [, unprivileged] = await Promise.all([
    run(root, ["sh", "-c", DELEGATED], "/bin/sh"),
    run(machine, ["sh", "-c", rootless], "/bin/sh")
  ]);
  assert.equal(unprivileged, BUNDLE_OUTPUT + ROOTLESS_MANAGED_OUTPUT);
  console.log(
    `  ok crun runs a bundle for root and for a user, on a terminal too; starts, enters, limits, pauses and ends one (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["sh", "-c", ROOTLESS], "/bin/sh"), ROOTLESS_OUTPUT);
  assert.equal(await run(machine, ["sh", "-c", OWN_NETWORK], "/bin/sh"), OWN_NETWORK_OUTPUT);
  assert.equal(await run(root, ["sh", "-c", VETH], "/bin/sh"), "inner lo\nover the pair\neth0 lo\n");
  console.log(
    `  ok a user's containers by unshare and bubblewrap, and network namespaces alone and joined by a veth pair (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(root, ["sh", "-c", NETWORKS], "/bin/sh"), NETWORKS_OUTPUT);
  assert.equal(await run(root, ["sh", "-c", TUNNELS], "/bin/sh"), TUNNELS_OUTPUT);
  console.log(
    `  ok networks by ip netns: a bridge, routes, nft's filter and addresses, and slirp4netns at a tap interface (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(root, ["sh", "-c", LINKS], "/bin/sh"), LINKS_OUTPUT);
  const through = (await run(machine, ["sh", "-c", PASTA], "/bin/sh")).split("\n");
  assert.deepEqual(through, [through[0], "10.0.2.15/24", through[0], through[0], ""]);
  console.log(
    `  ok tcpdump and arping at a link, a VLAN and a macvlan on it, iptables, and pasta for a user (${Math.round(performance.now() - started)} ms)`
  );

  // The wall clock is this machine's own: root sets it, and everyone and every new file is of that time.
  // Last, so that nothing above is dated by it.
  assert.equal(
    await run(machine, ["sh", "-c", "date -u -s '2001-02-03 04:05:06' 2>&1; echo $?"], "/bin/sh"),
    "date: can't set date: Operation not permitted\nSat Feb  3 04:05:06 UTC 2001\n0\n"
  );
  await run(root, ["date", "-u", "-s", "2001-02-03 04:05:06"], "/bin/date");
  assert.equal(
    await run(
      machine,
      ["sh", "-c", "date -u +%Y-%m-%dT%H:%M; touch /tmp/dated; date -u -r /tmp/dated +%Y-%m-%d"],
      "/bin/sh"
    ),
    "2001-02-03T04:05\n2001-02-03\n"
  );
  console.log("  ok root sets the date with date -s; a user cannot, and sees the new one");
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("a distribution's root file system at /: busybox, gcc, make, git and vim of Alpine Linux as packaged");
