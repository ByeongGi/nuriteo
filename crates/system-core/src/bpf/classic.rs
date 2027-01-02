//! Classic BPF as a filter of a socket (`SO_ATTACH_FILTER`): a program over the bytes of a
//! packet that says how many of them are let through.
//!
//! Jumps only go forward, so a program ends in as many steps as it has instructions, and a
//! load from past the end of the packet ends it with 0, which drops the packet.

use crate::abi::Errno;

/// `BPF_MAXINSNS`.
pub(crate) const LONGEST: usize = 4096;
/// `sizeof(struct sock_filter)`.
pub(crate) const INSN: usize = 8;
const SLOTS: usize = 16;
/// `SKF_AD_OFF`: loads from there on are of what is known of the packet.
const KNOWN: u32 = (-0x1000_i32).cast_unsigned();
/// `SKF_LL_OFF`: from there on a packet is read from its link header and, a megabyte further,
/// from its network header. What a socket gets here has neither.
const HEADERS: u32 = (-0x20_0000_i32).cast_unsigned();

/// The most attributes of netlink one run of a program looks at: sixteen times those the
/// longest packet has.
const MOST_ATTRIBUTES: u32 = 1 << 18;
/// `SKF_AD_*`.
mod known {
    pub(super) const PROTOCOL: u32 = 0;
    pub(super) const INTERFACE: u32 = 8;
    pub(super) const NETLINK: u32 = 12;
    pub(super) const NETLINK_NEXT: u32 = 16;
    pub(super) const DEVICE_TYPE: u32 = 28;
    pub(super) const CPU: u32 = 36;
    pub(super) const ALU_XOR_X: u32 = 40;
    pub(super) const RANDOM: u32 = 56;
    pub(super) const MAX: u32 = 64;
}

/// The instructions there are, as `chk_code_allowed` has them: the class and what it does.
mod code {
    pub(super) const LD: u16 = 0;
    pub(super) const LDX: u16 = 1;
    pub(super) const ST: u16 = 2;
    pub(super) const STX: u16 = 3;
    pub(super) const ALU: u16 = 4;
    pub(super) const JMP: u16 = 5;
    pub(super) const RET: u16 = 6;
    pub(super) const MISC: u16 = 7;
    /// The bit that takes X for the constant.
    pub(super) const X: u16 = 8;
    pub(super) const NEG: u16 = 0x84;
    pub(super) const JA: u16 = 0x05;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// A or X gets the constant.
    Immediate(bool),
    /// A or X gets a slot.
    Slot(bool),
    /// A or X gets the length of the packet.
    Length(bool),
    /// A gets `size` bytes of the packet at the constant, and X further when indirect.
    Packet {
        size: usize,
        indirect: bool,
    },
    /// X gets four times the low half of a byte: the length of an IPv4 header.
    Header,
    /// A or X goes to a slot.
    Keep(bool),
    Alu(u16),
    Negate,
    Jump,
    Branch(u16),
    /// Ends with the constant, or with A.
    Return(bool),
    AtoX,
    XtoA,
}

/// `struct sock_filter`, read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Insn {
    step: Step,
    by_x: bool,
    yes: u8,
    no: u8,
    k: u32,
}

fn step(raw: u16) -> Option<Step> {
    let (class, high) = (raw & 7, raw & !7);
    Some(match (class, high) {
        (code::LD, 0x00) => Step::Immediate(false),
        (code::LDX, 0x00) => Step::Immediate(true),
        (code::LD, 0x60) => Step::Slot(false),
        (code::LDX, 0x60) => Step::Slot(true),
        (code::LD, 0x80) => Step::Length(false),
        (code::LDX, 0x80) => Step::Length(true),
        (code::LD, 0x20 | 0x28 | 0x30 | 0x40 | 0x48 | 0x50) => Step::Packet {
            size: match high & 0x18 {
                0x00 => 4,
                0x08 => 2,
                _ => 1,
            },
            indirect: high & 0xe0 == 0x40,
        },
        (code::LDX, 0xb0) => Step::Header,
        (code::ST, 0) => Step::Keep(false),
        (code::STX, 0) => Step::Keep(true),
        _ if raw == code::NEG => Step::Negate,
        _ if raw == code::JA => Step::Jump,
        (code::ALU, _) if high < 0x100 && high & 0xf0 <= 0xa0 && high & 0xf0 != 0x80 => {
            Step::Alu(high & 0xf0)
        }
        (code::JMP, _) if high < 0x100 && matches!(high & 0xf0, 0x10..=0x40) => {
            Step::Branch(high & 0xf0)
        }
        (code::RET, 0x00) => Step::Return(false),
        (code::RET, 0x10) => Step::Return(true),
        (code::MISC, 0x00) => Step::AtoX,
        (code::MISC, 0x80) => Step::XtoA,
        _ => return None,
    })
}

/// What is known of a packet besides its bytes.
#[derive(Debug, Clone, Copy)]
pub(crate) struct About {
    /// `skb->protocol`, as a number.
    pub(crate) protocol: u32,
    /// The index of the interface it came by and the type of that.
    pub(crate) interface: Option<(u32, u32)>,
    pub(crate) cpu: u32,
    pub(crate) random: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Classic {
    insns: Vec<Insn>,
}

impl Classic {
    /// Reads and checks the instructions `bytes` are, as `bpf_check_classic` does: there are
    /// only known ones, every jump is inside the program, no slot is read that nothing wrote,
    /// and the last returns.
    ///
    /// # Errors
    /// `EINVAL` for a program that is not so, `EOPNOTSUPP` for one that reads the headers
    /// before what the socket gets, which are not here.
    pub(crate) fn new(bytes: &[u8]) -> Result<Self, Errno> {
        let count = bytes.len() / INSN;
        if count == 0 || count > LONGEST || !bytes.len().is_multiple_of(INSN) {
            return Err(Errno::EINVAL);
        }
        let read = |raw: &[u8]| {
            let code = u16::from_le_bytes([raw[0], raw[1]]);
            Some(Insn {
                step: step(code)?,
                by_x: code & code::X != 0,
                yes: raw[2],
                no: raw[3],
                k: u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]),
            })
        };
        let insns: Option<Vec<Insn>> = bytes.chunks_exact(INSN).map(read).collect();
        let insns = insns.ok_or(Errno::EINVAL)?;
        check(&insns).ok_or(Errno::EINVAL)?;
        let headers = |insn: &Insn| {
            matches!(insn.step, Step::Packet { .. } | Step::Header)
                && (HEADERS..KNOWN).contains(&insn.k)
        };
        if insns.iter().any(headers) {
            return Err(Errno::EOPNOTSUPP);
        }
        Ok(Self { insns })
    }

    /// How many bytes of `packet` are let through: 0 drops it.
    pub(crate) fn run(&self, packet: &[u8], about: &About) -> u32 {
        // A load that finds nothing ends the program with 0.
        self.follow(packet, about).unwrap_or(0)
    }

    fn follow(&self, packet: &[u8], about: &About) -> Option<u32> {
        let (mut a, mut x) = (0_u32, 0_u32);
        let mut slots = [0_u32; SLOTS];
        let length = u32::try_from(packet.len()).unwrap_or(u32::MAX);
        let mut pc = 0;
        let mut attributes = MOST_ATTRIBUTES;
        // No instruction is come to twice.
        loop {
            let insn = *self.insns.get(pc)?;
            pc += 1;
            let operand = if insn.by_x { x } else { insn.k };
            match insn.step {
                Step::Immediate(false) => a = insn.k,
                Step::Immediate(true) => x = insn.k,
                Step::Slot(false) => a = *slots.get(insn.k as usize)?,
                Step::Slot(true) => x = *slots.get(insn.k as usize)?,
                Step::Length(false) => a = length,
                Step::Length(true) => x = length,
                Step::Packet { indirect, .. } if !indirect && insn.k >= KNOWN => {
                    let what = insn.k - KNOWN;
                    a = if matches!(what, known::NETLINK | known::NETLINK_NEXT) {
                        // An attribute of netlink at A whose type is X: its place, or 0.
                        attribute(packet, what, a, x, &mut attributes)?
                    } else {
                        told(what, a, x, about)?
                    };
                }
                Step::Packet { size, indirect } => {
                    let by = if indirect { x } else { 0 };
                    a = load(packet, insn.k.wrapping_add(by), size)?;
                }
                Step::Header => x = (load(packet, insn.k, 1)? & 0xf) * 4,
                Step::Keep(false) => *slots.get_mut(insn.k as usize)? = a,
                Step::Keep(true) => *slots.get_mut(insn.k as usize)? = x,
                Step::Negate => a = a.wrapping_neg(),
                Step::Alu(operation) => a = computed(operation, a, operand)?,
                Step::Jump => pc = pc.checked_add(insn.k as usize)?,
                Step::Branch(comparison) => {
                    let made = match comparison {
                        0x10 => a == operand,
                        0x20 => a > operand,
                        0x30 => a >= operand,
                        _ => a & operand != 0,
                    };
                    pc += usize::from(if made { insn.yes } else { insn.no });
                }
                Step::Return(false) => return Some(insn.k),
                Step::Return(true) => return Some(a),
                Step::AtoX => x = a,
                Step::XtoA => a = x,
            }
        }
    }
}

/// `None` ends the program: a division by an X of 0.
fn computed(operation: u16, a: u32, by: u32) -> Option<u32> {
    Some(match operation {
        0x00 => a.wrapping_add(by),
        0x10 => a.wrapping_sub(by),
        0x20 => a.wrapping_mul(by),
        0x30 => a.checked_div(by)?,
        0x40 => a | by,
        0x50 => a & by,
        0x60 => a.wrapping_shl(by),
        0x70 => a.wrapping_shr(by),
        0x90 => a.checked_rem(by)?,
        _ => a ^ by,
    })
}

/// `size` bytes of the packet at `at`, in the order of the network.
fn load(packet: &[u8], at: u32, size: usize) -> Option<u32> {
    let at = at as usize;
    let bytes = packet.get(at..at.checked_add(size)?)?;
    Some(
        bytes
            .iter()
            .fold(0, |all, byte| all << 8 | u32::from(*byte)),
    )
}

/// What is known of the packet at the place `what` after `SKF_AD_OFF`.
fn told(what: u32, a: u32, x: u32, about: &About) -> Option<u32> {
    Some(match what {
        known::PROTOCOL => about.protocol,
        known::CPU => about.cpu,
        known::RANDOM => about.random,
        known::ALU_XOR_X => a ^ x,
        // Of a packet that came by none the program ends, as Linux has it.
        known::INTERFACE => about.interface?.0,
        known::DEVICE_TYPE => about.interface?.1,
        // `PACKET_HOST` is 0; no mark, no queue, no hash and no VLAN.
        _ => 0,
    })
}

/// The place of the attribute of type `x`, or 0. One instruction may look at every attribute of
/// a packet, so how many the program has looked at is counted: past `left` it ends.
fn attribute(packet: &[u8], what: u32, a: u32, x: u32, left: &mut u32) -> Option<u32> {
    let header = |at: usize| {
        let bytes = packet.get(at..at.checked_add(4)?)?;
        let length = usize::from(u16::from_le_bytes([bytes[0], bytes[1]]));
        let kind = u32::from(u16::from_le_bytes([bytes[2], bytes[3]]) & 0x3fff);
        (length >= 4 && at + length <= packet.len()).then_some((length, kind))
    };
    let start = a as usize;
    let Some((length, _)) = header(start) else {
        return Some(0);
    };
    let (mut at, end) = if what == known::NETLINK_NEXT {
        (start + 4, start + length)
    } else {
        (start, packet.len())
    };
    while at < end {
        let Some((length, kind)) = header(at) else {
            break;
        };
        *left = left.checked_sub(1)?;
        if kind == x {
            return Some(u32::try_from(at).unwrap_or(0));
        }
        at += length.next_multiple_of(4);
    }
    Some(0)
}

/// `bpf_check_classic`; `None` for a program that is not let in.
fn check(insns: &[Insn]) -> Option<()> {
    let length = insns.len();
    // The slots written on every way to an instruction.
    let mut written_at = vec![u16::MAX; length];
    let mut written = 0_u16;
    for (pc, insn) in insns.iter().enumerate() {
        written &= written_at[pc];
        let slot = || (insn.k < 16).then(|| 1_u16 << insn.k);
        let mut leads = |offset: u32, written: u16| {
            let target = usize::try_from(offset).ok()?.checked_add(pc + 1)?;
            *written_at.get_mut(target)? &= written;
            Some(())
        };
        match insn.step {
            Step::Alu(0x30 | 0x90) if !insn.by_x && insn.k == 0 => return None,
            Step::Alu(0x60 | 0x70) if !insn.by_x && insn.k >= 32 => return None,
            Step::Slot(_) if written & slot()? == 0 => return None,
            Step::Keep(_) => written |= slot()?,
            Step::Jump => {
                leads(insn.k, written)?;
                written = u16::MAX;
            }
            Step::Branch(_) => {
                leads(u32::from(insn.yes), written)?;
                leads(u32::from(insn.no), written)?;
                written = u16::MAX;
            }
            // Only what there is to know of a packet is asked for.
            Step::Packet { indirect, .. } if !indirect && insn.k >= KNOWN => {
                let what = insn.k - KNOWN;
                if what >= known::MAX || !what.is_multiple_of(4) {
                    return None;
                }
            }
            _ => {}
        }
    }
    matches!(insns.last()?.step, Step::Return(_)).then_some(())
}
