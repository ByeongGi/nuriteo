//! The boot namespace: mounts, device nodes, `/etc`, and the user's home directory.
//!
//! Seeding only adds what is missing, so a persistent root keeps every change made to it,
//! seeded files included, and a newer seed list adds its new entries on the next boot.
//! Mountpoints stay in the root store; what is mounted on them is fresh every boot.

use system_storage::FileStore;

use super::procfs::{Fixed, ProcNode};
use super::{Backing, DevNumber, Fs, InodeId, Kind, Vfs, Vnode};
use crate::abi::{Errno, Timespec};
use crate::task::Cred;

/// A seed entry could not be placed; the root store holds something in its way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SeedError {
    /// The seed path.
    pub path: &'static str,
    /// Why it failed.
    pub errno: Errno,
}

impl std::fmt::Display for SeedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "cannot seed {}: {:?}", self.path, self.errno)
    }
}

impl std::error::Error for SeedError {}

/// One entry of the boot tree, created in order.
#[derive(Clone)]
enum Seed {
    /// A directory, its mode, and the user it belongs to, whose group has the same number.
    Dir(&'static str, u32, u32),
    Mount(&'static str, Fs, u32),
    File(&'static str, u32, &'static [u8]),
    Symlink(&'static str, &'static str),
    Device(&'static str, u32, u32),
    /// A block device, which only root reads and writes.
    Block(&'static str, u32, u32),
}

/// tzdata 2026f `UTC` in TZif v2 slim form (an empty version 1 block). The tz database is in
/// the public domain. Other zones are not seeded: the common ones cost 0.2 to 2.4 KiB each.
const ZONEINFO_UTC: &[u8] = include_bytes!("zoneinfo/UTC");

const PASSWD: &str = "root:x:0:0:root:/root:/bin/sh\n\
user:x:1000:1000:user:/home/user:/bin/sh\n\
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n";

const GROUP: &str = "root:x:0:\nuser:x:1000:\nnogroup:x:65534:\n";

const HOSTS: &str = "127.0.0.1\tlocalhost\n\
::1\tlocalhost ip6-localhost ip6-loopback\n\
127.0.1.1\tnuriteo\n";

const RESOLV_CONF: &str = "nameserver 127.0.0.1\n";

const OS_RELEASE: &str = "NAME=\"NURITEO\"\n\
ID=nuriteo\n\
PRETTY_NAME=\"NURITEO\"\n\
VERSION_ID=\"1\"\n";

/// Who owns the directories of the boot tree.
const ROOT: u32 = 0;
const USER: u32 = 1000;

/// The boot tree. Every file and directory not owned by `user` is root's, as on Linux.
const SEED: &[Seed] = &[
    Seed::Dir("/tmp", 0o755, ROOT),
    Seed::Mount("/tmp", Fs::Memfs(Backing::Memory), 0o1777),
    Seed::Dir("/dev", 0o755, ROOT),
    Seed::Mount("/dev", Fs::Devtmpfs, 0o755),
    Seed::Device("/dev/null", 1, 3),
    Seed::Device("/dev/zero", 1, 5),
    Seed::Device("/dev/full", 1, 7),
    Seed::Device("/dev/random", 1, 8),
    Seed::Device("/dev/urandom", 1, 9),
    Seed::Device("/dev/tty", 5, 0),
    Seed::Device("/dev/console", 5, 1),
    Seed::Device("/dev/ptmx", 5, 2),
    Seed::Device("/dev/loop-control", 10, 237),
    Seed::Device("/dev/userfaultfd", 10, 126),
    Seed::Device("/dev/fuse", 10, 229),
    Seed::Dir("/dev/net", 0o755, ROOT),
    Seed::Device("/dev/net/tun", 10, 200),
    Seed::Block("/dev/loop0", 7, 0),
    Seed::Block("/dev/loop1", 7, 1),
    Seed::Block("/dev/loop2", 7, 2),
    Seed::Block("/dev/loop3", 7, 3),
    Seed::Block("/dev/loop4", 7, 4),
    Seed::Block("/dev/loop5", 7, 5),
    Seed::Block("/dev/loop6", 7, 6),
    Seed::Block("/dev/loop7", 7, 7),
    Seed::Dir("/dev/pts", 0o755, ROOT),
    // As of a devpts mounted with `ptmxmode=666`: a container has `/dev/ptmx` a link to it.
    Seed::Device("/dev/pts/ptmx", 5, 2),
    // Where libc keeps POSIX shared memory and named semaphores: anyone's to write, as `/tmp`.
    Seed::Dir("/dev/shm", 0o1777, ROOT),
    Seed::Symlink("/dev/fd", "/proc/self/fd"),
    Seed::Symlink("/dev/stdin", "/proc/self/fd/0"),
    Seed::Symlink("/dev/stdout", "/proc/self/fd/1"),
    Seed::Symlink("/dev/stderr", "/proc/self/fd/2"),
    Seed::Dir("/proc", 0o555, ROOT),
    Seed::Mount("/proc", Fs::Proc, 0o555),
    Seed::Dir("/sys", 0o555, ROOT),
    Seed::Mount("/sys", Fs::Sysfs, 0o555),
    Seed::Dir("/etc", 0o755, ROOT),
    Seed::File("/etc/passwd", 0o644, PASSWD.as_bytes()),
    Seed::File("/etc/group", 0o644, GROUP.as_bytes()),
    Seed::File("/etc/hosts", 0o644, HOSTS.as_bytes()),
    Seed::File("/etc/hostname", 0o644, b"nuriteo\n"),
    Seed::File("/etc/resolv.conf", 0o644, RESOLV_CONF.as_bytes()),
    Seed::File("/etc/os-release", 0o644, OS_RELEASE.as_bytes()),
    Seed::Dir("/bin", 0o755, ROOT),
    Seed::Dir("/usr", 0o755, ROOT),
    Seed::Dir("/usr/bin", 0o755, ROOT),
    Seed::Dir("/usr/share", 0o755, ROOT),
    Seed::Dir("/usr/share/zoneinfo", 0o755, ROOT),
    Seed::File("/usr/share/zoneinfo/UTC", 0o644, ZONEINFO_UTC),
    Seed::Symlink("/etc/localtime", "/usr/share/zoneinfo/UTC"),
    Seed::Dir("/root", 0o700, ROOT),
    Seed::Dir("/home", 0o755, ROOT),
    Seed::Dir("/home/user", 0o755, USER),
    Seed::Dir("/workspace", 0o755, USER),
];

/// Places every seed `vfs` lacks, mounting `tmp` on `/tmp`.
pub(super) fn populate(
    vfs: &mut Vfs,
    now: Timespec,
    tmp: Box<dyn FileStore>,
) -> Result<(), SeedError> {
    let mut tmp = Some(tmp);
    for seed in SEED {
        let path = seed.path();
        let store = if path == "/tmp" { tmp.take() } else { None };
        place(vfs, seed, now, store).map_err(|errno| SeedError { path, errno })?;
    }
    // The control groups have a filesystem of their own, on a directory of `/sys`.
    let sys = vfs.mounts().find(|(_, mount)| mount.fs == Fs::Sysfs);
    if let Some((sys, _)) = sys {
        let at = Vnode::Proc(sys, ProcNode::Fixed(Fixed::cgroup_place()));
        vfs.mount_at_boot(at, Fs::Cgroup2, 0, now, None);
    }
    Ok(())
}

impl Seed {
    fn path(&self) -> &'static str {
        match *self {
            Self::Dir(path, ..)
            | Self::Mount(path, ..)
            | Self::File(path, ..)
            | Self::Symlink(path, _)
            | Self::Device(path, ..)
            | Self::Block(path, ..) => path,
        }
    }
}

fn place(
    vfs: &mut Vfs,
    seed: &Seed,
    now: Timespec,
    store: Option<Box<dyn FileStore>>,
) -> Result<(), Errno> {
    let (dir, name) = parent(vfs, seed.path())?;
    let existing = vfs.entry(dir, &name);
    match (seed.clone(), existing) {
        (Seed::Mount(_, fs, perm), Some(at)) if vfs.is_dir(at) => {
            vfs.mount_at_boot(Vnode::Inode(at), fs, perm, now, store);
        }
        (Seed::Mount(..), _) => return Err(Errno::ENOTDIR),
        (Seed::Dir(..), Some(at)) if !vfs.is_dir(at) => return Err(Errno::ENOTDIR),
        (_, Some(_)) => {}
        (Seed::Dir(_, perm, owner), None) => {
            vfs.create(dir, name, Kind::Dir, perm, &Cred::of(owner, owner), now)?;
        }
        (Seed::File(_, perm, contents), None) => {
            let file = vfs.create(dir, name, Kind::File, perm, &Cred::ROOT, now)?;
            vfs.write(file, 0, contents, now)?;
        }
        (Seed::Symlink(_, target), None) => {
            let kind = Kind::Symlink(target.as_bytes().to_vec());
            vfs.create(dir, name, kind, 0o777, &Cred::ROOT, now)?;
        }
        // What says which loop device is free is root's to ask, as the devices are, and so is
        // what gives a userfaultfd for system calls too. Anyone may serve files.
        (Seed::Device(_, major @ 10, minor), None) => {
            let kind = Kind::CharDev(DevNumber { major, minor });
            let perm = match minor {
                126 => 0o600,
                229 => 0o666,
                // As udev has it: what anyone may do with it, the interface it is given says.
                200 => 0o666,
                _ => 0o660,
            };
            vfs.create(dir, name, kind, perm, &Cred::ROOT, now)?;
        }
        (Seed::Device(_, major, minor), None) => {
            let kind = Kind::CharDev(DevNumber { major, minor });
            vfs.create(dir, name, kind, 0o666, &Cred::ROOT, now)?;
        }
        (Seed::Block(_, major, minor), None) => {
            let kind = Kind::BlockDev(DevNumber { major, minor });
            vfs.create(dir, name, kind, 0o660, &Cred::ROOT, now)?;
        }
    }
    Ok(())
}

/// The stored directory holding the last component of an absolute seed path, crossing mounts.
pub(super) fn parent(vfs: &Vfs, path: &str) -> Result<(InodeId, Vec<u8>), Errno> {
    let mut parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    let name = parts.pop().expect("seed paths name an entry");
    let mut dir = vfs.root();
    for part in parts {
        let child = vfs
            .entry(dir.inode().ok_or(Errno::ENOTDIR)?, part.as_bytes())
            .ok_or(Errno::ENOENT)?;
        dir = vfs.cross(Vnode::Inode(child));
    }
    Ok((dir.inode().ok_or(Errno::ENOTDIR)?, name.as_bytes().to_vec()))
}
