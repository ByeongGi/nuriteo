//! What nftables does to packets: tables, chains on the hooks of a network namespace, rules,
//! and the sets and maps they look things up in. [`super::nfnl`] reads and writes them as the
//! messages of `NETLINK_NETFILTER`.
//!
//! An expression is kept as its attributes, which is how it is told again, and as what it does.
//! An expression there is not is `ENOENT`, as Linux has it for one that no module brings.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::rc::Rc;

use super::packet::Ip;
use super::track::{Range, Side, Tracked};
use super::xt;
use crate::abi::{Errno, Timespec};
use crate::socket::netlink::{attribute, attributes, value_of};

/// `NFPROTO_*`.
pub(crate) const INET: u8 = 1;
pub(crate) const IPV4: u8 = 2;
pub(crate) const ARP: u8 = 3;
pub(crate) const NETDEV: u8 = 5;
pub(crate) const BRIDGE: u8 = 7;
pub(crate) const IPV6: u8 = 10;

/// `NF_INET_*`: where in its way a packet is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Hook {
    PreRouting,
    Input,
    Forward,
    Output,
    PostRouting,
}

impl Hook {
    const ALL: [Self; 5] = [
        Self::PreRouting,
        Self::Input,
        Self::Forward,
        Self::Output,
        Self::PostRouting,
    ];

    pub(crate) fn of(raw: u32) -> Option<Self> {
        Self::ALL.get(raw as usize).copied()
    }

    pub(crate) fn raw(self) -> u32 {
        self as u32
    }

    /// Which address a chain of NAT changes here.
    pub(crate) fn side(self) -> Option<Side> {
        match self {
            Self::PreRouting | Self::Output => Some(Side::Destination),
            Self::Input | Self::PostRouting => Some(Side::Source),
            Self::Forward => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Filter,
    Nat,
    Route,
}

impl Kind {
    const ALL: [(Self, &str); 3] = [
        (Self::Filter, "filter"),
        (Self::Nat, "nat"),
        (Self::Route, "route"),
    ];

    pub(crate) fn of(name: &str) -> Option<Self> {
        let found = Self::ALL.iter().find(|(_, known)| *known == name);
        found.map(|(kind, _)| *kind)
    }

    pub(crate) fn name(self) -> &'static str {
        let found = Self::ALL.iter().find(|(kind, _)| *kind == self);
        found.expect("every kind is listed").1
    }
}

/// Where a chain is called from: one without is called by rules only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Base {
    pub(crate) kind: Kind,
    pub(crate) hook: Hook,
    pub(crate) priority: i32,
    /// What becomes of a packet no rule decides about.
    pub(crate) accepts: bool,
}

/// A register: where its bytes begin in [`Registers`].
type Reg = usize;

/// The registers of `nft_regs`: a verdict in the first sixteen bytes, which no rule names as
/// data, and sixteen words.
type Registers = [u8; REGISTERS];
const REGISTERS: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Verdict {
    Continue,
    Break,
    Jump(String),
    Goto(String),
    Return,
    Drop,
    Accept,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Data {
    Value(Vec<u8>),
    Verdict(Verdict),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Order {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

/// How a packet is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// The code of an ICMP message that says it does not get there.
    Unreachable(u8),
    Reset,
}

#[derive(Debug, Clone)]
enum Does {
    Immediate(Reg, Data),
    Compare(Reg, Order, Vec<u8>),
    Between(Reg, bool, Vec<u8>, Vec<u8>),
    Mask(Reg, Reg, Vec<u8>, Vec<u8>),
    /// To the left, and by how many bits.
    Shift(Reg, Reg, usize, bool, u32),
    /// Turns the bytes of each part of this size around.
    Swap(Reg, Reg, usize, usize),
    Lookup {
        set: String,
        from: Reg,
        to: Option<Reg>,
        invert: bool,
    },
    Load(Reg, Layer, usize, usize),
    Meta(Reg, u32),
    SetMark(Reg),
    Track(Reg, u32, bool),
    SetTrackMark(Reg),
    Fib(Reg, u32, u32),
    Limit {
        bucket: Rc<Cell<(Timespec, u64)>>,
        per_unit: u64,
        unit: u64,
        burst: u64,
        bytes: bool,
        invert: bool,
    },
    Count(Rc<Cell<(u64, u64)>>),
    /// What is only for who watches: a log.
    Nothing,
    Refuse(Refusal),
    Nat {
        side: Side,
        v4: bool,
        ip: Option<(Reg, Reg)>,
        ports: Option<(Reg, Reg)>,
    },
    /// To the address of the interface it leaves by.
    Masquerade(Option<(Reg, Reg)>),
    /// To this machine itself.
    Redirect(Option<(Reg, Reg)>),
    /// The modules of iptables.
    Match(xt::Match),
    Target(xt::Target),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Layer {
    Link,
    Network,
    Transport,
}

/// An expression: its name, its attributes as they were given, and what it does.
#[derive(Debug, Clone)]
pub(crate) struct Expression {
    pub(crate) name: String,
    pub(crate) raw: Vec<u8>,
    does: Does,
}

impl Expression {
    /// The packets and bytes of a counter.
    pub(crate) fn counted(&self) -> Option<(u64, u64)> {
        match &self.does {
            Does::Count(counter) => Some(counter.get()),
            _ => None,
        }
    }

    /// Whether it can be in a chain at the place of `base`.
    pub(crate) fn fits(&self, base: &Base) -> bool {
        let side = match &self.does {
            Does::Nat { side, .. } => *side,
            Does::Masquerade(_) if base.hook != Hook::PostRouting => return false,
            Does::Masquerade(_) => Side::Source,
            Does::Redirect(_) => Side::Destination,
            Does::Refuse(_) | Does::Target(xt::Target::Refuse(_)) => {
                return base.kind != Kind::Nat;
            }
            Does::Target(xt::Target::Translate(side, _)) => *side,
            Does::Target(xt::Target::Masquerade(_)) => {
                return base.kind == Kind::Nat && base.hook == Hook::PostRouting;
            }
            Does::Target(xt::Target::Redirect(_)) => Side::Destination,
            _ => return true,
        };
        base.kind == Kind::Nat && base.hook.side() == Some(side)
    }

    /// The set it looks in.
    pub(crate) fn set(&self) -> Option<&str> {
        match &self.does {
            Does::Lookup { set, .. } => Some(set),
            _ => None,
        }
    }

    /// Whether what it reads and writes of the registers is there, of a set of its table.
    pub(crate) fn reaches(&self, set: &Set) -> bool {
        let Does::Lookup { from, to, .. } = &self.does else {
            return true;
        };
        let fits = |at: Reg, size: usize| at <= REGISTERS && size <= REGISTERS - at;
        fits(*from, set.key_len) && to.is_none_or(|to| fits(to, set.data_len))
    }

    /// The chain it goes on to.
    pub(crate) fn chain(&self) -> Option<&str> {
        match &self.does {
            Does::Immediate(_, Data::Verdict(verdict)) => verdict.chain(),
            _ => None,
        }
    }
}

impl Verdict {
    pub(crate) fn chain(&self) -> Option<&str> {
        match self {
            Self::Jump(chain) | Self::Goto(chain) => Some(chain),
            _ => None,
        }
    }

    /// `NFT_CONTINUE` and the like.
    pub(crate) fn code(&self) -> i32 {
        match self {
            Self::Continue => -1,
            Self::Break => -2,
            Self::Jump(_) => -3,
            Self::Goto(_) => -4,
            Self::Return => -5,
            Self::Drop => 0,
            Self::Accept => 1,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Rule {
    pub(crate) handle: u64,
    pub(crate) expressions: Vec<Expression>,
    pub(crate) userdata: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub(crate) struct Chain {
    pub(crate) name: String,
    pub(crate) handle: u64,
    pub(crate) base: Option<Base>,
    pub(crate) flags: u32,
    pub(crate) userdata: Option<Vec<u8>>,
    pub(crate) rules: Vec<Rule>,
}

/// `NFT_SET_*`.
pub(crate) const SET_ANONYMOUS: u32 = 0x1;
pub(crate) const SET_INTERVAL: u32 = 0x4;
pub(crate) const SET_MAP: u32 = 0x8;
/// `NFT_SET_ELEM_*`.
pub(crate) const INTERVAL_END: u32 = 1;
pub(crate) const CATCH_ALL: u32 = 2;

/// Which part an element has in a set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Part {
    /// It ends a range, and the next key is in none or in another.
    End,
    /// It is a key, or begins a range.
    Key,
    /// It is for every key that is not there.
    Others,
}

impl Part {
    /// By the flags of an element, of which it can have one.
    pub(crate) fn of(flags: u32) -> Result<Self, Errno> {
        match flags {
            0 => Ok(Self::Key),
            INTERVAL_END => Ok(Self::End),
            CATCH_ALL => Ok(Self::Others),
            _ => Err(Errno::EINVAL),
        }
    }

    pub(crate) fn flags(self) -> u32 {
        match self {
            Self::Key => 0,
            Self::End => INTERVAL_END,
            Self::Others => CATCH_ALL,
        }
    }
}

/// By what an element is known in its set, in the order the keys have.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Place {
    pub(crate) key: Vec<u8>,
    pub(crate) part: Part,
    /// The last key of a range of concatenations.
    pub(crate) end: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub(crate) struct Element {
    pub(crate) data: Option<Data>,
    pub(crate) userdata: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub(crate) struct Set {
    pub(crate) name: String,
    pub(crate) handle: u64,
    pub(crate) flags: u32,
    pub(crate) key_len: usize,
    /// The bytes of what a map has for a key: none of a verdict.
    pub(crate) data_len: usize,
    /// The attributes it was made with, but for its table, name, number and handle.
    pub(crate) raw: Vec<(u16, Vec<u8>)>,
    /// The sizes of the parts of a concatenation.
    pub(crate) fields: Vec<usize>,
    pub(crate) elements: BTreeMap<Place, Element>,
    /// How many of them are ranges of concatenations, which are looked through one by one.
    pub(crate) ranges: usize,
}

impl Set {
    /// Finds `key`, and what the map has for it.
    fn find(&self, key: &[u8]) -> Option<&Element> {
        let key = key.get(..self.key_len)?;
        let at = |key: &[u8], part| Place {
            key: key.to_vec(),
            part,
            end: None,
        };
        let found = if self.ranges > 0 {
            let all = self.elements.iter();
            all.filter(|(place, _)| place.part == Part::Key)
                .find(|(place, _)| self.holds(place, key))
        } else if self.flags & SET_INTERVAL != 0 {
            // The last that begins at or before the key, unless that ends a range. Where one
            // range ends and another begins, it is in the other.
            let last = self.elements.range(..=at(key, Part::Key)).next_back();
            last.filter(|(place, _)| place.part == Part::Key)
        } else {
            self.elements.get_key_value(&at(key, Part::Key))
        };
        found
            .map(|(_, element)| element)
            .or_else(|| self.elements.get(&at(&[], Part::Others)))
    }

    /// What it takes to look something up, in steps.
    pub(crate) fn steps(&self) -> usize {
        if self.ranges > 0 {
            1 + self.elements.len() / 4
        } else {
            1
        }
    }

    /// Whether every part of `key` is in the range of the same part of an element.
    fn holds(&self, place: &Place, key: &[u8]) -> bool {
        let end = place.end.as_ref().unwrap_or(&place.key);
        let mut at = 0;
        let whole = [self.key_len];
        let fields = if self.fields.is_empty() {
            &whole[..]
        } else {
            &self.fields
        };
        fields.iter().all(|size| {
            let part = at..(at + size).min(key.len());
            at += size.next_multiple_of(4);
            let of = |whole: &'_ [u8]| whole.get(part.clone()).unwrap_or(&[]).to_vec();
            let (first, last) = (of(&place.key), of(end));
            (first..=last).contains(&of(key))
        })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Table {
    pub(crate) family: u8,
    pub(crate) name: String,
    pub(crate) handle: u64,
    pub(crate) flags: u32,
    pub(crate) userdata: Option<Vec<u8>>,
    pub(crate) last: u64,
    pub(crate) chains: Vec<Chain>,
    pub(crate) sets: Vec<Set>,
    /// Where each chain and each set is, by name: as [`Ruleset::settle`] found them.
    places: (BTreeMap<String, usize>, BTreeMap<String, usize>),
}

impl Table {
    pub(crate) fn new(family: u8, name: String, handle: u64) -> Self {
        Self {
            family,
            name,
            handle,
            flags: 0,
            userdata: None,
            last: 0,
            chains: Vec::new(),
            sets: Vec::new(),
            places: Default::default(),
        }
    }

    /// The chain and the set of a name for a rule that is run.
    fn chain_known(&self, name: &str) -> Option<&Chain> {
        self.chains.get(*self.places.0.get(name)?)
    }

    fn set_known(&self, name: &str) -> Option<&Set> {
        self.sets.get(*self.places.1.get(name)?)
    }

    pub(crate) fn chain(&self, name: &str) -> Option<&Chain> {
        self.chains.iter().find(|chain| chain.name == name)
    }

    pub(crate) fn set(&self, name: &str) -> Option<&Set> {
        self.sets.iter().find(|set| set.name == name)
    }

    fn sees(&self, v4: bool) -> bool {
        self.family == INET || self.family == if v4 { IPV4 } else { IPV6 }
    }

    /// The next number of a thing in it.
    pub(crate) fn number(&mut self) -> u64 {
        self.last += 1;
        self.last
    }
}

/// All the tables of a namespace. A change is made to a copy, which takes its place if all of
/// it goes well; the counters are shared between the two.
#[derive(Debug, Clone, Default)]
pub(crate) struct Ruleset {
    pub(crate) generation: u32,
    pub(crate) last: u64,
    pub(crate) tables: Vec<Table>,
    /// The chains at a hook, by the places of their tables and their own there, in the order
    /// they are called in: as [`Ruleset::settle`] found them.
    based: Vec<(usize, usize)>,
}

/// What a packet is, to the rules.
pub(crate) struct Seen<'a> {
    pub(crate) packet: &'a [u8],
    pub(crate) ip: &'a Ip,
    /// The interfaces it came in by and leaves by: number and name.
    pub(crate) input: Option<(u32, &'a str)>,
    pub(crate) output: Option<(u32, &'a str)>,
    pub(crate) tracked: Option<&'a Tracked>,
    /// The user and the group of the socket that sent it.
    pub(crate) owner: Option<(u32, u32)>,
    pub(crate) now: Timespec,
    /// The `RTN_*` of an address here, for the interface if one is given.
    pub(crate) address_type: &'a dyn Fn(IpAddr, Option<u32>) -> u8,
    /// The interface that leads to an address.
    pub(crate) way: &'a dyn Fn(IpAddr) -> Option<(u32, String)>,
}

/// What the rules decided.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Fate {
    Accept,
    Drop,
    Refuse(Refusal),
    /// One address is to be changed: to what, where that is said, or to this machine's.
    Translate(Side, Range),
    /// To the address of the interface it leaves by, and a port of these.
    Masquerade(Option<(u16, u16)>),
    Redirect(Option<(u16, u16)>),
}

enum Step {
    Next,
    Break,
    Verdict(Verdict),
    Fate(Fate),
}

/// How deep chains call chains, `NFT_JUMP_STACK_SIZE`.
pub(crate) const DEPTH: usize = 16;

impl Ruleset {
    /// Notes where everything is, once all changes are made: packets are not to look for it.
    pub(crate) fn settle(&mut self) {
        let mut based = Vec::new();
        for (at, table) in self.tables.iter_mut().enumerate() {
            let chains = table.chains.iter().enumerate();
            let chains = chains.map(|(at, chain)| (chain.name.clone(), at));
            let sets = table.sets.iter().enumerate();
            table.places = (
                chains.collect(),
                sets.map(|(at, set)| (set.name.clone(), at)).collect(),
            );
            let chains = table.chains.iter().enumerate();
            based.extend(chains.filter_map(|(chain, one)| {
                let priority = one.base.as_ref()?.priority;
                Some((priority, (at, chain)))
            }));
        }
        based.sort_by_key(|(priority, _)| *priority);
        self.based = based.into_iter().map(|(_, place)| place).collect();
    }

    /// The chains called at `hook`, in the order they are.
    fn called(&self, hook: Hook, v4: bool) -> Vec<(&Table, &Chain, &Base)> {
        let based = self.based.iter().filter_map(|(table, chain)| {
            let table = self.tables.get(*table)?;
            let chain = table.chains.get(*chain)?;
            Some((table, chain, chain.base.as_ref()?))
        });
        based
            .filter(|(table, _, base)| base.hook == hook && table.sees(v4) && table.flags & 1 == 0)
            .collect()
    }

    /// Whether there is any chain at a hook: with none nothing is followed.
    pub(crate) fn idle(&self) -> bool {
        self.based.is_empty()
    }

    /// Asks the chains at `hook` in turn with `ask`: those before NAT, NAT, and those after.
    /// NAT itself is for the caller, who knows the connection: it is asked with the chains of
    /// it, once, where the order has the first of them, or at the place it has with none.
    pub(crate) fn walk(&self, hook: Hook, v4: bool, ask: &mut dyn FnMut(Asked<'_>) -> bool) {
        let called = self.called(hook, v4);
        let place = match hook.side() {
            Some(Side::Destination) => -100,
            Some(Side::Source) => 100,
            None => i32::MAX,
        };
        let (nat, others): (Vec<_>, Vec<_>) = called
            .into_iter()
            .partition(|(_, _, base)| base.kind == Kind::Nat);
        let split = others.partition_point(|(_, _, base)| base.priority <= place);
        for (table, chain, base) in &others[..split] {
            if !ask(Asked::Filter(table, chain, base)) {
                return;
            }
        }
        if hook.side().is_some() && !ask(Asked::Nat(&nat)) {
            return;
        }
        for (table, chain, base) in &others[split..] {
            if !ask(Asked::Filter(table, chain, base)) {
                return;
            }
        }
    }
}

/// What is next at a hook.
pub(crate) enum Asked<'a> {
    Filter(&'a Table, &'a Chain, &'a Base),
    Nat(&'a [(&'a Table, &'a Chain, &'a Base)]),
}

/// The expressions one packet is asked at a hook at most. That no chain leads to more is seen
/// when the rules are made ([`super::nfnl`]); this is for what that would miss.
pub(crate) const STEPS_MAX: usize = 1 << 20;

/// Runs a chain over a packet. `mark` is the packet's, which rules read and set, and `steps`
/// are those taken.
pub(crate) fn run(
    table: &Table,
    chain: &Chain,
    base: &Base,
    seen: &Seen<'_>,
    mark: &mut u32,
    steps: &mut usize,
) -> Fate {
    let mut stack: Vec<(&Chain, usize)> = Vec::new();
    let (mut chain, mut at) = (chain, 0);
    loop {
        let Some(rule) = chain.rules.get(at) else {
            match stack.pop() {
                Some(back) => (chain, at) = back,
                None if base.accepts => return Fate::Accept,
                None => return Fate::Drop,
            }
            continue;
        };
        at += 1;
        *steps += 1;
        if *steps > STEPS_MAX {
            return Fate::Drop;
        }
        let mut registers: Registers = [0; REGISTERS];
        for expression in &rule.expressions {
            *steps += 1;
            if let Does::Lookup { set, .. } = &expression.does {
                *steps += table.set_known(set).map_or(0, Set::steps);
            }
            match expression.does.run(table, seen, mark, &mut registers) {
                Step::Next | Step::Verdict(Verdict::Continue) => {}
                Step::Break | Step::Verdict(Verdict::Break) => break,
                Step::Fate(fate) => return fate,
                Step::Verdict(Verdict::Accept) => return Fate::Accept,
                Step::Verdict(Verdict::Drop) => return Fate::Drop,
                Step::Verdict(Verdict::Return) => {
                    at = chain.rules.len();
                    break;
                }
                Step::Verdict(verdict) => {
                    if matches!(verdict, Verdict::Jump(_)) {
                        if stack.len() >= DEPTH {
                            return Fate::Drop;
                        }
                        stack.push((chain, at));
                    }
                    let next = verdict.chain().and_then(|name| table.chain_known(name));
                    let Some(next) = next else { return Fate::Drop };
                    (chain, at) = (next, 0);
                    break;
                }
            }
        }
    }
}

fn put(registers: &mut Registers, at: Reg, value: &[u8]) {
    let Some(room) = registers.get_mut(at..) else {
        return;
    };
    let length = value.len().min(room.len());
    let whole = length.next_multiple_of(4).min(room.len());
    room[..whole].fill(0);
    room[..length].copy_from_slice(&value[..length]);
}

/// A name of an interface as rules compare it: sixteen bytes.
fn named(name: &str) -> [u8; 16] {
    let mut out = [0; 16];
    out[..name.len().min(15)].copy_from_slice(&name.as_bytes()[..name.len().min(15)]);
    out
}

fn octets(ip: IpAddr) -> Vec<u8> {
    match ip {
        IpAddr::V4(ip) => ip.octets().to_vec(),
        IpAddr::V6(ip) => ip.octets().to_vec(),
    }
}

impl Does {
    fn run(&self, table: &Table, seen: &Seen<'_>, mark: &mut u32, r: &mut Registers) -> Step {
        let next = |goes: bool| if goes { Step::Next } else { Step::Break };
        let word =
            |r: &Registers, at: Reg| u32::from_ne_bytes(r[at..at + 4].try_into().expect("a word"));
        let port = |r: &Registers, at: Reg| u16::from_be_bytes([r[at], r[at + 1]]);
        let ports = |r: &Registers, regs: &Option<(Reg, Reg)>| {
            regs.map(|(first, last)| (port(r, first), port(r, last)))
        };
        match self {
            Self::Immediate(_, Data::Verdict(verdict)) => return Step::Verdict(verdict.clone()),
            Self::Immediate(to, Data::Value(value)) => put(r, *to, value),
            Self::Compare(from, order, value) => {
                let found = r[*from..*from + value.len()].cmp(value);
                return next(match order {
                    Order::Eq => found.is_eq(),
                    Order::Ne => found.is_ne(),
                    Order::Lt => found.is_lt(),
                    Order::Le => found.is_le(),
                    Order::Gt => found.is_gt(),
                    Order::Ge => found.is_ge(),
                });
            }
            Self::Between(from, inside, first, last) => {
                let found = &r[*from..*from + first.len()];
                let is = found >= first.as_slice() && found <= last.as_slice();
                return next(is == *inside);
            }
            Self::Mask(from, to, mask, xor) => {
                let bytes = mask.iter().zip(xor).enumerate();
                let value: Vec<u8> = bytes
                    .map(|(at, (mask, xor))| r[from + at] & mask ^ xor)
                    .collect();
                put(r, *to, &value);
            }
            Self::Shift(from, to, size, left, by) => {
                // As one number, of words in the order of the host, the first the highest.
                let words = size / 4;
                let value = (0..words).fold(0_u128, |all, at| {
                    all << 32 | u128::from(word(r, from + at * 4))
                });
                let value = if *left { value << by } else { value >> by };
                for at in 0..words {
                    let one = value >> (32 * (words - 1 - at)) & u128::from(u32::MAX);
                    let one = u32::try_from(one).expect("32 bits");
                    put(r, to + at * 4, &one.to_ne_bytes());
                }
            }
            Self::Swap(from, to, size, part) => {
                let mut value = r[*from..*from + *size].to_vec();
                value.chunks_mut(*part).for_each(<[u8]>::reverse);
                put(r, *to, &value);
            }
            Self::Lookup {
                set,
                from,
                to,
                invert,
            } => {
                let found = (table.set_known(set)).and_then(|set| set.find(r.get(*from..)?));
                if found.is_some() == *invert {
                    return Step::Break;
                }
                match (to, found.and_then(|element| element.data.as_ref())) {
                    (Some(_), Some(Data::Verdict(verdict))) => {
                        return Step::Verdict(verdict.clone());
                    }
                    (Some(to), Some(Data::Value(value))) => put(r, *to, value),
                    _ => {}
                }
            }
            Self::Load(to, layer, offset, size) => {
                let start = match layer {
                    Layer::Link => return Step::Break,
                    Layer::Network => 0,
                    Layer::Transport if seen.ip.fragment.is_some_and(|(_, at, _)| at > 0) => {
                        return Step::Break;
                    }
                    Layer::Transport => seen.ip.body,
                };
                let part = start + offset..start + offset + size;
                let Some(value) = seen.packet.get(part) else {
                    return Step::Break;
                };
                put(r, *to, value);
            }
            Self::Meta(to, key) => match meta(*key, seen, *mark) {
                Some(value) => put(r, *to, &value),
                None => return Step::Break,
            },
            Self::SetMark(from) => *mark = word(r, *from),
            Self::Track(to, key, reply) => match track(*key, *reply, seen) {
                Some(value) => put(r, *to, &value),
                None => return Step::Break,
            },
            Self::SetTrackMark(from) => {
                if let Some(tracked) = seen.tracked {
                    tracked.entry.mark.set(word(r, *from));
                }
            }
            Self::Fib(to, result, flags) => {
                let ip = if flags & 1 != 0 {
                    seen.ip.src
                } else {
                    seen.ip.dst
                };
                let device = match flags {
                    _ if flags & 8 != 0 => seen.input,
                    _ if flags & 16 != 0 => seen.output,
                    _ => None,
                };
                let device = device.map(|(index, _)| index);
                let value = match result {
                    3 => u32::from((seen.address_type)(ip, device))
                        .to_ne_bytes()
                        .to_vec(),
                    _ => {
                        let way = (seen.way)(ip);
                        let way = way.filter(|(index, _)| device.is_none_or(|one| one == *index));
                        match result {
                            1 => way.map_or(0, |(index, _)| index).to_ne_bytes().to_vec(),
                            _ => way.map_or([0; 16], |(_, name)| named(&name)).to_vec(),
                        }
                    }
                };
                // With this flag it is only asked whether there is a way.
                if flags & 32 != 0 {
                    let there = value.iter().any(|byte| *byte != 0);
                    put(r, *to, &[u8::from(there)]);
                } else {
                    put(r, *to, &value);
                }
            }
            Self::Limit {
                bucket,
                per_unit,
                unit,
                burst,
                bytes,
                invert,
            } => {
                let cost = if *bytes { seen.packet.len() as u64 } else { 1 };
                let over = !spend(bucket, seen.now, cost, *per_unit, *unit, *burst);
                return next(over == *invert);
            }
            Self::Count(counter) => {
                let (packets, bytes) = counter.get();
                let more = seen.packet.len() as u64;
                counter.set((packets.wrapping_add(1), bytes.wrapping_add(more)));
            }
            Self::Nothing => {}
            Self::Refuse(how) => return Step::Fate(Fate::Refuse(*how)),
            // A table for both families may have rules for the addresses of either.
            Self::Nat { v4, .. } if *v4 != seen.ip.src.is_ipv4() => {}
            Self::Nat {
                side, ip, ports: p, ..
            } => {
                let address = |at: Reg| {
                    if seen.ip.src.is_ipv4() {
                        IpAddr::from(<[u8; 4]>::try_from(&r[at..at + 4]).expect("four"))
                    } else {
                        IpAddr::from(<[u8; 16]>::try_from(&r[at..at + 16]).expect("sixteen"))
                    }
                };
                let range = Range {
                    ip: ip.map(|(first, last)| (address(first), address(last))),
                    ports: ports(r, p),
                };
                return Step::Fate(Fate::Translate(*side, range));
            }
            Self::Masquerade(p) => return Step::Fate(Fate::Masquerade(ports(r, p))),
            Self::Redirect(p) => return Step::Fate(Fate::Redirect(ports(r, p))),
            Self::Match(module) => return next(module.is(seen, *mark)),
            Self::Target(module) => {
                if let Some(fate) = module.run(seen, mark) {
                    return Step::Fate(fate);
                }
            }
        }
        Step::Next
    }
}

/// Takes `cost` from a bucket that fills by `per_unit` every `unit` seconds and holds `burst`
/// more than one fill.
fn spend(
    bucket: &Cell<(Timespec, u64)>,
    now: Timespec,
    cost: u64,
    per_unit: u64,
    unit: u64,
    burst: u64,
) -> bool {
    let (last, had) = bucket.get();
    let most = (per_unit.max(1).saturating_add(burst)).saturating_mul(1_000_000);
    let gone = now
        .tv_sec
        .saturating_sub(last.tv_sec)
        .saturating_mul(1_000_000);
    let gone = gone.saturating_add((now.tv_nsec - last.tv_nsec) / 1000);
    let gone = u64::try_from(gone).unwrap_or(0);
    let gained = gone.saturating_mul(per_unit) / unit.max(1);
    let has = had.saturating_add(gained).min(most);
    let cost = cost.saturating_mul(1_000_000);
    let enough = has >= cost;
    bucket.set((now, if enough { has - cost } else { has }));
    enough
}

/// `NFT_META_*`.
fn meta(key: u32, seen: &Seen<'_>, mark: u32) -> Option<Vec<u8>> {
    let word = |value: u32| Some(value.to_ne_bytes().to_vec());
    let device = |device: Option<(u32, &str)>| device.map_or(0, |(index, _)| index);
    let hardware = |device: Option<(u32, &str)>| {
        let kind: u16 = if device.is_some_and(|(_, name)| name == "lo") {
            772
        } else {
            1
        };
        Some(kind.to_ne_bytes().to_vec())
    };
    let v4 = seen.ip.src.is_ipv4();
    match key {
        0 => word(u32::try_from(seen.packet.len()).unwrap_or(u32::MAX)),
        1 => Some(if v4 {
            vec![0x08, 0x00]
        } else {
            vec![0x86, 0xdd]
        }),
        2 => word(0),
        3 => word(mark),
        4 => word(device(seen.input)),
        5 => word(device(seen.output)),
        6 => seen.input.map(|(_, name)| named(name).to_vec()),
        7 => seen.output.map(|(_, name)| named(name).to_vec()),
        8 => hardware(seen.input),
        9 => hardware(seen.output),
        10 => word(seen.owner?.0),
        11 => word(seen.owner?.1),
        15 => Some(vec![if v4 { IPV4 } else { IPV6 }]),
        16 => Some(vec![seen.ip.proto]),
        19 => {
            let kind = match (seen.address_type)(seen.ip.dst, None) {
                super::fib::BROADCAST => 1,
                super::fib::MULTICAST => 2,
                _ => 0,
            };
            Some(vec![kind])
        }
        20..=23 => word(0),
        _ => None,
    }
}

/// `NFT_CT_*`.
fn track(key: u32, reply: bool, seen: &Seen<'_>) -> Option<Vec<u8>> {
    let word = |value: u32| Some(value.to_ne_bytes().to_vec());
    let Some(tracked) = seen.tracked else {
        // `NF_CT_STATE_INVALID_BIT`.
        return if key == 0 { word(1) } else { None };
    };
    let entry = &tracked.entry;
    let tuple = if reply {
        entry.reply.get()
    } else {
        entry.original
    };
    match key {
        0 => word(tracked.state()),
        1 => Some(vec![u8::from(tracked.reply)]),
        2 => word(entry.status.get()),
        3 => word(entry.mark.get()),
        7 => Some(vec![if tuple.src.is_ipv4() { IPV4 } else { IPV6 }]),
        8 | 19 | 21 => Some(octets(tuple.src.ip())),
        9 | 20 | 22 => Some(octets(tuple.dst.ip())),
        10 => Some(vec![tuple.proto]),
        11 => Some(tuple.src.port().to_be_bytes().to_vec()),
        12 => Some(tuple.dst.port().to_be_bytes().to_vec()),
        17 => Some(vec![0, 0]),
        23 => word(entry.id),
        _ => None,
    }
}

// ---- Reading expressions -------------------------------------------------------------------

/// A number, as every attribute of nftables has one: big-endian.
pub(crate) fn number(value: &[u8]) -> Result<u32, Errno> {
    let bytes = value.get(..4).ok_or(Errno::EINVAL)?;
    Ok(u32::from_be_bytes(bytes.try_into().expect("four")))
}

fn wide(value: &[u8]) -> Result<u64, Errno> {
    let bytes = value.get(..8).ok_or(Errno::EINVAL)?;
    Ok(u64::from_be_bytes(bytes.try_into().expect("eight")))
}

/// A name, with the zero at its end `NFT_NAME_MAXLEN` bytes at most.
const NAME_MAX: usize = 256;

pub(crate) fn text(value: &[u8]) -> Result<String, Errno> {
    let end = value.iter().position(|byte| *byte == 0);
    let text = &value[..end.unwrap_or(value.len())];
    if text.len() >= NAME_MAX {
        return Err(Errno::ERANGE);
    }
    String::from_utf8(text.to_vec()).map_err(|_| Errno::EINVAL)
}

/// The register `raw`: of sixteen bytes up to four, and of four from eight on.
fn register(raw: u32, size: usize) -> Result<Reg, Errno> {
    let at = match raw {
        0..=4 => raw as usize * 16,
        8..=23 => (raw as usize - 4) * 4,
        _ => return Err(Errno::ERANGE),
    };
    // The size is what a program says, and can be any.
    if at < 16 || size > REGISTERS - at {
        return Err(Errno::ERANGE);
    }
    Ok(at)
}

/// Finds the chain or set a request names by the number it gave it.
pub(crate) type Numbered<'a> = &'a dyn Fn(u32) -> Option<String>;

/// A value or a verdict, `NFTA_DATA_*`.
pub(crate) fn data(raw: &[u8], chains: Numbered<'_>) -> Result<Data, Errno> {
    let found = attributes(raw);
    if let Some(value) = value_of(&found, 1) {
        if value.is_empty() || value.len() > 64 {
            return Err(Errno::EINVAL);
        }
        return Ok(Data::Value(value.to_vec()));
    }
    let found = attributes(value_of(&found, 2).ok_or(Errno::EINVAL)?);
    let code = number(value_of(&found, 1).ok_or(Errno::EINVAL)?)?.cast_signed();
    let chain = || match (value_of(&found, 2), value_of(&found, 3)) {
        (Some(name), _) => text(name),
        (None, Some(id)) => chains(number(id)?).ok_or(Errno::ENOENT),
        (None, None) => Err(Errno::EINVAL),
    };
    Ok(Data::Verdict(match code {
        -1 => Verdict::Continue,
        -2 => Verdict::Break,
        -3 => Verdict::Jump(chain()?),
        -4 => Verdict::Goto(chain()?),
        -5 => Verdict::Return,
        0 => Verdict::Drop,
        1 => Verdict::Accept,
        _ => return Err(Errno::EINVAL),
    }))
}

/// A value or a verdict as its attributes.
pub(crate) fn told(data: &Data) -> Vec<u8> {
    let mut out = Vec::new();
    match data {
        Data::Value(value) => attribute(&mut out, 1, value),
        Data::Verdict(verdict) => {
            let mut one = Vec::new();
            attribute(&mut one, 1, &verdict.code().to_be_bytes());
            if let Some(chain) = verdict.chain() {
                attribute(&mut one, 2, &[chain.as_bytes(), &[0]].concat());
            }
            attribute(&mut out, 2, &one);
        }
    }
    out
}

/// Reads one expression: its name and its attributes.
///
/// # Errors
/// `ENOENT` for one there is not, `EOPNOTSUPP` for a part of one, and `EINVAL`.
pub(crate) fn expression(
    raw: &[u8],
    family: u8,
    chains: Numbered<'_>,
    sets: Numbered<'_>,
) -> Result<Expression, Errno> {
    let outer = attributes(raw);
    let name = text(value_of(&outer, 1).ok_or(Errno::EINVAL)?)?;
    let raw = value_of(&outer, 2).unwrap_or(&[]);
    let does = read(&name, raw, family, chains, sets)?;
    // What a request names by a number is told by its name.
    let found = attributes(raw);
    let mut plain = Vec::new();
    match &does {
        Does::Lookup { set, .. } => {
            attribute(&mut plain, 1, &[set.as_bytes(), &[0]].concat());
            for (kind, value) in found.iter().filter(|(kind, _)| [2, 3, 5].contains(kind)) {
                attribute(&mut plain, *kind, value);
            }
        }
        Does::Immediate(_, data @ Data::Verdict(_)) => {
            attribute(&mut plain, 1, &[0; 4]);
            attribute(&mut plain, 2, &told(data));
        }
        _ => plain = raw.to_vec(),
    }
    Ok(Expression {
        name,
        raw: plain,
        does,
    })
}

fn read(
    name: &str,
    raw: &[u8],
    family: u8,
    chains: Numbered<'_>,
    sets: Numbered<'_>,
) -> Result<Does, Errno> {
    let found = attributes(raw);
    let given = |kind| value_of(&found, kind).ok_or(Errno::EINVAL);
    let num = |kind| given(kind).and_then(number);
    let or = |kind, other: u32| value_of(&found, kind).map_or(Ok(other), number);
    let value = |kind| match data(given(kind)?, chains)? {
        Data::Value(value) => Ok(value),
        Data::Verdict(_) => Err(Errno::EINVAL),
    };
    let reg = |kind, size| register(num(kind)?, size);
    // A pair of registers, the second the first where it is not named.
    let pair = |first, last, size| -> Result<Option<(Reg, Reg)>, Errno> {
        let Some(low) = value_of(&found, first) else {
            return Ok(None);
        };
        let low = register(number(low)?, size)?;
        let high = match value_of(&found, last) {
            Some(high) => register(number(high)?, size)?,
            None => low,
        };
        Ok(Some((low, high)))
    };
    Ok(match name {
        "immediate" => match data(given(2)?, chains)? {
            Data::Verdict(verdict) => Does::Immediate(0, Data::Verdict(verdict)),
            Data::Value(value) => Does::Immediate(reg(1, value.len())?, Data::Value(value)),
        },
        "cmp" => {
            let value = value(3)?;
            let order = [
                Order::Eq,
                Order::Ne,
                Order::Lt,
                Order::Le,
                Order::Gt,
                Order::Ge,
            ];
            let order = *order.get(num(2)? as usize).ok_or(Errno::EINVAL)?;
            Does::Compare(reg(1, value.len())?, order, value)
        }
        "range" => {
            let (first, last) = (value(3)?, value(4)?);
            if first.len() != last.len() {
                return Err(Errno::EINVAL);
            }
            let inside = match num(2)? {
                0 => true,
                1 => false,
                _ => return Err(Errno::EINVAL),
            };
            Does::Between(reg(1, first.len())?, inside, first, last)
        }
        "bitwise" => {
            let size = num(3)? as usize;
            let (from, to) = (reg(1, size)?, reg(2, size)?);
            match or(6, 0)? {
                0 => {
                    let (mask, xor) = (value(4)?, value(5)?);
                    if mask.len() != size || xor.len() != size {
                        return Err(Errno::EINVAL);
                    }
                    Does::Mask(from, to, mask, xor)
                }
                shift @ (1 | 2) => {
                    let by = value(7)?;
                    let by = by.get(..4).ok_or(Errno::EINVAL)?;
                    let by = u32::from_ne_bytes(by.try_into().expect("four"));
                    if by >= 32 || !size.is_multiple_of(4) || size > 16 {
                        return Err(Errno::EINVAL);
                    }
                    Does::Shift(from, to, size, shift == 1, by)
                }
                _ => return Err(Errno::EOPNOTSUPP),
            }
        }
        "byteorder" => {
            let (size, part) = (num(4)? as usize, num(5)? as usize);
            if !matches!(part, 2 | 4 | 8) || size == 0 || size % part != 0 {
                return Err(Errno::EINVAL);
            }
            let (from, to) = (reg(1, size)?, reg(2, size)?);
            if cfg!(target_endian = "little") {
                Does::Swap(from, to, size, part)
            } else {
                Does::Nothing
            }
        }
        "lookup" => {
            let set = match value_of(&found, 4) {
                Some(id) if number(id)? != 0 => sets(number(id)?),
                _ => None,
            };
            let set = match set {
                Some(set) => set,
                None => text(given(1)?)?,
            };
            let to = match value_of(&found, 3) {
                Some(raw) if number(raw)? == 0 => Some(0),
                Some(raw) => Some(register(number(raw)?, 4)?),
                None => None,
            };
            Does::Lookup {
                set,
                from: reg(2, 4)?,
                to,
                invert: or(5, 0)? & 1 != 0,
            }
        }
        "payload" => {
            // Writing into a packet is not here.
            if value_of(&found, 5).is_some() {
                return Err(Errno::EOPNOTSUPP);
            }
            let layer = match num(2)? {
                0 => Layer::Link,
                1 => Layer::Network,
                2 => Layer::Transport,
                _ => return Err(Errno::EOPNOTSUPP),
            };
            let (offset, size) = (num(3)? as usize, num(4)? as usize);
            if size == 0 || size > 64 || offset > 255 {
                return Err(Errno::EINVAL);
            }
            Does::Load(reg(1, size)?, layer, offset, size)
        }
        "meta" => match (value_of(&found, 3), num(2)?) {
            (Some(from), 3) => Does::SetMark(register(number(from)?, 4)?),
            // Whether a packet is traced, and how urgent it is, is for nobody here.
            (Some(_), 2 | 12 | 19) => Does::Nothing,
            (Some(_), _) => return Err(Errno::EOPNOTSUPP),
            (None, key @ (6 | 7)) => Does::Meta(reg(1, 16)?, key),
            (None, key @ (0..=5 | 8..=11 | 15 | 16 | 19..=23)) => Does::Meta(reg(1, 4)?, key),
            (None, _) => return Err(Errno::EOPNOTSUPP),
        },
        "ct" => match (value_of(&found, 4), num(2)?) {
            (Some(from), 3) => Does::SetTrackMark(register(number(from)?, 4)?),
            (Some(_), _) => return Err(Errno::EOPNOTSUPP),
            (None, key @ (0..=3 | 7..=12 | 17 | 19..=23)) => {
                let reply = value_of(&found, 3).is_some_and(|way| way.first() == Some(&1));
                let size = if matches!(key, 8 | 9 | 21 | 22) {
                    16
                } else {
                    4
                };
                Does::Track(reg(1, size)?, key, reply)
            }
            (None, _) => return Err(Errno::EOPNOTSUPP),
        },
        "fib" => {
            let (result, flags) = (num(2)?, num(3)?);
            // It asks for the source or the destination.
            if !matches!(result, 1..=3) || flags & 3 == 0 || flags & 3 == 3 {
                return Err(Errno::EINVAL);
            }
            let size = if result == 2 { 16 } else { 4 };
            Does::Fib(reg(1, size)?, result, flags)
        }
        "limit" => {
            let (per_unit, unit) = (wide(given(1)?)?, wide(given(2)?)?);
            if per_unit == 0 || unit == 0 {
                return Err(Errno::EOVERFLOW);
            }
            let burst = u64::from(or(3, 0)?);
            // A limit of packets that says no more allows five at once.
            let bytes = or(4, 0)? == 1;
            let burst = if burst == 0 && !bytes { 5 } else { burst };
            Does::Limit {
                bucket: Rc::new(Cell::new((
                    Timespec::default(),
                    per_unit.saturating_add(burst).saturating_mul(1_000_000),
                ))),
                per_unit,
                unit,
                burst,
                bytes,
                invert: or(5, 0)? & 1 != 0,
            }
        }
        "counter" => {
            let count = |kind| value_of(&found, kind).map_or(Ok(0), wide);
            Does::Count(Rc::new(Cell::new((count(2)?, count(1)?))))
        }
        "log" => Does::Nothing,
        "reject" => {
            let code = value_of(&found, 2).and_then(|code| code.first()).copied();
            Does::Refuse(match num(1)? {
                1 => Refusal::Reset,
                0 => Refusal::Unreachable(code.ok_or(Errno::EINVAL)?),
                // The codes that mean the same for both: no route, port, host, prohibited.
                2 => Refusal::Unreachable(0x80 | code.ok_or(Errno::EINVAL)?),
                _ => return Err(Errno::EINVAL),
            })
        }
        "nat" => {
            let side = match num(1)? {
                0 => Side::Source,
                1 => Side::Destination,
                _ => return Err(Errno::EINVAL),
            };
            let size = match num(2)? {
                2 => 4,
                10 => 16,
                _ => return Err(Errno::EAFNOSUPPORT),
            };
            Does::Nat {
                side,
                v4: size == 4,
                ip: pair(3, 4, size)?,
                ports: pair(5, 6, 2)?,
            }
        }
        "masq" => Does::Masquerade(pair(2, 3, 2)?),
        "redir" => Does::Redirect(pair(1, 2, 2)?),
        // The modules are those of one family: a table of both has none.
        "match" | "target" if ![IPV4, IPV6].contains(&family) => return Err(Errno::ENOENT),
        "match" | "target" => {
            let (module, revision, info) = (text(given(1)?)?, num(2)?, given(3)?);
            if name == "match" {
                Does::Match(xt::Match::read(family, &module, revision, info)?)
            } else {
                Does::Target(xt::Target::read(family, &module, revision, info)?)
            }
        }
        _ => return Err(Errno::ENOENT),
    })
}
