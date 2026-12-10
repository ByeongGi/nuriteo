//! Journal records: the framing, the payload of each kind, and the shared field encodings the
//! checkpoint image reuses.
//!
//! A record is `len: u32 | crc: u32 | kind: u8 | payload`, where `len` counts `kind` and the
//! payload and `crc` is CRC-32C over `len`, `kind`, and the payload.

use crate::codec::{Reader, Writer, crc32c, crc32c_append};
use crate::fs::{Error, Ino, NewInode, NodeKind, RenameMode, SetAttr, Timespec};
use crate::tree::MetaOp;

/// A run of a file's bytes in a pack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Extent {
    pub(crate) file_off: u64,
    pub(crate) pack: u32,
    pub(crate) pack_off: u64,
    pub(crate) len: u64,
}

impl Extent {
    pub(crate) fn file_end(&self) -> u64 {
        self.file_off + self.len
    }
    pub(crate) fn pack_end(&self) -> u64 {
        self.pack_off + self.len
    }
}

/// A regular file's whole data state after a run of writes or a truncate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DataState {
    pub(crate) ino: Ino,
    pub(crate) size: u64,
    pub(crate) mtime: Timespec,
    pub(crate) ctime: Timespec,
    pub(crate) extents: Vec<Extent>,
}

/// Bytes compaction copied from `old_off` in the retired pack to `new_off` in `pack`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Move {
    pub(crate) old_off: u64,
    pub(crate) len: u64,
    pub(crate) pack: u32,
    pub(crate) new_off: u64,
}

/// A journal position: generation and byte offset inside that generation's journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Pos {
    pub(crate) generation: u64,
    pub(crate) offset: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Record {
    Meta(MetaOp),
    SetData(Vec<DataState>),
    MovePack {
        from: u32,
        moves: Vec<Move>,
    },
    Snapshot {
        name: Vec<u8>,
        at: Pos,
        packs: Vec<u32>,
    },
    DropSnapshot {
        name: Vec<u8>,
    },
    Commit {
        seq: u64,
    },
}

const CREATE: u8 = 1;
const LINK: u8 = 2;
const UNLINK: u8 = 3;
const RMDIR: u8 = 4;
const RENAME: u8 = 5;
const SET_ATTR: u8 = 6;
const SET_DATA: u8 = 7;
const MOVE_PACK: u8 = 8;
const SNAPSHOT: u8 = 9;
const DROP_SNAPSHOT: u8 = 10;
const COMMIT: u8 = 11;

/// Header bytes before a record's kind.
pub(crate) const HEADER: usize = 8;
/// The `len` of every commit record.
const COMMIT_LEN: u32 = 9;
/// The largest record accepted; bigger lengths are treated as damage.
const MAX_RECORD: u32 = 256 << 20;

pub(crate) fn put_node(w: &mut Writer, node: &NewInode) {
    match &node.kind {
        NodeKind::Regular => w.u8(0),
        NodeKind::Directory => w.u8(1),
        NodeKind::Symlink(target) => {
            w.u8(2);
            w.bytes(target);
        }
        NodeKind::CharDev(rdev) => {
            w.u8(3);
            w.u64(*rdev);
        }
        NodeKind::BlockDev(rdev) => {
            w.u8(4);
            w.u64(*rdev);
        }
        NodeKind::Fifo => w.u8(5),
        NodeKind::Socket => w.u8(6),
    }
    w.u32(node.perm);
    w.u32(node.uid);
    w.u32(node.gid);
}

fn get_node(r: &mut Reader<'_>) -> Result<NewInode, Error> {
    let kind = match r.u8()? {
        0 => NodeKind::Regular,
        1 => NodeKind::Directory,
        2 => NodeKind::Symlink(r.bytes()?),
        3 => NodeKind::CharDev(r.u64()?),
        4 => NodeKind::BlockDev(r.u64()?),
        5 => NodeKind::Fifo,
        6 => NodeKind::Socket,
        _ => return Err(r.corrupt("unknown node kind")),
    };
    Ok(NewInode {
        kind,
        perm: r.u32()?,
        uid: r.u32()?,
        gid: r.u32()?,
    })
}

pub(crate) fn put_extents(w: &mut Writer, extents: &[Extent]) {
    w.len(extents.len());
    for e in extents {
        w.u64(e.file_off);
        w.u32(e.pack);
        w.u64(e.pack_off);
        w.u64(e.len);
    }
}

/// Reads an extent list, checking it is sorted, non-overlapping, non-empty, and within `size`.
pub(crate) fn get_extents(r: &mut Reader<'_>, size: u64) -> Result<Vec<Extent>, Error> {
    let n = r.len()?;
    let mut out: Vec<Extent> = Vec::with_capacity(n);
    for _ in 0..n {
        let e = Extent {
            file_off: r.u64()?,
            pack: r.u32()?,
            pack_off: r.u64()?,
            len: r.u64()?,
        };
        let ordered = out.last().is_none_or(|prev| prev.file_end() <= e.file_off);
        let fits = e.file_off.checked_add(e.len).is_some_and(|end| end <= size)
            && e.pack_off.checked_add(e.len).is_some();
        if e.len == 0 || !ordered || !fits {
            return Err(r.corrupt("malformed extent"));
        }
        out.push(e);
    }
    Ok(out)
}

fn put_rename_mode(w: &mut Writer, mode: RenameMode) {
    w.u8(match mode {
        RenameMode::Replace => 0,
        RenameMode::NoReplace => 1,
        RenameMode::Exchange => 2,
    });
}

fn put_set_attr(w: &mut Writer, set: &SetAttr) {
    let mask = u8::from(set.perm.is_some())
        | u8::from(set.uid.is_some()) << 1
        | u8::from(set.gid.is_some()) << 2
        | u8::from(set.atime.is_some()) << 3
        | u8::from(set.mtime.is_some()) << 4;
    w.u8(mask);
    set.perm.inspect(|v| w.u32(*v));
    set.uid.inspect(|v| w.u32(*v));
    set.gid.inspect(|v| w.u32(*v));
    set.atime.inspect(|v| w.time(*v));
    set.mtime.inspect(|v| w.time(*v));
}

fn get_set_attr(r: &mut Reader<'_>) -> Result<SetAttr, Error> {
    let mask = r.u8()?;
    if mask & !0x1f != 0 {
        return Err(r.corrupt("unknown attribute bits"));
    }
    let bit = |n: u8| mask & (1 << n) != 0;
    Ok(SetAttr {
        perm: if bit(0) { Some(r.u32()?) } else { None },
        uid: if bit(1) { Some(r.u32()?) } else { None },
        gid: if bit(2) { Some(r.u32()?) } else { None },
        atime: if bit(3) { Some(r.time()?) } else { None },
        mtime: if bit(4) { Some(r.time()?) } else { None },
    })
}

fn encode_payload(record: &Record, w: &mut Writer) {
    match record {
        Record::Meta(MetaOp::Create {
            parent,
            name,
            ino,
            node,
            now,
        }) => {
            w.u8(CREATE);
            w.u64(parent.0);
            w.bytes(name);
            w.u64(ino.0);
            put_node(w, node);
            w.time(*now);
        }
        Record::Meta(MetaOp::Link {
            parent,
            name,
            ino,
            now,
        }) => {
            w.u8(LINK);
            w.u64(parent.0);
            w.bytes(name);
            w.u64(ino.0);
            w.time(*now);
        }
        Record::Meta(MetaOp::Unlink { parent, name, now }) => {
            w.u8(UNLINK);
            w.u64(parent.0);
            w.bytes(name);
            w.time(*now);
        }
        Record::Meta(MetaOp::Rmdir { parent, name, now }) => {
            w.u8(RMDIR);
            w.u64(parent.0);
            w.bytes(name);
            w.time(*now);
        }
        Record::Meta(MetaOp::Rename {
            from_parent,
            from_name,
            to_parent,
            to_name,
            mode,
            now,
        }) => {
            w.u8(RENAME);
            w.u64(from_parent.0);
            w.bytes(from_name);
            w.u64(to_parent.0);
            w.bytes(to_name);
            put_rename_mode(w, *mode);
            w.time(*now);
        }
        Record::Meta(MetaOp::SetAttr { ino, set, now }) => {
            w.u8(SET_ATTR);
            w.u64(ino.0);
            put_set_attr(w, set);
            w.time(*now);
        }
        Record::SetData(states) => {
            w.u8(SET_DATA);
            w.len(states.len());
            for s in states {
                w.u64(s.ino.0);
                w.u64(s.size);
                w.time(s.mtime);
                w.time(s.ctime);
                put_extents(w, &s.extents);
            }
        }
        Record::MovePack { from, moves } => {
            w.u8(MOVE_PACK);
            w.u32(*from);
            w.len(moves.len());
            for m in moves {
                w.u64(m.old_off);
                w.u64(m.len);
                w.u32(m.pack);
                w.u64(m.new_off);
            }
        }
        Record::Snapshot { name, at, packs } => {
            w.u8(SNAPSHOT);
            w.bytes(name);
            w.u64(at.generation);
            w.u64(at.offset);
            w.len(packs.len());
            packs.iter().for_each(|p| w.u32(*p));
        }
        Record::DropSnapshot { name } => {
            w.u8(DROP_SNAPSHOT);
            w.bytes(name);
        }
        Record::Commit { seq } => {
            w.u8(COMMIT);
            w.u64(*seq);
        }
    }
}

fn decode_payload(r: &mut Reader<'_>) -> Result<Record, Error> {
    let record = match r.u8()? {
        CREATE => Record::Meta(MetaOp::Create {
            parent: Ino(r.u64()?),
            name: r.bytes()?,
            ino: Ino(r.u64()?),
            node: get_node(r)?,
            now: r.time()?,
        }),
        LINK => Record::Meta(MetaOp::Link {
            parent: Ino(r.u64()?),
            name: r.bytes()?,
            ino: Ino(r.u64()?),
            now: r.time()?,
        }),
        UNLINK => Record::Meta(MetaOp::Unlink {
            parent: Ino(r.u64()?),
            name: r.bytes()?,
            now: r.time()?,
        }),
        RMDIR => Record::Meta(MetaOp::Rmdir {
            parent: Ino(r.u64()?),
            name: r.bytes()?,
            now: r.time()?,
        }),
        RENAME => Record::Meta(MetaOp::Rename {
            from_parent: Ino(r.u64()?),
            from_name: r.bytes()?,
            to_parent: Ino(r.u64()?),
            to_name: r.bytes()?,
            mode: match r.u8()? {
                0 => RenameMode::Replace,
                1 => RenameMode::NoReplace,
                2 => RenameMode::Exchange,
                _ => return Err(r.corrupt("unknown rename mode")),
            },
            now: r.time()?,
        }),
        SET_ATTR => Record::Meta(MetaOp::SetAttr {
            ino: Ino(r.u64()?),
            set: get_set_attr(r)?,
            now: r.time()?,
        }),
        SET_DATA => {
            let n = r.len()?;
            let mut states = Vec::with_capacity(n);
            for _ in 0..n {
                let ino = Ino(r.u64()?);
                let size = r.u64()?;
                states.push(DataState {
                    ino,
                    size,
                    mtime: r.time()?,
                    ctime: r.time()?,
                    extents: get_extents(r, size)?,
                });
            }
            Record::SetData(states)
        }
        MOVE_PACK => {
            let from = r.u32()?;
            let n = r.len()?;
            let mut moves = Vec::with_capacity(n);
            for _ in 0..n {
                moves.push(Move {
                    old_off: r.u64()?,
                    len: r.u64()?,
                    pack: r.u32()?,
                    new_off: r.u64()?,
                });
            }
            Record::MovePack { from, moves }
        }
        SNAPSHOT => {
            let name = r.bytes()?;
            let at = Pos {
                generation: r.u64()?,
                offset: r.u64()?,
            };
            let n = r.len()?;
            let packs = (0..n).map(|_| r.u32()).collect::<Result<_, _>>()?;
            Record::Snapshot { name, at, packs }
        }
        DROP_SNAPSHOT => Record::DropSnapshot { name: r.bytes()? },
        COMMIT => Record::Commit { seq: r.u64()? },
        _ => return Err(r.corrupt("unknown record kind")),
    };
    r.finish()?;
    Ok(record)
}

/// Appends one framed record.
pub(crate) fn frame(record: &Record, out: &mut Vec<u8>) {
    let start = out.len();
    let mut w = Writer {
        buf: std::mem::take(out),
    };
    w.u32(0);
    w.u32(0);
    encode_payload(record, &mut w);
    let mut buf = w.buf;
    let len = u32::try_from(buf.len() - start - HEADER).expect("records stay below 4 GiB");
    buf[start..start + 4].copy_from_slice(&len.to_le_bytes());
    let crc = record_crc(&buf[start..start + 4], &buf[start + HEADER..]);
    buf[start + 4..start + HEADER].copy_from_slice(&crc.to_le_bytes());
    *out = buf;
}

fn record_crc(len: &[u8], body: &[u8]) -> u32 {
    crc32c_append(crc32c(len), body)
}

/// What sits at a journal offset.
#[derive(Debug)]
pub(crate) enum Parsed {
    /// A whole, checksummed record and the offset after it.
    Record(Record, usize),
    /// The end of the journal.
    End,
    /// Bytes that are not a whole record with a matching checksum.
    Damaged,
}

/// Reads the record at `at`. A record whose checksum matches but whose payload does not decode is
/// an error, not damage: a torn write cannot produce it.
pub(crate) fn parse(buf: &[u8], at: usize) -> Result<Parsed, Error> {
    if at == buf.len() {
        return Ok(Parsed::End);
    }
    let Some(header) = buf.get(at..at + HEADER) else {
        return Ok(Parsed::Damaged);
    };
    let len = u32::from_le_bytes(header[..4].try_into().expect("four bytes"));
    let crc = u32::from_le_bytes(header[4..].try_into().expect("four bytes"));
    let body_len = usize::try_from(len).expect("u32 fits usize");
    let Some(body) = buf.get(at + HEADER..at + HEADER + body_len) else {
        return Ok(Parsed::Damaged);
    };
    if len == 0 || len > MAX_RECORD || record_crc(&header[..4], body) != crc {
        return Ok(Parsed::Damaged);
    }
    let mut r = Reader::new(body, "journal record");
    Ok(Parsed::Record(
        decode_payload(&mut r)?,
        at + HEADER + body_len,
    ))
}

/// Finds the highest commit sequence number among whole commit records at or after `from`,
/// scanning byte by byte because damage hides where records start.
pub(crate) fn last_commit_after(buf: &[u8], from: usize) -> Option<u64> {
    let mut best = None;
    let mut at = from;
    while at + HEADER + 9 <= buf.len() {
        if buf[at..at + 4] == COMMIT_LEN.to_le_bytes()
            && buf[at + HEADER] == COMMIT
            && let Ok(Parsed::Record(Record::Commit { seq }, _)) = parse(buf, at)
        {
            best = best.max(Some(seq));
        }
        at += 1;
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Vec<Record> {
        let now = Timespec { sec: 7, nsec: 9 };
        vec![
            Record::Meta(MetaOp::Create {
                parent: Ino(1),
                name: b"a".to_vec(),
                ino: Ino(2),
                node: NewInode {
                    kind: NodeKind::Symlink(b"t".to_vec()),
                    perm: 0o777,
                    uid: 3,
                    gid: 4,
                },
                now,
            }),
            Record::Meta(MetaOp::Rename {
                from_parent: Ino(1),
                from_name: b"a".to_vec(),
                to_parent: Ino(5),
                to_name: b"b".to_vec(),
                mode: RenameMode::Exchange,
                now,
            }),
            Record::Meta(MetaOp::SetAttr {
                ino: Ino(2),
                set: SetAttr {
                    perm: Some(0o600),
                    mtime: Some(now),
                    ..SetAttr::default()
                },
                now,
            }),
            Record::SetData(vec![DataState {
                ino: Ino(2),
                size: 10,
                mtime: now,
                ctime: now,
                extents: vec![Extent {
                    file_off: 2,
                    pack: 1,
                    pack_off: 16,
                    len: 8,
                }],
            }]),
            Record::MovePack {
                from: 1,
                moves: vec![Move {
                    old_off: 16,
                    len: 8,
                    pack: 2,
                    new_off: 16,
                }],
            },
            Record::Snapshot {
                name: b"s".to_vec(),
                at: Pos {
                    generation: 1,
                    offset: 24,
                },
                packs: vec![1, 2],
            },
            Record::DropSnapshot {
                name: b"s".to_vec(),
            },
            Record::Commit { seq: 3 },
        ]
    }

    #[test]
    fn records_round_trip() {
        let mut buf = Vec::new();
        for r in sample() {
            frame(&r, &mut buf);
        }
        let mut at = 0;
        let mut out = Vec::new();
        while let Parsed::Record(r, next) = parse(&buf, at).unwrap() {
            out.push(r);
            at = next;
        }
        assert_eq!(out, sample());
        assert!(matches!(parse(&buf, at).unwrap(), Parsed::End));
    }

    #[test]
    fn any_cut_or_flipped_byte_is_damage_not_a_record() {
        let mut buf = Vec::new();
        frame(&sample()[0], &mut buf);
        for cut in 1..buf.len() {
            assert!(
                matches!(parse(&buf[..cut], 0).unwrap(), Parsed::Damaged),
                "cut at {cut}"
            );
        }
        for i in 0..buf.len() {
            let mut bad = buf.clone();
            bad[i] ^= 0x40;
            assert!(matches!(parse(&bad, 0), Ok(Parsed::Damaged)), "flip at {i}");
        }
    }

    #[test]
    fn commit_scan_finds_records_behind_damage() {
        let mut buf = vec![0xAB; 5];
        frame(&Record::Commit { seq: 4 }, &mut buf);
        buf.extend_from_slice(&[1, 2, 3]);
        frame(&Record::Commit { seq: 9 }, &mut buf);
        assert_eq!(last_commit_after(&buf, 0), Some(9));
        assert_eq!(last_commit_after(&buf[..22], 0), Some(4));
        assert_eq!(last_commit_after(&buf[..21], 0), None);
    }
}
