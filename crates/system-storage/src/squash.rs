//! A squashfs 4.0 image, which is never written.
//!
//! The image is the bytes that `mksquashfs` laid out. Inodes and directories are in chains of
//! compressed blocks of 8 KiB, read as they are asked for; the data of a file is in blocks of
//! the size the superblock says, and its end may be in a fragment, a block that several files
//! share. An inode is found through the directory entry that names it, whose place in the
//! chain is kept by its number.
//!
//! Blocks compressed by gzip, zstd and lz4 are read. An image that uses xz, lzo or lzma is
//! refused when it is opened.

use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;

use crate::fs::{
    Attr, DirEntry, Error, FileKind, FileStore, Ino, NewInode, RenameMode, SetAttr, Timespec,
    Usage, Xattrs,
};

const MAGIC: u32 = 0x7371_7368;
const SUPERBLOCK: usize = 96;
/// A chain of metadata is in blocks of this many bytes before they were compressed.
const METADATA: usize = 8192;
/// In the header of a metadata block: its bytes are not compressed.
const METADATA_PLAIN: u16 = 0x8000;
/// In the size of a data block: its bytes are not compressed.
const DATA_PLAIN: u32 = 1 << 24;
/// A file with no fragment, an inode with no extended attributes, a table that is not there.
const NONE: u32 = u32::MAX;
const NO_TABLE: u64 = u64::MAX;
/// The largest block there may be.
const BLOCK_MAX: u32 = 1 << 20;
/// Blocks that were decompressed and are kept.
const KEPT_METADATA: usize = 64;
const KEPT_DATA: usize = 8;
/// The size of a directory counts `.` and `..` as these bytes, which are not there.
const DOTS: u64 = 3;
/// More bytes of extended attributes than this Linux does not take.
const XATTR_MAX: usize = 65536;
/// The most attributes of one inode, and the most bytes all of them have: a few bytes of an
/// image can name one large value many times.
const XATTRS: u32 = 8192;
const XATTRS_BYTES: usize = 1 << 20;
/// The largest directory that is read, and the most names one may have. Metadata is compressed,
/// so a small image can say that it has a directory no memory has room for.
const LARGEST_DIR: u64 = 32 << 20;
const MOST_NAMES: usize = 1 << 20;
/// The most blocks before the end of a read, whose sizes are read one by one to find where the
/// last is: files go on to 512 GiB with the usual blocks of 128 KiB.
const MOST_BLOCKS: u64 = 4 << 20;
/// How many inodes that were only listed are remembered before all are forgotten, and how many
/// that were looked up, which are not forgotten: what was found is used by its number.
const LISTED: usize = 65536;
const FOUND: usize = 1 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Compressor {
    Gzip,
    Lz4,
    Zstd,
}

impl Compressor {
    /// Decompresses `from`, which makes at most `most` bytes.
    fn expand(self, from: &[u8], most: usize) -> Result<Vec<u8>, Error> {
        let bad = || corrupt("a block that does not decompress");
        let mut to = vec![0; most];
        let length = match self {
            Self::Gzip => {
                let mut zlib = flate2::Decompress::new(true);
                let end = zlib
                    .decompress(from, &mut to, flate2::FlushDecompress::Finish)
                    .map_err(|_| bad())?;
                if end != flate2::Status::StreamEnd {
                    return Err(bad());
                }
                usize::try_from(zlib.total_out()).map_err(|_| bad())?
            }
            Self::Lz4 => lz4(from, &mut to).ok_or_else(bad)?,
            Self::Zstd => {
                let mut frame = ruzstd::decoding::FrameDecoder::new();
                // The window is allocated whatever comes of it, and none is larger than a block.
                frame.set_max_window_size(u64::from(BLOCK_MAX));
                frame.decode_all(from, &mut to).map_err(|_| bad())?
            }
        };
        to.truncate(length);
        Ok(to)
    }
}

/// Decompresses one block of lz4, which has no header; `None` when it is no such block or is
/// larger than `to`. Each step is bytes to take as they are and then a length to repeat from
/// what was written before; the last has nothing to repeat.
fn lz4(from: &[u8], to: &mut [u8]) -> Option<usize> {
    /// A length of 15 goes on in the bytes that follow, the last of which is not 255.
    fn length(from: &[u8], at: &mut usize, first: u8) -> Option<usize> {
        let mut length = usize::from(first);
        if first == 15 {
            loop {
                let more = *from.get(*at)?;
                *at += 1;
                length = length.checked_add(usize::from(more))?;
                if more != 255 {
                    break;
                }
            }
        }
        Some(length)
    }
    let (mut at, mut end) = (0, 0_usize);
    while at < from.len() {
        let token = from[at];
        at += 1;
        let plain = length(from, &mut at, token >> 4)?;
        let next = at.checked_add(plain)?;
        to.get_mut(end..end.checked_add(plain)?)?
            .copy_from_slice(from.get(at..next)?);
        (at, end) = (next, end + plain);
        if at == from.len() {
            return Some(end);
        }
        let back = usize::from(u16::from_le_bytes(from.get(at..at + 2)?.try_into().ok()?));
        at += 2;
        let repeated = length(from, &mut at, token & 15)?.checked_add(4)?;
        let start = end.checked_sub(back).filter(|_| back > 0)?;
        if repeated > to.len() - end {
            return None;
        }
        // The two may overlap: what is written is then repeated in turn.
        for index in 0..repeated {
            to[end + index] = to[start + index];
        }
        end += repeated;
    }
    Some(end)
}

fn corrupt(what: &str) -> Error {
    Error::Corrupt(what.to_owned())
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(bytes[at..at + 2].try_into().expect("two bytes"))
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

/// A place in a chain of metadata: where its block is in the image, and the byte in that.
#[derive(Debug, Clone, Copy)]
struct Place {
    block: u64,
    offset: usize,
}

/// A place as an inode or an entry has it, from the start of the table `table`.
fn place(table: u64, reference: u64) -> Result<Place, Error> {
    let offset = usize::from(u16::try_from(reference & 0xffff).expect("sixteen bits"));
    let block = table.checked_add(reference >> 16);
    Ok(Place {
        block: block.ok_or_else(|| corrupt("a place outside of the image"))?,
        offset,
    })
}

/// Blocks that were decompressed, the last of them; by where they are in the image.
#[derive(Debug, Default)]
struct Kept {
    blocks: VecDeque<(u64, Rc<[u8]>, u64)>,
}

impl Kept {
    /// The block at `at` and where the next one is, which `read` tells when it is not kept.
    fn get(
        &mut self,
        most: usize,
        at: u64,
        read: impl FnOnce() -> Result<(Vec<u8>, u64), Error>,
    ) -> Result<(Rc<[u8]>, u64), Error> {
        if let Some(index) = self.blocks.iter().position(|(known, ..)| *known == at) {
            let found = self.blocks.remove(index).expect("it was found");
            self.blocks.push_back(found.clone());
            return Ok((found.1, found.2));
        }
        let (bytes, next) = read()?;
        let bytes: Rc<[u8]> = bytes.into();
        if self.blocks.len() == most {
            self.blocks.pop_front();
        }
        self.blocks.push_back((at, Rc::clone(&bytes), next));
        Ok((bytes, next))
    }
}

/// What an inode has beside what every one has.
#[derive(Debug, Clone)]
enum Body {
    Directory {
        start: u64,
        offset: u16,
    },
    File {
        /// Where the first block is in the image.
        start: u64,
        /// The fragment its end is in, or [`NONE`], and where in it.
        fragment: u32,
        offset: u32,
        /// Where the sizes of its blocks are.
        sizes: Place,
    },
    Symlink(Place),
    Device(u64),
    Other,
}

#[derive(Debug, Clone)]
struct Inode {
    kind: FileKind,
    perm: u16,
    uid: u16,
    gid: u16,
    mtime: u32,
    nlink: u32,
    size: u64,
    xattr: u32,
    body: Body,
}

/// How an inode was found: where it is, and the entry that names it.
#[derive(Debug, Clone)]
struct Found {
    reference: u64,
    parent: u32,
    name: Box<[u8]>,
}

/// Reads a chain of metadata from a place on, and holds the block it is in.
#[derive(Debug)]
struct Chain<'a> {
    image: &'a SquashImage,
    at: Place,
    /// The block at `at`, and where the next one is.
    here: Option<(Rc<[u8]>, u64)>,
}

impl<'a> Chain<'a> {
    fn new(image: &'a SquashImage, at: Place) -> Self {
        let here = None;
        Self { image, at, here }
    }

    fn read(&mut self, into: &mut [u8]) -> Result<(), Error> {
        let mut done = 0;
        while done < into.len() {
            let (block, next) = match &self.here {
                Some((block, next)) => (Rc::clone(block), *next),
                None => self.image.metadata(self.at.block)?,
            };
            let rest = block
                .get(self.at.offset..)
                .ok_or_else(|| corrupt("a place outside of its block"))?;
            if rest.is_empty() {
                // Only a full block goes on in the next.
                if block.len() < METADATA {
                    return Err(corrupt("a chain that ends early"));
                }
                self.at = Place {
                    block: next,
                    offset: 0,
                };
                self.here = None;
                continue;
            }
            let part = rest.len().min(into.len() - done);
            into[done..done + part].copy_from_slice(&rest[..part]);
            done += part;
            self.at.offset += part;
            self.here = Some((block, next));
        }
        Ok(())
    }
}

/// An entry of a directory, beside its name.
#[derive(Debug, Clone, Copy)]
struct Entry {
    number: u32,
    kind: FileKind,
    reference: u64,
}

/// Reads the entries of a directory one by one: none is held but the last.
#[derive(Debug)]
struct Entries<'a> {
    chain: Chain<'a>,
    /// The bytes of the directory that were not read.
    left: u64,
    /// How many entries still have the header that was read last, and what that said.
    row: u32,
    block: u64,
    base: u32,
    name: Vec<u8>,
}

impl Entries<'_> {
    fn read(&mut self, into: &mut [u8]) -> Result<(), Error> {
        self.left = self
            .left
            .checked_sub(into.len() as u64)
            .ok_or_else(|| corrupt("a directory that ends early"))?;
        self.chain.read(into)
    }

    /// The next entry, whose name is then in `name`.
    fn next(&mut self) -> Result<Option<Entry>, Error> {
        if self.row == 0 {
            if self.left == 0 {
                return Ok(None);
            }
            // Entries whose inodes are in one block have a header in common.
            let mut head = [0; 12];
            self.read(&mut head)?;
            let count = u32_at(&head, 0);
            if count >= 256 {
                return Err(corrupt("a directory with too many entries in a row"));
            }
            self.row = count + 1;
            (self.block, self.base) = (u64::from(u32_at(&head, 4)), u32_at(&head, 8));
        }
        self.row -= 1;
        let mut head = [0; 8];
        self.read(&mut head)?;
        let delta = i16::from_le_bytes([head[2], head[3]]);
        let mut name = vec![0; usize::from(u16_at(&head, 6)) + 1];
        if name.len() > 255 {
            return Err(corrupt("the name of an entry"));
        }
        self.read(&mut name)?;
        if name.contains(&b'/') || name.contains(&0) {
            return Err(corrupt("the name of an entry"));
        }
        // They are in the order of their names, which is how one is found. It also means that
        // a directory cannot be long by having one block of entries many times.
        if name <= self.name {
            return Err(corrupt("a directory whose names are out of order"));
        }
        self.name = name;
        let kind = match u16_at(&head, 4) {
            1 => FileKind::Directory,
            2 => FileKind::Regular,
            3 => FileKind::Symlink,
            4 => FileKind::BlockDev,
            5 => FileKind::CharDev,
            6 => FileKind::Fifo,
            7 => FileKind::Socket,
            _ => return Err(corrupt("an entry of no kind")),
        };
        Ok(Some(Entry {
            number: self.base.wrapping_add_signed(i32::from(delta)),
            kind,
            reference: self.block << 16 | u64::from(u16_at(&head, 0)),
        }))
    }
}

/// A squashfs image, as a store of files that only reads.
#[derive(Debug)]
pub struct SquashImage {
    data: Vec<u8>,
    compressor: Compressor,
    block: u32,
    fragments: u32,
    ids: Vec<u32>,
    /// Where the tables of inodes, of directories, of fragments and of extended attributes are.
    inode_table: u64,
    directory_table: u64,
    fragment_table: u64,
    xattr_table: u64,
    root: u32,
    used: Usage,
    /// The inodes that were looked up, and some of those that were only listed.
    found: RefCell<BTreeMap<u32, Found>>,
    listed: RefCell<BTreeMap<u32, Found>>,
    metadata: RefCell<Kept>,
    blocks: RefCell<Kept>,
}

impl SquashImage {
    /// Reads the superblock and the table of ids of `data`.
    ///
    /// # Errors
    /// [`Error::Invalid`] when the bytes are no squashfs 4.0 image, or one that is compressed
    /// in a way not read here; [`Error::Corrupt`] when its own figures do not fit it.
    pub fn open(data: Vec<u8>) -> Result<Self, Error> {
        let sb = data.get(..SUPERBLOCK).ok_or(Error::Invalid)?;
        if u32_at(sb, 0) != MAGIC || (u16_at(sb, 28), u16_at(sb, 30)) != (4, 0) {
            return Err(Error::Invalid);
        }
        let compressor = match u16_at(sb, 20) {
            1 => Compressor::Gzip,
            5 => Compressor::Lz4,
            6 => Compressor::Zstd,
            _ => return Err(Error::Invalid),
        };
        let block = u32_at(sb, 12);
        if !block.is_power_of_two() || !(4096..=BLOCK_MAX).contains(&block) {
            return Err(corrupt("the size of a block"));
        }
        let bytes_used = u64_at(sb, 40);
        if bytes_used > data.len() as u64 {
            return Err(corrupt("an image that is cut short"));
        }
        let (root_ref, id_table) = (u64_at(sb, 32), u64_at(sb, 48));
        let id_count = usize::from(u16_at(sb, 26));
        let mut image = Self {
            compressor,
            block,
            fragments: u32_at(sb, 16),
            ids: Vec::new(),
            inode_table: u64_at(sb, 64),
            directory_table: u64_at(sb, 72),
            fragment_table: u64_at(sb, 80),
            xattr_table: u64_at(sb, 56),
            root: 0,
            used: Usage {
                bytes: bytes_used,
                inodes: u64::from(u32_at(sb, 4)),
            },
            data,
            found: RefCell::default(),
            listed: RefCell::default(),
            metadata: RefCell::default(),
            blocks: RefCell::default(),
        };
        for index in 0..id_count {
            let mut at = image.indexed(id_table, index, 4)?;
            let id = image.take(&mut at, 4)?;
            image.ids.push(u32_at(&id, 0));
        }
        let mut at = place(image.inode_table, root_ref)?;
        let head = image.take(&mut at, 16)?;
        image.root = u32_at(&head, 12);
        let root = Found {
            reference: root_ref,
            parent: image.root,
            name: Box::default(),
        };
        image.found.get_mut().insert(image.root, root);
        if image.attr(Ino::ROOT)?.kind != FileKind::Directory {
            return Err(corrupt("a root that is no directory"));
        }
        Ok(image)
    }

    /// The number the kernel has for an inode of the image: the root is its first, and has the
    /// place of the one that is first here.
    fn stored(&self, number: u32) -> Ino {
        Ino(u64::from(self.swapped(number)))
    }

    fn disk(&self, ino: Ino) -> Result<u32, Error> {
        let number = u32::try_from(ino.0).map_err(|_| Error::NotFound)?;
        Ok(self.swapped(number))
    }

    fn swapped(&self, number: u32) -> u32 {
        match number {
            1 => self.root,
            number if number == self.root => 1,
            number => number,
        }
    }

    /// Notes where an inode is that a directory lists.
    fn note_listed(&self, entry: Entry, parent: u32, name: &[u8]) {
        let mut listed = self.listed.borrow_mut();
        if listed.len() >= LISTED {
            listed.clear();
        }
        listed.entry(entry.number).or_insert_with(|| Found {
            reference: entry.reference,
            parent,
            name: name.into(),
        });
    }

    /// Notes where an inode is that was looked up, for as long as the image is open.
    fn note_found(&self, entry: Entry, parent: u32, name: &[u8]) -> Result<(), Error> {
        let mut found = self.found.borrow_mut();
        if found.contains_key(&entry.number) {
            return Ok(());
        }
        if found.len() >= FOUND {
            return Err(Error::NoSpace);
        }
        let new = Found {
            reference: entry.reference,
            parent,
            name: name.into(),
        };
        found.insert(entry.number, new);
        Ok(())
    }

    fn known(&self, number: u32) -> Result<Found, Error> {
        let found = self.found.borrow().get(&number).cloned();
        found
            .or_else(|| self.listed.borrow().get(&number).cloned())
            .ok_or(Error::NotFound)
    }

    /// `length` bytes of the image at `at`.
    fn bytes(&self, at: u64, length: usize) -> Result<&[u8], Error> {
        let at = usize::try_from(at).ok();
        at.and_then(|at| self.data.get(at..at.checked_add(length)?))
            .ok_or_else(|| corrupt("a place outside of the image"))
    }

    /// The block of metadata at `at`, and where the next one is.
    fn metadata(&self, at: u64) -> Result<(Rc<[u8]>, u64), Error> {
        self.metadata.borrow_mut().get(KEPT_METADATA, at, || {
            let header = u16_at(self.bytes(at, 2)?, 0);
            let length = usize::from(header & !METADATA_PLAIN);
            let stored = self.bytes(at + 2, length)?;
            let plain = header & METADATA_PLAIN != 0;
            if length == 0 || (plain && length > METADATA) {
                return Err(corrupt("the size of a block of metadata"));
            }
            let bytes = if plain {
                stored.to_vec()
            } else {
                self.compressor.expand(stored, METADATA)?
            };
            Ok((bytes, at + 2 + length as u64))
        })
    }

    /// Takes `length` bytes of a chain of metadata from `at`, which goes on behind them. No
    /// caller asks for more than [`XATTR_MAX`].
    fn take(&self, at: &mut Place, length: usize) -> Result<Vec<u8>, Error> {
        let mut taken = vec![0; length];
        let mut chain = Chain::new(self, *at);
        chain.read(&mut taken)?;
        *at = chain.at;
        Ok(taken)
    }

    /// Where the entry `index` of a table is whose entries are `size` bytes: the table is a
    /// list of the blocks of metadata they are in.
    fn indexed(&self, table: u64, index: usize, size: usize) -> Result<Place, Error> {
        let each = METADATA / size;
        let listed = table.checked_add(index as u64 / each as u64 * 8);
        let listed = listed.ok_or_else(|| corrupt("a table outside of the image"))?;
        Ok(Place {
            block: u64_at(self.bytes(listed, 8)?, 0),
            offset: index % each * size,
        })
    }

    fn inode(&self, number: u32) -> Result<Inode, Error> {
        self.inode_by(number, self.known(number)?.reference)
    }

    /// The inode `number`, which is at `reference`.
    fn inode_by(&self, number: u32, reference: u64) -> Result<Inode, Error> {
        let mut at = place(self.inode_table, reference)?;
        let head = self.take(&mut at, 16)?;
        if u32_at(&head, 12) != number {
            return Err(corrupt("an entry for another inode"));
        }
        let kind = u16_at(&head, 0);
        // The longer form of each kind is seven on.
        let long = kind > 7;
        let (mut nlink, mut size, mut xattr) = (1, 0, NONE);
        let word = |bytes: &[u8], index: usize| u32_at(bytes, index * 4);
        let (file, body) = match if long { kind - 7 } else { kind } {
            1 => {
                let (start, offset);
                if long {
                    let rest = self.take(&mut at, 24)?;
                    (nlink, size) = (word(&rest, 0), u64::from(word(&rest, 1)));
                    start = word(&rest, 2);
                    (offset, xattr) = (u16_at(&rest, 18), word(&rest, 5));
                } else {
                    let rest = self.take(&mut at, 16)?;
                    (start, nlink) = (word(&rest, 0), word(&rest, 1));
                    (size, offset) = (u64::from(u16_at(&rest, 8)), u16_at(&rest, 10));
                }
                let start = self
                    .directory_table
                    .checked_add(u64::from(start))
                    .ok_or_else(|| corrupt("a place outside of the image"))?;
                (FileKind::Directory, Body::Directory { start, offset })
            }
            2 => {
                let (start, fragment, offset);
                if long {
                    let rest = self.take(&mut at, 40)?;
                    (start, size) = (u64_at(&rest, 0), u64_at(&rest, 8));
                    (nlink, fragment) = (word(&rest, 6), word(&rest, 7));
                    (offset, xattr) = (word(&rest, 8), word(&rest, 9));
                } else {
                    let rest = self.take(&mut at, 16)?;
                    (start, fragment) = (u64::from(word(&rest, 0)), word(&rest, 1));
                    (offset, size) = (word(&rest, 2), u64::from(word(&rest, 3)));
                }
                let body = Body::File {
                    start,
                    fragment,
                    offset,
                    sizes: at,
                };
                (FileKind::Regular, body)
            }
            3 => {
                let rest = self.take(&mut at, 8)?;
                (nlink, size) = (word(&rest, 0), u64::from(word(&rest, 1)));
                let target = at;
                if long {
                    let length = usize::try_from(size).ok().filter(|size| *size <= METADATA);
                    self.take(&mut at, length.ok_or_else(|| corrupt("a long link"))?)?;
                    xattr = u32_at(&self.take(&mut at, 4)?, 0);
                }
                (FileKind::Symlink, Body::Symlink(target))
            }
            other @ 4..=7 => {
                nlink = u32_at(&self.take(&mut at, 4)?, 0);
                let device = other < 6;
                let body = if device {
                    // The same bits as `st_rdev` has.
                    Body::Device(u64::from(u32_at(&self.take(&mut at, 4)?, 0)))
                } else {
                    Body::Other
                };
                if long {
                    xattr = u32_at(&self.take(&mut at, 4)?, 0);
                }
                let kinds = [
                    FileKind::BlockDev,
                    FileKind::CharDev,
                    FileKind::Fifo,
                    FileKind::Socket,
                ];
                (kinds[usize::from(other - 4)], body)
            }
            _ => return Err(corrupt("an inode of no kind")),
        };
        // What the kernel tells of a size is signed.
        if size > i64::MAX.cast_unsigned() {
            return Err(corrupt("the size of a file"));
        }
        Ok(Inode {
            kind: file,
            perm: u16_at(&head, 2),
            uid: u16_at(&head, 4),
            gid: u16_at(&head, 6),
            mtime: u32_at(&head, 8),
            nlink,
            size,
            xattr,
            body,
        })
    }

    fn id(&self, index: u16) -> Result<u32, Error> {
        let id = self.ids.get(usize::from(index));
        id.copied().ok_or_else(|| corrupt("an id not in the table"))
    }

    /// The entries of the directory `number`, from the first on.
    fn entries(&self, number: u32) -> Result<Entries<'_>, Error> {
        let inode = self.inode(number)?;
        let Body::Directory { start, offset } = inode.body else {
            return Err(Error::NotDir);
        };
        let left = inode.size.saturating_sub(DOTS);
        if left > LARGEST_DIR {
            return Err(corrupt("the size of a directory"));
        }
        let at = Place {
            block: start,
            offset: usize::from(offset),
        };
        Ok(Entries {
            chain: Chain::new(self, at),
            left,
            row: 0,
            block: 0,
            base: 0,
            name: Vec::new(),
        })
    }

    /// The block of data at `at` that is `size` bytes in the image, with the flag that it is
    /// not compressed; at most `most` bytes come of it.
    fn block(&self, at: u64, size: u32, most: usize) -> Result<Rc<[u8]>, Error> {
        let read = || {
            let length = usize::try_from(size & !DATA_PLAIN).expect("u32 fits in usize");
            let stored = self.bytes(at, length)?;
            let bytes = if size & DATA_PLAIN == 0 {
                self.compressor.expand(stored, most)?
            } else if length <= most {
                stored.to_vec()
            } else {
                return Err(corrupt("the size of a block"));
            };
            Ok((bytes, 0))
        };
        let kept = self.blocks.borrow_mut().get(KEPT_DATA, at, read);
        kept.map(|(bytes, _)| bytes)
    }

    /// The fragment `index`.
    fn fragment(&self, index: u32) -> Result<Rc<[u8]>, Error> {
        if index >= self.fragments {
            return Err(corrupt("a fragment that is not there"));
        }
        let index = usize::try_from(index).expect("u32 fits in usize");
        let mut at = self.indexed(self.fragment_table, index, 16)?;
        let entry = self.take(&mut at, 16)?;
        let most = usize::try_from(self.block).expect("u32 fits in usize");
        self.block(u64_at(&entry, 0), u32_at(&entry, 8), most)
    }

    fn read_file(&self, inode: &Inode, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        let Body::File {
            start,
            fragment,
            offset,
            sizes,
        } = inode.body
        else {
            return Err(Error::Invalid);
        };
        let left = inode.size.saturating_sub(off);
        let length = usize::try_from(left).map_or(buf.len(), |left| left.min(buf.len()));
        if length == 0 {
            return Ok(0);
        }
        let block = u64::from(self.block);
        let most = usize::try_from(self.block).expect("u32 fits in usize");
        // The end is in a fragment, or in a block that is not full.
        let blocks = if fragment == NONE {
            inode.size.div_ceil(block)
        } else {
            inode.size / block
        };
        let end = (off + length as u64).div_ceil(block).min(blocks);
        if end > MOST_BLOCKS {
            return Err(Error::TooLarge);
        }
        // Where a block is follows from the sizes of those before it.
        let mut sizes = Chain::new(self, sizes);
        let mut at = start;
        let mut done = 0;
        for index in 0..end {
            let mut size = [0; 4];
            sizes.read(&mut size)?;
            let size = u32::from_le_bytes(size);
            let from = index * block;
            if from + block > off {
                let within = usize::try_from((off + done as u64) - from).expect("in a block");
                let part = (most - within).min(length - done);
                let into = &mut buf[done..done + part];
                // A block of no size is a hole.
                if size == 0 {
                    into.fill(0);
                } else {
                    let bytes = self.block(at, size, most)?;
                    let found = bytes.get(within..within + part);
                    into.copy_from_slice(found.ok_or_else(|| corrupt("a block cut short"))?);
                }
                done += part;
            }
            at = at
                .checked_add(u64::from(size & !DATA_PLAIN))
                .ok_or_else(|| corrupt("a place outside of the image"))?;
        }
        if done < length {
            let tail = self.fragment(fragment)?;
            // The offset is any number the image says, which with the rest may not fit in one.
            let within = (off + done as u64) - blocks * block + u64::from(offset);
            let found = usize::try_from(within).ok().and_then(|within| {
                let end = within.checked_add(length - done)?;
                tail.get(within..end)
            });
            buf[done..length]
                .copy_from_slice(found.ok_or_else(|| corrupt("a fragment cut short"))?);
        }
        Ok(length)
    }
}

/// Every change is refused: the image is read.
const READ_ONLY: Error = Error::NotPermitted;

impl FileStore for SquashImage {
    fn attr(&self, ino: Ino) -> Result<Attr, Error> {
        let inode = self.inode(self.disk(ino)?)?;
        let changed = Timespec {
            sec: i64::from(inode.mtime),
            nsec: 0,
        };
        Ok(Attr {
            kind: inode.kind,
            perm: u32::from(inode.perm & 0o7777),
            uid: self.id(inode.uid)?,
            gid: self.id(inode.gid)?,
            nlink: inode.nlink,
            size: inode.size,
            rdev: if let Body::Device(rdev) = inode.body {
                rdev
            } else {
                0
            },
            // There is one time for an inode.
            atime: changed,
            mtime: changed,
            ctime: changed,
            btime: changed,
        })
    }

    fn lookup(&self, dir: Ino, name: &[u8]) -> Result<Ino, Error> {
        let dir = self.disk(dir)?;
        let mut entries = self.entries(dir)?;
        while let Some(entry) = entries.next()? {
            match entries.name.as_slice().cmp(name) {
                Ordering::Less => {}
                Ordering::Greater => break,
                Ordering::Equal => {
                    // What is found has attributes from then on: an inode that cannot be read
                    // is no file, and is not remembered.
                    let inode = self.inode_by(entry.number, entry.reference)?;
                    self.id(inode.uid)?;
                    self.id(inode.gid)?;
                    self.note_found(entry, dir, name)?;
                    return Ok(self.stored(entry.number));
                }
            }
        }
        Err(Error::NotFound)
    }

    fn parent(&self, dir: Ino) -> Result<Ino, Error> {
        if dir == Ino::ROOT {
            return Ok(dir);
        }
        // The one it was found in, which is read already, whatever the inode says.
        let number = self.disk(dir)?;
        if self.inode(number)?.kind != FileKind::Directory {
            return Err(Error::NotDir);
        }
        Ok(self.stored(self.known(number)?.parent))
    }

    fn read_dir(&self, dir: Ino, after: Option<&[u8]>, max: usize) -> Result<Vec<DirEntry>, Error> {
        let number = self.disk(dir)?;
        let mut entries = self.entries(number)?;
        let mut listed = Vec::new();
        while listed.len() < max
            && let Some(entry) = entries.next()?
        {
            if after.is_some_and(|after| entries.name.as_slice() <= after) {
                continue;
            }
            if listed.len() >= MOST_NAMES {
                return Err(corrupt("a directory with too many names"));
            }
            self.note_listed(entry, number, &entries.name);
            listed.push(DirEntry {
                name: entries.name.clone(),
                ino: self.stored(entry.number),
                kind: entry.kind,
            });
        }
        Ok(listed)
    }

    /// The name it was reached by, which for a file is one of its names.
    fn links(&self, ino: Ino) -> Result<Vec<(Ino, Vec<u8>)>, Error> {
        let number = self.disk(ino)?;
        if number == self.root {
            return Ok(Vec::new());
        }
        let found = self.known(number)?;
        Ok(vec![(self.stored(found.parent), found.name.into_vec())])
    }

    fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error> {
        let inode = self.inode(self.disk(ino)?)?;
        let Body::Symlink(mut at) = inode.body else {
            return Err(Error::Invalid);
        };
        let length = usize::try_from(inode.size).ok();
        let length = length.filter(|length| *length <= METADATA);
        self.take(&mut at, length.ok_or_else(|| corrupt("a long link"))?)
    }

    fn xattrs(&self, ino: Ino) -> Result<Xattrs, Error> {
        let index = self.inode(self.disk(ino)?)?.xattr;
        if index == NONE || self.xattr_table == NO_TABLE {
            return Ok(Xattrs::new());
        }
        let head = self.bytes(self.xattr_table, 16)?;
        let (names, known) = (u64_at(head, 0), u32_at(head, 8));
        if index >= known {
            return Err(corrupt("extended attributes that are not there"));
        }
        let index = usize::try_from(index).expect("u32 fits in usize");
        let mut at = self.indexed(self.xattr_table + 16, index, 16)?;
        let entry = self.take(&mut at, 16)?;
        let mut at = place(names, u64_at(&entry, 0))?;
        let long = || corrupt("extended attributes that are too long");
        let mut all = Xattrs::new();
        let count = u32_at(&entry, 8);
        if count > XATTRS {
            return Err(long());
        }
        let mut bytes = 0;
        for _ in 0..count {
            let head = self.take(&mut at, 4)?;
            let kind = u16_at(&head, 0);
            let prefix: &[u8] = match kind & 0xff {
                0 => b"user.",
                1 => b"trusted.",
                2 => b"security.",
                _ => return Err(corrupt("an extended attribute of no kind")),
            };
            let name = self.take(&mut at, usize::from(u16_at(&head, 2)))?;
            let value = |at: &mut Place| {
                let length = usize::try_from(u32_at(&self.take(at, 4)?, 0)).ok();
                let length = length.filter(|length| *length <= XATTR_MAX);
                self.take(at, length.ok_or_else(long)?)
            };
            let mut found = value(&mut at)?;
            // One that several inodes have is in one place, which is named where it would be.
            if kind & 0x100 != 0 {
                if found.len() != 8 {
                    return Err(corrupt("the place of an extended attribute"));
                }
                found = value(&mut place(names, u64_at(&found, 0))?)?;
            }
            bytes += name.len() + found.len();
            if bytes > XATTRS_BYTES {
                return Err(long());
            }
            all.insert([prefix, &name].concat(), found);
        }
        Ok(all)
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
        self.inode(self.disk(ino)?)?;
        if set.perm.is_some() || set.uid.is_some() || set.gid.is_some() || set.mtime.is_some() {
            return Err(READ_ONLY);
        }
        Ok(())
    }

    fn read(&mut self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        let inode = self.inode(self.disk(ino)?)?;
        match inode.kind {
            FileKind::Regular => self.read_file(&inode, off, buf),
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
        self.inode(self.disk(ino)?).map(|_| ())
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
