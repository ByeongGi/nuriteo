//! An ext2, ext3 or ext4 filesystem image, read and never written.
//!
//! The image is the bytes of a block device as `mke2fs` laid them out. What is read here is
//! what a mount needs: the superblock, the group descriptors, inodes, the blocks of a file
//! by its extent tree or by its block map, directories, and symbolic links. A journal that
//! has something to replay, and the features that change where data is (inline data,
//! encryption, a casefolded directory, meta block groups), are refused when the image is
//! opened. Checksums are not verified.

use std::cell::RefCell;
use std::collections::BTreeMap;

use crate::fs::{
    Attr, DirEntry, Error, FileKind, FileStore, Ino, NewInode, RenameMode, SetAttr, Timespec, Usage,
};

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

const FLAG_EXTENTS: u32 = 0x8_0000;
const EXTENT_MAGIC: u16 = 0xf30a;
/// An extent longer than this is allocated and not written: it reads as zeros.
const EXTENT_WRITTEN_MAX: u32 = 32768;
/// The deepest extent tree there can be.
const EXTENT_DEPTH_MAX: u16 = 5;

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
}

/// An ext2, ext3 or ext4 image, as a store of files that only reads.
#[derive(Debug)]
pub struct ExtImage {
    data: Vec<u8>,
    block: u64,
    inodes: u64,
    inodes_per_group: u64,
    inode_size: u64,
    /// Where the inode table of each group starts, as a block number.
    tables: Vec<u64>,
    filetype: bool,
    /// The compatible and the incompatible features of the superblock.
    features: (u32, u32),
    used: Usage,
    /// The entry an inode was found by, for the path of a file that is not a directory.
    names: RefCell<BTreeMap<u64, (u64, Vec<u8>)>>,
}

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
    /// not read here; [`Error::Corrupt`] when its own figures do not fit it.
    pub fn open(data: Vec<u8>) -> Result<Self, Error> {
        let sb = data.get(1024..2048).ok_or(Error::Invalid)?;
        if u16_at(sb, 56) != MAGIC {
            return Err(Error::Invalid);
        }
        let incompat = u32_at(sb, 96);
        if incompat & !INCOMPAT_READ != 0 || incompat & INCOMPAT_RECOVER != 0 {
            return Err(Error::Invalid);
        }
        let log_block = u32_at(sb, 24);
        if log_block > 6 {
            return Err(corrupt("the block size"));
        }
        let block = 1024_u64 << log_block;
        let wide = incompat & INCOMPAT_64BIT != 0;
        let blocks = u64::from(u32_at(sb, 4))
            | if wide {
                u64::from(u32_at(sb, 0x150)) << 32
            } else {
                0
            };
        let first_data = u64::from(u32_at(sb, 20));
        let (per_group, inodes_per_group) = (u64::from(u32_at(sb, 32)), u64::from(u32_at(sb, 40)));
        let inodes = u64::from(u32_at(sb, 0));
        // Revision 0 has inodes of 128 bytes and says no size.
        let inode_size = if u32_at(sb, 76) == 0 {
            128
        } else {
            u64::from(u16_at(sb, 88))
        };
        if per_group == 0 || inodes_per_group == 0 || inode_size < 128 || inode_size > block {
            return Err(corrupt("the superblock"));
        }
        let desc_size = match u16_at(sb, 254) {
            size if wide && size >= 32 => usize::from(size),
            _ => 32,
        };
        let groups = (blocks.saturating_sub(first_data)).div_ceil(per_group);
        let table_at = usize::try_from((first_data + 1) * block).map_err(|_| Error::Invalid)?;
        let mut tables = Vec::new();
        for group in 0..usize::try_from(groups).map_err(|_| Error::Invalid)? {
            let at = table_at + group * desc_size;
            let desc = data
                .get(at..at + desc_size)
                .ok_or_else(|| corrupt("a group descriptor outside the image"))?;
            let high = if desc_size >= 64 {
                u64::from(u32_at(desc, 0x28)) << 32
            } else {
                0
            };
            tables.push(u64::from(u32_at(desc, 8)) | high);
        }
        let free_blocks = u64::from(u32_at(sb, 12));
        let used = Usage {
            bytes: blocks.saturating_sub(free_blocks) * block,
            inodes: inodes.saturating_sub(u64::from(u32_at(sb, 16))),
        };
        let features = (u32_at(sb, 92), incompat);
        let image = Self {
            data,
            block,
            inodes,
            inodes_per_group,
            inode_size,
            tables,
            filetype: incompat & INCOMPAT_FILETYPE != 0,
            features,
            used,
            names: RefCell::new(BTreeMap::new()),
        };
        // A root that is no directory is no filesystem to mount.
        if image.inode(EXT_ROOT)?.kind()? != FileKind::Directory {
            return Err(corrupt("the root is not a directory"));
        }
        Ok(image)
    }

    /// Whether the image is one the filesystem type `name` mounts: `ext2` has no journal and
    /// `ext3` has one, and neither has what came with `ext4`, which mounts them all.
    #[must_use]
    pub fn is_of_type(&self, name: &str) -> bool {
        const COMPAT_HAS_JOURNAL: u32 = 0x4;
        let (compat, incompat) = self.features;
        let journal = compat & COMPAT_HAS_JOURNAL != 0;
        let old = incompat & !INCOMPAT_FILETYPE == 0;
        match name {
            "ext2" => old && !journal,
            "ext3" => old && journal,
            _ => true,
        }
    }

    /// The size of a block of the image.
    #[must_use]
    pub fn block_size(&self) -> u64 {
        self.block
    }

    /// The number of the inode on disk for an inode of the store: the root is 2 there.
    fn disk(ino: Ino) -> u64 {
        if ino == Ino::ROOT { EXT_ROOT } else { ino.0 }
    }

    fn stored(disk: u64) -> Ino {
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
            .checked_mul(self.block)
            .ok_or_else(|| corrupt("a block number"))?;
        self.bytes(at, self.block)
    }

    fn inode(&self, number: u64) -> Result<Inode, Error> {
        // Inode 1 holds the bad blocks and is no file; the store's root is inode 2.
        if number < EXT_ROOT || number > self.inodes {
            return Err(Error::NotFound);
        }
        let (group, index) = (
            (number - 1) / self.inodes_per_group,
            (number - 1) % self.inodes_per_group,
        );
        let table = usize::try_from(group)
            .ok()
            .and_then(|group| self.tables.get(group))
            .ok_or_else(|| corrupt("an inode of no group"))?;
        let raw = self.bytes(
            table * self.block + index * self.inode_size,
            self.inode_size,
        )?;
        let mode = u16_at(raw, 0);
        let links = u16_at(raw, 26);
        if mode == 0 || (links == 0 && u32_at(raw, 20) != 0) {
            return Err(Error::NotFound);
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
                nsec: more >> 2,
            }
        };
        let (atime, ctime, mtime) = (time(8, 140), time(12, 132), time(16, 136));
        let btime = if has(152) {
            let more = u32_at(raw, 148);
            Timespec {
                sec: i64::from(u32_at(raw, 144).cast_signed()) + (i64::from(more & 3) << 32),
                nsec: more >> 2,
            }
        } else {
            ctime
        };
        let size_high = u64::from(u32_at(raw, 108)) << 32;
        let is_dir = mode & 0xf000 == 0x4000;
        Ok(Inode {
            mode,
            uid: u32::from(u16_at(raw, 2)) | (u32::from(u16_at(raw, 120)) << 16),
            gid: u32::from(u16_at(raw, 24)) | (u32::from(u16_at(raw, 122)) << 16),
            // The high half is the size of a file; of a directory, only with large_dir.
            size: u64::from(u32_at(raw, 4)) | if is_dir { 0 } else { size_high },
            links,
            flags: u32_at(raw, 32),
            sectors: u32_at(raw, 28),
            file_acl: u32_at(raw, 104),
            block: raw[40..100].try_into().expect("sixty bytes"),
            atime,
            mtime,
            ctime,
            btime,
        })
    }

    /// The block of the image that holds block `logical` of the file; `None` for a hole.
    fn map(&self, inode: &Inode, logical: u64) -> Result<Option<u64>, Error> {
        if inode.flags & FLAG_EXTENTS != 0 {
            return self.map_extent(&inode.block, logical, 0);
        }
        // The block map of ext2 and ext3: twelve blocks, then one, two and three levels of
        // blocks of block numbers.
        let per = self.block / 4;
        if logical < 12 {
            let direct = inode.word(usize::try_from(logical).expect("under twelve"));
            return Ok((direct != 0).then_some(u64::from(direct)));
        }
        let mut rest = logical - 12;
        let mut span = 1;
        for level in 0..3_usize {
            span *= per;
            if rest < span {
                let mut at = u64::from(inode.word(12 + level));
                for depth in (0..=level).rev() {
                    if at == 0 {
                        return Ok(None);
                    }
                    let below = per.pow(u32::try_from(depth).expect("at most two"));
                    let index = usize::try_from(rest / below).expect("an index in a block");
                    rest %= below;
                    at = u64::from(u32_at(self.block_bytes(at)?, index * 4));
                }
                return Ok((at != 0).then_some(at));
            }
            rest -= span;
        }
        Ok(None)
    }

    fn map_extent(&self, node: &[u8], logical: u64, depth: u16) -> Result<Option<u64>, Error> {
        if node.len() < 12 || u16_at(node, 0) != EXTENT_MAGIC || depth > EXTENT_DEPTH_MAX {
            return Err(corrupt("an extent tree"));
        }
        let entries = usize::from(u16_at(node, 2));
        if 12 + entries * 12 > node.len() {
            return Err(corrupt("an extent node"));
        }
        let entry = |index: usize| &node[12 + index * 12..24 + index * 12];
        if u16_at(node, 6) == 0 {
            for extent in (0..entries).map(entry) {
                let first = u64::from(u32_at(extent, 0));
                let length = u32::from(u16_at(extent, 4));
                let written = length <= EXTENT_WRITTEN_MAX;
                let length = u64::from(if written {
                    length
                } else {
                    length - EXTENT_WRITTEN_MAX
                });
                if (first..first + length).contains(&logical) {
                    let start = (u64::from(u16_at(extent, 6)) << 32) | u64::from(u32_at(extent, 8));
                    return Ok(written.then_some(start + (logical - first)));
                }
            }
            return Ok(None);
        }
        // An index node: the last child that starts at or before the block.
        let child = (0..entries)
            .map(entry)
            .take_while(|index| u64::from(u32_at(index, 0)) <= logical)
            .last();
        let Some(child) = child else {
            return Ok(None);
        };
        let below = u64::from(u32_at(child, 4)) | (u64::from(u16_at(child, 8)) << 32);
        self.map_extent(self.block_bytes(below)?, logical, depth + 1)
    }

    fn read_inode(&self, inode: &Inode, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        if off >= inode.size {
            return Ok(0);
        }
        let want =
            usize::try_from((inode.size - off).min(buf.len() as u64)).expect("fits a buffer");
        let mut done = 0;
        while done < want {
            let at = off + done as u64;
            let within = usize::try_from(at % self.block).expect("less than a block");
            let take =
                (want - done).min(usize::try_from(self.block).expect("a block size") - within);
            let into = &mut buf[done..done + take];
            match self.map(inode, at / self.block)? {
                Some(block) => {
                    into.copy_from_slice(&self.block_bytes(block)?[within..within + take])
                }
                None => into.fill(0),
            }
            done += take;
        }
        Ok(want)
    }

    /// All of a directory or a symbolic link, which have no holes: one that says it is larger
    /// than the image is not taken at its word.
    fn all(&self, inode: &Inode) -> Result<Vec<u8>, Error> {
        if inode.size > self.data.len() as u64 {
            return Err(corrupt("a size"));
        }
        let mut data = vec![0; usize::try_from(inode.size).map_err(|_| corrupt("a size"))?];
        self.read_inode(inode, 0, &mut data)?;
        Ok(data)
    }

    /// The entries of a directory, `.` and `..` among them, as `(inode, type, name)`.
    fn entries(&self, dir: u64) -> Result<Vec<(u64, u8, Vec<u8>)>, Error> {
        let inode = self.inode(dir)?;
        if inode.kind()? != FileKind::Directory {
            return Err(Error::NotDir);
        }
        let data = self.all(&inode)?;
        let mut found = Vec::new();
        let block = usize::try_from(self.block).expect("a block size");
        for chunk in data.chunks(block) {
            let mut at = 0;
            while at + 8 <= chunk.len() {
                let (ino, length) = (u32_at(chunk, at), usize::from(u16_at(chunk, at + 4)));
                // A block of 64 KiB says its whole length as zero.
                let length = if length == 0 && block == 65536 {
                    block
                } else {
                    length
                };
                if length < 8 || at + length > chunk.len() {
                    break;
                }
                let name_len = usize::from(chunk[at + 6]);
                let kind = if self.filetype { chunk[at + 7] } else { 0 };
                if ino != 0 && name_len <= length - 8 {
                    let name = chunk[at + 8..at + 8 + name_len].to_vec();
                    found.push((u64::from(ino), kind, name));
                }
                at += length;
            }
        }
        Ok(found)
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
        self.names
            .borrow_mut()
            .entry(ino)
            .or_insert_with(|| (dir, name.to_vec()));
    }
}

/// Every change is refused: the image is read.
const READ_ONLY: Error = Error::NotPermitted;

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
        let (found, ..) = self
            .entries(dir)?
            .into_iter()
            .find(|(_, _, entry)| entry == name)
            .ok_or(Error::NotFound)?;
        self.inode(found)?;
        if name != b"." && name != b".." {
            self.remember(found, dir, name);
        }
        Ok(Self::stored(found))
    }

    fn parent(&self, dir: Ino) -> Result<Ino, Error> {
        if dir == Ino::ROOT {
            return Ok(dir);
        }
        let entries = self.entries(Self::disk(dir))?;
        let (up, ..) = entries
            .into_iter()
            .find(|(_, _, name)| name == b"..")
            .ok_or_else(|| corrupt("a directory with no parent"))?;
        Ok(Self::stored(up))
    }

    fn read_dir(&self, dir: Ino, after: Option<&[u8]>, max: usize) -> Result<Vec<DirEntry>, Error> {
        let dir = Self::disk(dir);
        let mut entries = self.entries(dir)?;
        entries.retain(|(_, _, name)| name != b"." && name != b"..");
        entries.sort_by(|a, b| a.2.cmp(&b.2));
        let mut listed = Vec::new();
        for (ino, kind, name) in entries {
            if after.is_some_and(|after| name.as_slice() <= after) {
                continue;
            }
            if listed.len() == max {
                break;
            }
            self.remember(ino, dir, &name);
            listed.push(DirEntry {
                kind: self.entry_kind(ino, kind)?,
                ino: Self::stored(ino),
                name,
            });
        }
        Ok(listed)
    }

    fn links(&self, ino: Ino) -> Result<Vec<(Ino, Vec<u8>)>, Error> {
        let disk = Self::disk(ino);
        let inode = self.inode(disk)?;
        if disk == EXT_ROOT {
            return Ok(Vec::new());
        }
        // A directory has one name, in the directory its `..` is; a file has the name it was
        // reached by, which is one of its names.
        if inode.kind()? == FileKind::Directory {
            let up = Self::disk(self.parent(ino)?);
            let named = self
                .entries(up)?
                .into_iter()
                .find(|(found, _, name)| *found == disk && name != b"." && name != b"..");
            return Ok(named
                .map(|(_, _, name)| (Self::stored(up), name))
                .into_iter()
                .collect());
        }
        let known = self.names.borrow().get(&disk).cloned();
        Ok(known
            .map(|(dir, name)| (Self::stored(dir), name))
            .into_iter()
            .collect())
    }

    fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error> {
        let inode = self.inode(Self::disk(ino))?;
        if inode.kind()? != FileKind::Symlink {
            return Err(Error::Invalid);
        }
        // A short target is in the inode, where the block numbers of a file are: the inode
        // then has no blocks but the one of its extended attributes.
        let attributes = if inode.file_acl == 0 {
            0
        } else {
            self.block / 512
        };
        if inode.size < 60 && u64::from(inode.sectors) <= attributes {
            let length = usize::try_from(inode.size).expect("under sixty");
            return Ok(inode.block[..length].to_vec());
        }
        self.all(&inode)
    }

    fn create(&mut self, _: Ino, _: &[u8], _: NewInode, _: Timespec) -> Result<Ino, Error> {
        Err(READ_ONLY)
    }

    fn tmpfile(&mut self, _: Ino, _: NewInode, _: bool, _: Timespec) -> Result<Ino, Error> {
        Err(READ_ONLY)
    }

    fn link(&mut self, _: Ino, _: &[u8], _: Ino, _: Timespec) -> Result<(), Error> {
        Err(READ_ONLY)
    }

    fn unlink(&mut self, _: Ino, _: &[u8], _: Timespec) -> Result<Vec<Ino>, Error> {
        Err(READ_ONLY)
    }

    fn rmdir(&mut self, _: Ino, _: &[u8], _: Timespec) -> Result<Vec<Ino>, Error> {
        Err(READ_ONLY)
    }

    fn rename(
        &mut self,
        _: Ino,
        _: &[u8],
        _: Ino,
        _: &[u8],
        _: RenameMode,
        _: Timespec,
    ) -> Result<Vec<Ino>, Error> {
        Err(READ_ONLY)
    }

    /// Nothing is set, and a read that would stamp the time it happened is not an error.
    fn set_attr(&mut self, ino: Ino, set: SetAttr, _: Timespec) -> Result<(), Error> {
        self.inode(Self::disk(ino))?;
        if set.perm.is_some() || set.uid.is_some() || set.gid.is_some() || set.mtime.is_some() {
            return Err(READ_ONLY);
        }
        Ok(())
    }

    fn read(&mut self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        let inode = self.inode(Self::disk(ino))?;
        match inode.kind()? {
            FileKind::Regular => self.read_inode(&inode, off, buf),
            FileKind::Directory => Err(Error::IsDir),
            _ => Err(Error::Invalid),
        }
    }

    fn write(&mut self, _: Ino, _: u64, _: &[u8], _: Timespec) -> Result<(), Error> {
        Err(READ_ONLY)
    }

    fn truncate(&mut self, _: Ino, _: u64, _: Timespec) -> Result<(), Error> {
        Err(READ_ONLY)
    }

    fn punch(&mut self, _: Ino, _: u64, _: u64, _: Timespec) -> Result<(), Error> {
        Err(READ_ONLY)
    }

    /// An open file holds nothing here: no inode of the image ever goes.
    fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        self.inode(Self::disk(ino)).map(|_| ())
    }

    fn release(&mut self, _: Ino) -> Result<Vec<Ino>, Error> {
        Ok(Vec::new())
    }

    fn usage(&self) -> Usage {
        self.used
    }

    fn commit(&mut self) -> Result<(), Error> {
        Ok(())
    }
}
