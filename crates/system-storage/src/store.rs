use std::collections::{BTreeMap, BTreeSet};

use crate::cache::ReadCache;
use crate::codec::{Reader, Writer, crc32c};
use crate::data::FileData;
use crate::device::{Device, read_file, read_full, write_all};
use crate::fs::{
    Attr, BLOCK, DirEntry, Error, FileKind, FileStore, Ino, Maintenance, NewInode, NodeKind,
    RenameMode, Seek, SetAttr, Timespec, Usage,
};
use crate::pool::{Held, Pool};
use crate::record::{self, DataState, Extent, Move, Parsed, Pos, Record, get_extents, put_extents};
use crate::tree::{Body, Content, Dir, Inode, Meta, MetaOp, Tree};

/// The on-disk format version every file header carries.
pub const FORMAT_VERSION: u32 = 1;

const SUPER: &str = "super";
const SUPER_MAGIC: &[u8; 8] = b"VKSUPER\0";
const SUPER_SLOT: u64 = 512;
const SUPER_LEN: usize = 32;
const JOURNAL_MAGIC: &[u8; 8] = b"VKJRNL\0\0";
const JOURNAL_HEADER: u64 = 24;
const CKPT_MAGIC: &[u8; 8] = b"VKCKPT\0\0";
const CKPT_HEADER: usize = 28;
const PACK_MAGIC: &[u8; 8] = b"VKPACK\0\0";
const PACK_HEADER: u64 = 16;

/// What the index takes of the memory for an inode with its name, and for an extent of a file,
/// of which the list has room for as many again. Generous: a checkpoint is written from memory.
const INODE: u64 = 1024;
const EXTENT: u64 = 64;

fn ckpt_name(generation: u64) -> String {
    format!("ckpt-{generation}")
}
fn journal_name(generation: u64) -> String {
    format!("journal-{generation}")
}
fn pack_name(id: u32) -> String {
    format!("pack-{id}")
}

/// When the store commits, checkpoints, and compacts on its own, and how big packs grow.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Policy {
    /// Bytes after which a pack is sealed and a new one started.
    pub pack_cap: u64,
    /// Milliseconds a change may wait before [`Store::tick`] commits it.
    pub commit_interval_ms: u64,
    /// Uncommitted bytes (pack and journal) after which [`Store::tick`] commits.
    pub commit_bytes: u64,
    /// Journal bytes after which [`Store::tick`] writes a checkpoint.
    pub checkpoint_bytes: u64,
    /// Dead share of a sealed pack, in percent, at which compaction rewrites it.
    pub compact_percent: u8,
    /// Dead bytes across all packs below which [`Store::tick`] does not compact.
    pub compact_min_bytes: u64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            pack_cap: 64 << 20,
            commit_interval_ms: 1000,
            commit_bytes: 8 << 20,
            checkpoint_bytes: 16 << 20,
            compact_percent: 50,
            compact_min_bytes: 16 << 20,
        }
    }
}

/// Sizes for measurements and policy decisions.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Stats {
    /// Inodes in the index, including unlinked ones still held.
    pub inodes: u64,
    /// Packs on the device.
    pub packs: u64,
    /// Bytes in packs, headers included.
    pub pack_bytes: u64,
    /// Pack bytes some inode references.
    pub live_bytes: u64,
    /// Bytes in the current journal, written or pending.
    pub journal_bytes: u64,
    /// Bytes not yet committed.
    pub pending_bytes: u64,
    /// The checkpoint generation.
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Pack {
    hwm: u64,
    end: u64,
    live: u64,
    dirty: bool,
}

impl Pack {
    fn new() -> Self {
        Self {
            hwm: 0,
            end: 0,
            live: 0,
            dirty: false,
        }
    }
    fn dead(&self) -> u64 {
        self.end
            .saturating_sub(PACK_HEADER)
            .saturating_sub(self.live)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Snapshot {
    at: Pos,
    packs: Vec<u32>,
}

#[derive(Debug, Clone)]
struct Image {
    tree: Tree<FileData>,
    packs: BTreeMap<u32, Pack>,
    snapshots: BTreeMap<Vec<u8>, Snapshot>,
    next_pack: u32,
}

impl Image {
    fn new() -> Self {
        Self {
            tree: Tree::new(),
            packs: BTreeMap::new(),
            snapshots: BTreeMap::new(),
            next_pack: 1,
        }
    }

    fn note_extent(&mut self, pack: u32, end: u64) {
        let p = self.packs.entry(pack).or_insert_with(Pack::new);
        p.hwm = p.hwm.max(end);
        p.end = p.end.max(end);
        self.next_pack = self.next_pack.max(pack + 1);
    }

    fn apply(&mut self, record: &Record) -> Result<(), Error> {
        match record {
            Record::Meta(op) => {
                self.tree.apply(op)?;
            }
            Record::SetData(states) => {
                for s in states {
                    for e in &s.extents {
                        self.note_extent(e.pack, e.pack_end());
                    }
                    let inode = self.tree.get_mut(s.ino)?;
                    let Body::File(data) = &mut inode.body else {
                        return Err(Error::IsDir);
                    };
                    *data = FileData {
                        size: s.size,
                        extents: s.extents.clone(),
                    };
                    inode.meta.mtime = s.mtime;
                    inode.meta.ctime = s.ctime;
                }
            }
            Record::MovePack { from, moves } => {
                for m in moves {
                    self.note_extent(m.pack, m.new_off + m.len);
                }
                self.next_pack = self.next_pack.max(from + 1);
                for inode in self.tree.inodes.values_mut() {
                    if let Body::File(data) = &mut inode.body {
                        relocate(data, *from, moves)?;
                    }
                }
                self.packs.remove(from);
            }
            Record::Snapshot { name, at, packs } => {
                self.snapshots.insert(
                    name.clone(),
                    Snapshot {
                        at: *at,
                        packs: packs.clone(),
                    },
                );
            }
            Record::DropSnapshot { name } => {
                self.snapshots.remove(name).ok_or(Error::NotFound)?;
            }
            Record::Commit { .. } => {}
        }
        Ok(())
    }

    fn recompute_live(&mut self) {
        for p in self.packs.values_mut() {
            p.live = 0;
        }
        for inode in self.tree.inodes.values() {
            if let Body::File(data) = &inode.body {
                for e in &data.extents {
                    if let Some(p) = self.packs.get_mut(&e.pack) {
                        p.live += e.len;
                    }
                }
            }
        }
    }

    fn referenced_packs(&self) -> Vec<u32> {
        let mut out = BTreeSet::new();
        for inode in self.tree.inodes.values() {
            if let (Body::File(data), true) = (&inode.body, inode.meta.nlink > 0) {
                out.extend(data.extents.iter().map(|e| e.pack));
            }
        }
        out.into_iter().collect()
    }
}

fn relocate(data: &mut FileData, from: u32, moves: &[Move]) -> Result<(), Error> {
    if !data.extents.iter().any(|e| e.pack == from) {
        return Ok(());
    }
    let mut out = Vec::with_capacity(data.extents.len());
    for e in &data.extents {
        if e.pack != from {
            out.push(*e);
            continue;
        }
        let mut at = e.pack_off;
        let end = e.pack_end();
        let mut i = moves.partition_point(|m| m.old_off + m.len <= at);
        while at < end {
            let m = moves
                .get(i)
                .filter(|m| m.old_off <= at)
                .ok_or_else(|| Error::Corrupt(format!("pack {from} byte {at} was not moved")))?;
            let len = (m.old_off + m.len).min(end) - at;
            out.push(Extent {
                file_off: e.file_off + (at - e.pack_off),
                pack: m.pack,
                pack_off: m.new_off + (at - m.old_off),
                len,
            });
            at += len;
            i += 1;
        }
    }
    data.extents = out;
    Ok(())
}

#[derive(Debug, Clone, Copy)]
struct Super {
    seq: u64,
    generation: u64,
}

enum SuperState {
    Missing,
    Unreadable,
    Valid(Super),
}

fn encode_super(s: Super) -> [u8; SUPER_LEN] {
    let mut w = Writer::default();
    w.buf.extend_from_slice(SUPER_MAGIC);
    w.u32(FORMAT_VERSION);
    w.u64(s.seq);
    w.u64(s.generation);
    let crc = crc32c(&w.buf);
    w.u32(crc);
    w.buf.try_into().expect("superblock slot size")
}

fn read_super<D: Device>(dev: &mut D) -> Result<SuperState, Error> {
    let Some(bytes) = read_file(dev, SUPER)? else {
        return Ok(SuperState::Missing);
    };
    if bytes.is_empty() {
        return Ok(SuperState::Missing);
    }
    let mut best: Option<(u32, Super)> = None;
    for slot in [0, 1] {
        let at = usize::try_from(slot * SUPER_SLOT).expect("small");
        let Some(raw) = bytes.get(at..at + SUPER_LEN) else {
            continue;
        };
        let crc = u32::from_le_bytes(raw[28..].try_into().expect("four bytes"));
        if &raw[..8] != SUPER_MAGIC || crc32c(&raw[..28]) != crc {
            continue;
        }
        let mut r = Reader::new(&raw[8..28], "superblock");
        let version = r.u32()?;
        let s = Super {
            seq: r.u64()?,
            generation: r.u64()?,
        };
        if best.is_none_or(|(_, b)| s.seq > b.seq) {
            best = Some((version, s));
        }
    }
    match best {
        None => Ok(SuperState::Unreadable),
        Some((version, _)) if version != FORMAT_VERSION => Err(Error::Version {
            file: "superblock",
            found: version,
            supported: FORMAT_VERSION,
        }),
        Some((_, s)) => Ok(SuperState::Valid(s)),
    }
}

fn write_super<D: Device>(dev: &mut D, s: Super) -> Result<(), Error> {
    dev.write_at(SUPER, (s.seq % 2) * SUPER_SLOT, &encode_super(s))?;
    dev.flush(SUPER)?;
    Ok(())
}

fn journal_header(generation: u64) -> Vec<u8> {
    let mut w = Writer::default();
    w.buf.extend_from_slice(JOURNAL_MAGIC);
    w.u32(FORMAT_VERSION);
    w.u64(generation);
    let crc = crc32c(&w.buf);
    w.u32(crc);
    w.buf
}

fn check_journal_header(bytes: &[u8], generation: u64) -> Result<(), Error> {
    let header = bytes
        .get(..usize::try_from(JOURNAL_HEADER).expect("small"))
        .ok_or_else(|| Error::Corrupt(format!("journal {generation} has no header")))?;
    let crc = u32::from_le_bytes(header[20..].try_into().expect("four bytes"));
    if &header[..8] != JOURNAL_MAGIC || crc32c(&header[..20]) != crc {
        return Err(Error::Corrupt(format!(
            "journal {generation} header is damaged"
        )));
    }
    let mut r = Reader::new(&header[8..20], "journal header");
    let version = r.u32()?;
    if version != FORMAT_VERSION {
        return Err(Error::Version {
            file: "journal",
            found: version,
            supported: FORMAT_VERSION,
        });
    }
    if r.u64()? != generation {
        return Err(Error::Corrupt(format!(
            "journal {generation} names another generation"
        )));
    }
    Ok(())
}

fn pack_header(id: u32) -> Vec<u8> {
    let mut w = Writer::default();
    w.buf.extend_from_slice(PACK_MAGIC);
    w.u32(FORMAT_VERSION);
    w.u32(id);
    w.buf
}

/// No fewer bytes than the checkpoint of `image` has.
fn checkpoint_bound(image: &Image) -> usize {
    let inodes: usize = image
        .tree
        .inodes
        .values()
        .map(|inode| {
            128 + match &inode.body {
                Body::File(data) => data.extents.len() * 32,
                Body::Dir(dir) => dir.entries.keys().map(|name| name.len() + 16).sum(),
                Body::Symlink(target) => target.len(),
                Body::Special(..) => 0,
            }
        })
        .sum();
    let snapshots: usize = image
        .snapshots
        .iter()
        .map(|(name, snapshot)| name.len() + 32 + snapshot.packs.len() * 4)
        .sum();
    128 + inodes + image.packs.len() * 16 + snapshots
}

/// The checkpoint of `image`; [`Error::NoSpace`] when there is no memory for it in one piece.
fn encode_checkpoint(generation: u64, image: &Image) -> Result<Vec<u8>, Error> {
    let mut w = Writer::default();
    w.buf
        .try_reserve_exact(checkpoint_bound(image))
        .map_err(|_| Error::NoSpace)?;
    w.buf.extend_from_slice(CKPT_MAGIC);
    w.u32(FORMAT_VERSION);
    w.u64(generation);
    w.u64(0);
    w.u64(image.tree.next_ino);
    w.u32(image.next_pack);
    let linked: Vec<_> = image
        .tree
        .inodes
        .iter()
        .filter(|(_, inode)| inode.meta.nlink > 0)
        .collect();
    w.len(linked.len());
    for (ino, inode) in linked {
        let m = &inode.meta;
        w.u64(ino.0);
        for v in [m.perm, m.uid, m.gid, m.nlink] {
            w.u32(v);
        }
        for t in [m.atime, m.mtime, m.ctime, m.btime] {
            w.time(t);
        }
        match &inode.body {
            Body::File(data) => {
                w.u8(0);
                w.u64(data.size);
                put_extents(&mut w, &data.extents);
            }
            Body::Dir(dir) => {
                w.u8(1);
                w.u64(dir.parent.0);
                w.len(dir.entries.len());
                for (name, child) in &dir.entries {
                    w.bytes(name);
                    w.u64(child.0);
                }
            }
            Body::Symlink(target) => {
                w.u8(2);
                w.bytes(target);
            }
            Body::Special(kind, rdev) => {
                w.u8(3);
                w.u8(match kind {
                    FileKind::CharDev => 0,
                    FileKind::BlockDev => 1,
                    FileKind::Fifo => 2,
                    FileKind::Socket => 3,
                    FileKind::Regular | FileKind::Directory | FileKind::Symlink => {
                        unreachable!("special inodes hold only device, fifo, and socket kinds")
                    }
                });
                w.u64(*rdev);
            }
        }
    }
    w.len(image.packs.len());
    for (id, p) in &image.packs {
        w.u32(*id);
        w.u64(p.end);
    }
    w.len(image.snapshots.len());
    for (name, s) in &image.snapshots {
        w.bytes(name);
        w.u64(s.at.generation);
        w.u64(s.at.offset);
        w.len(s.packs.len());
        s.packs.iter().for_each(|p| w.u32(*p));
    }
    let body_len = (w.buf.len() - CKPT_HEADER) as u64;
    w.buf[20..28].copy_from_slice(&body_len.to_le_bytes());
    let crc = crc32c(&w.buf);
    w.u32(crc);
    Ok(w.buf)
}

fn decode_checkpoint(bytes: &[u8], generation: u64) -> Result<Image, Error> {
    let corrupt = |why: &str| Error::Corrupt(format!("checkpoint {generation}: {why}"));
    if bytes.len() < CKPT_HEADER + 4 || &bytes[..8] != CKPT_MAGIC {
        return Err(corrupt("missing header"));
    }
    let (body, crc) = bytes.split_at(bytes.len() - 4);
    if crc32c(body) != u32::from_le_bytes(crc.try_into().expect("four bytes")) {
        return Err(corrupt("checksum mismatch"));
    }
    let mut r = Reader::new(&body[8..], "checkpoint");
    let version = r.u32()?;
    if version != FORMAT_VERSION {
        return Err(Error::Version {
            file: "checkpoint",
            found: version,
            supported: FORMAT_VERSION,
        });
    }
    if r.u64()? != generation {
        return Err(corrupt("names another generation"));
    }
    if r.u64()? != (body.len() - CKPT_HEADER) as u64 {
        return Err(corrupt("length mismatch"));
    }
    let mut image = Image::new();
    image.tree.inodes.clear();
    image.tree.next_ino = r.u64()?;
    image.next_pack = r.u32()?;
    for _ in 0..r.len()? {
        let ino = Ino(r.u64()?);
        let meta = Meta {
            perm: r.u32()?,
            uid: r.u32()?,
            gid: r.u32()?,
            nlink: r.u32()?,
            atime: r.time()?,
            mtime: r.time()?,
            ctime: r.time()?,
            btime: r.time()?,
        };
        let body = match r.u8()? {
            0 => {
                let size = r.u64()?;
                Body::File(FileData {
                    size,
                    extents: get_extents(&mut r, size)?,
                })
            }
            1 => {
                let parent = Ino(r.u64()?);
                let mut entries = BTreeMap::new();
                for _ in 0..r.len()? {
                    let name = r.bytes()?;
                    entries.insert(name, Ino(r.u64()?));
                }
                Body::Dir(Dir { entries, parent })
            }
            2 => Body::Symlink(r.bytes()?),
            3 => {
                let kind = match r.u8()? {
                    0 => FileKind::CharDev,
                    1 => FileKind::BlockDev,
                    2 => FileKind::Fifo,
                    3 => FileKind::Socket,
                    _ => return Err(corrupt("unknown special kind")),
                };
                Body::Special(kind, r.u64()?)
            }
            _ => return Err(corrupt("unknown inode body")),
        };
        image.tree.inodes.insert(ino, Inode::new(meta, body));
    }
    image.tree.rebuild_parents();
    for _ in 0..r.len()? {
        let id = r.u32()?;
        let end = r.u64()?;
        image.packs.insert(
            id,
            Pack {
                hwm: end,
                end,
                live: 0,
                dirty: false,
            },
        );
    }
    for _ in 0..r.len()? {
        let name = r.bytes()?;
        let at = Pos {
            generation: r.u64()?,
            offset: r.u64()?,
        };
        let n = r.len()?;
        let packs = (0..n).map(|_| r.u32()).collect::<Result<_, _>>()?;
        image.snapshots.insert(name, Snapshot { at, packs });
    }
    r.finish()?;
    image.tree.check().map_err(|why| corrupt(&why))?;
    Ok(image)
}

fn load_checkpoint<D: Device>(dev: &mut D, generation: u64) -> Result<Image, Error> {
    let bytes = read_file(dev, &ckpt_name(generation))?
        .ok_or_else(|| Error::Corrupt(format!("checkpoint {generation} is missing")))?;
    decode_checkpoint(&bytes, generation)
}

fn replay(
    image: &mut Image,
    journal: &[u8],
    generation: u64,
    stop: Option<u64>,
) -> Result<(u64, u64), Error> {
    let mut at = usize::try_from(JOURNAL_HEADER).expect("small");
    let mut seq = 0;
    loop {
        if stop == Some(at as u64) {
            return Ok((at as u64, seq));
        }
        match record::parse(journal, at)? {
            Parsed::End => break,
            Parsed::Damaged => {
                if stop.is_some() || damage_is_committed(journal, at, seq) {
                    return Err(Error::Corrupt(format!(
                        "journal {generation} record at byte {at} is damaged inside the committed region"
                    )));
                }
                break;
            }
            Parsed::Record(Record::Commit { seq: s }, next) => {
                if s != seq + 1 {
                    return Err(Error::Corrupt(format!(
                        "journal {generation} commit {s} follows commit {seq}"
                    )));
                }
                seq = s;
                at = next;
            }
            Parsed::Record(r, next) => {
                image.apply(&r).map_err(|err| {
                    Error::Corrupt(format!(
                        "journal {generation} record at byte {at} does not apply: {err}"
                    ))
                })?;
                at = next;
            }
        }
    }
    if stop.is_some() {
        return Err(Error::Corrupt(format!(
            "journal {generation} ends before the snapshot position"
        )));
    }
    Ok((at as u64, seq))
}

fn damage_is_committed(journal: &[u8], at: usize, last_seq: u64) -> bool {
    let commit_after_next = last_seq + 2;
    record::last_commit_after(journal, at).is_some_and(|s| s >= commit_after_next)
}

/// A log-structured store over a [`Device`].
#[derive(Debug)]
pub struct Store<D: Device> {
    dev: ReadCache<D>,
    policy: Policy,
    image: Image,
    generation: u64,
    super_seq: u64,
    journal_len: u64,
    pending: Vec<u8>,
    commit_seq: u64,
    active: u32,
    dirty_data: BTreeSet<Ino>,
    dirty_since: Option<u64>,
    /// The extents of all files.
    extents: u64,
    /// The memory the index takes, all of which is in it.
    index: Held,
}

/// The extents of a file; none of anything else.
fn extents(inode: &Inode<FileData>) -> u64 {
    match &inode.body {
        Body::File(data) => data.extents.len() as u64,
        _ => 0,
    }
}

impl<D: Device> Store<D> {
    /// Counts the memory of the index as it is now.
    fn weigh(&mut self) {
        let inodes = self.image.tree.inodes.len() as u64;
        self.index.set(inodes * INODE + self.extents * EXTENT);
    }

    /// [`Error::NoSpace`] when the index has no room for another inode, or name of one.
    fn room_for_inode(&self) -> Result<(), Error> {
        if self.index.has_room(INODE) {
            Ok(())
        } else {
            Err(Error::NoSpace)
        }
    }

    /// Changes the extents of `ino` by `change` and forgets those that are no longer.
    fn change_extents(
        &mut self,
        ino: Ino,
        now: Timespec,
        change: impl FnOnce(&mut FileData) -> Vec<Extent>,
    ) -> Result<(), Error> {
        let data = self.image.tree.file_mut(ino, now)?;
        let before = data.extents.len() as u64;
        let dropped = change(data);
        self.extents = self.extents - before + data.extents.len() as u64;
        self.forget_extents(&dropped);
        self.dirty_data.insert(ino);
        self.weigh();
        Ok(())
    }

    /// Opens the store on `dev`, formatting an empty device and recovering after a crash.
    ///
    /// # Errors
    /// [`Error::Corrupt`] when committed bytes fail a check, [`Error::Version`] for another
    /// format version, device errors.
    pub fn open(mut dev: D, policy: Policy) -> Result<Self, Error> {
        let names = dev.list()?;
        let sup = match read_super(&mut dev)? {
            SuperState::Valid(s) => s,
            state => {
                return Self::format(dev, policy, &names, matches!(state, SuperState::Missing));
            }
        };
        let generation = sup.generation;
        let mut image = load_checkpoint(&mut dev, generation)?;
        let jname = journal_name(generation);
        let journal = read_file(&mut dev, &jname)?
            .ok_or_else(|| Error::Corrupt(format!("journal {generation} is missing")))?;
        check_journal_header(&journal, generation)?;
        let (end, seq) = replay(&mut image, &journal, generation, None)?;
        if journal.len() as u64 > end {
            dev.truncate(&jname, end)?;
            dev.flush(&jname)?;
        }
        let mut retired = Vec::new();
        for (&id, p) in &mut image.packs {
            let name = pack_name(id);
            let len = dev.len(&name)?.unwrap_or(0);
            if p.hwm <= PACK_HEADER {
                retired.push(id);
                continue;
            }
            if len < p.hwm {
                return Err(Error::Corrupt(format!(
                    "pack {id} holds {len} bytes but the journal references {}",
                    p.hwm
                )));
            }
            let mut header = [0; 16];
            read_full(&mut dev, &name, 0, &mut header)?;
            if &header[..8] != PACK_MAGIC {
                return Err(Error::Corrupt(format!("pack {id} header is damaged")));
            }
            let version = u32::from_le_bytes(header[8..12].try_into().expect("four bytes"));
            if version != FORMAT_VERSION {
                return Err(Error::Version {
                    file: "pack",
                    found: version,
                    supported: FORMAT_VERSION,
                });
            }
            if len > p.hwm {
                dev.truncate(&name, p.hwm)?;
                dev.flush(&name)?;
            }
            p.end = p.hwm;
        }
        for id in retired {
            image.packs.remove(&id);
        }
        image.recompute_live();
        let mut store = Self {
            dev: ReadCache::new(dev),
            policy,
            image,
            generation,
            super_seq: sup.seq,
            journal_len: end,
            pending: Vec::new(),
            commit_seq: seq,
            active: 0,
            dirty_data: BTreeSet::new(),
            dirty_since: None,
            extents: 0,
            index: Held::default(),
        };
        for s in store.image.snapshots.values() {
            for name in [ckpt_name(s.at.generation), journal_name(s.at.generation)] {
                if store.dev.len(&name)?.is_none() {
                    return Err(Error::Corrupt(format!("snapshot file {name} is missing")));
                }
            }
        }
        store.extents = store.image.tree.inodes.values().map(extents).sum();
        store.weigh();
        store.collect_garbage()?;
        store.active = store
            .image
            .packs
            .iter()
            .next_back()
            .filter(|(_, p)| p.end < store.policy.pack_cap)
            .map_or(store.image.next_pack, |(id, _)| *id);
        Ok(store)
    }

    fn format(mut dev: D, policy: Policy, names: &[String], missing: bool) -> Result<Self, Error> {
        let leftover = names
            .iter()
            .any(|n| n != SUPER && n != &ckpt_name(1) && n != &journal_name(1));
        let journal_used = dev
            .len(&journal_name(1))?
            .is_some_and(|len| len > JOURNAL_HEADER);
        if leftover || journal_used {
            return Err(Error::Corrupt(if missing {
                "store files exist without a superblock".into()
            } else {
                "no superblock slot is readable".into()
            }));
        }
        let image = Image::new();
        for name in names {
            dev.remove(name)?;
        }
        let ckpt = encode_checkpoint(1, &image)?;
        write_all(&mut dev, &ckpt_name(1), 0, &ckpt)?;
        dev.flush(&ckpt_name(1))?;
        write_all(&mut dev, &journal_name(1), 0, &journal_header(1))?;
        dev.flush(&journal_name(1))?;
        let sup = Super {
            seq: 1,
            generation: 1,
        };
        write_super(&mut dev, sup)?;
        let mut store = Self {
            dev: ReadCache::new(dev),
            policy,
            image,
            generation: 1,
            super_seq: 1,
            journal_len: JOURNAL_HEADER,
            pending: Vec::new(),
            commit_seq: 0,
            active: 1,
            dirty_data: BTreeSet::new(),
            dirty_since: None,
            extents: 0,
            index: Held::default(),
        };
        store.weigh();
        Ok(store)
    }

    /// The device, for inspection.
    pub fn device(&self) -> &D {
        self.dev.inner()
    }

    /// Returns the device, dropping uncommitted changes.
    pub fn into_device(self) -> D {
        self.dev.into_inner()
    }

    /// Sizes of the index, packs, and journal.
    #[must_use]
    pub fn stats(&self) -> Stats {
        let packs = &self.image.packs;
        Stats {
            inodes: self.image.tree.inodes.len() as u64,
            packs: packs.len() as u64,
            pack_bytes: packs.values().map(|p| p.end).sum(),
            live_bytes: packs.values().map(|p| p.live).sum(),
            journal_bytes: self.journal_len + self.pending.len() as u64,
            pending_bytes: self.pending.len() as u64
                + packs
                    .values()
                    .filter(|p| p.dirty)
                    .map(|p| p.end - p.hwm)
                    .sum::<u64>(),
            generation: self.generation,
        }
    }

    fn collect_garbage(&mut self) -> Result<(), Error> {
        let mut keep: BTreeSet<String> = [SUPER.to_owned()].into();
        let generations = std::iter::once(self.generation)
            .chain(self.image.snapshots.values().map(|s| s.at.generation));
        for g in generations {
            keep.insert(ckpt_name(g));
            keep.insert(journal_name(g));
        }
        keep.extend(self.image.packs.keys().map(|id| pack_name(*id)));
        keep.insert(pack_name(self.active));
        for name in self.dev.list()? {
            if !keep.contains(&name) {
                self.dev.remove(&name)?;
            }
        }
        Ok(())
    }

    fn append(&mut self, file_off: u64, data: &[u8]) -> Result<Vec<Extent>, Error> {
        let mut placed = Vec::new();
        let mut done = 0;
        while done < data.len() {
            let full = self
                .image
                .packs
                .get(&self.active)
                .is_some_and(|p| p.end >= self.policy.pack_cap);
            if full {
                self.active = self.image.next_pack;
            }
            let id = self.active;
            self.image.next_pack = self.image.next_pack.max(id + 1);
            let name = pack_name(id);
            let pack = self.image.packs.entry(id).or_insert_with(Pack::new);
            if pack.end == 0 {
                self.dev.write_at(&name, 0, &pack_header(id))?;
                pack.end = PACK_HEADER;
            }
            let room = self.policy.pack_cap.saturating_sub(pack.end).max(1);
            let n = usize::try_from(room)
                .unwrap_or(usize::MAX)
                .min(data.len() - done);
            write_all(&mut self.dev, &name, pack.end, &data[done..done + n])?;
            placed.push(Extent {
                file_off: file_off + done as u64,
                pack: id,
                pack_off: pack.end,
                len: n as u64,
            });
            pack.end += n as u64;
            pack.live += n as u64;
            pack.dirty = true;
            done += n;
        }
        Ok(placed)
    }

    fn flush_packs_before_journal(&mut self, dirty: Vec<u32>) -> Result<(), Error> {
        for id in dirty {
            self.dev.flush(&pack_name(id))?;
            let p = self.image.packs.get_mut(&id).expect("listed by the caller");
            p.dirty = false;
            p.hwm = p.end;
        }
        Ok(())
    }

    fn forget_extents(&mut self, extents: &[Extent]) {
        for e in extents {
            if let Some(p) = self.image.packs.get_mut(&e.pack) {
                p.live -= e.len;
            }
        }
    }

    fn forget_inodes(&mut self, freed: Vec<(Ino, Inode<FileData>)>) -> Vec<Ino> {
        let freed = freed
            .into_iter()
            .map(|(ino, inode)| {
                self.extents -= extents(&inode);
                if let Body::File(data) = inode.body {
                    self.forget_extents(&data.extents);
                }
                ino
            })
            .collect();
        self.weigh();
        freed
    }

    fn emit_data(&mut self) {
        if self.dirty_data.is_empty() {
            return;
        }
        let states: Vec<DataState> = std::mem::take(&mut self.dirty_data)
            .into_iter()
            .filter_map(|ino| {
                let inode = self.image.tree.inodes.get(&ino)?;
                let Body::File(data) = &inode.body else {
                    return None;
                };
                (inode.meta.nlink > 0).then(|| DataState {
                    ino,
                    size: data.size,
                    mtime: inode.meta.mtime,
                    ctime: inode.meta.ctime,
                    extents: data.extents.clone(),
                })
            })
            .collect();
        if !states.is_empty() {
            record::frame(&Record::SetData(states), &mut self.pending);
        }
    }

    fn log(&mut self, record: &Record) {
        self.emit_data();
        record::frame(record, &mut self.pending);
    }

    fn meta(&mut self, op: MetaOp) -> Result<Vec<Ino>, Error> {
        self.emit_data();
        let freed = self.image.tree.apply(&op)?;
        let freed = self.forget_inodes(freed);
        self.log(&Record::Meta(op));
        Ok(freed)
    }

    /// Commits on the caller's clock: when changes have waited `commit_interval_ms` or grown past
    /// `commit_bytes`, then checkpoints and compacts when their thresholds are passed.
    ///
    /// # Errors
    /// Storage errors.
    pub fn tick(&mut self, now_ms: u64) -> Result<Maintenance, Error> {
        let mut did = Maintenance::default();
        let stats = self.stats();
        let dirty = stats.pending_bytes > 0 || !self.dirty_data.is_empty();
        let since = *self.dirty_since.get_or_insert(now_ms);
        if !dirty {
            self.dirty_since = None;
        } else if now_ms.saturating_sub(since) >= self.policy.commit_interval_ms
            || stats.pending_bytes >= self.policy.commit_bytes
        {
            self.commit()?;
            did.committed = true;
        }
        if self.journal_len >= self.policy.checkpoint_bytes {
            self.checkpoint()?;
            did.checkpointed = true;
        }
        if self.dead_bytes() >= self.policy.compact_min_bytes {
            did.compacted = self.compact()?;
        }
        Ok(did)
    }

    fn dead_bytes(&self) -> u64 {
        self.image.packs.values().map(Pack::dead).sum()
    }

    /// Writes a checkpoint: the whole index into a new generation, switched in by one superblock
    /// write, so replay starts there.
    ///
    /// # Errors
    /// Storage errors.
    pub fn checkpoint(&mut self) -> Result<(), Error> {
        self.commit()?;
        let generation = self.generation + 1;
        let ckpt = ckpt_name(generation);
        let journal = journal_name(generation);
        let image = encode_checkpoint(generation, &self.image)?;
        self.dev.truncate(&ckpt, 0)?;
        write_all(&mut self.dev, &ckpt, 0, &image)?;
        self.dev.flush(&ckpt)?;
        self.dev.truncate(&journal, 0)?;
        self.dev
            .write_at(&journal, 0, &journal_header(generation))?;
        self.dev.flush(&journal)?;
        let sup = Super {
            seq: self.super_seq + 1,
            generation,
        };
        write_super(&mut self.dev, sup)?;
        self.super_seq = sup.seq;
        self.generation = generation;
        self.journal_len = JOURNAL_HEADER;
        self.commit_seq = 0;
        self.collect_garbage()
    }

    /// Sealed packs whose dead share passed the policy, except packs a snapshot pins.
    fn compaction_victims(&self) -> Vec<u32> {
        let pinned: BTreeSet<u32> = self
            .image
            .snapshots
            .values()
            .flat_map(|s| s.packs.iter().copied())
            .collect();
        let percent = u64::from(self.policy.compact_percent);
        self.image
            .packs
            .iter()
            .filter(|(id, p)| {
                **id != self.active
                    && !pinned.contains(id)
                    && p.dead() * 100 >= percent * p.end.saturating_sub(PACK_HEADER)
            })
            .map(|(id, _)| *id)
            .collect()
    }

    /// Rewrites every sealed pack whose dead share passed the policy into the active pack, except
    /// packs a snapshot pins, then deletes the old packs. Returns how many packs it retired.
    ///
    /// # Errors
    /// Storage errors.
    pub fn compact(&mut self) -> Result<usize, Error> {
        self.compact_packs(&self.compaction_victims())
    }

    fn compact_packs(&mut self, victims: &[u32]) -> Result<usize, Error> {
        if victims.is_empty() {
            return Ok(0);
        }
        self.commit()?;
        for &from in victims {
            let mut ranges: Vec<(u64, u64)> = self
                .image
                .tree
                .inodes
                .values()
                .filter_map(|inode| match &inode.body {
                    Body::File(data) => Some(data),
                    _ => None,
                })
                .flat_map(|data| data.extents.iter())
                .filter(|e| e.pack == from)
                .map(|e| (e.pack_off, e.len))
                .collect();
            ranges.sort_unstable();
            let mut moves = Vec::with_capacity(ranges.len());
            let mut buf = Vec::new();
            for (old_off, len) in ranges {
                buf.resize(usize::try_from(len).map_err(|_| Error::Invalid)?, 0);
                let n = read_full(&mut self.dev, &pack_name(from), old_off, &mut buf)?;
                if n != buf.len() {
                    return Err(Error::Corrupt(format!(
                        "pack {from} is shorter than its extents"
                    )));
                }
                for e in self.append(old_off, &buf)? {
                    moves.push(Move {
                        old_off: e.file_off,
                        len: e.len,
                        pack: e.pack,
                        new_off: e.pack_off,
                    });
                }
            }
            let record = Record::MovePack { from, moves };
            self.image.apply(&record)?;
            // An extent that moved can come to be in two.
            self.extents = self.image.tree.inodes.values().map(extents).sum();
            self.weigh();
            self.log(&record);
        }
        self.image.recompute_live();
        self.commit()?;
        for &from in victims {
            self.dev.remove(&pack_name(from))?;
        }
        Ok(victims.len())
    }

    /// Commits, then records the journal position under `name`; the snapshot pins every pack its
    /// files use until [`Store::drop_snapshot`].
    ///
    /// # Errors
    /// [`Error::Exists`], storage errors.
    pub fn snapshot(&mut self, name: &[u8]) -> Result<(), Error> {
        if self.image.snapshots.contains_key(name) {
            return Err(Error::Exists);
        }
        self.commit()?;
        let record = Record::Snapshot {
            name: name.to_vec(),
            at: Pos {
                generation: self.generation,
                offset: self.journal_len,
            },
            packs: self.image.referenced_packs(),
        };
        self.image.apply(&record)?;
        self.log(&record);
        self.commit()
    }

    /// Forgets a snapshot and deletes the files only it kept.
    ///
    /// # Errors
    /// [`Error::NotFound`], storage errors.
    pub fn drop_snapshot(&mut self, name: &[u8]) -> Result<(), Error> {
        let record = Record::DropSnapshot {
            name: name.to_vec(),
        };
        self.image.apply(&record)?;
        self.log(&record);
        self.commit()?;
        self.collect_garbage()
    }

    /// Snapshot names in order.
    #[must_use]
    pub fn snapshots(&self) -> Vec<Vec<u8>> {
        self.image.snapshots.keys().cloned().collect()
    }

    /// Writes the snapshot `name` as a new store on the empty device `dest`, copying the bytes
    /// its files use. Packs are not shared across devices: OPFS has no hard links and each
    /// project's packs are held by one tab's exclusive handles.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::Exists`] for a non-empty `dest`, storage errors.
    pub fn clone_snapshot<E: Device>(
        &mut self,
        name: &[u8],
        mut dest: E,
        policy: Policy,
    ) -> Result<Store<E>, Error> {
        if !dest.list()?.is_empty() {
            return Err(Error::Exists);
        }
        let snap = self
            .image
            .snapshots
            .get(name)
            .ok_or(Error::NotFound)?
            .clone();
        let generation = snap.at.generation;
        let mut image = load_checkpoint(&mut self.dev, generation)?;
        let journal = read_file(&mut self.dev, &journal_name(generation))?
            .ok_or_else(|| Error::Corrupt(format!("journal {generation} is missing")))?;
        check_journal_header(&journal, generation)?;
        replay(&mut image, &journal, generation, Some(snap.at.offset))?;
        image.snapshots.clear();
        let mut out = Store::open(dest, policy)?;
        let mut buf = Vec::new();
        for inode in image.tree.inodes.values_mut() {
            if let Body::File(data) = &mut inode.body {
                buf.clear();
                buf.resize(usize::try_from(data.size).map_err(|_| Error::Invalid)?, 0);
                read_extents(&mut self.dev, &*data, 0, &mut buf)?;
                let mut copy = FileData {
                    size: data.size,
                    extents: Vec::new(),
                };
                for (off, len) in non_holes(data) {
                    let range = usize::try_from(off).map_err(|_| Error::Invalid)?
                        ..usize::try_from(off + len).map_err(|_| Error::Invalid)?;
                    let placed = out.append(off, &buf[range])?;
                    copy.overwrite(&placed);
                }
                copy.size = data.size;
                *data = copy;
            }
        }
        out.image.tree = image.tree;
        out.image.recompute_live();
        out.checkpoint()?;
        Ok(out)
    }
}

fn non_holes(data: &FileData) -> Vec<(u64, u64)> {
    let mut out: Vec<(u64, u64)> = Vec::new();
    for e in &data.extents {
        match out.last_mut() {
            Some((off, len)) if *off + *len == e.file_off => *len += e.len,
            _ => out.push((e.file_off, e.len)),
        }
    }
    out
}

fn read_extents<D: Device>(
    dev: &mut D,
    data: &FileData,
    off: u64,
    buf: &mut [u8],
) -> Result<(), Error> {
    buf.fill(0);
    let end = off + buf.len() as u64;
    for e in data.pieces(off, end) {
        let start = usize::try_from(e.file_off - off).map_err(|_| Error::Invalid)?;
        let stop = start + usize::try_from(e.len).map_err(|_| Error::Invalid)?;
        let n = read_full(dev, &pack_name(e.pack), e.pack_off, &mut buf[start..stop])?;
        if n != stop - start {
            return Err(Error::Corrupt(format!(
                "pack {} ends before byte {}",
                e.pack,
                e.pack_end()
            )));
        }
    }
    Ok(())
}

impl<D: Device> FileStore for Store<D> {
    fn attr(&self, ino: Ino) -> Result<Attr, Error> {
        Ok(self.image.tree.get(ino)?.attr())
    }

    fn lookup(&self, dir: Ino, name: &[u8]) -> Result<Ino, Error> {
        self.image.tree.lookup(dir, name)
    }

    fn parent(&self, dir: Ino) -> Result<Ino, Error> {
        self.image.tree.parent(dir)
    }

    fn read_dir(&self, dir: Ino, after: Option<&[u8]>, max: usize) -> Result<Vec<DirEntry>, Error> {
        self.image.tree.read_dir(dir, after, max)
    }

    fn links(&self, ino: Ino) -> Result<Vec<(Ino, Vec<u8>)>, Error> {
        self.image.tree.links(ino)
    }

    fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error> {
        self.image.tree.readlink(ino)
    }

    fn create(
        &mut self,
        parent: Ino,
        name: &[u8],
        node: NewInode,
        now: Timespec,
    ) -> Result<Ino, Error> {
        self.room_for_inode()?;
        let ino = Ino(self.image.tree.next_ino);
        self.meta(MetaOp::Create {
            parent,
            name: name.to_vec(),
            ino,
            node,
            now,
        })?;
        Ok(ino)
    }

    fn tmpfile(
        &mut self,
        dir: Ino,
        node: NewInode,
        linkable: bool,
        now: Timespec,
    ) -> Result<Ino, Error> {
        self.room_for_inode()?;
        let ino = Ino(self.image.tree.next_ino);
        self.image.tree.tmpfile(dir, ino, &node, linkable, now)?;
        self.weigh();
        Ok(ino)
    }

    /// The journal never saw an unnamed [`FileStore::tmpfile`] inode, so naming one logs it as
    /// created at its birth time under its first name, then restores the link's times on the
    /// directory and the inode; its data follows.
    fn link(&mut self, parent: Ino, name: &[u8], ino: Ino, now: Timespec) -> Result<(), Error> {
        self.room_for_inode()?;
        let op = MetaOp::Link {
            parent,
            name: name.to_vec(),
            ino,
            now,
        };
        if self.image.tree.get(ino)?.meta.nlink > 0 {
            return self.meta(op).map(drop);
        }
        self.emit_data();
        self.image.tree.apply(&op)?;
        let meta = self.image.tree.get(ino)?.meta.clone();
        let node = NewInode {
            kind: NodeKind::Regular,
            perm: meta.perm,
            uid: meta.uid,
            gid: meta.gid,
        };
        let dir_set = SetAttr {
            mtime: Some(now),
            ..SetAttr::default()
        };
        let set = SetAttr {
            atime: Some(meta.atime),
            mtime: Some(meta.mtime),
            ..SetAttr::default()
        };
        self.log(&Record::Meta(MetaOp::Create {
            parent,
            name: name.to_vec(),
            ino,
            node,
            now: meta.btime,
        }));
        for (ino, set) in [(parent, dir_set), (ino, set)] {
            self.log(&Record::Meta(MetaOp::SetAttr { ino, set, now }));
        }
        self.dirty_data.insert(ino);
        Ok(())
    }

    fn unlink(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        self.meta(MetaOp::Unlink {
            parent,
            name: name.to_vec(),
            now,
        })
    }

    fn rmdir(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        self.meta(MetaOp::Rmdir {
            parent,
            name: name.to_vec(),
            now,
        })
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
        self.meta(MetaOp::Rename {
            from_parent,
            from_name: from_name.to_vec(),
            to_parent,
            to_name: to_name.to_vec(),
            mode,
            now,
        })
    }

    fn set_attr(&mut self, ino: Ino, set: SetAttr, now: Timespec) -> Result<(), Error> {
        self.meta(MetaOp::SetAttr { ino, set, now }).map(drop)
    }

    fn read(&mut self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        let data = self.image.tree.file(ino)?;
        let n = usize::try_from(data.size.saturating_sub(off))
            .unwrap_or(usize::MAX)
            .min(buf.len());
        read_extents(&mut self.dev, data, off, &mut buf[..n])?;
        Ok(n)
    }

    fn write(&mut self, ino: Ino, off: u64, data: &[u8], now: Timespec) -> Result<(), Error> {
        self.image.tree.file(ino)?;
        if data.is_empty() {
            return Ok(());
        }
        off.checked_add(data.len() as u64).ok_or(Error::Invalid)?;
        // The extents of a file are in one piece of memory, and there need not be one that large.
        let pack = self.policy.pack_cap.saturating_sub(PACK_HEADER).max(1);
        let most = data.len() as u64 / pack + 4;
        if !self.index.has_room(most * EXTENT) {
            return Err(Error::NoSpace);
        }
        if let Some(Body::File(file)) = self.image.tree.inodes.get_mut(&ino).map(|i| &mut i.body) {
            let most = usize::try_from(most).map_err(|_| Error::NoSpace)?;
            file.extents.try_reserve(most).map_err(|_| Error::NoSpace)?;
        }
        let placed = self.append(off, data)?;
        self.change_extents(ino, now, |file| file.overwrite(&placed))
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error> {
        self.change_extents(ino, now, |file| file.truncate(len))
    }

    fn stored(&self, ino: Ino) -> Result<u64, Error> {
        Ok(Content::stored(self.image.tree.file(ino)?))
    }

    fn seek(&self, ino: Ino, off: u64, what: Seek) -> Result<Option<u64>, Error> {
        Ok(self.image.tree.file(ino)?.seek(off, what))
    }

    fn punch(&mut self, ino: Ino, off: u64, len: u64, now: Timespec) -> Result<(), Error> {
        let end = off.checked_add(len).ok_or(Error::Invalid)?;
        // The blocks at either end that stay are stored as before, with zeros in them.
        let (first, last) = (off.next_multiple_of(BLOCK), end / BLOCK * BLOCK);
        let edges = if first > last {
            [(off, end), (end, end)]
        } else {
            [(off, first), (last, end)]
        };
        for (from, to) in edges {
            let data = self.image.tree.file(ino)?;
            let to = to.min(data.size);
            if from < to && data.has_block(from) {
                let zeros = vec![0; usize::try_from(to - from).expect("less than a block")];
                self.write(ino, from, &zeros, now)?;
            }
        }
        self.change_extents(ino, now, |file| file.remove(first, last))
    }

    fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        self.image.tree.retain(ino)
    }

    fn release(&mut self, ino: Ino) -> Result<Vec<Ino>, Error> {
        let freed = self.image.tree.release(ino)?;
        Ok(self.forget_inodes(freed))
    }

    fn share(&mut self, pool: &Pool) {
        self.index.share(pool);
    }

    fn usage(&self) -> Usage {
        self.image.tree.usage()
    }

    fn dirty(&self) -> bool {
        !self.pending.is_empty()
            || !self.dirty_data.is_empty()
            || self.image.packs.values().any(|p| p.dirty)
    }

    fn maintain(&mut self) -> Result<Maintenance, Error> {
        let mut did = Maintenance {
            committed: self.dirty(),
            ..Maintenance::default()
        };
        self.commit()?;
        if self.journal_len >= self.policy.checkpoint_bytes {
            self.checkpoint()?;
            did.checkpointed = true;
        } else if self.dead_bytes() >= self.policy.compact_min_bytes {
            let victims = self.compaction_victims();
            did.compacted = self.compact_packs(victims.get(..1).unwrap_or_default())?;
            did.more = victims.len() > 1;
        }
        Ok(did)
    }

    fn commit(&mut self) -> Result<(), Error> {
        self.emit_data();
        let dirty: Vec<u32> = self
            .image
            .packs
            .iter()
            .filter(|(_, p)| p.dirty)
            .map(|(id, _)| *id)
            .collect();
        if self.pending.is_empty() && dirty.is_empty() {
            return Ok(());
        }
        self.flush_packs_before_journal(dirty)?;
        let mark = self.pending.len();
        record::frame(
            &Record::Commit {
                seq: self.commit_seq + 1,
            },
            &mut self.pending,
        );
        let jname = journal_name(self.generation);
        let written = write_all(&mut self.dev, &jname, self.journal_len, &self.pending)
            .and_then(|()| self.dev.flush(&jname));
        if let Err(err) = written {
            self.pending.truncate(mark);
            return Err(err.into());
        }
        self.journal_len += self.pending.len() as u64;
        self.pending.clear();
        self.commit_seq += 1;
        self.dirty_since = None;
        Ok(())
    }
}
