//! What a socket of `AF_PACKET` is besides a socket: the interface and the protocol whose
//! frames it gets, and the memory of the program they go to, `PACKET_RX_RING`.

use crate::abi::{Errno, socket};

pub(crate) const AF_PACKET: u32 = 17;
pub(crate) const SOL_PACKET: i32 = 263;
/// Bytes of `struct sockaddr_ll`, and of what comes before the address in it.
pub(crate) const SOCKADDR_LL: usize = 20;
const BEFORE_MAC: usize = 12;
/// `ETH_P_ALL`: what comes in and what leaves, of every protocol.
pub(crate) const EVERY: u16 = 3;

/// `PACKET_HOST` and the like: who a frame was for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Heard {
    Host = 0,
    Broadcast = 1,
    Multicast = 2,
    OtherHost = 3,
    Outgoing = 4,
}

/// A `sockaddr_ll`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct LinkAddr {
    /// `ETH_P_*`, in the order of the machine.
    pub(crate) protocol: u16,
    pub(crate) index: u32,
    /// `ARPHRD_*`.
    pub(crate) hardware: u16,
    /// `PACKET_*`.
    pub(crate) heard: u8,
    pub(crate) length: u8,
    pub(crate) mac: [u8; 8],
}

impl LinkAddr {
    /// Reads one that `bind` or a send was given.
    pub(crate) fn read(bytes: &[u8]) -> Result<Self, Errno> {
        let at = |range: std::ops::Range<usize>| bytes.get(range).ok_or(Errno::EINVAL);
        if u32::from(u16::from_le_bytes(at(0..2)?.try_into().expect("two"))) != AF_PACKET {
            return Err(Errno::EINVAL);
        }
        let length = at(11..12)?[0];
        let mut mac = [0; 8];
        let given = usize::from(length).min(8);
        // Of a longer address the sender has more than the structure holds.
        if bytes.len() < BEFORE_MAC + usize::from(length) {
            return Err(Errno::EINVAL);
        }
        mac[..given].copy_from_slice(&bytes[BEFORE_MAC..BEFORE_MAC + given]);
        Ok(Self {
            protocol: u16::from_be_bytes(at(2..4)?.try_into().expect("two")),
            index: u32::from_le_bytes(at(4..8)?.try_into().expect("four")),
            hardware: u16::from_le_bytes(at(8..10)?.try_into().expect("two")),
            heard: at(10..11)?[0],
            length,
            mac,
        })
    }

    pub(crate) fn write(&self) -> Vec<u8> {
        let family = u16::try_from(AF_PACKET).expect("a family");
        [
            &family.to_le_bytes()[..],
            &self.protocol.to_be_bytes(),
            &self.index.to_le_bytes(),
            &self.hardware.to_le_bytes(),
            &[self.heard, self.length],
            &self.mac,
        ]
        .concat()
    }
}

/// `PACKET_*`, the options.
pub(crate) mod option {
    pub(crate) const ADD_MEMBERSHIP: u32 = 1;
    pub(crate) const DROP_MEMBERSHIP: u32 = 2;
    pub(crate) const RX_RING: u32 = 5;
    pub(crate) const STATISTICS: u32 = 6;
    pub(crate) const AUXDATA: u32 = 8;
    pub(crate) const ORIGDEV: u32 = 9;
    pub(crate) const VERSION: u32 = 10;
    pub(crate) const HDRLEN: u32 = 11;
    pub(crate) const RESERVE: u32 = 12;
    pub(crate) const TIMESTAMP: u32 = 17;
    pub(crate) const QDISC_BYPASS: u32 = 20;
    pub(crate) const IGNORE_OUTGOING: u32 = 23;
}

/// `TPACKET_V1` and `TPACKET_V2`: how a frame's header in the memory is laid out. The third,
/// whose blocks hold frames of any size, is not here; a program that asks is told so, and takes
/// the second.
const VERSIONS: u32 = 2;
/// Bytes of the header of either, and of it with the address after it.
const RING_HEADER: u32 = 32;
const RING_HEADER_ALL: u32 = 52;
const RING_ALIGN: u32 = 16;
const PAGE: u32 = 4096;

/// The memory for frames: `struct tpacket_req`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct Ring {
    pub(crate) block: u32,
    pub(crate) blocks: u32,
    pub(crate) frame: u32,
    pub(crate) frames: u32,
}

impl Ring {
    pub(crate) fn bytes(&self) -> u64 {
        u64::from(self.block) * u64::from(self.blocks)
    }
}

/// The interfaces a socket may ask to be told all of.
const MEMBERSHIPS_MAX: usize = 64;

#[derive(Debug, Default)]
pub(crate) struct Tap {
    /// `ETH_P_*` of what it gets; 0 for nothing yet.
    pub(crate) protocol: u16,
    /// Of one interface, or with 0 of all.
    pub(crate) index: u32,
    /// What it got and what there was no room for, since it was last asked.
    pub(crate) taken: u32,
    pub(crate) lost: u32,
    pub(crate) ignores_outgoing: bool,
    /// `PACKET_AUXDATA`: each message says how long the frame was.
    pub(crate) tells: bool,
    original: bool,
    /// From 0 on.
    pub(crate) version: u32,
    pub(crate) reserve: u32,
    pub(crate) ring: Option<Ring>,
    /// The process that mapped the memory, and where; and the next frame of it.
    pub(crate) mapped: Option<(crate::task::Pid, u64)>,
    pub(crate) next: u32,
    /// There are frames in the memory the program has not read.
    pub(crate) unread: bool,
    memberships: Vec<(u32, u16)>,
}

fn word(value: &[u8], at: usize) -> Result<u32, Errno> {
    let bytes = value.get(at..at + 4).ok_or(Errno::EINVAL)?;
    Ok(u32::from_le_bytes(bytes.try_into().expect("four")))
}

impl Tap {
    /// One that hears `protocol` on every interface.
    pub(crate) fn of(protocol: u32) -> Self {
        Self {
            protocol: u16::try_from(protocol).unwrap_or(0),
            ..Self::default()
        }
    }

    /// Sets an option. `there` is whether there is an interface.
    ///
    /// # Errors
    /// `ENOPROTOOPT` for one there is not: a memory for what is sent, and sharing the frames
    /// between sockets.
    pub(crate) fn set(
        &mut self,
        name: u32,
        value: &[u8],
        there: impl Fn(u32) -> bool,
    ) -> Result<(), Errno> {
        match name {
            // Every frame of a link is heard here already, so that there is only to remember
            // who asked.
            option::ADD_MEMBERSHIP | option::DROP_MEMBERSHIP => {
                let index = word(value, 0)?;
                let kind = value.get(4..6).ok_or(Errno::EINVAL)?;
                let asked = (index, u16::from_le_bytes(kind.try_into().expect("two")));
                if value.len() < 16 {
                    return Err(Errno::EINVAL);
                }
                if name == option::DROP_MEMBERSHIP {
                    let at = self.memberships.iter().position(|known| *known == asked);
                    if let Some(at) = at {
                        self.memberships.remove(at);
                    }
                    return Ok(());
                }
                if !there(index) {
                    return Err(Errno::ENODEV);
                }
                if self.memberships.len() >= MEMBERSHIPS_MAX {
                    return Err(Errno::ENOBUFS);
                }
                self.memberships.push(asked);
            }
            option::RX_RING => return self.set_ring(value),
            option::AUXDATA => self.tells = word(value, 0)? != 0,
            option::ORIGDEV => self.original = word(value, 0)? != 0,
            option::VERSION => {
                let version = word(value, 0)?;
                if version >= VERSIONS {
                    return Err(Errno::EINVAL);
                }
                if self.ring.is_some() {
                    return Err(Errno::EBUSY);
                }
                self.version = version;
            }
            option::RESERVE => {
                let reserve = word(value, 0)?;
                if self.ring.is_some() {
                    return Err(Errno::EBUSY);
                }
                if reserve > i32::MAX.cast_unsigned() {
                    return Err(Errno::EINVAL);
                }
                self.reserve = reserve;
            }
            option::IGNORE_OUTGOING => match word(value, 0)? {
                on @ 0..=1 => self.ignores_outgoing = on != 0,
                _ => return Err(Errno::EINVAL),
            },
            // There is one clock, and nothing between a socket and its interface.
            option::TIMESTAMP | option::QDISC_BYPASS => {
                word(value, 0)?;
            }
            _ => return Err(Errno::ENOPROTOOPT),
        }
        Ok(())
    }

    fn set_ring(&mut self, value: &[u8]) -> Result<(), Errno> {
        let asked = Ring {
            block: word(value, 0)?,
            blocks: word(value, 4)?,
            frame: word(value, 8)?,
            frames: word(value, 12)?,
        };
        if self.mapped.is_some() {
            return Err(Errno::EBUSY);
        }
        if asked.blocks == 0 {
            if asked.frames != 0 {
                return Err(Errno::EINVAL);
            }
            self.ring = None;
            return Ok(());
        }
        if self.ring.is_some() {
            return Err(Errno::EBUSY);
        }
        let least = u64::from(RING_HEADER_ALL) + u64::from(self.reserve);
        let fits = asked.block != 0
            && asked.block.cast_signed() > 0
            && asked.block.is_multiple_of(PAGE)
            && u64::from(asked.frame) >= least
            && asked.frame.is_multiple_of(RING_ALIGN)
            && asked.frame <= asked.block
            && u64::from(asked.block / asked.frame) * u64::from(asked.blocks)
                == u64::from(asked.frames);
        if !fits {
            return Err(Errno::EINVAL);
        }
        (self.ring, self.next, self.unread) = (Some(asked), 0, false);
        Ok(())
    }

    /// What `getsockopt` tells. For `PACKET_HDRLEN` the program has the version it asks about
    /// where the answer goes, which its runner puts in the upper half of `name`.
    pub(crate) fn get(&mut self, name: u32) -> Result<Vec<u8>, Errno> {
        let value = match name & 0xffff {
            option::STATISTICS => {
                let (taken, lost) = (
                    std::mem::take(&mut self.taken),
                    std::mem::take(&mut self.lost),
                );
                // Those that were lost are of all there were.
                let all = taken.wrapping_add(lost);
                return Ok([all.to_le_bytes(), lost.to_le_bytes()].concat());
            }
            option::HDRLEN => {
                if name >> 16 >= VERSIONS {
                    return Err(Errno::EINVAL);
                }
                RING_HEADER
            }
            option::AUXDATA => u32::from(self.tells),
            option::ORIGDEV => u32::from(self.original),
            option::VERSION => self.version,
            option::RESERVE => self.reserve,
            option::IGNORE_OUTGOING => u32::from(self.ignores_outgoing),
            option::TIMESTAMP | option::QDISC_BYPASS => 0,
            _ => return Err(Errno::ENOPROTOOPT),
        };
        Ok(value.to_le_bytes().to_vec())
    }

    /// Whether frames of `protocol` that went by `index` are for it.
    pub(crate) fn hears(&self, index: u32, protocol: u16, outgoing: bool) -> bool {
        let asked = match self.protocol {
            0 => false,
            EVERY => !(outgoing && self.ignores_outgoing),
            own => own == protocol && !outgoing,
        };
        asked && (self.index == 0 || self.index == index)
    }
}

/// `struct tpacket_auxdata` of a frame: that it is the program's, how long it was and how much
/// of it is there, and where its two headers are.
pub(crate) fn auxiliary(whole: usize, kept: usize, network: usize) -> super::Told {
    let word = |value: usize| u32::try_from(value).unwrap_or(u32::MAX).to_le_bytes();
    let network = u16::try_from(network).unwrap_or(0).to_le_bytes();
    let value = [
        &1_u32.to_le_bytes()[..],
        &word(whole),
        &word(kept),
        &[0, 0],
        &network,
        &[0; 4],
    ]
    .concat();
    (SOL_PACKET.cast_unsigned(), option::AUXDATA, value)
}

/// The kind a type of socket is, `SOCK_RAW` with the header of the link and `SOCK_DGRAM`
/// without.
pub(crate) fn kind(raw: u32) -> Result<super::Kind, Errno> {
    match raw {
        socket::SOCK_RAW => Ok(super::Kind::Raw),
        socket::SOCK_DGRAM => Ok(super::Kind::Dgram),
        _ => Err(Errno::ESOCKTNOSUPPORT),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(all: &[u32]) -> Vec<u8> {
        all.iter().flat_map(|word| word.to_le_bytes()).collect()
    }

    #[test]
    fn the_memory_for_frames_is_as_large_as_its_frames_say() {
        let mut tap = Tap::default();
        let refused = [
            [0, 1, 2048, 2],
            [4095, 1, 2048, 1],
            [4096, 1, 40, 102],
            [4096, 1, 2040, 2],
            [4096, 2, 2048, 3],
            [4096, 1, 8192, 0],
            [0x8000_0000, 2, 0x8000_0000, 2],
            [4096, 0, 0, 1],
        ];
        for asked in refused {
            let set = tap.set(option::RX_RING, &words(&asked), |_| true);
            assert_eq!(set, Err(Errno::EINVAL), "{asked:?}");
        }
        let asked = words(&[4096, 2, 2048, 4]);
        assert_eq!(tap.set(option::RX_RING, &asked, |_| true), Ok(()));
        assert_eq!(tap.ring.map(|ring| ring.bytes()), Some(8192));
        let version = tap.set(option::VERSION, &words(&[1]), |_| true);
        assert_eq!(version, Err(Errno::EBUSY));
        assert_eq!(tap.set(option::RX_RING, &words(&[0; 4]), |_| true), Ok(()));
        assert_eq!(tap.ring, None);
    }

    #[test]
    fn an_address_is_read_only_as_far_as_it_is_there() {
        let whole = LinkAddr {
            protocol: 0x0806,
            index: 3,
            hardware: 1,
            heard: 0,
            length: 6,
            mac: [1, 2, 3, 4, 5, 6, 0, 0],
        };
        let bytes = whole.write();
        assert_eq!(bytes.len(), SOCKADDR_LL);
        assert_eq!(LinkAddr::read(&bytes), Ok(whole));
        for length in 0..18 {
            assert_eq!(LinkAddr::read(&bytes[..length]), Err(Errno::EINVAL));
        }
    }
}
