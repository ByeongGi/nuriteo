//! The boot namespace: mounts, device nodes, `/etc`, and the user's home directory.

use super::{Backing, DevNumber, Fs, InodeId, Kind, Vfs};
use crate::abi::Timespec;
use crate::task::Cred;

/// One entry of the boot tree, created in order.
enum Seed {
    Dir(&'static str, u32, Cred),
    Mount(&'static str, Fs, u32),
    File(&'static str, u32, &'static str),
    Symlink(&'static str, &'static str),
    Device(&'static str, u32, u32),
}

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

/// The boot tree. Every file and directory not owned by `user` is root's, as on Linux.
const SEED: &[Seed] = &[
    Seed::Dir("/tmp", 0o755, Cred::ROOT),
    Seed::Mount("/tmp", Fs::Memfs(Backing::Memory), 0o1777),
    Seed::Dir("/dev", 0o755, Cred::ROOT),
    Seed::Mount("/dev", Fs::Devtmpfs, 0o755),
    Seed::Device("/dev/null", 1, 3),
    Seed::Device("/dev/zero", 1, 5),
    Seed::Device("/dev/full", 1, 7),
    Seed::Device("/dev/random", 1, 8),
    Seed::Device("/dev/urandom", 1, 9),
    Seed::Device("/dev/tty", 5, 0),
    Seed::Device("/dev/ptmx", 5, 2),
    Seed::Dir("/dev/pts", 0o755, Cred::ROOT),
    Seed::Symlink("/dev/fd", "/proc/self/fd"),
    Seed::Symlink("/dev/stdin", "/proc/self/fd/0"),
    Seed::Symlink("/dev/stdout", "/proc/self/fd/1"),
    Seed::Symlink("/dev/stderr", "/proc/self/fd/2"),
    Seed::Dir("/proc", 0o555, Cred::ROOT),
    Seed::Mount("/proc", Fs::Proc, 0o555),
    Seed::Dir("/etc", 0o755, Cred::ROOT),
    Seed::File("/etc/passwd", 0o644, PASSWD),
    Seed::File("/etc/group", 0o644, GROUP),
    Seed::File("/etc/hosts", 0o644, HOSTS),
    Seed::File("/etc/hostname", 0o644, "nuriteo\n"),
    Seed::File("/etc/resolv.conf", 0o644, RESOLV_CONF),
    Seed::File("/etc/os-release", 0o644, OS_RELEASE),
    Seed::Dir("/bin", 0o755, Cred::ROOT),
    Seed::Dir("/usr", 0o755, Cred::ROOT),
    Seed::Dir("/usr/bin", 0o755, Cred::ROOT),
    Seed::Dir("/root", 0o700, Cred::ROOT),
    Seed::Dir("/home", 0o755, Cred::ROOT),
    Seed::Dir("/home/user", 0o755, Cred::USER),
    Seed::Dir("/workspace", 0o755, Cred::USER),
];

pub(super) fn populate(vfs: &mut Vfs, now: Timespec) {
    for seed in SEED {
        match *seed {
            Seed::Dir(path, perm, cred) => {
                let (dir, name) = parent(vfs, path);
                vfs.create(dir, name, Kind::Dir, perm, cred, now);
            }
            Seed::Mount(path, fs, perm) => {
                let (dir, name) = parent(vfs, path);
                let at = vfs.entry(dir, &name).expect("mountpoints are seeded first");
                vfs.mount(at, fs, perm, now);
            }
            Seed::File(path, perm, contents) => {
                let (dir, name) = parent(vfs, path);
                let kind = Kind::File(contents.as_bytes().to_vec());
                vfs.create(dir, name, kind, perm, Cred::ROOT, now);
            }
            Seed::Symlink(path, target) => {
                let (dir, name) = parent(vfs, path);
                let kind = Kind::Symlink(target.as_bytes().to_vec());
                vfs.create(dir, name, kind, 0o777, Cred::ROOT, now);
            }
            Seed::Device(path, major, minor) => {
                let (dir, name) = parent(vfs, path);
                let kind = Kind::CharDev(DevNumber { major, minor });
                vfs.create(dir, name, kind, 0o666, Cred::ROOT, now);
            }
        }
    }
}

/// The stored directory holding the last component of an absolute seed path, crossing mounts.
pub(super) fn parent(vfs: &Vfs, path: &str) -> (InodeId, Vec<u8>) {
    let mut parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    let name = parts.pop().expect("seed paths name an entry");
    let mut dir = vfs.root();
    for part in parts {
        let child = vfs
            .entry(
                dir.inode().expect("seeded directories are stored"),
                part.as_bytes(),
            )
            .expect("seed parents come first");
        dir = vfs.cross(super::Vnode::Inode(child));
    }
    (
        dir.inode().expect("seeded directories are stored"),
        name.as_bytes().to_vec(),
    )
}
