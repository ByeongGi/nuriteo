//! The mount calls that work on descriptors: `fsopen`, `fsconfig`, `fsmount` and `fspick` make
//! or change a filesystem step by step, `open_tree` and `move_mount` take a tree of mounts and
//! put it somewhere, `mount_setattr` changes the mounts of one, and `statmount` and `listmount`
//! tell of them by their ids.
//!
//! A mount that is in no namespace yet is a tree of its own (`Vfs::keep_apart`), which goes
//! with the descriptor it was made with unless it was put somewhere before.

use std::collections::BTreeSet;

use super::mount::{MS_PRIVATE, MS_SHARED, MS_SLAVE, MS_UNBINDABLE};
use super::{Cx, SysResult, count};
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, PathArg, at, open, statfs};
use crate::file::FileKind;
use crate::file::fscontext::{Asked, FsContext, Phase};
use crate::task::caps::cap;
use crate::vfs::{Follow, MountId, Propagation, Vfs, Vnode};

/// `FSOPEN_CLOEXEC`, `FSMOUNT_CLOEXEC` and `FSPICK_CLOEXEC`.
const CLOEXEC: u32 = 1;
const FSPICK_SYMLINK_NOFOLLOW: u32 = 2;
const FSPICK_NO_AUTOMOUNT: u32 = 4;
const FSPICK_EMPTY_PATH: u32 = 8;

const FSCONFIG_SET_FLAG: u32 = 0;
const FSCONFIG_SET_STRING: u32 = 1;
const FSCONFIG_SET_BINARY: u32 = 2;
const FSCONFIG_SET_PATH: u32 = 3;
const FSCONFIG_SET_PATH_EMPTY: u32 = 4;
const FSCONFIG_SET_FD: u32 = 5;
const FSCONFIG_CMD_CREATE: u32 = 6;
const FSCONFIG_CMD_RECONFIGURE: u32 = 7;
const FSCONFIG_CMD_CREATE_EXCL: u32 = 8;
/// The most bytes of a binary parameter.
const BINARY_MAX: i32 = 1024 * 1024;
/// The longest name of a parameter.
const KEY_MAX: usize = 256;
/// The bytes of all parameters a filesystem without a parser of its own takes.
const PARAMETERS_MAX: usize = 4096 - 2;

const OPEN_TREE_CLONE: u32 = 1;
const AT_RECURSIVE: u32 = 0x8000;

const MOVE_MOUNT_F_SYMLINKS: u32 = 1;
const MOVE_MOUNT_F_EMPTY_PATH: u32 = 4;
const MOVE_MOUNT_T_SYMLINKS: u32 = 0x10;
const MOVE_MOUNT_T_EMPTY_PATH: u32 = 0x40;
const MOVE_MOUNT_SET_GROUP: u32 = 0x100;
const MOVE_MOUNT_BENEATH: u32 = 0x200;
const MOVE_MOUNT_MASK: u32 = 0x377;

/// `MOUNT_ATTR_RDONLY`, `NOSUID`, `NODEV` and `NOEXEC`, which have the values of their `ST_*`.
const ATTR_KEPT: u64 = 0xf;
/// Which of the times of access are kept: 0 is now and then.
const ATTR_ATIME: u64 = 0x70;
const ATTR_NOATIME: u64 = 0x10;
const ATTR_STRICTATIME: u64 = 0x20;
const ATTR_NODIRATIME: u64 = 0x80;
const ATTR_NOSYMFOLLOW: u64 = 0x20_0000;
const ATTRS: u64 = ATTR_KEPT | ATTR_ATIME | ATTR_NODIRATIME | ATTR_NOSYMFOLLOW;
/// The size of the first `struct mount_attr`.
const MOUNT_ATTR: usize = 32;
const PAGE: usize = 4096;

/// `LSMT_ROOT`: the root of the caller in place of a mount.
const LSMT_ROOT: u64 = u64::MAX;
const LISTMOUNT_REVERSE: u32 = 1;
/// The most ids `listmount` is asked for at once.
const LIST_MAX: usize = 1_000_000;

const STATMOUNT_SB_BASIC: u64 = 1;
const STATMOUNT_MNT_BASIC: u64 = 2;
const STATMOUNT_PROPAGATE_FROM: u64 = 4;
const STATMOUNT_MNT_ROOT: u64 = 8;
const STATMOUNT_MNT_POINT: u64 = 0x10;
const STATMOUNT_FS_TYPE: u64 = 0x20;
const STATMOUNT_MNT_NS_ID: u64 = 0x40;
const STATMOUNT_MNT_OPTS: u64 = 0x80;
const STATMOUNT_SB_SOURCE: u64 = 0x200;
/// The size of `struct statmount`, which the strings follow.
const STATMOUNT: usize = 512;

/// The `ST_*` flags of a mount with the attributes `attrs`.
fn flags_of(attrs: u64) -> Result<i64, Errno> {
    let mut flags = (attrs & ATTR_KEPT).cast_signed();
    flags |= match attrs & ATTR_ATIME {
        0 => statfs::ST_RELATIME,
        ATTR_NOATIME => statfs::ST_NOATIME,
        ATTR_STRICTATIME => 0,
        _ => return Err(Errno::EINVAL),
    };
    if attrs & ATTR_NODIRATIME != 0 {
        flags |= statfs::ST_NODIRATIME;
    }
    if attrs & ATTR_NOSYMFOLLOW != 0 {
        flags |= statfs::ST_NOSYMFOLLOW;
    }
    Ok(flags)
}

/// The attributes of a mount with the `ST_*` flags `flags`.
fn attrs_of(flags: i64) -> u64 {
    let has = |flag: i64, attr: u64| if flags & flag != 0 { attr } else { 0 };
    let atime = if flags & statfs::ST_NOATIME != 0 {
        ATTR_NOATIME
    } else if flags & statfs::ST_RELATIME != 0 {
        0
    } else {
        ATTR_STRICTATIME
    };
    flags.cast_unsigned() & ATTR_KEPT
        | atime
        | has(statfs::ST_NODIRATIME, ATTR_NODIRATIME)
        | has(statfs::ST_NOSYMFOLLOW, ATTR_NOSYMFOLLOW)
}

/// What `mount_setattr` is asked to change.
#[derive(Debug, Clone, Copy)]
struct Change {
    set: u64,
    clear: u64,
    propagation: Option<Propagation>,
}

impl Change {
    /// Reads a `struct mount_attr`; `None` when it asks for nothing.
    fn decode(attr: &[u8]) -> Result<Option<Self>, Errno> {
        let Some((known, rest)) = attr.split_at_checked(MOUNT_ATTR) else {
            return Err(Errno::EINVAL);
        };
        // A larger struct is one of a later kernel: its other fields must ask for nothing.
        if attr.len() > PAGE || rest.iter().any(|byte| *byte != 0) {
            return Err(Errno::E2BIG);
        }
        let word = |at: usize| u64::from_le_bytes(known[at..at + 8].try_into().expect("eight"));
        let (set, clear, propagation) = (word(0), word(8), word(16));
        if set == 0 && clear == 0 && propagation == 0 {
            return Ok(None);
        }
        let propagation = match i64::try_from(propagation).map_err(|_| Errno::EINVAL)? {
            0 => None,
            MS_SHARED => Some(Propagation::Shared),
            MS_SLAVE => Some(Propagation::Slave),
            MS_PRIVATE => Some(Propagation::Private),
            MS_UNBINDABLE => Some(Propagation::Unbindable),
            _ => return Err(Errno::EINVAL),
        };
        // Ids are not mapped by a mount (`MOUNT_ATTR_IDMAP`), which Linux says of a filesystem
        // that cannot in the same way.
        if (set | clear) & !ATTRS != 0 {
            return Err(Errno::EINVAL);
        }
        // The times of access are one value: it is set by clearing all of it first.
        let atime = clear & ATTR_ATIME;
        if (atime != 0 && atime != ATTR_ATIME) || (atime == 0 && set & ATTR_ATIME != 0) {
            return Err(Errno::EINVAL);
        }
        flags_of(set)?;
        Ok(Some(Self {
            set,
            clear,
            propagation,
        }))
    }
}

/// A `struct mnt_id_req`.
#[derive(Debug, Clone, Copy)]
pub(super) struct MountRequest {
    id: u64,
    param: u64,
    /// The mount namespace the mount is in; 0 for the caller's.
    ns: u64,
}

impl MountRequest {
    /// # Errors
    /// `EINVAL` for an id of those that are used again, which are below the others.
    pub(super) fn new(id: i64, param: i64, ns: i64) -> Result<Self, Errno> {
        let [id, param, ns] = [id, param, ns].map(i64::cast_unsigned);
        if id <= Vfs::UNIQUE {
            return Err(Errno::EINVAL);
        }
        Ok(Self { id, param, ns })
    }
}

impl Cx<'_> {
    fn context(&self, fd: Fd) -> Result<std::rc::Rc<std::cell::RefCell<FsContext>>, Errno> {
        match &self.file(fd)?.kind {
            FileKind::FsContext(context) => Ok(std::rc::Rc::clone(context)),
            _ => Err(Errno::EINVAL),
        }
    }

    fn install_context(&mut self, context: FsContext, cloexec: bool) -> SysResult {
        let context = std::rc::Rc::new(std::cell::RefCell::new(context));
        let cloexec = if cloexec {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        let flags = OpenFlags::from_bits(open::O_RDWR);
        self.install(FileKind::FsContext(context), flags, cloexec)
    }

    /// `fsopen`: a filesystem of the type `name` to be made, which `fsconfig` is told of.
    pub(super) fn fsopen(&mut self, name: &[u8], flags: u32) -> SysResult {
        self.may_change_mounts()?;
        if flags & !CLOEXEC != 0 {
            return Err(Errno::EINVAL);
        }
        if !super::mount::is_type(name) {
            return Err(Errno::ENODEV);
        }
        // By whom it is served is a parameter of its own here.
        let name = match super::fuse::type_of(name) {
            Some((true, _)) => &b"fuseblk"[..],
            Some((false, _)) => b"fuse",
            None => name,
        };
        let asked = Asked {
            fstype: name.to_vec(),
            ..Asked::default()
        };
        self.install_context(FsContext::new(asked, Phase::Asking), flags & CLOEXEC != 0)
    }

    /// `fspick`: the filesystem mounted at `path`, for `fsconfig` to change.
    pub(super) fn fspick(&mut self, dirfd: DirFd, path: &[u8], flags: u32) -> SysResult {
        self.may_change_mounts()?;
        let known = CLOEXEC | FSPICK_SYMLINK_NOFOLLOW | FSPICK_NO_AUTOMOUNT | FSPICK_EMPTY_PATH;
        if flags & !known != 0 {
            return Err(Errno::EINVAL);
        }
        let follow = if flags & FSPICK_SYMLINK_NOFOLLOW == 0 {
            Follow::Yes
        } else {
            Follow::No
        };
        let node = self.resolve_or_empty(dirfd, path, flags & FSPICK_EMPTY_PATH != 0, follow)?;
        if matches!(node, Vnode::Anon(_)) || !self.vfs.is_mount_root(node) {
            return Err(Errno::EINVAL);
        }
        let id = self.vfs.mount_of(node);
        let asked = Asked {
            fstype: self.vfs.fstype_of(id).into_bytes(),
            read_only: self.vfs.is_sealed(id),
            ..Asked::default()
        };
        self.vfs.acquire(node);
        let made = self.install_context(
            FsContext::new(asked, Phase::Picked(node)),
            flags & CLOEXEC != 0,
        );
        if made.is_err() {
            self.vfs.release(node);
        }
        made
    }

    /// `fsconfig`: one parameter of the filesystem, or that it is made or changed now.
    pub(super) fn fsconfig(
        &mut self,
        fd: i32,
        cmd: u32,
        key: Option<&[u8]>,
        value: Option<&[u8]>,
        aux: i32,
    ) -> SysResult {
        let fd = Fd::new(u32::try_from(fd).map_err(|_| Errno::EINVAL)?);
        let (keyed, valued) = (key.is_some(), value.is_some());
        let path = aux == at::AT_FDCWD || aux >= 0;
        let right = match cmd {
            FSCONFIG_SET_FLAG => keyed && !valued && aux == 0,
            FSCONFIG_SET_STRING => keyed && valued && aux == 0,
            FSCONFIG_SET_BINARY => keyed && valued && (1..=BINARY_MAX).contains(&aux),
            FSCONFIG_SET_PATH | FSCONFIG_SET_PATH_EMPTY => keyed && valued && path,
            FSCONFIG_SET_FD => keyed && !valued && aux >= 0,
            FSCONFIG_CMD_CREATE | FSCONFIG_CMD_CREATE_EXCL | FSCONFIG_CMD_RECONFIGURE => {
                !keyed && !valued && aux == 0
            }
            _ => return Err(Errno::EOPNOTSUPP),
        };
        if !right {
            return Err(Errno::EINVAL);
        }
        let context = self.context(fd)?;
        let mut context = context.borrow_mut();
        match (cmd, key) {
            (FSCONFIG_CMD_CREATE | FSCONFIG_CMD_CREATE_EXCL, _) => self.create(&mut context),
            (FSCONFIG_CMD_RECONFIGURE, _) => {
                self.landlock_mounts()?;
                self.change(&mut context)
            }
            (_, Some(key)) => {
                if key.len() >= KEY_MAX {
                    return Err(Errno::EINVAL);
                }
                if cmd == FSCONFIG_SET_FD {
                    self.file_raw(Fd::new(aux.cast_unsigned()))?;
                }
                let text = (cmd == FSCONFIG_SET_STRING).then_some(value).flatten();
                // The device of a served filesystem may be told as the descriptor it is.
                let number = aux.to_string();
                let device = cmd == FSCONFIG_SET_FD
                    && key == b"fd"
                    && super::fuse::type_of(&context.asked.fstype).is_some();
                let text = if device {
                    Some(number.as_bytes())
                } else {
                    text
                };
                let plain = device || matches!(cmd, FSCONFIG_SET_STRING | FSCONFIG_SET_FLAG);
                self.parameter(&mut context, key, text, plain)
            }
            _ => unreachable!("a parameter has a name"),
        }
    }

    /// Takes the parameter `key` of a filesystem; `plain` is one that is a flag or a string.
    fn parameter(
        &self,
        context: &mut FsContext,
        key: &[u8],
        value: Option<&[u8]>,
        plain: bool,
    ) -> SysResult {
        if !matches!(context.phase, Phase::Asking | Phase::Picked(_)) {
            return Err(Errno::EBUSY);
        }
        match key {
            b"ro" => context.asked.read_only = true,
            b"rw" => context.asked.read_only = false,
            // What is written is where it is at once, and no times are put off.
            b"sync" | b"async" | b"dirsync" | b"lazytime" | b"nolazytime" | b"mand" | b"nomand" => {
            }
            b"source" => {
                let Some(source) = value else {
                    return Err(context.refuse("Non-string source"));
                };
                if context.asked.source.is_some() {
                    return Err(context.refuse("Multiple sources"));
                }
                context.asked.source = Some(source.to_vec());
            }
            _ => {
                let one = Asked {
                    fstype: context.asked.fstype.clone(),
                    options: vec![(key.to_vec(), value.unwrap_or_default().to_vec())],
                    ..Asked::default()
                };
                // A served filesystem stays as it was mounted.
                let fixed = matches!(context.phase, Phase::Picked(_))
                    && super::fuse::type_of(&one.fstype).is_some();
                let options = context.asked.options.iter().chain(&one.options);
                let bytes: usize = options
                    .map(|(key, value)| key.len() + value.len() + 2)
                    .sum();
                if fixed || !plain || self.check_options(&one).is_err() || bytes > PARAMETERS_MAX {
                    let key = String::from_utf8_lossy(key);
                    return Err(context.refuse(&format!("Unknown parameter '{key}'")));
                }
                context.asked.options.extend(one.options);
            }
        }
        Ok(0)
    }

    fn create(&mut self, context: &mut FsContext) -> SysResult {
        if !matches!(context.phase, Phase::Asking) {
            return Err(Errno::EBUSY);
        }
        // It is made once, whether that works or not.
        context.phase = Phase::Done;
        let made = self.make_filesystem(&context.asked, statfs::ST_RELATIME)?;
        context.phase = Phase::Made(made);
        Ok(0)
    }

    /// Changes the filesystem `fspick` chose.
    fn change(&mut self, context: &mut FsContext) -> SysResult {
        let Phase::Picked(root) = context.phase else {
            return Err(Errno::EBUSY);
        };
        let id = self.vfs.mount_of(root);
        self.reseal(id, &context.asked)?;
        context.asked.options.clear();
        Ok(0)
    }

    /// `fsmount`: a mount of the filesystem that was made, in no place yet.
    pub(super) fn fsmount(&mut self, fd: Fd, flags: u32, attrs: u32) -> SysResult {
        self.may_change_mounts()?;
        let attrs = u64::from(attrs);
        if flags & !CLOEXEC != 0 || attrs & !ATTRS != 0 {
            return Err(Errno::EINVAL);
        }
        let kept = flags_of(attrs)?;
        let context = self.context(fd)?;
        let mut context = context.borrow_mut();
        let Phase::Made(made) = context.phase else {
            return Err(match context.phase {
                Phase::Asking => Errno::EINVAL,
                _ => Errno::EBUSY,
            });
        };
        self.may_show(self.vfs.mount_entry(made).fs, kept)?;
        context.phase = Phase::Done;
        self.vfs.set_mount_flags(made, kept);
        self.install_tree(made, flags & CLOEXEC != 0)
    }

    /// Opens the mount `top`, which is on nothing, as a tree of its own.
    fn install_tree(&mut self, top: MountId, cloexec: bool) -> SysResult {
        let root = self.vfs.mount_entry(top).root;
        let tree = self.vfs.keep_apart(top, self.cred().user_ns.clone());
        let cloexec = if cloexec {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        let flags = OpenFlags::from_bits(open::O_PATH);
        let opened = self.install(FileKind::Path(root), flags, cloexec);
        match opened {
            Ok(fd) => self.file_raw(Fd::from_raw(fd))?.tree.set(Some(tree)),
            Err(_) => self.vfs.end_namespace(tree),
        }
        opened
    }

    /// `open_tree`, and with `attr` `open_tree_attr`: a descriptor of what is at `path`, or with
    /// `OPEN_TREE_CLONE` of a copy of the mount there, and of those in it with `AT_RECURSIVE`.
    pub(super) fn open_tree(
        &mut self,
        dirfd: DirFd,
        path: &[u8],
        flags: u32,
        attr: Option<&[u8]>,
    ) -> SysResult {
        let known = at::AT_EMPTY_PATH | at::AT_NO_AUTOMOUNT | at::AT_SYMLINK_NOFOLLOW;
        let clone = flags & OPEN_TREE_CLONE != 0;
        let below = flags & AT_RECURSIVE != 0;
        if flags & !(known | AT_RECURSIVE | OPEN_TREE_CLONE | open::O_CLOEXEC) != 0
            || (below && !clone)
        {
            return Err(Errno::EINVAL);
        }
        if clone {
            self.may_change_mounts()?;
        }
        let change = attr.map(Change::decode).transpose()?.flatten();
        let cloexec = flags & open::O_CLOEXEC;
        let node = self.at_path(dirfd, path, flags)?;
        if !clone {
            if let Some(change) = change {
                self.set_attributes(node, false, change)?;
            }
            return self.open_node(node, OpenFlags::from_bits(open::O_PATH | cloexec), true);
        }
        if !self.vfs.is_in_a_tree(node) {
            self.require_here(node)?;
        }
        let made = self.vfs.bound(node, below)?;
        let change = change.map(|change| self.apply(self.changed(made, below, change)?, change));
        if let Some(Err(errno)) = change {
            self.vfs.discard(made);
            return Err(errno);
        }
        self.install_tree(made, cloexec != 0)
    }

    /// The node the `AT_*` flags of these calls name.
    fn at_path(&self, dirfd: DirFd, path: &[u8], flags: u32) -> Result<Vnode, Errno> {
        let follow = if flags & at::AT_SYMLINK_NOFOLLOW == 0 {
            Follow::Yes
        } else {
            Follow::No
        };
        self.resolve_or_empty(dirfd, path, flags & at::AT_EMPTY_PATH != 0, follow)
    }

    /// `move_mount`: puts the mount, or the tree of its own, at `from` on `to`.
    pub(super) fn move_mount(
        &mut self,
        from: (DirFd, PathArg<'_>),
        to: (DirFd, PathArg<'_>),
        flags: u32,
    ) -> SysResult {
        self.may_change_mounts()?;
        let both = MOVE_MOUNT_BENEATH | MOVE_MOUNT_SET_GROUP;
        if flags & !MOVE_MOUNT_MASK != 0 || flags & both == both {
            return Err(Errno::EINVAL);
        }
        let node = |cx: &Self, (dirfd, path): (DirFd, PathArg<'_>), links: u32, empty: u32| {
            let follow = if flags & links == 0 {
                Follow::No
            } else {
                Follow::Yes
            };
            cx.resolve_or_empty(dirfd, path.as_bytes(), flags & empty != 0, follow)
        };
        let source = node(self, from, MOVE_MOUNT_F_SYMLINKS, MOVE_MOUNT_F_EMPTY_PATH)?;
        let target = node(self, to, MOVE_MOUNT_T_SYMLINKS, MOVE_MOUNT_T_EMPTY_PATH)?;
        self.landlock_mounts()?;
        if flags & MOVE_MOUNT_SET_GROUP != 0 {
            self.require_here(target)?;
            self.vfs.join_group(source, target)?;
            return Ok(0);
        }
        if flags & MOVE_MOUNT_BENEATH != 0 {
            self.require_here(target)?;
            // Where the mount at the target is, under it.
            let place = self.vfs.covers(target).ok_or(Errno::EINVAL)?;
            return self.move_onto(source, place);
        }
        self.move_to(source, target)
    }

    /// `mount_setattr`: changes the attributes of the mount at `path`, and with `AT_RECURSIVE`
    /// of those in it: of all of them, or of none.
    pub(super) fn mount_setattr(
        &mut self,
        dirfd: DirFd,
        path: &[u8],
        flags: u32,
        attr: &[u8],
    ) -> SysResult {
        let known = at::AT_EMPTY_PATH | at::AT_NO_AUTOMOUNT | at::AT_SYMLINK_NOFOLLOW;
        if flags & !(known | AT_RECURSIVE) != 0 {
            return Err(Errno::EINVAL);
        }
        if attr.len() < MOUNT_ATTR {
            return Err(Errno::EINVAL);
        }
        self.may_change_mounts()?;
        let Some(change) = Change::decode(attr)? else {
            return Ok(0);
        };
        let node = self.at_path(dirfd, path, flags)?;
        self.set_attributes(node, flags & AT_RECURSIVE != 0, change)
    }

    fn set_attributes(&mut self, root: Vnode, below: bool, change: Change) -> SysResult {
        if !self.vfs.is_in_a_tree(root) {
            self.require_here(root)?;
        }
        if !self.vfs.is_mount_root(root) {
            return Err(Errno::EINVAL);
        }
        let mounts = self.changed(self.vfs.mount_of(root), below, change)?;
        self.apply(mounts, change)
    }

    /// The mounts of the tree `top`, or with no `below` that mount, with the flags they have
    /// once `change` is made.
    ///
    /// # Errors
    /// `EPERM` where that loosens what a namespace above set, `EBUSY` for one that is written
    /// and is to be read-only.
    fn changed(
        &self,
        top: MountId,
        below: bool,
        change: Change,
    ) -> Result<Vec<(MountId, i64)>, Errno> {
        let mounts = if below { self.vfs.tree(top) } else { vec![top] };
        let written = if change.set & statfs::ST_RDONLY.cast_unsigned() != 0 {
            self.written_mounts()
        } else {
            BTreeSet::new()
        };
        let changed = mounts.into_iter().map(|id| {
            let entry = self.vfs.mount_entry(id);
            let was = attrs_of(entry.flags);
            let now = was & !change.clear | change.set;
            if entry.foreign && was & !now & (ATTR_KEPT | ATTR_NOSYMFOLLOW) != 0 {
                return Err(Errno::EPERM);
            }
            let read_only = (statfs::ST_RDONLY).cast_unsigned();
            if now & !was & read_only != 0 && written.contains(&id) {
                return Err(Errno::EBUSY);
            }
            Ok((id, flags_of(now)?))
        });
        changed.collect()
    }

    fn apply(&mut self, mounts: Vec<(MountId, i64)>, change: Change) -> SysResult {
        for (id, flags) in mounts {
            self.vfs.set_mount_flags(id, flags);
            if let Some(kind) = change.propagation {
                self.vfs.set_propagation(id, kind);
            }
        }
        Ok(0)
    }

    /// The mount namespace `req` asks about, which the caller must be let to look into when it
    /// is another than its own.
    fn asked_ns(&self, req: MountRequest) -> Result<u64, Errno> {
        let own = self.mnt().ino;
        if req.ns == 0 || req.ns == own {
            return Ok(own);
        }
        let owner = self.vfs.owner_of_ns(req.ns).ok_or(Errno::ENOENT)?;
        if self.cred().can_in(&owner, cap::SYS_ADMIN) {
            Ok(req.ns)
        } else {
            Err(Errno::ENOENT)
        }
    }

    /// The mount with the id `id` in the namespace `ns`. One that is not reached from the
    /// root of the caller is only for who may change what is mounted.
    fn numbered(&self, id: u64, ns: u64) -> Result<MountId, Errno> {
        let found = Vfs::mount_numbered(id);
        let found = found.filter(|id| self.vfs.mount_entry(*id).ns == Some(ns));
        let id = found.ok_or(Errno::ENOENT)?;
        let reached = self.walker().place_of(self.vfs.mount_entry(id)).is_some();
        let owner = self.vfs.owner_of_ns(ns).ok_or(Errno::ENOENT)?;
        if !reached && !self.cred().can_in(&owner, cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        Ok(id)
    }

    /// `statmount`: what `param` asks of a mount, as a `struct statmount` and the strings it
    /// has. Returns how many bytes of it there are in `out`.
    pub(super) fn statmount(&self, req: MountRequest, out: &mut [u8], flags: u32) -> SysResult {
        if flags != 0 {
            return Err(Errno::EINVAL);
        }
        let ns = self.asked_ns(req)?;
        let id = self.numbered(req.id, ns)?;
        let walker = self.walker();
        let mount = self.vfs.mount_entry(id);
        let mut told = [0; STATMOUNT];
        let mut mask = 0;
        let mut put = |at: usize, value: &[u8]| told[at..at + value.len()].copy_from_slice(value);
        if req.param & STATMOUNT_SB_BASIC != 0 {
            mask |= STATMOUNT_SB_BASIC;
            put(16, &mount.dev.major.to_le_bytes());
            put(20, &mount.dev.minor.to_le_bytes());
            put(24, &mount.fs.statfs_kind().0.to_le_bytes());
            put(32, &u32::from(self.vfs.is_sealed(id)).to_le_bytes());
        }
        if req.param & STATMOUNT_MNT_BASIC != 0 {
            mask |= STATMOUNT_MNT_BASIC;
            // The root of a tree is on itself.
            let parent = mount.mountpoint.map_or(id, |at| self.vfs.mount_of(at));
            let numbers = [id, parent].map(Vfs::mount_number);
            put(40, &(Vfs::UNIQUE + numbers[0]).to_le_bytes());
            put(48, &(Vfs::UNIQUE + numbers[1]).to_le_bytes());
            put(56, &numbers[0].to_le_bytes()[..4]);
            put(60, &numbers[1].to_le_bytes()[..4]);
            put(64, &attrs_of(mount.flags).to_le_bytes());
            let shared = mount.group.map_or(0, |_| MS_SHARED);
            let slave = mount.master.map_or(0, |_| MS_SLAVE);
            let unbindable = if mount.unbindable { MS_UNBINDABLE } else { 0 };
            let spreads = match shared | slave | unbindable {
                0 => MS_PRIVATE,
                kinds => kinds,
            };
            put(72, &spreads.to_le_bytes());
            put(80, &u64::from(mount.group.unwrap_or(0)).to_le_bytes());
            put(88, &u64::from(mount.master.unwrap_or(0)).to_le_bytes());
        }
        if req.param & STATMOUNT_PROPAGATE_FROM != 0 {
            mask |= STATMOUNT_PROPAGATE_FROM;
            let from = walker.takes_from(id, ns).unwrap_or(0);
            put(96, &u64::from(from).to_le_bytes());
        }
        if req.param & STATMOUNT_MNT_NS_ID != 0 {
            mask |= STATMOUNT_MNT_NS_ID;
            put(112, &ns.to_le_bytes());
        }
        let mut strings = Vec::new();
        let options = walker.proc_options(id);
        let asked: [(u64, usize, Vec<u8>); 5] = [
            (STATMOUNT_FS_TYPE, 36, mount.fs.name().into()),
            (STATMOUNT_MNT_ROOT, 104, walker.root_of(mount)),
            (
                STATMOUNT_MNT_POINT,
                108,
                walker.place_of(mount).unwrap_or_default(),
            ),
            (
                STATMOUNT_MNT_OPTS,
                4,
                options.trim_start_matches(',').into(),
            ),
            (STATMOUNT_SB_SOURCE, 124, mount.source.to_vec()),
        ];
        for (bit, at, text) in asked {
            // The options are left out where there are none, as the kernel has it.
            if req.param & bit == 0 || (bit == STATMOUNT_MNT_OPTS && text.is_empty()) {
                continue;
            }
            mask |= bit;
            put(
                at,
                &u32::try_from(strings.len()).expect("short").to_le_bytes(),
            );
            strings.extend(text);
            strings.push(0);
        }
        if !strings.is_empty() && out.len() < STATMOUNT + strings.len() {
            return Err(Errno::EOVERFLOW);
        }
        let all = u32::try_from(STATMOUNT + strings.len()).expect("short");
        put(0, &all.to_le_bytes());
        put(8, &mask.to_le_bytes());
        let mut wrote = 0;
        for (to, from) in out.iter_mut().zip(told.iter().chain(&strings)) {
            *to = *from;
            wrote += 1;
        }
        Ok(count(wrote))
    }

    /// `listmount`: the ids of the mounts below one, 8 bytes each, as many as `out` has room
    /// for, after the id `param` names. Returns the bytes written.
    pub(super) fn listmount(&self, req: MountRequest, out: &mut [u8], flags: u32) -> SysResult {
        if flags & !LISTMOUNT_REVERSE != 0 {
            return Err(Errno::EINVAL);
        }
        if out.len() / 8 > LIST_MAX {
            return Err(Errno::EOVERFLOW);
        }
        if req.param != 0 && req.param <= Vfs::UNIQUE {
            return Err(Errno::EINVAL);
        }
        let ns = self.asked_ns(req)?;
        let mut walker = self.walker();
        let mut itself = None;
        if req.id != LSMT_ROOT {
            let id = self.numbered(req.id, ns)?;
            itself = Some(id);
            walker.root = self.vfs.mount_entry(id).root;
        } else if let Some(root) = self.vfs.root_of_ns(ns).filter(|_| ns != self.mnt().ino) {
            walker.root = root;
        }
        let back = flags & LISTMOUNT_REVERSE != 0;
        let here = || self.vfs.mounts().filter(|(_, mount)| mount.ns == Some(ns));
        let inside = walker.all_inside(here().map(|(_, mount)| mount.root));
        let mut ids: Vec<u64> = here()
            .filter(|(id, mount)| Some(*id) != itself && inside.contains(&mount.root))
            .map(|(id, _)| Vfs::UNIQUE + Vfs::mount_number(id))
            .filter(|id| match req.param {
                0 => true,
                last if back => *id < last,
                last => *id > last,
            })
            .collect();
        if back {
            ids.reverse();
        }
        let mut wrote = 0;
        for (to, id) in out.chunks_exact_mut(8).zip(ids) {
            to.copy_from_slice(&id.to_le_bytes());
            wrote += 8;
        }
        Ok(count(wrote))
    }
}
