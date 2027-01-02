//! An ext2, ext3 or ext4 filesystem image, read, and written where nothing in it needs more
//! than is known here.
//!
//! The image is the bytes of a block device as `mke2fs` laid them out, held whole. Everything
//! is changed in place in them, and [`FileStore::unwritten`] gives the blocks that changed
//! to whoever has the device.
//!
//! What is read: the superblock, the group descriptors, inodes, the blocks of a file by its
//! extent tree or by its block map, directories, symbolic links and extended attributes. The
//! features that change where data is (inline data, encryption, a casefolded directory, meta
//! block groups) are refused when the image is opened, and so is a journal that has something
//! to replay, which [`ExtImage::open_unreplayed`] passes over.
//!
//! What is written: the same, with the bitmaps, the counts and the checksums of all of it
//! (`metadata_csum`, `uninit_bg`). The journal is left empty and nothing is written to it: an
//! image that was not unmounted is marked as one to check, as an ext2 is. A directory with an
//! index loses the index when a name is added to it, and is then searched from its start; its
//! blocks are those of a directory that never had one. `e2fsck -D` makes the index again.

mod attrs;
mod change;
mod dirs;
mod room;
mod runs;
mod sums;

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use crate::fs::{
    Attr, DirEntry, Error, FileKind, FileStore, Ino, NewInode, RenameMode, Seek, SetAttr, Space,
    Timespec, Unwritten, Usage, Xattrs,
};
use dirs::Names;
use runs::Runs;
use sums::{crc16, crc32, halves};

const MAGIC: u16 = 0xef53;
/// The inode of the root directory.
const EXT_ROOT: u64 = 2;

const INCOMPAT_FILETYPE: u32 = 0x2;
const INCOMPAT_RECOVER: u32 = 0x4;
const INCOMPAT_EXTENTS: u32 = 0x40;
const INCOMPAT_64BIT: u32 = 0x80;
const INCOMPAT_MMP: u32 = 0x100;
const INCOMPAT_FLEX_BG: u32 = 0x200;
const INCOMPAT_EA_INODE: u32 = 0x400;
const INCOMPAT_CSUM_SEED: u32 = 0x2000;
const INCOMPAT_LARGEDIR: u32 = 0x4000;
/// The features that leave everything read here where it is read.
const INCOMPAT_READ: u32 = INCOMPAT_FILETYPE
    | INCOMPAT_EXTENTS
    | INCOMPAT_64BIT
    | INCOMPAT_MMP
    | INCOMPAT_FLEX_BG
    | INCOMPAT_EA_INODE
    | INCOMPAT_CSUM_SEED
    | INCOMPAT_LARGEDIR;

/// The features an image is written with. A multiple mount protection block would have to be
/// written all the time, and values in inodes of their own counted.
const INCOMPAT_WRITTEN: u32 = INCOMPAT_READ & !INCOMPAT_MMP & !INCOMPAT_EA_INODE;

const COMPAT_HAS_JOURNAL: u32 = 0x4;
const COMPAT_RESIZE_INODE: u32 = 0x10;
const COMPAT_SPARSE_SUPER2: u32 = 0x200;

const RO_SPARSE_SUPER: u32 = 0x1;
const RO_LARGE_FILE: u32 = 0x2;
const RO_BTREE_DIR: u32 = 0x4;
const RO_HUGE_FILE: u32 = 0x8;
const RO_GDT_CSUM: u32 = 0x10;
const RO_DIR_NLINK: u32 = 0x20;
const RO_EXTRA_ISIZE: u32 = 0x40;
const RO_METADATA_CSUM: u32 = 0x400;
/// The features of `ro_compat` an image is written with. The others are quotas, clusters of
/// blocks, projects, verity, and files left to delete in a file of their own.
const RO_WRITTEN: u32 = RO_SPARSE_SUPER
    | RO_LARGE_FILE
    | RO_BTREE_DIR
    | RO_HUGE_FILE
    | RO_GDT_CSUM
    | RO_DIR_NLINK
    | RO_EXTRA_ISIZE
    | RO_METADATA_CSUM;

/// Where the fields of the superblock are that are changed, or read in more than one place.
mod sb {
    pub(super) const AT: u64 = 1024;
    pub(super) const RESERVED_BLOCKS: u64 = 8;
    pub(super) const FREE_BLOCKS: u64 = 12;
    pub(super) const FREE_INODES: u64 = 16;
    pub(super) const MOUNTED: u64 = 44;
    pub(super) const WRITTEN: u64 = 48;
    pub(super) const MOUNTS: u64 = 52;
    pub(super) const STATE: u64 = 58;
    pub(super) const RO_COMPAT: u64 = 100;
    pub(super) const RESERVED_GDT: u64 = 206;
    pub(super) const ORPHAN: u64 = 232;
    pub(super) const FREE_BLOCKS_HIGH: u64 = 0x158;
    pub(super) const EXTRA_WANTED: u64 = 0x15e;
    pub(super) const OVERHEAD: u64 = 0x248;
    pub(super) const BACKUPS: u64 = 0x24c;
    pub(super) const CHECKSUM: u64 = 0x3fc;
    /// `s_state`: everything was written when it was unmounted.
    pub(super) const VALID: u16 = 1;
}

/// The blocks are named by an extent tree.
const FLAG_EXTENTS: u32 = 0x8_0000;
/// A directory has a hash index.
const FLAG_INDEX: u32 = 0x1000;
/// `i_blocks` counts blocks of the filesystem.
const FLAG_HUGE_FILE: u32 = 0x4_0000;
/// The flags `lsattr` shows, and those `chattr` may name: of these [`FLAGS_FIXED`] cannot be
/// changed here.
const FLAGS_SHOWN: u32 = 0x705b_dfff;
const FLAGS_NAMED: u32 = 0x604b_c0ff;
/// Extents and blocks are not made into each other; no journal is written, so no data goes to it;
/// and there are no projects and no names without regard to case.
const FLAGS_FIXED: u32 = FLAG_EXTENTS | 0x4000 | 0x2000_0000 | 0x4000_0000 | 0x40_0000;
/// Flags only a directory has: `DIRSYNC` and `TOPDIR`.
const FLAGS_OF_DIRS: u32 = 0x3_0000;
/// Flags a file that is neither has: `NODUMP` and `NOATIME`.
const FLAGS_OF_OTHERS: u32 = 0xc0;
/// Flags a new file has from its directory, as Linux has it, but for the fixed ones.
const FLAGS_INHERITED: u32 = 0x1_86cf;
/// The data is in the inode, or a value of an extended attribute is the data.
const FLAG_ELSEWHERE: u32 = 0x1000_0000 | 0x20_0000;

fn corrupt(what: &str) -> Error {
    Error::Corrupt(format!("ext image: {what}"))
}

/// One inode as it is on disk.
#[derive(Debug, Clone)]
struct Inode {
    mode: u16,
    uid: u32,
    gid: u32,
    size: u64,
    links: u16,
    flags: u32,
    /// `i_blocks`, in 512-byte sectors.
    sectors: u32,
    /// The block of extended attributes, when there is one.
    file_acl: u32,
    /// The high half of `file_acl`, in an image with more than 2^32 blocks.
    file_acl_high: u16,
    /// `i_dtime`: when it was deleted, or the next inode in the chain of those to delete.
    deleted: u32,
    generation: u32,
    block: [u8; 60],
    atime: Timespec,
    mtime: Timespec,
    ctime: Timespec,
    btime: Timespec,
}

impl Inode {
    fn kind(&self) -> Result<FileKind, Error> {
        Ok(match self.mode & 0xf000 {
            0x8000 => FileKind::Regular,
            0x4000 => FileKind::Directory,
            0xa000 => FileKind::Symlink,
            0x2000 => FileKind::CharDev,
            0x6000 => FileKind::BlockDev,
            0x1000 => FileKind::Fifo,
            0xc000 => FileKind::Socket,
            _ => return Err(corrupt("an inode of no file type")),
        })
    }

    fn word(&self, index: usize) -> u32 {
        let at = index * 4;
        u32::from_le_bytes(self.block[at..at + 4].try_into().expect("four bytes"))
    }

    /// The device number of a device node, as `st_rdev` carries it.
    fn rdev(&self) -> u64 {
        let (old, new) = (self.word(0), self.word(1));
        let (major, minor) = if old != 0 {
            ((old >> 8) & 0xff, old & 0xff)
        } else {
            (
                (new & 0xf_ff00) >> 8,
                (new & 0xff) | ((new >> 12) & 0xf_ff00),
            )
        };
        u64::from(minor & 0xff) | (u64::from(major) << 8) | (u64::from(minor & !0xff) << 12)
    }

    fn set_word(&mut self, index: usize, value: u32) {
        let at = index * 4;
        self.block[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }

    /// Whether its blocks are named in it: a device has its number there, and a short symbolic
    /// link its target.
    fn has_blocks(&self, block: u64) -> bool {
        match self.mode & 0xf000 {
            0x8000 | 0x4000 => true,
            0xa000 => !self.is_short_link(block),
            _ => false,
        }
    }

    /// A short target is in the inode, where the block numbers of a file are: the inode then
    /// has no blocks but the one of its extended attributes.
    fn is_short_link(&self, block: u64) -> bool {
        let attributes = if self.file_acl == 0 { 0 } else { block / 512 };
        self.size < 60 && u64::from(self.sectors) <= attributes
    }
}

/// Where a group has its bitmaps and its inodes, as block numbers.
#[derive(Debug, Clone, Copy)]
struct Group {
    blocks_map: u64,
    inodes_map: u64,
    table: u64,
}

/// What the superblock says that does not change while the image is open.
#[derive(Debug, Clone)]
struct Layout {
    block: u64,
    blocks: u64,
    first_data: u64,
    per_group: u64,
    inodes: u64,
    inodes_per_group: u64,
    inode_size: u64,
    first_inode: u64,
    desc_size: u64,
    compat: u32,
    incompat: u32,
    ro_compat: u32,
    uuid: [u8; 16],
    /// What every CRC-32C starts from.
    seed: u32,
}

impl Layout {
    fn sums_metadata(&self) -> bool {
        self.ro_compat & RO_METADATA_CSUM != 0
    }

    fn sums_groups(&self) -> bool {
        self.ro_compat & (RO_METADATA_CSUM | RO_GDT_CSUM) != 0
    }

    fn has_types(&self) -> bool {
        self.incompat & INCOMPAT_FILETYPE != 0
    }

    /// A block of it as a length in memory.
    fn block_len(&self) -> usize {
        usize::try_from(self.block).expect("at most 64 KiB")
    }
}

/// An ext2, ext3 or ext4 image, as a store of files. It only reads until
/// [`FileStore::begin_writing`].
#[derive(Debug)]
pub struct ExtImage {
    data: Vec<u8>,
    disk: Layout,
    groups: Vec<Group>,
    /// Where the filesystem has the superblock, the descriptors, the bitmaps and the inodes, as
    /// the first block and the one after the last: no file has a block there. In order.
    zones: Vec<(u64, u64)>,
    free_blocks: u64,
    free_inodes: u64,
    writing: bool,
    /// `s_state` as it was before the image was written.
    state: u16,
    /// The blocks that changed since they were last taken.
    dirty: BTreeSet<u64>,
    /// The groups whose bitmaps or counts changed since their checksums were made.
    touched: BTreeSet<usize>,
    /// Whether the counts of the superblock changed.
    counted: bool,
    /// How many hold each inode that is held.
    held: BTreeMap<u64, u64>,
    /// The inodes that are held and have no name, and whether they may get one.
    orphans: BTreeMap<u64, bool>,
    /// The newest time that was given, for what is stamped without one.
    now: Timespec,
    /// The directory each removed directory that is held was in, which is held for it. What
    /// its own `..` says is not asked: an image may say there what it likes.
    was_in: BTreeMap<u64, u64>,
    /// The entries an inode was found by, for the path of a file that is not a directory, and
    /// how many they are.
    names: RefCell<BTreeMap<u64, Found>>,
    named: Cell<usize>,
    /// Directories and the blocks of files as they were last read.
    dirs: RefCell<BTreeMap<u64, Rc<Names>>>,
    maps: RefCell<BTreeMap<u64, Rc<Runs>>>,
}

/// The names an inode was found by, each with its directory.
type Found = BTreeSet<(u64, Vec<u8>)>;

/// How many directories, files and names are remembered, before all are forgotten, and how
/// many runs of blocks of all those files: an image can say that many files have one map.
const KEPT: usize = 256;
const KEPT_NAMES: usize = 65536;
const KEPT_RUNS: usize = 1 << 18;
/// The blocks a number of 48 bits names, which is what an extent has room for.
const MOST_BLOCKS: u64 = 1 << 48;

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(bytes[at..at + 2].try_into().expect("two bytes"))
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

impl ExtImage {
    /// Reads the superblock and the group descriptors of `data`.
    ///
    /// # Errors
    /// [`Error::Invalid`] when the bytes are no ext filesystem, or one with a feature that is
    /// not read here; [`Error::Unreplayed`] when its journal has something to replay;
    /// [`Error::Corrupt`] when its own figures do not fit it.
    pub fn open(data: Vec<u8>) -> Result<Self, Error> {
        let image = Self::open_unreplayed(data)?;
        if image.disk.incompat & INCOMPAT_RECOVER != 0 {
            return Err(Error::Unreplayed);
        }
        Ok(image)
    }

    /// Reads it as [`ExtImage::open`] does, and passes over what its journal has to replay
    /// (`noload`): what is read may be older than what was written last, and may not fit
    /// together.
    ///
    /// # Errors
    /// Those of [`ExtImage::open`] but [`Error::Unreplayed`].
    pub fn open_unreplayed(data: Vec<u8>) -> Result<Self, Error> {
        let sb = data.get(1024..2048).ok_or(Error::Invalid)?;
        if u16_at(sb, 56) != MAGIC {
            return Err(Error::Invalid);
        }
        let incompat = u32_at(sb, 96);
        if incompat & !(INCOMPAT_READ | INCOMPAT_RECOVER) != 0 {
            return Err(Error::Invalid);
        }
        let disk = Self::layout(sb)?;
        if disk.sums_metadata() && crc32(!0, &sb[..0x3fc]) != u32_at(sb, 0x3fc) {
            return Err(corrupt("the checksum of the superblock"));
        }
        let wide = incompat & INCOMPAT_64BIT != 0;
        let high = if wide {
            u64::from(u32_at(sb, 0x158)) << 32
        } else {
            0
        };
        let (free_blocks, free_inodes) = (
            (high | u64::from(u32_at(sb, 12))).min(disk.blocks),
            u64::from(u32_at(sb, 16)).min(disk.inodes),
        );
        let state = u16_at(sb, 58);
        let groups = Self::read_groups(&data, &disk)?;
        let mut image = Self {
            data,
            disk,
            groups,
            zones: Vec::new(),
            free_blocks,
            free_inodes,
            writing: false,
            state,
            dirty: BTreeSet::new(),
            touched: BTreeSet::new(),
            counted: false,
            held: BTreeMap::new(),
            orphans: BTreeMap::new(),
            now: Timespec::default(),
            was_in: BTreeMap::new(),
            names: RefCell::new(BTreeMap::new()),
            named: Cell::new(0),
            dirs: RefCell::new(BTreeMap::new()),
            maps: RefCell::new(BTreeMap::new()),
        };
        image.find_zones();
        // A root that is no directory is no filesystem to mount.
        if image.inode(EXT_ROOT)?.kind()? != FileKind::Directory {
            return Err(corrupt("the root is not a directory"));
        }
        Ok(image)
    }

    fn layout(sb: &[u8]) -> Result<Layout, Error> {
        let log_block = u32_at(sb, 24);
        if log_block > 6 {
            return Err(corrupt("the block size"));
        }
        let block = 1024_u64 << log_block;
        let incompat = u32_at(sb, 96);
        let wide = incompat & INCOMPAT_64BIT != 0;
        let high = if wide {
            u64::from(u32_at(sb, 0x150)) << 32
        } else {
            0
        };
        // Revision 0 has inodes of 128 bytes and says no size, and its first ten are its own.
        let (inode_size, first_inode) = if u32_at(sb, 76) == 0 {
            (128, 11)
        } else {
            (u64::from(u16_at(sb, 88)), u64::from(u32_at(sb, 84)))
        };
        let uuid: [u8; 16] = sb[104..120].try_into().expect("sixteen bytes");
        let disk = Layout {
            block,
            blocks: u64::from(u32_at(sb, 4)) | high,
            first_data: u64::from(u32_at(sb, 20)),
            per_group: u64::from(u32_at(sb, 32)),
            inodes: u64::from(u32_at(sb, 0)),
            inodes_per_group: u64::from(u32_at(sb, 40)),
            inode_size,
            first_inode,
            desc_size: if wide { u64::from(u16_at(sb, 254)) } else { 32 },
            compat: u32_at(sb, 92),
            incompat,
            ro_compat: u32_at(sb, 100),
            uuid,
            seed: if incompat & INCOMPAT_CSUM_SEED != 0 {
                u32_at(sb, 0x270)
            } else {
                crc32(!0, &uuid)
            },
        };
        // A bitmap is one block.
        let bits = block * 8;
        if !(1..=bits).contains(&disk.per_group)
            || !(1..=bits).contains(&disk.inodes_per_group)
            || !(128..=block).contains(&disk.inode_size)
            || !disk.inode_size.is_power_of_two()
            || (wide && !(64..=block).contains(&disk.desc_size))
            || !disk.desc_size.is_power_of_two()
            || disk.blocks > MOST_BLOCKS
            || disk.first_data > 1
        {
            return Err(corrupt("the superblock"));
        }
        Ok(disk)
    }

    fn read_groups(data: &[u8], disk: &Layout) -> Result<Vec<Group>, Error> {
        let count = (disk.blocks.saturating_sub(disk.first_data)).div_ceil(disk.per_group);
        let start = (disk.first_data + 1) * disk.block;
        let size = usize::try_from(disk.desc_size).expect("at most a block");
        let mut groups = Vec::new();
        for group in 0..count {
            let desc = group
                .checked_mul(disk.desc_size)
                .and_then(|at| usize::try_from(start.checked_add(at)?).ok())
                .and_then(|at| data.get(at..at.checked_add(size)?))
                .ok_or_else(|| corrupt("a group descriptor outside the image"))?;
            let block = |low: usize, high: usize| {
                let high = if size >= 64 { u32_at(desc, high) } else { 0 };
                u64::from(u32_at(desc, low)) | (u64::from(high) << 32)
            };
            groups.push(Group {
                blocks_map: block(0, 0x20),
                inodes_map: block(4, 0x24),
                table: block(8, 0x28),
            });
        }
        Ok(groups)
    }

    /// Whether the image is one the filesystem type `name` mounts: `ext2` has no journal and
    /// `ext3` has one, and neither has what came with `ext4`, which mounts them all.
    #[must_use]
    pub fn is_of_type(&self, name: &str) -> bool {
        let journal = self.disk.compat & COMPAT_HAS_JOURNAL != 0;
        let old = self.disk.incompat & !(INCOMPAT_FILETYPE | INCOMPAT_RECOVER) == 0;
        match name {
            "ext2" => old && !journal,
            "ext3" => old && journal,
            _ => true,
        }
    }

    /// The size of a block of the image.
    #[must_use]
    pub fn block_size(&self) -> u64 {
        self.disk.block
    }

    /// The number of the inode on disk for an inode of the store: the root is 2 there.
    fn disk(ino: Ino) -> u64 {
        if ino == Ino::ROOT { EXT_ROOT } else { ino.0 }
    }

    fn stored_as(disk: u64) -> Ino {
        if disk == EXT_ROOT {
            Ino::ROOT
        } else {
            Ino(disk)
        }
    }

    fn bytes(&self, at: u64, len: u64) -> Result<&[u8], Error> {
        let start = usize::try_from(at).map_err(|_| corrupt("an offset"))?;
        let len = usize::try_from(len).map_err(|_| corrupt("a length"))?;
        start
            .checked_add(len)
            .and_then(|end| self.data.get(start..end))
            .ok_or_else(|| corrupt("a block outside the image"))
    }

    fn block_bytes(&self, block: u64) -> Result<&[u8], Error> {
        let at = block
            .checked_mul(self.disk.block)
            .ok_or_else(|| corrupt("a block number"))?;
        self.bytes(at, self.disk.block)
    }

    /// The `len` bytes at `at` to change, whose blocks are then written.
    fn bytes_mut(&mut self, at: u64, len: u64) -> Result<&mut [u8], Error> {
        self.bytes(at, len)?;
        let block = self.disk.block;
        self.dirty.extend(at / block..(at + len).div_ceil(block));
        let start = usize::try_from(at).map_err(|_| corrupt("an offset"))?;
        let len = usize::try_from(len).map_err(|_| corrupt("a length"))?;
        Ok(&mut self.data[start..start + len])
    }

    fn block_mut(&mut self, block: u64) -> Result<&mut [u8], Error> {
        let at = block
            .checked_mul(self.disk.block)
            .ok_or_else(|| corrupt("a block number"))?;
        self.bytes_mut(at, self.disk.block)
    }

    /// Writes `bytes` over what is at `at`, and marks nothing when they are what is there.
    fn put(&mut self, at: u64, bytes: &[u8]) -> Result<(), Error> {
        if self.bytes(at, bytes.len() as u64)? != bytes {
            self.bytes_mut(at, bytes.len() as u64)?
                .copy_from_slice(bytes);
        }
        Ok(())
    }

    fn sb_u16(&self, field: u64) -> u16 {
        u16_at(&self.data, usize::try_from(sb::AT + field).expect("small"))
    }

    fn sb_u32(&self, field: u64) -> u32 {
        u32_at(&self.data, usize::try_from(sb::AT + field).expect("small"))
    }

    fn put_sb(&mut self, field: u64, bytes: &[u8]) {
        self.put(sb::AT + field, bytes)
            .expect("the superblock was read");
    }

    /// Where the inode `number` is, in bytes.
    fn inode_at(&self, number: u64) -> Result<u64, Error> {
        // Inode 1 holds the bad blocks and is no file; the store's root is inode 2.
        // Those before the first for files are the journal and such, which no name leads to.
        let own = number != EXT_ROOT && number < self.disk.first_inode.max(EXT_ROOT);
        if own || number > self.disk.inodes {
            return Err(Error::NotFound);
        }
        let (group, index) = (
            (number - 1) / self.disk.inodes_per_group,
            (number - 1) % self.disk.inodes_per_group,
        );
        let group = usize::try_from(group)
            .ok()
            .and_then(|group| self.groups.get(group))
            .ok_or_else(|| corrupt("an inode of no group"))?;
        group
            .table
            .checked_mul(self.disk.block)
            .and_then(|at| at.checked_add(index * self.disk.inode_size))
            .ok_or_else(|| corrupt("an inode table"))
    }

    /// The checksum of an inode, whose own fields count as zeros, and whether its high half is
    /// kept too.
    fn inode_sum(&self, number: u64, raw: &[u8]) -> (u32, bool) {
        let mut raw = raw.to_vec();
        raw[124..126].fill(0);
        let wide = raw.len() > 128 && u16_at(&raw, 128) >= 4;
        if wide {
            raw[130..132].fill(0);
        }
        let generation = u32_at(&raw, 100);
        (crc32(self.inode_seed(number, generation), &raw), wide)
    }

    /// What the checksums of the blocks of an inode start from.
    fn inode_seed(&self, number: u64, generation: u32) -> u32 {
        let number = u32::try_from(number).expect("an inode number has 32 bits");
        crc32(
            crc32(self.disk.seed, &number.to_le_bytes()),
            &generation.to_le_bytes(),
        )
    }

    fn inode(&self, number: u64) -> Result<Inode, Error> {
        let raw = self.bytes(self.inode_at(number)?, self.disk.inode_size)?;
        let mode = u16_at(raw, 0);
        let links = u16_at(raw, 26);
        let gone = links == 0 && u32_at(raw, 20) != 0 && !self.orphans.contains_key(&number);
        if mode == 0 || gone {
            return Err(Error::NotFound);
        }
        if self.disk.sums_metadata() {
            let (sum, wide) = self.inode_sum(number, raw);
            let (low, high) = halves(sum);
            if low != u16_at(raw, 124) || (wide && high != u16_at(raw, 130)) {
                return Err(corrupt("the checksum of an inode"));
            }
        }
        // The fields past the first 128 bytes are there when the inode says so.
        let extra = if raw.len() > 128 {
            usize::from(u16_at(raw, 128))
        } else {
            0
        };
        let has = |field_end: usize| 128 + extra >= field_end && raw.len() >= field_end;
        let time = |seconds: usize, more: usize| {
            let more = if has(more + 4) { u32_at(raw, more) } else { 0 };
            Timespec {
                // The two low bits of the extra field carry the seconds on past 2038.
                sec: i64::from(u32_at(raw, seconds).cast_signed()) + (i64::from(more & 3) << 32),
                nsec: (more >> 2).min(999_999_999),
            }
        };
        let (atime, ctime, mtime) = (time(8, 140), time(12, 132), time(16, 136));
        let btime = if has(152) {
            let more = u32_at(raw, 148);
            Timespec {
                sec: i64::from(u32_at(raw, 144).cast_signed()) + (i64::from(more & 3) << 32),
                nsec: (more >> 2).min(999_999_999),
            }
        } else {
            ctime
        };
        let size_high = u64::from(u32_at(raw, 108)) << 32;
        let is_dir = mode & 0xf000 == 0x4000;
        let inode = Inode {
            mode,
            uid: u32::from(u16_at(raw, 2)) | (u32::from(u16_at(raw, 120)) << 16),
            gid: u32::from(u16_at(raw, 24)) | (u32::from(u16_at(raw, 122)) << 16),
            // The high half is the size of a file; of a directory, only with large_dir.
            size: u64::from(u32_at(raw, 4)) | if is_dir { 0 } else { size_high },
            links,
            flags: u32_at(raw, 32),
            sectors: u32_at(raw, 28),
            file_acl: u32_at(raw, 104),
            file_acl_high: u16_at(raw, 118),
            deleted: u32_at(raw, 20),
            generation: u32_at(raw, 100),
            block: raw[40..100].try_into().expect("sixty bytes"),
            atime,
            mtime,
            ctime,
            btime,
        };
        // What is found here is taken to be a file, whose attributes are always there.
        inode.kind()?;
        if inode.size > i64::MAX.cast_unsigned() {
            return Err(corrupt("the size of a file"));
        }
        Ok(inode)
    }

    fn read_inode(
        &self,
        number: u64,
        inode: &Inode,
        off: u64,
        buf: &mut [u8],
    ) -> Result<usize, Error> {
        if off >= inode.size {
            return Ok(0);
        }
        let want =
            usize::try_from((inode.size - off).min(buf.len() as u64)).expect("fits a buffer");
        let runs = self.runs(number, inode)?;
        let mut done = 0;
        while done < want {
            let at = off + done as u64;
            let within = at % self.disk.block;
            let (found, blocks) = runs.find(at / self.disk.block);
            let here = blocks.saturating_mul(self.disk.block) - within;
            let take = usize::try_from(here).map_or(want - done, |here| here.min(want - done));
            let into = &mut buf[done..done + take];
            match found {
                Some(block) => {
                    into.copy_from_slice(
                        self.bytes(block * self.disk.block + within, take as u64)?,
                    );
                }
                None => into.fill(0),
            }
            done += take;
        }
        Ok(want)
    }

    /// All of a symbolic link, which is no longer than a block.
    fn target(&self, number: u64, inode: &Inode) -> Result<Vec<u8>, Error> {
        if inode.is_short_link(self.disk.block) {
            let length = usize::try_from(inode.size).expect("under sixty");
            return Ok(inode.block[..length].to_vec());
        }
        if inode.size > self.disk.block {
            return Err(corrupt("a symbolic link longer than a block"));
        }
        let mut data = vec![0; usize::try_from(inode.size).expect("at most a block")];
        self.read_inode(number, inode, 0, &mut data)?;
        Ok(data)
    }

    fn entry_kind(&self, ino: u64, kind: u8) -> Result<FileKind, Error> {
        Ok(match kind {
            1 => FileKind::Regular,
            2 => FileKind::Directory,
            3 => FileKind::CharDev,
            4 => FileKind::BlockDev,
            5 => FileKind::Fifo,
            6 => FileKind::Socket,
            7 => FileKind::Symlink,
            _ => self.inode(ino)?.kind()?,
        })
    }

    fn remember(&self, ino: u64, dir: u64, name: &[u8]) {
        let mut names = self.names.borrow_mut();
        if self.named.get() >= KEPT_NAMES {
            names.clear();
            self.named.set(0);
        }
        if names.entry(ino).or_default().insert((dir, name.to_vec())) {
            self.named.set(self.named.get() + 1);
        }
    }

    /// Forgets all that is remembered of an inode, which is another file from now on.
    fn forget_inode(&mut self, ino: u64) {
        self.maps.get_mut().remove(&ino);
        self.dirs.get_mut().remove(&ino);
        if let Some(known) = self.names.get_mut().remove(&ino) {
            self.named.set(self.named.get().saturating_sub(known.len()));
        }
    }

    fn forget(&self, ino: u64, dir: u64, name: &[u8]) {
        let mut names = self.names.borrow_mut();
        if let Some(known) = names.get_mut(&ino) {
            if known.remove(&(dir, name.to_vec())) {
                self.named.set(self.named.get().saturating_sub(1));
            }
            if known.is_empty() {
                names.remove(&ino);
            }
        }
    }

    /// The blocks the filesystem takes for itself, which `statfs` does not count as its size.
    fn overhead(&self) -> u64 {
        let said = u64::from(self.sb_u32(sb::OVERHEAD));
        if said != 0 {
            return said.min(self.disk.blocks);
        }
        let own =
            (0..self.groups.len()).map(|group| self.head_blocks(group) + 2 + self.table_len());
        (self.disk.first_data + own.sum::<u64>()).min(self.disk.blocks)
    }
}

impl FileStore for ExtImage {
    fn attr(&self, ino: Ino) -> Result<Attr, Error> {
        let inode = self.inode(Self::disk(ino))?;
        let kind = inode.kind()?;
        let device = matches!(kind, FileKind::CharDev | FileKind::BlockDev);
        Ok(Attr {
            kind,
            perm: u32::from(inode.mode & 0o7777),
            uid: inode.uid,
            gid: inode.gid,
            nlink: u32::from(inode.links),
            size: inode.size,
            rdev: if device { inode.rdev() } else { 0 },
            atime: inode.atime,
            mtime: inode.mtime,
            ctime: inode.ctime,
            btime: inode.btime,
        })
    }

    fn lookup(&self, dir: Ino, name: &[u8]) -> Result<Ino, Error> {
        let dir = Self::disk(dir);
        let names = self.names_of(dir)?;
        let found = match name {
            b"." => dir,
            b".." => names.up,
            _ => names.by.get(name).ok_or(Error::NotFound)?.ino,
        };
        let inode = self.inode(found)?;
        if name != b"." && name != b".." {
            // A directory is in one place, which it knows itself. One that says another would
            // be its own parent somewhere up, or be counted in a directory it is not in.
            if inode.kind()? == FileKind::Directory && self.up_of(found, &inode)? != dir {
                return Err(corrupt("a directory that says it is in another"));
            }
            self.remember(found, dir, name);
        }
        Ok(Self::stored_as(found))
    }

    fn parent(&self, dir: Ino) -> Result<Ino, Error> {
        if dir == Ino::ROOT {
            return Ok(dir);
        }
        let names = self.names_of(Self::disk(dir))?;
        if names.up == 0 || self.inode(names.up)?.kind()? != FileKind::Directory {
            return Err(corrupt("a directory with no parent"));
        }
        Ok(Self::stored_as(names.up))
    }

    fn read_dir(&self, dir: Ino, after: Option<&[u8]>, max: usize) -> Result<Vec<DirEntry>, Error> {
        use std::ops::Bound::{Excluded, Unbounded};
        let dir = Self::disk(dir);
        let names = self.names_of(dir)?;
        let from = after.map_or(Unbounded, Excluded);
        names
            .by
            .range::<[u8], _>((from, Unbounded))
            .take(max)
            .map(|(name, entry)| {
                self.remember(entry.ino, dir, name);
                Ok(DirEntry {
                    kind: self.entry_kind(entry.ino, entry.kind)?,
                    ino: Self::stored_as(entry.ino),
                    name: name.clone(),
                })
            })
            .collect()
    }

    fn links(&self, ino: Ino) -> Result<Vec<(Ino, Vec<u8>)>, Error> {
        let number = Self::disk(ino);
        let inode = self.inode(number)?;
        if number == EXT_ROOT || inode.links == 0 {
            return Ok(Vec::new());
        }
        // A directory has one name, in the directory its `..` is; a file has the names it was
        // reached by, which are some of its names.
        if inode.kind()? == FileKind::Directory {
            let up = Self::disk(self.parent(ino)?);
            let names = self.names_of(up)?;
            let named = names.by.iter().find(|(_, entry)| entry.ino == number);
            return Ok(named
                .map(|(name, _)| (Self::stored_as(up), name.clone()))
                .into_iter()
                .collect());
        }
        let names = self.names.borrow();
        let known = names.get(&number).into_iter().flatten();
        Ok(known
            .filter(|(dir, _)| self.inode(*dir).is_ok())
            .map(|(dir, name)| (Self::stored_as(*dir), name.clone()))
            .collect())
    }

    fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error> {
        let number = Self::disk(ino);
        let inode = self.inode(number)?;
        if inode.kind()? != FileKind::Symlink {
            return Err(Error::Invalid);
        }
        self.target(number, &inode)
    }

    fn xattrs(&self, ino: Ino) -> Result<Xattrs, Error> {
        let number = Self::disk(ino);
        self.attributes(number, &self.inode(number)?)
    }

    fn keeps_xattrs(&self) -> bool {
        true
    }

    fn set_xattrs(&mut self, ino: Ino, all: &Xattrs) -> Result<(), Error> {
        self.may_write()?;
        self.put_attributes(Self::disk(ino), all)
    }

    fn flags(&self, ino: Ino) -> Option<u32> {
        let inode = self.inode(Self::disk(ino)).ok();
        Some(inode.map_or(0, |inode| inode.flags & FLAGS_SHOWN))
    }

    fn set_flags(&mut self, ino: Ino, flags: u32, now: Timespec) -> Result<(), Error> {
        self.start(now)?;
        self.mark(Self::disk(ino), flags)
    }

    fn create(
        &mut self,
        parent: Ino,
        name: &[u8],
        node: NewInode,
        now: Timespec,
    ) -> Result<Ino, Error> {
        self.start(now)?;
        let made = self.make_named(Self::disk(parent), name, &node)?;
        Ok(Self::stored_as(made))
    }

    fn tmpfile(
        &mut self,
        dir: Ino,
        node: NewInode,
        linkable: bool,
        now: Timespec,
    ) -> Result<Ino, Error> {
        self.start(now)?;
        let made = self.make_unnamed(Self::disk(dir), &node, linkable)?;
        Ok(Self::stored_as(made))
    }

    fn link(&mut self, parent: Ino, name: &[u8], ino: Ino, now: Timespec) -> Result<(), Error> {
        self.start(now)?;
        self.name_again(Self::disk(parent), name, Self::disk(ino))
    }

    fn unlink(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        self.start(now)?;
        self.remove(Self::disk(parent), name, false)
    }

    fn rmdir(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        self.start(now)?;
        self.remove(Self::disk(parent), name, true)
    }

    fn rename(
        &mut self,
        from_parent: Ino,
        from_name: &[u8],
        to_parent: Ino,
        to_name: &[u8],
        mode: RenameMode,
        now: Timespec,
    ) -> Result<Vec<Ino>, Error> {
        self.start(now)?;
        let (from, to) = (Self::disk(from_parent), Self::disk(to_parent));
        if mode == RenameMode::Exchange {
            self.exchange((from, from_name), (to, to_name))?;
            return Ok(Vec::new());
        }
        self.move_entry(
            (from, from_name),
            (to, to_name),
            mode == RenameMode::Replace,
        )
    }

    /// A read that would stamp the time it happened is not an error where nothing is written.
    fn set_attr(&mut self, ino: Ino, set: SetAttr, now: Timespec) -> Result<(), Error> {
        let number = Self::disk(ino);
        if !self.writing {
            self.inode(number)?;
            let stamp = SetAttr {
                atime: set.atime,
                ..SetAttr::default()
            };
            return if set == stamp {
                Ok(())
            } else {
                Err(Error::ReadOnly)
            };
        }
        self.start(now)?;
        self.set(number, set)
    }

    fn read(&mut self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        let number = Self::disk(ino);
        let inode = self.file(number)?;
        self.read_inode(number, &inode, off, buf)
    }

    fn write(&mut self, ino: Ino, off: u64, data: &[u8], now: Timespec) -> Result<(), Error> {
        self.start(now)?;
        self.write_at(Self::disk(ino), off, data)
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error> {
        self.start(now)?;
        self.resize(Self::disk(ino), len)
    }

    /// With the blocks that say where the others are, and for every inode, as `st_blocks` is.
    fn stored(&self, ino: Ino) -> Result<u64, Error> {
        Ok(u64::from(self.inode(Self::disk(ino))?.sectors) * 512)
    }

    fn seek(&self, ino: Ino, off: u64, what: Seek) -> Result<Option<u64>, Error> {
        let number = Self::disk(ino);
        let inode = self.file(number)?;
        let runs = self.runs(number, &inode)?;
        let block = self.disk.block;
        let mut at = off;
        while at < inode.size {
            let (found, blocks) = runs.find(at / block);
            if found.is_some() == (what == Seek::Data) {
                return Ok(Some(at));
            }
            at = (at / block).saturating_add(blocks).saturating_mul(block);
        }
        Ok((off < inode.size && what == Seek::Hole).then_some(inode.size))
    }

    fn punch(&mut self, ino: Ino, off: u64, len: u64, now: Timespec) -> Result<(), Error> {
        self.start(now)?;
        self.clear(Self::disk(ino), off, len)
    }

    fn reserve(&mut self, ino: Ino, off: u64, len: u64) -> Result<(), Error> {
        self.may_write()?;
        self.take(Self::disk(ino), off, len)
    }

    fn room(&self, ino: Ino, off: u64, len: usize) -> Result<usize, Error> {
        self.room_for(Self::disk(ino), off, len)
    }

    /// Nothing that is held goes while it is.
    fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        let number = Self::disk(ino);
        self.inode(number)?;
        *self.held.entry(number).or_default() += 1;
        Ok(())
    }

    fn release(&mut self, ino: Ino) -> Result<Vec<Ino>, Error> {
        self.let_go(Self::disk(ino))
    }

    fn usage(&self) -> Usage {
        Usage {
            bytes: (self.disk.blocks - self.free_blocks).saturating_mul(self.disk.block),
            inodes: self.disk.inodes - self.free_inodes,
        }
    }

    fn space(&self) -> Option<Space> {
        let kept = u64::from(self.sb_u32(sb::RESERVED_BLOCKS));
        Some(Space {
            block: self.disk.block,
            blocks: self.disk.blocks - self.overhead(),
            free: self.free_blocks,
            available: self.free_blocks.saturating_sub(kept),
            inodes: self.disk.inodes,
            free_inodes: self.free_inodes,
        })
    }

    fn begin_writing(&mut self, now: Timespec) -> Result<(), Error> {
        if self.writing {
            Ok(())
        } else {
            self.begin(now)
        }
    }

    fn end_writing(&mut self) -> Result<(), Error> {
        if self.writing { self.end() } else { Ok(()) }
    }

    fn unwritten(&self) -> Unwritten {
        Unwritten {
            pieces: self.pieces(),
            newest: self.now,
        }
    }

    fn was_written(&mut self) {
        self.dirty.clear();
    }

    fn commit(&mut self) -> Result<(), Error> {
        self.settle()
    }

    fn dirty(&self) -> bool {
        !self.dirty.is_empty() || !self.touched.is_empty() || self.counted
    }
}
