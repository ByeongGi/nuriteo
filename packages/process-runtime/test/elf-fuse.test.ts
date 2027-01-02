/**
 * Servers of files as Alpine Linux packages them, which the kernel asks through `/dev/fuse`:
 * squashfuse over an image, fuse2fs (of libfuse 2) over an ext4 image that is written and then
 * checked, fuse-overlayfs over directories, and sshfs over the OpenSSH server of the same
 * machine. As root, as a user by way of `fusermount3`, and as root of a user namespace.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, FUSE_ROOT } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR=/tmp"];

const SETUP = `cat >> /etc/passwd <<E
root:x:0:0:root:/root:/bin/sh
sshd:x:22:22:sshd:/dev/null:/sbin/nologin
E
grep -q ^user: /etc/passwd || echo 'user:x:1000:1000:user:/home/user:/bin/sh' >> /etc/passwd
grep -q ^user: /etc/group || echo 'user:x:1000:' >> /etc/group
echo 'sshd:x:22:' >> /etc/group
ln -sf /proc/mounts /etc/mtab
mkdir -p /root /var/empty /home/user /mnt/m /var/src/d; chown 1000:1000 /home/user; chmod 755 /home/user
echo one > /var/src/one; seq 1 50000 > /var/src/d/numbers; ln -s d/numbers /var/src/link
mksquashfs /var/src /var/sq.img -quiet -no-progress > /dev/null
ls -l /dev/fuse | cut -c1-10; grep fuse /proc/filesystems`;
const SETUP_OUTPUT = `crw-rw-rw-
nodev\tfuse
\tfuseblk
`;

/** An image read by a program: by both of its ways to serve, and by the name of its type. */
const SQUASHFUSE = `cd /mnt
for serve in squashfuse squashfuse_ll; do
  $serve /var/sq.img m; echo "$serve: $?"
  grep /mnt/m /proc/mounts; find m | sort; cat m/one; stat -c '%s %a %F' m/link m/d; readlink m/link
  cmp m/link /var/src/d/numbers && echo the same bytes
  touch m/new; rm m/one
  (cd m; umount /mnt/m 2> /dev/null || echo in use); umount m; echo "umount: $?"; ls m
done`;
const SQUASHFUSE_OUTPUT = ["squashfuse", "squashfuse_ll"]
  .map(
    (name) => `${name}: 0
${name} /mnt/m fuse.${name} rw,nosuid,nodev,relatime,user_id=0,group_id=0 0 0
m
m/d
m/d/numbers
m/link
m/one
one
9 777 symbolic link
0 755 directory
d/numbers
the same bytes
touch: m/new: Read-only file system
rm: can't remove 'm/one': Function not implemented
in use
umount: 0
`
  )
  .join("");

/** An ext4 image written through its server, which e2fsck finds whole. */
const FUSE2FS = `truncate -s 8M /var/e.img; mke2fs -q -t ext4 -O ^has_journal /var/e.img
cd /mnt; fuse2fs /var/e.img m -o fakeroot; echo "fuse2fs: $?"
echo hello > m/a; mkdir m/d; mv m/a m/d/b; ln -s d/b m/l; cat m/l; ln m/d/b m/h; chmod 600 m/h
stat -c '%h %s %a' m/d/b; setfattr -n user.x -v y m/h; getfattr --only-values -n user.x m/h; echo
seq 1 30000 > m/n; cmp m/n /var/src/d/numbers 2>&1 | grep -c EOF; truncate -s 5 m/n; stat -c %s m/n; echo 6 >> m/n; wc -c < m/n
rmdir m/d; rm m/h m/n; ls m; umount m; echo "umount: $?"
for t in $(seq 50); do pgrep fuse2fs > /dev/null || break; sleep 0.1; done
e2fsck -fn /var/e.img > /tmp/e2fsck 2>&1; echo "e2fsck: $?"`;
const FUSE2FS_OUTPUT = `fuse2fs: 0
hello
2 6 600
y
1
5
7
rmdir: 'm/d': Directory not empty
d
l
lost+found
umount: 0
e2fsck: 0
`;

/** Directories over each other, with a program run from there; \`$B\` is where they are. */
const OVERLAY = `mkdir -p $B/lower/sub $B/upper $B/work $B/m; cd $B
echo low > lower/f; echo gone > lower/g; echo s > lower/sub/s
fuse-overlayfs -o lowerdir=lower,upperdir=upper,workdir=work m 2> /dev/null; echo "fuse-overlayfs: $?"
echo more >> m/f; cat m/f lower/f; rm m/g; ls m
mkdir m/new; mv m/sub m/new/sub; cat m/new/sub/s; (umask 027; echo > m/new/masked); stat -c %a m/new/masked
printf '#!/bin/sh\\necho "a script says $1"\\n' > m/run; chmod +x m/run; m/run hello
cp /bin/busybox m/echo; cmp /bin/busybox m/echo; m/echo a program says hello
umount m; echo "umount: $?"; ls m`;
const OVERLAY_OUTPUT = `fuse-overlayfs: 0
low
more
low
f
sub
s
640
a script says hello
a program says hello
umount: 0
`;

/** What a user may: to mount by \`fusermount3\`, which is root's, for themselves alone. */
const USER = `mkdir -p ~/m; squashfuse /var/sq.img ~/m; echo "squashfuse: $?"; cat ~/m/one
grep -o 'user_id=.*' /proc/mounts; squashfuse -o allow_other /var/sq.img ~ 2>&1 | grep -c user_allow_other
umount ~/m 2> /dev/null || echo not by umount; fusermount3 -u ~/m; echo "fusermount3: $?"; ls ~/m`;
const USER_OUTPUT = `squashfuse: 0
one
user_id=1000,group_id=1000 0 0
1
not by umount
fusermount3: 0
`;

/** Files of the OpenSSH server, whose server is then killed. */
const SSHFS = `mkdir -p ~/.ssh ~/m ~/far && chmod 700 ~/.ssh
ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519; cp ~/.ssh/id_ed25519.pub ~/.ssh/authorized_keys
printf 'Host box\\n  HostName 127.0.0.1\\n  Port 2222\\n  User user\\n  StrictHostKeyChecking accept-new\\n  BatchMode yes\\n  LogLevel ERROR\\n' > ~/.ssh/config
echo far > ~/far/f; sshfs box:/home/user/far ~/m; echo "sshfs: $?"
cat ~/m/f; echo near > ~/m/g; cat ~/far/g; cp /var/src/d/numbers ~/m/n; cmp ~/far/n /var/src/d/numbers && echo the same bytes
mv ~/m/n ~/m/k; mkdir ~/m/d; chmod 600 ~/m/g; ls ~/far; stat -c '%a %U' ~/far/g; rm ~/m/k; ls ~/m
pkill -9 sshfs; for t in $(seq 50); do ls ~/m > /dev/null 2>&1 || break; sleep 0.1; done
ls ~/m 2>&1 | grep -o 'Socket not connected'; fusermount3 -u ~/m; echo "fusermount3: $?"; ls ~/m`;
const SSHFS_OUTPUT = `sshfs: 0
far
near
the same bytes
d
f
g
k
600 user
d
f
g
Socket not connected
fusermount3: 0
`;

const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs a shell script and returns what it printed; it must exit 0. */
async function run(as: Machine, script: string, env: readonly string[]): Promise<string> {
  const child = await spawn(as, ["sh", "-c", `exec 2>&1 < /dev/null\n${script}\ntrue`], { path: "/bin/sh", env });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, output);
  return output;
}

let started = performance.now();
const done = (what: string): void => {
  console.log(`  ok ${what} (${Math.round(performance.now() - started)} ms)`);
  started = performance.now();
};

try {
  const root = await asRoot(machine);
  const rootEnv = [...ENV, "HOME=/root"];
  const userEnv = [...ENV, "HOME=/home/user"];
  await installRoot(root.shell, alpineRoot(FUSE_ROOT));
  const install = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox", env: ENV });
  await wait(root, install.pid);
  assert.equal(await run(root, SETUP, rootEnv), SETUP_OUTPUT);
  done("root unpacked: servers of files, and an image for one");
  assert.equal(await run(root, SQUASHFUSE, rootEnv), SQUASHFUSE_OUTPUT);
  done("squashfuse serves an image");
  assert.equal(await run(root, FUSE2FS, rootEnv), FUSE2FS_OUTPUT);
  done("fuse2fs, of libfuse 2, writes an ext4 image that e2fsck finds whole");
  assert.equal(await run(root, OVERLAY, [...rootEnv, "B=/var/o"]), OVERLAY_OUTPUT);
  done("fuse-overlayfs puts directories over each other, and programs run from there");
  assert.equal(await run(machine, USER, userEnv), USER_OUTPUT);
  done("a user mounts with fusermount3");
  await run(root, `cat > /var/inside <<'EOF'\n${OVERLAY}\nEOF`, rootEnv);
  assert.equal(await run(machine, "unshare -Urm sh /var/inside", [...userEnv, "B=/home/user/o"]), OVERLAY_OUTPUT);
  done("fuse-overlayfs in a user namespace");
  await run(
    root,
    "ssh-keygen -A > /dev/null && /usr/sbin/sshd -p 2222 -o ListenAddress=127.0.0.1 -E /tmp/sshd.log",
    rootEnv
  );
  assert.equal(await run(machine, SSHFS, userEnv), SSHFS_OUTPUT);
  done("sshfs over the OpenSSH server, until it is killed");
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("servers of files of Alpine Linux as packaged");
