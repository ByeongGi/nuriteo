//! `mount` and `umount2`: what a program shows where.
//!
//! [`crate::vfs::Mount`] says what a mount is, and how what is mounted in one place spreads to
//! the others. Here are the two calls: who may ask for what, and the options of each
//! filesystem. Filesystems in memory, `/proc`, `/sys`, the control groups, the message queues,
//! the devices, and those in an image are mounted.

use std::collections::BTreeSet;

use super::{Cx, SysResult};
use crate::abi::{Access, DirFd, Errno, MountArgs, statfs};
use crate::file::fscontext::Asked;
use crate::file::{Device, FileKind};
use crate::task::caps::cap;
use crate::task::cgroup::ROOT;
use crate::task::ns::NsFile;
use crate::task::settings::Setting;
use crate::task::userns::UserNsRef;
use crate::vfs::AnonNode;
use crate::vfs::image::image_errno;
use crate::vfs::{
    Backing, CgFile, FileType, Follow, Fs, InodeId, MountId, ProcNode, ProcView, Propagation, Vfs,
    Vnode,
};
use system_storage::Limits;

const MS_RDONLY: i64 = 1;
/// `MS_RDONLY`, `MS_NOSUID`, `MS_NODEV` and `MS_NOEXEC`, which have the values of their `ST_*`.
const MS_KEPT: i64 = statfs::ST_RDONLY | statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_NOEXEC;
const MS_REMOUNT: i64 = 32;
const MS_NOSYMFOLLOW: i64 = 256;
/// These two have the values of their `ST_*` as well.
const MS_NOATIME: i64 = statfs::ST_NOATIME;
const MS_NODIRATIME: i64 = statfs::ST_NODIRATIME;
const MS_BIND: i64 = 4096;
const MS_MOVE: i64 = 8192;
const MS_REC: i64 = 16384;
const MS_SILENT: i64 = 32768;
pub(super) const MS_UNBINDABLE: i64 = 1 << 17;
pub(super) const MS_PRIVATE: i64 = 1 << 18;
pub(super) const MS_SLAVE: i64 = 1 << 19;
pub(super) const MS_SHARED: i64 = 1 << 20;
const MS_PROPAGATION: i64 = MS_UNBINDABLE | MS_PRIVATE | MS_SLAVE | MS_SHARED;
const MS_RELATIME: i64 = 1 << 21;
const MS_STRICTATIME: i64 = 1 << 24;
/// `MS_MGC_VAL`, which old programs put in the high half of the flags.
const MS_MGC_MASK: i64 = 0xffff_0000;
const MS_MGC_VAL: i64 = 0xc0ed_0000;

/// The `ST_*` flags that say when the time of the last access is kept.
pub(super) const ATIME: i64 = statfs::ST_NOATIME | statfs::ST_NODIRATIME | statfs::ST_RELATIME;

const MNT_FORCE: i32 = 1;
const MNT_DETACH: i32 = 2;
const MNT_EXPIRE: i32 = 4;
const UMOUNT_NOFOLLOW: i32 = 8;

/// The largest image that is mounted: all of it is in the kernel's memory, of which a 32-bit wasm
/// module has 4 GiB at most.
const MOST_IMAGE: u64 = 1 << 30;

/// The types of filesystem there are to be mounted.
pub(super) const TYPES: [&[u8]; 14] = [
    b"tmpfs",
    b"ramfs",
    b"ext2",
    b"ext3",
    b"ext4",
    b"squashfs",
    b"proc",
    b"sysfs",
    b"cgroup2",
    b"mqueue",
    b"bpf",
    b"devtmpfs",
    b"devpts",
    b"overlay",
];

/// Whether there is a filesystem of the type `name` to be mounted. That of a served one may say
/// by whom, after a dot.
pub(super) fn is_type(name: &[u8]) -> bool {
    TYPES.contains(&name) || super::fuse::type_of(name).is_some()
}

/// The mode of the root of a `bpf` filesystem.
fn bpf_options(asked: &Asked) -> Result<u32, Errno> {
    let mut perm = 0o1777;
    for (name, value) in &asked.options {
        match &name[..] {
            b"mode" => perm = number(value, 8)? & 0o1777,
            _ => return Err(Errno::EINVAL),
        }
    }
    Ok(perm)
}

/// The `ST_*` flags of a mount made with `flags`.
fn mount_flags(flags: i64) -> i64 {
    let mut kept = flags & (MS_KEPT | MS_NODIRATIME);
    if flags & MS_NOSYMFOLLOW != 0 {
        kept |= statfs::ST_NOSYMFOLLOW;
    }
    // Times of access are kept now and then, unless it is said otherwise.
    match flags & (MS_NOATIME | MS_STRICTATIME) {
        0 => kept | statfs::ST_RELATIME,
        asked if asked & MS_STRICTATIME != 0 => kept,
        _ => kept | statfs::ST_NOATIME,
    }
}

/// Adds the options of `data`, `name=value` or `name` with commas between.
fn add_options(asked: &mut Asked, data: &[u8]) {
    // A comma after a backslash is one of the name of a layer of an overlay.
    let escapes = asked.fstype == b"overlay";
    let mut kept = false;
    let options = data.split(|byte| {
        let apart = *byte == b',' && !kept;
        kept = escapes && *byte == b'\\' && !kept;
        apart
    });
    for option in options.filter(|option| !option.is_empty()) {
        let mut parts = option.splitn(2, |byte| *byte == b'=');
        let name = parts.next().unwrap_or_default().to_vec();
        let value = parts.next().unwrap_or_default().to_vec();
        asked.options.push((name, value));
    }
}
/// What the options of a tmpfs say of its root and of how much it holds; the default is a
/// directory anyone may use.
struct Options {
    perm: u32,
    uid: Option<u32>,
    gid: Option<u32>,
    /// Blocks and inodes; 0 is no limit.
    blocks: Option<u64>,
    inodes: Option<u64>,
}

impl Options {
    /// The limits `now` with what the options say in their place.
    fn limits(&self, now: Limits) -> Limits {
        let of = |asked: Option<u64>, now| asked.map_or(now, |most| (most != 0).then_some(most));
        Limits {
            blocks: of(self.blocks, now.blocks),
            inodes: of(self.inodes, now.inodes),
        }
    }
}

/// An amount as Linux `memparse` reads it, with a letter for a power of 1024, and what follows.
fn amount(value: &[u8]) -> Result<(u64, &[u8]), Errno> {
    let (digits, radix) = match value {
        [b'0', b'x' | b'X', rest @ ..] => (rest, 16),
        _ => (value, 10),
    };
    let end = digits
        .iter()
        .position(|digit| !char::from(*digit).is_digit(radix));
    let (digits, rest) = digits.split_at(end.unwrap_or(digits.len()));
    let text = std::str::from_utf8(digits).map_err(|_| Errno::EINVAL)?;
    let number = u64::from_str_radix(text, radix).map_err(|_| Errno::EINVAL)?;
    let power = |letter: &u8| {
        b"kmgtpe"
            .iter()
            .position(|of| *of == letter.to_ascii_lowercase())
    };
    let Some(power) = rest.first().and_then(power) else {
        return Ok((number, rest));
    };
    let shift = 10 * (power + 1);
    let scaled = number << shift;
    if scaled >> shift != number {
        return Err(Errno::EINVAL);
    }
    Ok((scaled, &rest[1..]))
}

/// The same with nothing after it.
fn whole_amount(value: &[u8]) -> Result<u64, Errno> {
    match amount(value)? {
        (amount, []) => Ok(amount),
        _ => Err(Errno::EINVAL),
    }
}

/// The number an option has, in `radix`.
fn number(value: &[u8], radix: u32) -> Result<u32, Errno> {
    let text = std::str::from_utf8(value).map_err(|_| Errno::EINVAL)?;
    u32::from_str_radix(text, radix).map_err(|_| Errno::EINVAL)
}

/// Reads the options of a tmpfs, on a machine of `memory` bytes.
fn options(asked: &Asked, memory: u64) -> Result<Options, Errno> {
    let mut found = Options {
        perm: 0o1777,
        uid: None,
        gid: None,
        blocks: None,
        inodes: None,
    };
    let block = system_storage::BLOCK;
    for (name, value) in &asked.options {
        match &name[..] {
            b"mode" => found.perm = number(value, 8)? & 0o7777,
            b"uid" => found.uid = Some(number(value, 10)?),
            b"gid" => found.gid = Some(number(value, 10)?),
            b"size" => {
                let bytes = match amount(value)? {
                    (bytes, []) => bytes,
                    (percent, b"%") => percent.saturating_mul(memory) / 100,
                    _ => return Err(Errno::EINVAL),
                };
                found.blocks = Some(bytes.div_ceil(block));
            }
            b"nr_blocks" => {
                let blocks = whole_amount(value)?;
                // What does not fit in a `long` of bytes is no number of blocks.
                if blocks > i64::MAX.cast_unsigned() {
                    return Err(Errno::EINVAL);
                }
                found.blocks = Some(blocks);
            }
            b"nr_inodes" => {
                let inodes = whole_amount(value)?;
                if inodes > u64::MAX / 1024 {
                    return Err(Errno::EINVAL);
                }
                found.inodes = Some(inodes);
            }
            // The rest changes nothing a program sees here.
            b"huge" | b"mpol" | b"noswap" | b"rw" | b"defaults" | b"noatime" | b"relatime"
            | b"strictatime" | b"nosuid" | b"suid" | b"nodev" | b"dev" | b"noexec" | b"exec"
            | b"inode64" | b"inode32" => {}
            _ => return Err(Errno::EINVAL),
        }
    }
    Ok(found)
}

impl Cx<'_> {
    /// Whether the caller may change what is mounted in its mount namespace.
    pub(super) fn may_change_mounts(&self) -> Result<(), Errno> {
        if self.cred().can_in(&self.mnt().owner, cap::SYS_ADMIN) {
            Ok(())
        } else {
            Err(Errno::EPERM)
        }
    }

    /// Requires `node` to be reached through a mount of the caller's mount namespace.
    pub(super) fn require_here(&self, node: Vnode) -> Result<(), Errno> {
        if self.vfs.is_in(node, self.mnt().ino) {
            Ok(())
        } else {
            Err(Errno::EINVAL)
        }
    }

    pub(super) fn mount(&mut self, a: &MountArgs<'_>) -> SysResult {
        self.may_change_mounts()?;
        let flags = if a.flags & MS_MGC_MASK == MS_MGC_VAL {
            a.flags & !MS_MGC_MASK
        } else {
            a.flags
        };
        let target = self.resolve_at(DirFd::Cwd, a.target.as_bytes(), Follow::Yes)?;
        let data = a.data.as_ref().map_or(&b""[..], |data| data.as_bytes());
        if flags & MS_REMOUNT != 0 {
            return self.remount(target, flags, data);
        }
        if flags & MS_BIND != 0 {
            return self.bind_mount(a, target, flags & MS_REC != 0);
        }
        if flags & MS_PROPAGATION != 0 {
            return self.change_propagation(target, flags);
        }
        if flags & MS_MOVE != 0 {
            let source = a.source.as_ref().ok_or(Errno::EFAULT)?;
            let source = self.resolve_at(DirFd::Cwd, source.as_bytes(), Follow::Yes)?;
            return self.move_to(source, target);
        }
        // What is mounted on the root of the caller does not show in its path.
        let target = self.vfs.cross(target);
        self.require_here(target)?;
        // The root of a served filesystem may be a file.
        let fstype = a.fstype.as_ref().ok_or(Errno::EINVAL)?.as_bytes();
        let served = super::fuse::type_of(fstype).is_some();
        if !served && !self.walker().attr(target).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        let mut asked = Asked {
            fstype: fstype.to_vec(),
            source: a.source.as_ref().map(|source| source.as_bytes().to_vec()),
            options: Vec::new(),
            read_only: flags & MS_RDONLY != 0,
        };
        add_options(&mut asked, data);
        let kept = mount_flags(flags);
        let made = self.make_filesystem(&asked, kept)?;
        let entry = self.vfs.mount_entry(made);
        let (fs, root) = (entry.fs, entry.root);
        let may = self
            .may_show(fs, kept)
            .and_then(|()| self.require_alike(root, target));
        if let Err(errno) = may {
            self.vfs.discard(made);
            return Err(errno);
        }
        self.put(made, target)
    }

    /// Mounts `made`, which is in no place, on `target`: `EBUSY` where the same filesystem is
    /// what is there already.
    pub(super) fn put(&mut self, made: MountId, target: Vnode) -> SysResult {
        let there = self.vfs.owner(self.vfs.mount_of(target));
        if let Err(errno) = Self::require_place(target) {
            self.vfs.discard(made);
            return Err(errno);
        }
        if self.vfs.is_mount_root(target) && self.vfs.owner(made) == there {
            self.vfs.discard(made);
            return Err(Errno::EBUSY);
        }
        self.put_on(made, target)
    }

    /// Puts the tree `made`, which is in no place, on `target`, where there is room for it in
    /// the namespace (`fs.mount-max`).
    fn put_on(&mut self, made: MountId, target: Vnode) -> SysResult {
        let put = self.vfs.attach(made, target, self.most_mounts());
        if let Err(errno) = put {
            self.vfs.discard(made);
            return Err(errno);
        }
        Ok(0)
    }

    /// The most mounts of a mount namespace.
    fn most_mounts(&self) -> usize {
        usize::try_from(self.setting(Setting::MountMax)).unwrap_or(usize::MAX)
    }

    /// `ENOENT` for what nothing is mounted on: an entry of `/proc/<pid>/fd`, which another
    /// file may be behind next.
    fn require_place(target: Vnode) -> Result<(), Errno> {
        match target {
            Vnode::Proc(_, node) if node.is_descriptor() => Err(Errno::ENOENT),
            _ => Ok(()),
        }
    }

    /// `MS_SHARED` and the like: how mounting spreads from and to the mount at `target`, and
    /// with `MS_REC` to those in it.
    fn change_propagation(&mut self, target: Vnode, flags: i64) -> SysResult {
        let kind = match flags & !(MS_REC | MS_SILENT) {
            MS_SHARED => Propagation::Shared,
            MS_SLAVE => Propagation::Slave,
            MS_PRIVATE => Propagation::Private,
            MS_UNBINDABLE => Propagation::Unbindable,
            _ => return Err(Errno::EINVAL),
        };
        self.require_here(target)?;
        if !self.vfs.is_mount_root(target) {
            return Err(Errno::EINVAL);
        }
        self.spread(target, flags & MS_REC != 0, kind);
        Ok(0)
    }

    /// Changes how mounting spreads for the mount whose root is `root`, and with `below` for
    /// those in it.
    pub(super) fn spread(&mut self, root: Vnode, below: bool, kind: Propagation) {
        let id = self.vfs.mount_of(root);
        let mounts = if below { self.vfs.tree(id) } else { vec![id] };
        for id in mounts {
            self.vfs.set_propagation(id, kind);
        }
    }

    /// `MS_REMOUNT`: other flags for what is mounted there. With `MS_BIND` they are for that
    /// one place; without, the filesystem is read-only, or not, wherever it is.
    fn remount(&mut self, target: Vnode, flags: i64, data: &[u8]) -> SysResult {
        self.require_here(target)?;
        if !self.vfs.is_mount_root(target) {
            return Err(Errno::EINVAL);
        }
        let mount = self.vfs.mount_of(target);
        let entry = self.vfs.mount_entry(mount);
        let (was, foreign) = (entry.flags, entry.foreign);
        let mut kept = mount_flags(flags);
        // When the times of access are kept stays as it is unless it is asked for.
        if flags & (MS_NOATIME | MS_NODIRATIME | MS_RELATIME | MS_STRICTATIME) == 0 {
            kept = kept & !ATIME | was & ATIME;
        }
        let here = flags & MS_BIND != 0;
        let seals = kept & MS_RDONLY != 0;
        let now_written = was & MS_RDONLY == 0 && !self.vfs.is_sealed(mount);
        if seals && now_written && self.written_to(mount, !here) {
            return Err(Errno::EBUSY);
        }
        // What came from a namespace above is not loosened: the filesystem is not the
        // caller's, and the flags of its mount stay.
        if foreign && (!here || was & MS_KEPT & !kept != 0) {
            return Err(Errno::EPERM);
        }
        if !here {
            let mut asked = Asked {
                read_only: seals,
                ..Asked::default()
            };
            add_options(&mut asked, data);
            self.reseal(mount, &asked)?;
        }
        self.vfs.set_mount_flags(mount, kept);
        Ok(0)
    }

    /// Gives the filesystem of the mount `id` the options of `asked`, and makes it read-only,
    /// or writable, wherever it is.
    pub(super) fn reseal(&mut self, id: MountId, asked: &Asked) -> Result<(), Errno> {
        let entry = self.vfs.mount_entry(id);
        // What came from a namespace above is not the caller's.
        if entry.foreign {
            return Err(Errno::EPERM);
        }
        // A squashfs is read and not written, whatever is asked.
        let unwritten = entry.fs == Fs::Squashfs || self.vfs.is_lower_only(id);
        if unwritten && !asked.read_only {
            return Err(Errno::EROFS);
        }
        let image = matches!(entry.fs, Fs::Ext(_)).then(|| self.vfs.owner(id));
        let device = self.vfs.loop_under(id);
        if image.is_some()
            && !asked.read_only
            && !device.is_some_and(|number| self.vfs.loop_is_written(number))
        {
            return Err(Errno::EACCES);
        }
        let sealed = self.vfs.is_sealed(id);
        if asked.read_only && !sealed && self.written_to(id, true) {
            return Err(Errno::EBUSY);
        }
        if entry.fs == Fs::Proc {
            let view = self.proc_view(self.vfs.view(id).clone(), asked)?;
            self.vfs.set_view(id, view);
        } else if entry.fs == Fs::Memfs(Backing::Memory)
            && let Some(now) = self.vfs.limits(id)
        {
            let limits = options(asked, self.host.memory_bytes())?.limits(now);
            if limits != now {
                self.vfs.set_limits(id, limits)?;
            }
        } else {
            self.check_options(asked)?;
        }
        if let Some(image) = image {
            if asked.read_only {
                self.vfs.end_image(image)?;
            } else {
                let now = self.now();
                self.vfs.begin_image(image, now)?;
            }
        }
        self.vfs.seal(id, asked.read_only);
        Ok(())
    }

    /// `EINVAL` for options the type of filesystem does not have.
    pub(super) fn check_options(&self, asked: &Asked) -> Result<(), Errno> {
        match &asked.fstype[..] {
            b"tmpfs" | b"ramfs" => options(asked, self.host.memory_bytes()).map(|_| ()),
            b"bpf" => bpf_options(asked).map(|_| ()),
            b"proc" => self.proc_view(ProcView::default(), asked).map(|_| ()),
            b"overlay" => super::overlay::check(asked),
            name if super::fuse::type_of(name).is_some() => self.served_options(asked).map(|_| ()),
            _ => Ok(()),
        }
    }

    /// A mount of the filesystem `asked` describes, with the `ST_*` flags `flags`, which is in
    /// no place yet.
    pub(super) fn make_filesystem(&mut self, asked: &Asked, flags: i64) -> Result<MountId, Errno> {
        self.may_mount(&asked.fstype)?;
        self.vfs.may_add_mounts(1)?;
        let proc = self.proc();
        let made = match &asked.fstype[..] {
            b"tmpfs" | b"ramfs" => {
                let found = options(asked, self.host.memory_bytes())?;
                // A ramfs has no limits, and takes those options as if they were not there.
                let limits = if asked.fstype == b"ramfs" {
                    Limits::default()
                } else {
                    found.limits(self.vfs.memory.limits())
                };
                let (uid, gid) = (self.uid_in(found.uid)?, self.gid_in(found.gid)?);
                let cred = self.cred();
                let owner = (uid.unwrap_or(cred.uid), gid.unwrap_or(cred.gid));
                let now = self.now();
                self.vfs.tmpfs(found.perm, owner, limits, now)
            }
            b"bpf" => {
                let found = bpf_options(asked)?;
                let cred = self.cred();
                let (owner, now) = ((cred.uid, cred.gid), self.now());
                self.vfs.bpf_fs(found, owner, now)
            }
            b"ext2" => self.image(asked, "ext2")?,
            b"ext3" => self.image(asked, "ext3")?,
            b"ext4" => self.image(asked, "ext4")?,
            b"squashfs" => self.image(asked, "squashfs")?,
            b"proc" => {
                let view = ProcView {
                    pid_ns: Some(std::rc::Rc::clone(&proc.pid_ns)),
                    ..ProcView::default()
                };
                let view = self.proc_view(view, asked)?;
                self.vfs.proc(view)
            }
            b"overlay" => self.overlay(asked)?,
            b"sysfs" => self.vfs.synthesized(Fs::Sysfs, ProcNode::sys_root()),
            b"cgroup2" => {
                self.cgroup_options(asked)?;
                let root = ProcNode::Cgroup(self.me().ns.cgroup.root, CgFile::Dir);
                self.vfs.synthesized(Fs::Cgroup2, root)
            }
            b"mqueue" => {
                let root = ProcNode::Queues(self.me().ns.ipc.ino);
                self.vfs.synthesized(Fs::Mqueue, root)
            }
            // There is one filesystem of devices, and the terminals are a directory of it: what
            // Linux does for the first, while a devpts is a new one there.
            b"devtmpfs" | b"devpts" => {
                let (dev, pts) = self.vfs.dev_dirs().ok_or(Errno::ENODEV)?;
                let root = if asked.fstype == b"devpts" {
                    pts.ok_or(Errno::ENODEV)?
                } else {
                    dev
                };
                self.vfs.again(Vnode::Inode(root))
            }
            name if super::fuse::type_of(name).is_some() => self.served_filesystem(asked)?,
            _ => return Err(Errno::ENODEV),
        };
        let source = asked.source.as_deref().unwrap_or(b"none");
        // A device anyone could make up is none.
        let made_up = self.vfs.fuse_of(made).is_some() && !self.cred().user_ns.is_boot();
        let flags = flags | if made_up { statfs::ST_NODEV } else { 0 };
        self.vfs.describe(made, source, flags);
        // The one there is stays as it is, whoever mounts it again.
        let first = self.vfs.owner(made) == made;
        if first && asked.read_only {
            self.vfs.seal(made, true);
        }
        Ok(made)
    }

    /// What a `/proc` shows once it has the options of `asked`.
    fn proc_view(&self, mut view: ProcView, asked: &Asked) -> Result<ProcView, Errno> {
        for (name, value) in &asked.options {
            match (&name[..], &value[..]) {
                (b"hidepid", b"0" | b"off") => view.hide = 0,
                (b"hidepid", b"1" | b"noaccess") => view.hide = 1,
                (b"hidepid", b"2" | b"invisible") => view.hide = 2,
                (b"hidepid", b"4" | b"ptraceable") => view.hide = crate::vfs::HIDE_ALL,
                (b"gid", value) => {
                    view.gid = self.gid_in(Some(number(value, 10)?))?.unwrap_or_default();
                }
                (b"subset", b"pid") => view.pids_only = true,
                _ => return Err(Errno::EINVAL),
            }
        }
        Ok(view)
    }

    /// What a mount of the control groups asks for. It is about all of them, and only the
    /// namespace the machine began with has a say; in another the options change nothing, and
    /// `memory_recursiveprot` is about protection nothing here needs.
    fn cgroup_options(&mut self, asked: &Asked) -> Result<(), Errno> {
        let mut delegate = false;
        for (name, value) in &asked.options {
            match (&name[..], &value[..]) {
                (b"nsdelegate", b"") => delegate = true,
                (b"memory_recursiveprot" | b"favordynmods", b"") => {}
                _ => return Err(Errno::EINVAL),
            }
        }
        if self.me().ns.cgroup.owner == UserNsRef::BOOT && self.me().ns.cgroup.root == ROOT {
            self.tasks.cgroups.ns_delegate = delegate;
        }
        Ok(())
    }

    /// Whether the caller may mount a filesystem of the type `fstype`, besides having the
    /// right to change what is mounted: one that shows a namespace takes the right over that
    /// one, and one that reads what it is given, as an image, over the machine.
    fn may_mount(&self, fstype: &[u8]) -> Result<(), Errno> {
        let spaces = &self.me().ns;
        let of = match fstype {
            b"proc" => self.proc().pid_ns.owner.clone(),
            b"sysfs" => spaces.net.owner.clone(),
            b"cgroup2" => spaces.cgroup.owner.clone(),
            b"mqueue" => spaces.ipc.owner.clone(),
            b"ext2" | b"ext3" | b"ext4" | b"squashfs" | b"devtmpfs" | b"bpf" => UserNsRef::BOOT,
            name if super::fuse::type_of(name).is_some_and(|(blk, _)| blk) => UserNsRef::BOOT,
            _ => return Ok(()),
        };
        if self.cred().can_in(&of, cap::SYS_ADMIN) {
            Ok(())
        } else {
            Err(Errno::EPERM)
        }
    }

    /// Whether a new mount of `fs` with the `ST_*` flags `flags` may be where the caller is:
    /// who has no right over the machine gets no `/proc` or `/sys` that shows what was hidden
    /// in the one there is.
    pub(super) fn may_show(&self, fs: Fs, flags: i64) -> Result<(), Errno> {
        let hides = matches!(fs, Fs::Proc | Fs::Sysfs) && !self.cred().user_ns.is_boot();
        if hides && !self.vfs.shows_all_of(fs, self.mnt().ino, flags) {
            return Err(Errno::EPERM);
        }
        Ok(())
    }

    /// A mount of the filesystem `name`, squashfs or one of ext, in the file `asked` names.
    /// Linux mounts a block device, and a file through a loop device; here the file itself may
    /// be named too, which is then only read. The bytes are read once: what is written to the
    /// file later does not show.
    fn image(&mut self, asked: &Asked, name: &'static str) -> Result<MountId, Errno> {
        let source = asked.source.as_deref().ok_or(Errno::EINVAL)?;
        let source = self.resolve_at(DirFd::Cwd, source, Follow::Yes)?;
        let attr = self.walker().attr(source);
        // A loop device is the file it has; one with none has no filesystem.
        let (file, start, size, device) = match (attr.kind, source) {
            (FileType::Regular, Vnode::Inode(file)) => (file, 0, attr.size, None),
            (FileType::BlockDev, _) => {
                let Device::Loop(number) = Device::for_block(attr.rdev)? else {
                    return Err(Errno::ENXIO);
                };
                let (file, start, size) = self.vfs.loop_span(number).ok_or(Errno::EINVAL)?;
                (file, start, size, Some(number))
            }
            _ => return Err(Errno::ENOTBLK),
        };
        if let Some(there) = device.and_then(|number| self.vfs.image_on(number)) {
            return self.image_again(there, asked, name);
        }
        // Mounted to be written, what is not is refused as a write-protected device is;
        // `mount` then asks again for it read-only.
        let is_ext = name != "squashfs";
        let may_write = device.is_some_and(|number| self.vfs.loop_is_written(number));
        if !asked.read_only && !(is_ext && may_write) {
            return Err(Errno::EACCES);
        }
        // The image is held whole, its holes too.
        if size > MOST_IMAGE {
            return Err(Errno::EFBIG);
        }
        let length = usize::try_from(size).expect("no more than the most");
        let held = self.vfs.memory.pool.hold(size).map_err(|_| Errno::ENOMEM)?;
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(length).map_err(|_| Errno::ENOMEM)?;
        bytes.resize(length, 0);
        let read = self.vfs.read(file, start, &mut bytes)?;
        bytes.truncate(read);
        let made = if is_ext {
            use system_storage::ext::ExtImage;
            let unreplayed = [&b"noload"[..], b"norecovery"];
            let passes_over = asked
                .options
                .iter()
                .any(|(name, _)| unreplayed.contains(&&name[..]));
            let image = if passes_over && asked.read_only {
                ExtImage::open_unreplayed(bytes)
            } else {
                ExtImage::open(bytes)
            };
            let image = image.map_err(image_errno)?;
            if !image.is_of_type(name) {
                return Err(Errno::EINVAL);
            }
            self.vfs.stored_fs(Fs::Ext(name), Box::new(image))
        } else {
            let image = system_storage::squash::SquashImage::open(bytes).map_err(image_errno)?;
            self.vfs.stored_fs(Fs::Squashfs, Box::new(image))
        };
        self.vfs.hold_image(made, held);
        self.vfs.set_loop(made, device);
        if !asked.read_only {
            let now = self.now();
            let begun = self.vfs.begin_image(made, now);
            let begun = begun.and_then(|()| self.vfs.write_images());
            if let Err(errno) = begun {
                // The mount goes, and with it the loop device and the memory it has.
                self.vfs.discard(made);
                return Err(errno);
            }
        }
        Ok(made)
    }

    /// Another mount of the filesystem of the mount `there`, which is that of a device that is
    /// mounted already: there is one of it, and it is read-only for all or for none.
    fn image_again(
        &mut self,
        there: MountId,
        asked: &Asked,
        name: &'static str,
    ) -> Result<MountId, Errno> {
        if self.vfs.mount_entry(there).fs.name() != name
            || self.vfs.is_sealed(there) != asked.read_only
        {
            return Err(Errno::EBUSY);
        }
        let root = Vnode::Inode(InodeId {
            mount: there,
            ino: system_storage::Ino::ROOT,
        });
        Ok(self.vfs.again(root))
    }

    /// `MS_BIND`: the directory or file `source` is mounted on `target` too, with `below` and
    /// what is mounted under it.
    fn bind_mount(&mut self, a: &MountArgs<'_>, target: Vnode, below: bool) -> SysResult {
        let source = a.source.as_ref().ok_or(Errno::EFAULT)?;
        let source = self.resolve_at(DirFd::Cwd, source.as_bytes(), Follow::Yes)?;
        let is_ns = matches!(source, Vnode::Anon(AnonNode::Ns(..)));
        if !is_ns && !self.vfs.is_in_a_tree(source) {
            self.require_here(source)?;
        }
        let target = self.vfs.cross(target);
        self.require_here(target)?;
        self.require_alike(source, target)?;
        Self::require_place(target)?;
        let made = match source {
            Vnode::Anon(AnonNode::Ns(kind, ino)) => {
                let ns = self.ns_file(kind, ino)?;
                // A mount namespace is not mounted in itself or one made before it, where the
                // two would keep each other.
                if matches!(&ns, NsFile::Mnt(ns) if self.mnt().ino >= ns.ino) {
                    return Err(Errno::EINVAL);
                }
                self.vfs.may_add_mounts(1)?;
                self.vfs.mount_ns(ns)
            }
            _ => self.vfs.bound(source, below)?,
        };
        self.put_on(made, target)
    }

    /// A directory goes on a directory, and a file of any kind on one that is none.
    fn require_alike(&self, source: Vnode, target: Vnode) -> Result<(), Errno> {
        let walker = self.walker();
        if walker.attr(source).is_dir() == walker.attr(target).is_dir() {
            Ok(())
        } else {
            Err(Errno::ENOTDIR)
        }
    }

    /// `MS_MOVE`: the mount at `source`, or the tree of its own whose root it is, goes to
    /// `target`.
    pub(super) fn move_to(&mut self, source: Vnode, target: Vnode) -> SysResult {
        let target = self.vfs.cross(target);
        self.move_onto(source, target)
    }

    /// [`Cx::move_to`] the node `target`, under what is mounted there.
    pub(super) fn move_onto(&mut self, source: Vnode, target: Vnode) -> SysResult {
        if self.vfs.apart(source).is_none() {
            self.require_here(source)?;
        }
        self.require_here(target)?;
        if !self.vfs.is_mount_root(source) {
            return Err(Errno::EINVAL);
        }
        self.require_alike(source, target)?;
        Self::require_place(target)?;
        let most = self.most_mounts();
        self.vfs.move_mount(source, target, most)?;
        Ok(0)
    }

    /// Whether a file reached through the mount `id` is open for writing, which keeps it from
    /// becoming read-only; with `anywhere`, through any mount of its filesystem.
    pub(super) fn written_to(&self, id: MountId, anywhere: bool) -> bool {
        let written = self.written_mounts();
        if anywhere {
            let owner = self.vfs.owner(id);
            return written.iter().any(|id| self.vfs.owner(*id) == owner);
        }
        written.contains(&id)
    }

    /// The mounts a file is open for writing through.
    pub(super) fn written_mounts(&self) -> BTreeSet<MountId> {
        let mut written = BTreeSet::new();
        for process in self.tasks.processes() {
            for (_, entry) in process.fds.entries() {
                let writes = matches!(entry.file.access(), Access::Write | Access::ReadWrite);
                if let FileKind::Regular(file) = entry.file.kind
                    && writes
                {
                    written.insert(file.mount);
                }
            }
        }
        written
    }

    pub(super) fn umount(&mut self, target: &[u8], flags: i32) -> SysResult {
        self.may_change_mounts()?;
        if flags & !(MNT_FORCE | MNT_DETACH | MNT_EXPIRE | UMOUNT_NOFOLLOW) != 0
            || (flags & MNT_EXPIRE != 0 && flags & (MNT_FORCE | MNT_DETACH) != 0)
        {
            return Err(Errno::EINVAL);
        }
        let follow = if flags & UMOUNT_NOFOLLOW == 0 {
            Follow::Yes
        } else {
            Follow::No
        };
        // "." may be a directory something was mounted on since: what is on top is meant, as
        // after `pivot_root(".", ".")`.
        let root = self.resolve_at(DirFd::Cwd, target, follow)?;
        let root = self.vfs.cross(root);
        // The first call with MNT_EXPIRE marks a mount nobody uses, and says so with EAGAIN;
        // no mark is kept here, so a program that asks again is told the same.
        if flags & MNT_EXPIRE != 0 {
            return Err(Errno::EAGAIN);
        }
        self.require_here(root)?;
        let lazy = flags & MNT_DETACH != 0;
        // The root of the caller stays; what Linux does is to make it read-only.
        if root == self.root() && self.vfs.is_mount_root(root) && !lazy {
            let id = self.vfs.mount_of(root);
            if self.vfs.owner(id) == Vfs::ROOT_MOUNT {
                return Err(Errno::EBUSY);
            }
            let asked = Asked {
                read_only: true,
                ..Asked::default()
            };
            self.reseal(id, &asked)?;
            return Ok(0);
        }
        // Forced, a server that does not answer is given up, whatever comes of the rest.
        if flags & MNT_FORCE != 0
            && let Some(fuse) = self.vfs.fuse_of(self.vfs.mount_of(root))
        {
            fuse.conn.borrow_mut().abort();
        }
        self.vfs.unmount(root, lazy)?;
        Ok(0)
    }
}
