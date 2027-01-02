/**
 * Filesystems in files with the tools of a distribution: `mkfs.ext4` of e2fsprogs makes one on a
 * loop device of `losetup`, `mount` of util-linux mounts it to be written, and `fsck.ext4` finds
 * nothing wrong with what the kernel wrote. `lsblk` and `blkid` show the devices.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, EXT_ROOT } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR=/tmp"];

/** The devices, as the tools list and change them. */
const DEVICES = `mkdir -p /var/w /mnt/m /mnt/n; cd /var/w; ln -sf /proc/mounts /etc/mtab
truncate -s 16M a.img; losetup -f; d=$(losetup -f --show a.img); echo $d; losetup -n -O NAME,BACK-FILE,RO,OFFSET,SIZELIMIT
for what in getsize64 getss getbsz getro; do blockdev --$what $d; done | xargs; cat /sys/block/loop0/size
mkfs.ext4 -q -L work -U 01234567-89ab-cdef-0123-456789abcdef $d; echo "mkfs.ext4: $?"
blkid $d; blkid -o value -s TYPE a.img; lsblk -n -o NAME,MAJ:MIN,SIZE,RO,TYPE,MOUNTPOINTS $d; lsblk -n -o FSTYPE,LABEL $d
blockdev --setro $d; echo x 2> /dev/null > $d || echo "read only"; mount $d /mnt/m 2>&1; grep /mnt/m /proc/mounts
umount /mnt/m; blockdev --setrw $d; fsck.ext4 -fn $d > /dev/null 2>&1; echo "fsck.ext4: $?"`;
const DEVICES_OUTPUT = `/dev/loop0
/dev/loop0
/dev/loop0 /var/w/a.img 0     0     0
16777216 512 4096 0
32768
mkfs.ext4: 0
/dev/loop0: LABEL="work" UUID="01234567-89ab-cdef-0123-456789abcdef" BLOCK_SIZE="1024" TYPE="ext4"
ext4
loop0   7:0     16M 0 loop 
ext4 work
read only
mount: /mnt/m: WARNING: source write-protected, mounted read-only.
/dev/loop0 /mnt/m ext4 ro,relatime 0 0
fsck.ext4: 0
`;

/** An image that is used as a disk is, and whole after. */
const WRITTEN = `cd /var/w; d=/dev/loop0; mount $d /mnt/m; echo "mount: $?"; grep /mnt/m /proc/mounts
stat -f -c '%T %s' /mnt/m; lsblk -n -o NAME,MOUNTPOINTS $d; mkfs.ext4 -q $d 2>&1 | tail -n 1; cd /mnt/m
seq 1 50000 > n; md5sum < n; mkdir -p d/e; for i in $(seq 300); do echo $i > d/file-$i; done; ls d | wc -l
ln n d/hard; ln -s d/hard soft; ln -s /a/target/that/is/longer/than/sixty/bytes/so/that/it/has/a/block/of/its/own long
readlink long | wc -c; stat -c '%h %s %F' soft n; mkfifo fifo; mknod null c 1 3; echo gone > null; stat -c '%F %t %T' fifo null
setfattr -n user.a -v one n; setfattr -n user.b -v "$(seq 1 200 | xargs)" n; setfattr -x user.a n; getfattr -d n | cut -c1-20
truncate -s 1G sparse; echo end >> sparse; stat -c %s sparse; test $(du -k sparse | cut -f1) -lt 64 && echo sparse
rm d/file-1*; mv d/file-2 e; mv e d/file-3; cat d/file-3; ls d | wc -l; rmdir d 2>&1; chown 1000:100 n; chmod 2640 n
dd if=/dev/zero of=full bs=64k 2>&1 | head -n 1; rm full; cp /bin/busybox busybox; ./busybox echo run from there
exec 5<> n; rm n d/hard; echo still >&5; cd /; umount /mnt/m 2>&1; exec 5>&-; umount /mnt/m; echo "umount: $?"
fsck.ext4 -fn $d > out 2>&1; echo "fsck.ext4: $?"; mount -o ro $d /mnt/m; ls /mnt/m | xargs; ls /mnt/m/d | wc -l
cmp /bin/busybox /mnt/m/busybox && echo same; umount /mnt/m; losetup -d $d; losetup -a | wc -l`;
const WRITTEN_OUTPUT = `mount: 0
/dev/loop0 /mnt/m ext4 rw,relatime 0 0
ext2/ext3 1024
loop0 /mnt/m
/dev/loop0 is mounted; will not make a filesystem here!
c1d4ba52c72ac7bcc71ff2d6c083e684  -
301
76
1 6 symbolic link
2 288894 regular file
fifo 0 0
character special file 1 3
# file: n
user.b="1 2 3 4 5 6 

1073741828
sparse
2
190
rmdir: 'd': Directory not empty
dd: error writing 'full': No space left on device
run from there
umount: /mnt/m: target is busy.
umount: 0
fsck.ext4: 0
busybox d fifo long lost+found null soft sparse
189
same
0
`;

/** Each kind of image, mounted from its file with a loop device that comes and goes with it. */
const KINDS = `cd /var/w; touch more; for kind in "ext2" "ext3" "ext4 -b 1024" "ext4 -O ^metadata_csum,^64bit" "ext4 -O ^extents,^64bit -I 128"; do
  rm -f k.img; truncate -s 8M k.img; mkfs.$kind -q k.img; set -- $kind; mount -o loop -t $1 k.img /mnt/m || continue
  losetup -n -O BACK-FILE; (cd /mnt/m; mkdir a; for i in $(seq 200); do echo $i > a/a-long-name-of-a-file-$i; done
  seq 1 9000 > a/n; rm a/*7; mv a b; ln b/n c; truncate -s 100 c; sync); umount /mnt/m; losetup -a | wc -l
  fsck.$1 -fn k.img > out 2>&1; echo "$kind: $?"; debugfs -R 'cat b/a-long-name-of-a-file-99' k.img 2> /dev/null
done`;
const KINDS_OUTPUT = `/var/w/k.img
0
ext2: 0
99
/var/w/k.img
0
ext3: 0
99
/var/w/k.img
0
ext4 -b 1024: 0
99
/var/w/k.img
0
ext4 -O ^metadata_csum,^64bit: 0
99
128-byte inodes cannot handle dates beyond 2038 and are deprecated
/var/w/k.img
0
ext4 -O ^extents,^64bit -I 128: 0
99
`;

/** The flags of `chattr`, which the image keeps. */
const FLAGS = `cd /var/w; rm -f k.img; truncate -s 8M k.img; mkfs.ext4 -q k.img; mount -o loop k.img /mnt/m; cd /mnt/m; mkdir d; echo a > i; echo b > a
chattr +i i; chattr +a a; chattr +d d; echo x > d/f; echo c >> a; lsattr . d | sort -k 2; lsattr -d d; echo x >> i; rm i 2>&1; echo x > a; cat a
stat -c %s i; cd /; umount /mnt/m; fsck.ext4 -fn /var/w/k.img > /dev/null 2>&1; echo "fsck.ext4: $?"
mount -o loop /var/w/k.img /mnt/m; lsattr /mnt/m/i /mnt/m/a; rm /mnt/m/i 2>&1; chattr -i /mnt/m/i; rm /mnt/m/i; echo "rm: $?"; umount /mnt/m; rm /var/w/k.img`;
const FLAGS_OUTPUT = `-----a--------e------- ./a
------d-------e------- ./d
----i---------e------- ./i
--------------e------- ./lost+found
------d-------e------- d/f
------d-------e------- d
sh: can't create i: Operation not permitted
rm: cannot remove 'i': Operation not permitted
sh: can't create a: Operation not permitted
b
c
2
fsck.ext4: 0
----i---------e------- /mnt/m/i
-----a--------e------- /mnt/m/a
rm: cannot remove '/mnt/m/i': Operation not permitted
rm: 0
`;

/**
 * What is not mounted, or not written, and what is asked of a filesystem that is there. Linux differs
 * in one answer: it replays the journal, where the image is only read here, and with `noload`.
 */
const REFUSED = `cd /var/w; rm -f k.img; truncate -s 8M k.img; mount -o loop k.img /mnt/m 2>&1 | sed 's/loop[0-9]*/loopN/g'
mkfs.ext4 -q k.img; mount -o loop,ro k.img /mnt/m; touch /mnt/m/x 2>&1; mount -o remount,rw /mnt/m; echo "remount: $?"
touch /mnt/m/x; mount -o remount,ro /mnt/m; ls /mnt/m | xargs; umount /mnt/m; losetup -a | wc -l
debugfs -w -R 'feature needs_recovery' k.img > /dev/null 2>&1; mount -o loop k.img /mnt/m 2> /dev/null; echo "a journal to replay: $?"
mount -o loop,ro,noload k.img /mnt/m; ls /mnt/m | xargs; umount /mnt/m; fsck.ext4 -fy k.img > /dev/null 2>&1; echo "fsck.ext4: $?"
d=$(losetup -f --show -o 1048576 --sizelimit 4194304 k.img); mkfs.ext2 -q $d; mount $d /mnt/m; echo in > /mnt/m/f; mount $d /mnt/n
cat /mnt/n/f; umount /mnt/m /mnt/n; fsck.ext2 -fn $d > /dev/null 2>&1; echo "fsck.ext2: $?"; losetup -d $d
mount -o loop,offset=1048576 k.img /mnt/m; cat /mnt/m/f; umount /mnt/m`;
const REFUSED_OUTPUT = `mount: /mnt/m: wrong fs type, bad option, bad superblock on /dev/loopN, missing codepage or helper program, or other error.
       dmesg(1) may have more information after failed mount system call.
touch: /mnt/m/x: Read-only file system
mount: /mnt/m: cannot remount /dev/loop0 read-write, is write-protected.
       dmesg(1) may have more information after failed mount system call.
remount: 32
touch: /mnt/m/x: Read-only file system
lost+found
0
a journal to replay: 32
lost+found
fsck.ext4: 0
in
fsck.ext2: 0
in
`;

const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs a shell script and returns what it printed; it must exit 0. */
async function run(as: Machine, script: string): Promise<string> {
  const child = await spawn(as, ["sh", "-c", `exec 2>&1 < /dev/null\n${script}\ntrue`], { path: "/bin/sh", env: ENV });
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
  await installRoot(root.shell, alpineRoot(EXT_ROOT));
  const install = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox", env: ENV });
  await wait(root, install.pid);
  done("root unpacked: the tools of e2fsprogs and util-linux");
  assert.equal(await run(root, DEVICES), DEVICES_OUTPUT);
  done("mkfs.ext4 writes a loop device, which losetup, blkid and lsblk show");
  assert.equal(await run(root, WRITTEN), WRITTEN_OUTPUT);
  done("an ext4 image is used as a disk is, and fsck.ext4 finds it whole");
  assert.equal(await run(root, KINDS), KINDS_OUTPUT);
  done("mount -o loop writes ext2, ext3 and ext4 images of each make");
  assert.equal(await run(root, FLAGS), FLAGS_OUTPUT);
  done("chattr's flags are kept in the image and forbid what they do");
  assert.equal(await run(root, REFUSED), REFUSED_OUTPUT);
  done("what is read-only, damaged or within a file is mounted as it may be");
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("ext images on loop devices with the tools of Alpine Linux as packaged");
