//! eBPF: programs a process loads into the kernel, and the maps they share with processes.
//!
//! [`verify`] says whether a program may be loaded and [`run`] runs it. What there is to read
//! and where a program is asked is by its type ([`Kind`]): a filter of a socket, which device a
//! control group may use, and whether a process of a group may make a socket, and bind, connect
//! and send to an address, which the program may change.

pub(crate) mod attached;
pub(crate) mod classic;
mod insn;
mod map;
mod run;
mod scalar;
#[cfg(test)]
mod tests;
mod verify;

use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use crate::abi::Errno;
use crate::vfs::InodeId;
use insn::{Insn, LOAD_64, PSEUDO_MAP_FD, PSEUDO_MAP_VALUE};
pub(crate) use map::{Map, MapKind, Shape, flag};
pub(crate) use run::{Env, run};
pub(crate) use verify::{FOLLOWED, Refusal};

/// The most instructions of a program; Linux takes a million, of which it follows as many.
const LONGEST: usize = 1 << 16;
/// `MAX_USED_MAPS`.
const MAPS: usize = 64;
/// The memory all maps together take when they are full.
const MEMORY: u64 = 64 << 20;

/// The helpers there are, by `BPF_FUNC_*`.
mod helper {
    pub(super) const MAP_LOOKUP: i32 = 1;
    pub(super) const MAP_UPDATE: i32 = 2;
    pub(super) const MAP_DELETE: i32 = 3;
    pub(super) const KTIME: i32 = 5;
    pub(super) const RANDOM: i32 = 7;
    pub(super) const PROCESSOR: i32 = 8;
    pub(super) const USER: i32 = 15;
    pub(super) const SKB_LOAD_BYTES: i32 = 26;
    pub(super) const KTIME_BOOT: i32 = 125;
}

/// Where a control group has programs, by `BPF_CGROUP_*`.
pub(crate) mod hook {
    pub(crate) const SOCK_CREATE: u32 = 2;
    pub(crate) const DEVICE: u32 = 6;
    pub(crate) const BIND4: u32 = 8;
    pub(crate) const BIND6: u32 = 9;
    pub(crate) const CONNECT4: u32 = 10;
    pub(crate) const CONNECT6: u32 = 11;
    pub(crate) const SENDMSG4: u32 = 14;
    pub(crate) const SENDMSG6: u32 = 15;
}

/// `struct __sk_buff`, of which a filter reads what is before `tc_classid`, and writes `cb`.
pub(crate) mod skb {
    pub(crate) const LEN: usize = 0;
    pub(crate) const PROTOCOL: usize = 16;
    pub(super) const CB: std::ops::Range<i64> = 48..68;
    pub(super) const END: i64 = 72;
    pub(crate) const SIZE: usize = 192;
}

/// `struct bpf_sock`, as far as a new socket has any of it.
pub(crate) mod sock {
    pub(crate) const FAMILY: usize = 4;
    pub(crate) const TYPE: usize = 8;
    pub(crate) const PROTOCOL: usize = 12;
    pub(crate) const SIZE: usize = 24;
}

/// `struct bpf_sock_addr`, up to the addresses a message comes from.
pub(crate) mod sock_addr {
    pub(crate) const USER_FAMILY: usize = 0;
    pub(crate) const IP4: usize = 4;
    pub(crate) const IP6: usize = 8;
    pub(crate) const PORT: usize = 24;
    pub(crate) const FAMILY: usize = 28;
    pub(crate) const TYPE: usize = 32;
    pub(crate) const PROTOCOL: usize = 36;
    pub(crate) const SIZE: usize = 40;
}

/// What a program is for: `BPF_PROG_TYPE_*`, and with some the hook it is written for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    SocketFilter,
    Sock,
    Device,
    SockAddr(u32),
    /// Packets that come in, or with the hook 1 go out. It is loaded and goes nowhere, as no
    /// packet is here: libraries load one to learn whether groups can have programs at all.
    Packets(u32),
}

impl Kind {
    /// # Errors
    /// `EINVAL` for a type or a hook that is not here.
    pub(crate) fn new(kind: u32, hook: u32) -> Result<Self, Errno> {
        Ok(match (kind, hook) {
            (1, _) => Self::SocketFilter,
            // Programs from before there were others say none.
            (9, 0 | hook::SOCK_CREATE) => Self::Sock,
            (8, 0 | 1) => Self::Packets(hook),
            (15, _) => Self::Device,
            (
                18,
                hook::BIND4
                | hook::BIND6
                | hook::CONNECT4
                | hook::CONNECT6
                | hook::SENDMSG4
                | hook::SENDMSG6,
            ) => Self::SockAddr(hook),
            _ => return Err(Errno::EINVAL),
        })
    }

    pub(crate) fn raw(self) -> u32 {
        match self {
            Self::SocketFilter => 1,
            Self::Packets(_) => 8,
            Self::Sock => 9,
            Self::Device => 15,
            Self::SockAddr(_) => 18,
        }
    }

    /// Where a control group has it.
    pub(crate) fn hook(self) -> Option<u32> {
        match self {
            Self::SocketFilter | Self::Packets(_) => None,
            Self::Sock => Some(hook::SOCK_CREATE),
            Self::Device => Some(hook::DEVICE),
            Self::SockAddr(hook) => Some(hook),
        }
    }

    /// Whether a program may read, or write, `size` bytes of its context at `off`.
    fn context(self, off: i64, size: usize, write: bool) -> bool {
        let long = i64::try_from(size).unwrap_or(i64::MAX);
        if off < 0 || off % long != 0 {
            return false;
        }
        let end = off + long;
        // A part of a field is read, and only the whole written.
        let fields = |from: i64, to: i64| off >= from && end <= to && (!write || size == 4);
        match self {
            // `cb` has eight bytes at a time too.
            Self::SocketFilter if size == 8 || write => off >= skb::CB.start && end <= skb::CB.end,
            Self::SocketFilter => fields(0, skb::END),
            // It would say what there is not.
            Self::Packets(_) => false,
            Self::Sock => !write && size < 8 && fields(0, sock::SIZE as i64),
            // The first word in parts, and the numbers of the device whole.
            Self::Device => !write && end <= 12 && (size == 4 || size < 4 && end <= 4),
            Self::SockAddr(hook) => {
                let six = matches!(hook, hook::BIND6 | hook::CONNECT6 | hook::SENDMSG6);
                let (from, to) = if six { (8, 24) } else { (4, 8) };
                let address = fields(from, to) || size == 8 && off >= from && end <= to;
                let rest = size < 8 && (fields(0, 4) || fields(28, sock_addr::SIZE as i64));
                address
                    || size == 4 && off == sock_addr::PORT as i64
                    || size < 4 && !write && fields(24, 28)
                    || !write && rest
            }
        }
    }

    /// Whether a program may call the helper `id`.
    fn calls(self, id: i32) -> bool {
        match id {
            helper::MAP_LOOKUP
            | helper::MAP_UPDATE
            | helper::MAP_DELETE
            | helper::KTIME
            | helper::KTIME_BOOT
            | helper::RANDOM
            | helper::PROCESSOR => true,
            helper::SKB_LOAD_BYTES => self == Self::SocketFilter,
            helper::USER => self != Self::SocketFilter,
            _ => false,
        }
    }

    /// The most a program may return, if that is checked.
    fn most(self) -> Option<u64> {
        match self {
            Self::SocketFilter => None,
            // The second bit lets a process have a port that is for the privileged.
            Self::SockAddr(hook::BIND4 | hook::BIND6) | Self::Packets(1) => Some(3),
            Self::Sock | Self::Device | Self::SockAddr(_) | Self::Packets(_) => Some(1),
        }
    }
}

/// What an instruction that loads a map names: its place in the program's list, and for the
/// address of a value how far into it.
#[derive(Debug, Clone, Copy)]
struct MapRef {
    map: usize,
    offset: u32,
}

/// What `BPF_PROG_LOAD` says besides the instructions.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Request {
    pub(crate) kind: Kind,
    pub(crate) gpl: bool,
    pub(crate) name: [u8; 16],
    pub(crate) uid: u32,
    /// Nanoseconds since the start.
    pub(crate) now: u64,
}

#[derive(Debug)]
pub(crate) struct Program {
    pub(crate) id: u32,
    pub(crate) about: Request,
    /// The first bytes of the SHA-1 of the instructions, without the maps in them.
    pub(crate) tag: [u8; 8],
    /// How many instructions the verifier followed.
    pub(crate) followed: usize,
    pub(crate) maps: Vec<Rc<Map>>,
    insns: Vec<Insn>,
    refs: Vec<Option<MapRef>>,
}

impl Program {
    /// The program `bytes` are, once it is known to end and to touch nothing it may not.
    /// `find` has the map behind a descriptor.
    ///
    /// # Errors
    /// `E2BIG` for a program of no or too many instructions or ways, `EINVAL` for one with an
    /// instruction there is not or that may not end, `EACCES` for one that does what it must
    /// not, and what `find` says.
    pub(crate) fn new(
        id: u32,
        about: Request,
        bytes: &[u8],
        find: &dyn Fn(i32) -> Result<Rc<Map>, Errno>,
    ) -> Result<Self, Refusal> {
        let plain = |errno, text: &str| Refusal {
            errno,
            text: text.to_owned(),
        };
        let count = bytes.len() / Insn::SIZE;
        if count == 0 || count > LONGEST {
            return Err(plain(Errno::E2BIG, ""));
        }
        let insns: Vec<Insn> = bytes.chunks_exact(Insn::SIZE).map(Insn::decode).collect();
        let mut refs = vec![None; count];
        let mut maps: Vec<Rc<Map>> = Vec::new();
        let mut plainly = bytes[..count * Insn::SIZE].to_vec();
        let mut pc = 0;
        while pc < count {
            let insn = insns[pc];
            if insn.code != LOAD_64 {
                pc += 1;
                continue;
            }
            let Some(second) = insns.get(pc + 1) else {
                return Err(plain(Errno::EINVAL, "invalid bpf_ld_imm64 insn"));
            };
            if matches!(insn.from, PSEUDO_MAP_FD | PSEUDO_MAP_VALUE) {
                let map = find(insn.imm).map_err(|errno| {
                    plain(
                        errno,
                        &format!("fd {} is not pointing to valid bpf_map", insn.imm),
                    )
                })?;
                let offset = second.imm.cast_unsigned();
                let direct = insn.from == PSEUDO_MAP_VALUE;
                let single = map.shape.kind == map::MapKind::Array && map.shape.entries == 1;
                if direct && !(single && offset < map.shape.value) || !direct && offset != 0 {
                    return Err(plain(Errno::EINVAL, "invalid access to map value pointer"));
                }
                let known = maps.iter().position(|at| Rc::ptr_eq(at, &map));
                let place = known.unwrap_or_else(|| {
                    maps.push(map);
                    maps.len() - 1
                });
                if maps.len() > MAPS {
                    return Err(plain(
                        Errno::E2BIG,
                        "The total number of maps per program has reached the limit of 64",
                    ));
                }
                refs[pc] = Some(MapRef { map: place, offset });
                for at in [pc, pc + 1] {
                    plainly[at * Insn::SIZE + 4..][..4].fill(0);
                }
            }
            pc += 2;
        }
        let followed = {
            let mut verifier = verify::Verifier::new(about.kind, about.gpl, &insns, &maps, &refs);
            verifier.check()?;
            verifier.followed
        };
        let mut tag = [0; 8];
        tag.copy_from_slice(&sha1(&plainly)[..8]);
        Ok(Self {
            id,
            about,
            tag,
            followed,
            maps,
            insns,
            refs,
        })
    }

    /// Its instructions, with the ids of its maps for the descriptors they had.
    pub(crate) fn instructions(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(self.insns.len() * Insn::SIZE);
        for (insn, found) in self.insns.iter().zip(&self.refs) {
            let imm = found.map_or(insn.imm, |found| self.maps[found.map].id.cast_signed());
            let registers = u8::try_from(insn.from << 4 | insn.to).expect("four bits each");
            bytes.extend([insn.code, registers]);
            bytes.extend(insn.off.to_le_bytes());
            bytes.extend(imm.to_le_bytes());
        }
        bytes
    }
}

/// SHA-1, which Linux names a program by; nothing is kept safe with it.
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut state: [u32; 5] = [
        0x6745_2301,
        0xefcd_ab89,
        0x98ba_dcfe,
        0x1032_5476,
        0xc3d2_e1f0,
    ];
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend((data.len() as u64 * 8).to_be_bytes());
    for block in padded.chunks_exact(64) {
        let mut words = [0_u32; 80];
        for (word, bytes) in words.iter_mut().zip(block.chunks_exact(4)) {
            *word = u32::from_be_bytes(bytes.try_into().expect("4 bytes"));
        }
        for at in 16..80 {
            let mixed = words[at - 3] ^ words[at - 8] ^ words[at - 14] ^ words[at - 16];
            words[at] = mixed.rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = state;
        for (at, word) in words.iter().enumerate() {
            let (mixed, constant) = match at / 20 {
                0 => (b & c | !b & d, 0x5a82_7999_u32),
                1 => (b ^ c ^ d, 0x6ed9_eba1),
                2 => (b & c | b & d | c & d, 0x8f1b_bcdc),
                _ => (b ^ c ^ d, 0xca62_c1d6),
            };
            let next = a.rotate_left(5).wrapping_add(mixed).wrapping_add(e);
            let next = next.wrapping_add(constant).wrapping_add(*word);
            (e, d, c, b, a) = (d, c, b.rotate_left(30), a, next);
        }
        for (state, now) in state.iter_mut().zip([a, b, c, d, e]) {
            *state = state.wrapping_add(now);
        }
    }
    let mut out = [0; 20];
    for (out, word) in out.chunks_exact_mut(4).zip(state) {
        out.copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// What a descriptor of eBPF is of, and a file of a `bpf` filesystem.
#[derive(Debug, Clone)]
pub(crate) enum Object {
    Program(Rc<Program>),
    Map(Rc<Map>),
}

/// The programs and maps there are. Descriptors, control groups, sockets and files hold them;
/// this knows them by their ids.
#[derive(Debug, Default)]
pub(crate) struct Objects {
    programs: BTreeMap<u32, Weak<Program>>,
    maps: BTreeMap<u32, Weak<Map>>,
    last_program: u32,
    last_map: u32,
    /// The files of `bpf` filesystems.
    pub(crate) pinned: BTreeMap<InodeId, Object>,
}

impl Objects {
    /// # Errors
    /// Those of [`Program::new`].
    pub(crate) fn load(
        &mut self,
        about: Request,
        insns: &[u8],
        find: &dyn Fn(i32) -> Result<Rc<Map>, Errno>,
    ) -> Result<Rc<Program>, Refusal> {
        let program = Rc::new(Program::new(self.last_program + 1, about, insns, find)?);
        self.last_program += 1;
        self.programs.retain(|_, known| known.strong_count() > 0);
        self.programs.insert(program.id, Rc::downgrade(&program));
        Ok(program)
    }

    /// # Errors
    /// `ENOMEM` when all maps together would take too much.
    pub(crate) fn make(
        &mut self,
        shape: Shape,
        cpus: usize,
        inner: Option<Shape>,
    ) -> Result<Rc<Map>, Errno> {
        self.maps.retain(|_, known| known.strong_count() > 0);
        let maps = self.maps.values().filter_map(Weak::upgrade);
        let taken: u64 = maps.map(|map| map.shape.bytes(cpus)).sum();
        if taken.saturating_add(shape.bytes(cpus)) > MEMORY {
            return Err(Errno::ENOMEM);
        }
        self.last_map += 1;
        let map = Rc::new(Map::new(self.last_map, shape, cpus, inner));
        self.maps.insert(map.id, Rc::downgrade(&map));
        Ok(map)
    }

    pub(crate) fn program(&self, id: u32) -> Option<Rc<Program>> {
        self.programs.get(&id)?.upgrade()
    }

    pub(crate) fn map(&self, id: u32) -> Option<Rc<Map>> {
        self.maps.get(&id)?.upgrade()
    }

    /// The id after `id` of a program.
    pub(crate) fn next_program(&self, id: u32) -> Option<u32> {
        let mut after = self.programs.range(id.checked_add(1)?..);
        after.find_map(|(id, known)| (known.strong_count() > 0).then_some(*id))
    }

    pub(crate) fn next_map(&self, id: u32) -> Option<u32> {
        let mut after = self.maps.range(id.checked_add(1)?..);
        after.find_map(|(id, known)| (known.strong_count() > 0).then_some(*id))
    }
}
