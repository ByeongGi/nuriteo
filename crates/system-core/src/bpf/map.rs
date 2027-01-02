//! The maps of eBPF: tables that programs and processes share.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::ops::Bound;
use std::rc::Rc;

use crate::abi::Errno;

/// `BPF_MAP_TYPE_*`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MapKind {
    Hash,
    Array,
    PerCpuHash,
    PerCpuArray,
    LruHash,
    LruPerCpuHash,
    /// The value of the longest prefix of a key.
    Lpm,
    ArrayOfMaps,
    HashOfMaps,
}

impl MapKind {
    fn from_raw(raw: u32) -> Option<Self> {
        Some(match raw {
            1 => Self::Hash,
            2 => Self::Array,
            5 => Self::PerCpuHash,
            6 => Self::PerCpuArray,
            9 => Self::LruHash,
            10 => Self::LruPerCpuHash,
            11 => Self::Lpm,
            12 => Self::ArrayOfMaps,
            13 => Self::HashOfMaps,
            _ => return None,
        })
    }

    pub(crate) fn raw(self) -> u32 {
        match self {
            Self::Hash => 1,
            Self::Array => 2,
            Self::PerCpuHash => 5,
            Self::PerCpuArray => 6,
            Self::LruHash => 9,
            Self::LruPerCpuHash => 10,
            Self::Lpm => 11,
            Self::ArrayOfMaps => 12,
            Self::HashOfMaps => 13,
        }
    }

    fn array(self) -> bool {
        matches!(self, Self::Array | Self::PerCpuArray | Self::ArrayOfMaps)
    }

    /// Whether what it has are maps.
    pub(crate) fn of_maps(self) -> bool {
        matches!(self, Self::ArrayOfMaps | Self::HashOfMaps)
    }

    /// Whether the element that was used longest ago makes room for another.
    fn forgets(self) -> bool {
        matches!(self, Self::LruHash | Self::LruPerCpuHash)
    }

    fn per_cpu(self) -> bool {
        matches!(
            self,
            Self::PerCpuHash | Self::PerCpuArray | Self::LruPerCpuHash
        )
    }
}

/// `BPF_F_*` of a new map: memory for elements when they come, who may write by a descriptor,
/// and whether programs may.
pub(crate) mod flag {
    pub(crate) const NO_PREALLOC: u32 = 1;
    /// Each processor forgets elements by itself, which is left to the kernel.
    pub(crate) const NO_COMMON_LRU: u32 = 1 << 1;
    pub(crate) const RDONLY: u32 = 1 << 3;
    pub(crate) const WRONLY: u32 = 1 << 4;
    pub(crate) const RDONLY_PROG: u32 = 1 << 7;
    pub(crate) const WRONLY_PROG: u32 = 1 << 8;
    /// An array in a map may have another length than the one the map was made with.
    pub(crate) const INNER_MAP: u32 = 1 << 12;
}

/// `BPF_NOEXIST` and `BPF_EXIST`: an element is only made, or only changed.
const NOEXIST: u64 = 1;
const EXIST: u64 = 2;

/// `MAX_BPF_STACK`, the longest key of a hash table: a program has its keys on its stack.
const LONGEST_KEY: u32 = 512;
/// `LPM_DATA_SIZE_MAX`, and the length of a prefix before it.
const LONGEST_PREFIX: usize = 256;
const PREFIX: usize = 4;
/// The longest value.
const LONGEST_VALUE: u32 = 1 << 20;
/// What an element takes besides its key and value.
const OVERHEAD: u64 = 64;

/// The values of one element or of an array: one after the other, by index and then by
/// processor. A program that found an element has it for as long as it runs.
pub(super) type Bytes = Rc<RefCell<Vec<u8>>>;

#[derive(Debug)]
enum Store {
    Array(Bytes),
    Hash(RefCell<BTreeMap<Vec<u8>, Bytes>>),
    Maps(RefCell<BTreeMap<Vec<u8>, Rc<Map>>>),
}

/// When the elements of a map that forgets were last used, in the order of their use.
#[derive(Debug, Default)]
struct Uses {
    last: u64,
    of: BTreeMap<Vec<u8>, u64>,
    at: BTreeMap<u64, Vec<u8>>,
}

impl Uses {
    fn used(&mut self, key: &[u8]) {
        self.last += 1;
        if let Some(before) = self.of.insert(key.to_vec(), self.last) {
            self.at.remove(&before);
        }
        self.at.insert(self.last, key.to_vec());
    }

    fn gone(&mut self, key: &[u8]) {
        if let Some(before) = self.of.remove(key) {
            self.at.remove(&before);
        }
    }

    fn oldest(&self) -> Option<Vec<u8>> {
        self.at.values().next().cloned()
    }
}

/// A value of a map that a program has the address of.
#[derive(Debug, Clone)]
pub(super) struct Item {
    pub(super) bytes: Bytes,
    pub(super) start: usize,
    pub(super) size: usize,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Shape {
    pub(crate) kind: MapKind,
    pub(crate) key: u32,
    pub(crate) value: u32,
    pub(crate) entries: u32,
    pub(crate) flags: u32,
    pub(crate) name: [u8; 16],
}

impl Shape {
    /// What `BPF_MAP_CREATE` asks for, as Linux checks it.
    ///
    /// # Errors
    /// `EINVAL` for a type or a flag that is not here and for sizes of nothing, `E2BIG` for
    /// keys and values that are too long.
    pub(crate) fn new(
        kind: u32,
        [key, value, entries, flags]: [u32; 4],
        name: [u8; 16],
    ) -> Result<Self, Errno> {
        let kind = MapKind::from_raw(kind).ok_or(Errno::EINVAL)?;
        let rights = flag::RDONLY | flag::WRONLY | flag::RDONLY_PROG | flag::WRONLY_PROG;
        let known = match kind {
            MapKind::Array => rights | flag::INNER_MAP,
            MapKind::PerCpuArray | MapKind::ArrayOfMaps => rights,
            MapKind::LruHash | MapKind::LruPerCpuHash => rights | flag::NO_COMMON_LRU,
            _ => rights | flag::NO_PREALLOC,
        };
        let both = |pair| flags & pair == pair;
        if flags & !known != 0
            || both(flag::RDONLY | flag::WRONLY)
            || both(flag::RDONLY_PROG | flag::WRONLY_PROG)
            || (key == 0 || value == 0 || entries == 0)
            || (kind.array() && key != 4)
            || (kind.of_maps() && value != 4)
        {
            return Err(Errno::EINVAL);
        }
        if kind == MapKind::Lpm {
            // The length of the prefix, and a byte of data at least.
            let lengths = PREFIX + 1..=PREFIX + LONGEST_PREFIX;
            if flags & flag::NO_PREALLOC == 0 || !lengths.contains(&(key as usize)) {
                return Err(Errno::EINVAL);
            }
        }
        if key > LONGEST_KEY || value > LONGEST_VALUE {
            return Err(Errno::E2BIG);
        }
        Ok(Self {
            kind,
            key,
            value,
            entries,
            flags,
            name,
        })
    }

    pub(crate) fn array(&self) -> bool {
        self.kind.array()
    }

    /// The memory the map takes when it is full.
    pub(crate) fn bytes(&self, cpus: usize) -> u64 {
        let values = self.stride() as u64 * if self.kind.per_cpu() { cpus as u64 } else { 1 };
        let element = if self.kind.array() {
            values
        } else {
            // The order of their use has the keys twice more.
            let kept = if self.kind.forgets() { 3 } else { 1 };
            values + (u64::from(self.key) + OVERHEAD) * kept
        };
        element.saturating_mul(u64::from(self.entries))
    }

    /// Whether a map of the shape `other` may be where one of this was named, as
    /// `bpf_map_meta_equal` has it.
    pub(crate) fn takes(&self, other: &Self) -> bool {
        let same = |shape: &Self| (shape.kind, shape.key, shape.value, shape.flags);
        let free = !self.array() || self.flags & flag::INNER_MAP != 0;
        same(self) == same(other) && (free || self.entries == other.entries)
    }

    /// How far apart two values are.
    fn stride(&self) -> usize {
        (self.value as usize).next_multiple_of(8)
    }
}

#[derive(Debug)]
pub(crate) struct Map {
    pub(crate) id: u32,
    pub(crate) shape: Shape,
    cpus: usize,
    /// `BPF_MAP_FREEZE`: processes change it no more.
    pub(crate) frozen: Cell<bool>,
    store: Store,
    uses: RefCell<Uses>,
    /// How many prefixes there are of each length.
    lengths: RefCell<BTreeMap<u32, usize>>,
    /// The shape of the maps it has.
    pub(crate) inner: Option<Shape>,
}

impl Map {
    pub(crate) fn new(id: u32, shape: Shape, cpus: usize, inner: Option<Shape>) -> Self {
        let cpus = if shape.kind.per_cpu() { cpus } else { 1 };
        let store = if shape.kind.of_maps() {
            Store::Maps(RefCell::new(BTreeMap::new()))
        } else if shape.kind.array() {
            let bytes = vec![0; shape.stride() * cpus * shape.entries as usize];
            Store::Array(Rc::new(RefCell::new(bytes)))
        } else {
            Store::Hash(RefCell::new(BTreeMap::new()))
        };
        Self {
            id,
            shape,
            cpus,
            frozen: Cell::new(false),
            store,
            uses: RefCell::default(),
            lengths: RefCell::default(),
            inner,
        }
    }

    /// The bytes a process reads and writes of an element: its value, or that of every
    /// processor one after the other.
    pub(crate) fn outside(&self) -> usize {
        if self.shape.kind.per_cpu() {
            self.shape.stride() * self.cpus
        } else {
            self.shape.value as usize
        }
    }

    fn index(&self, key: &[u8]) -> Option<usize> {
        let index = u32::from_le_bytes(key.try_into().ok()?);
        (index < self.shape.entries).then_some(index as usize)
    }

    /// The value for `key` on the processor `cpu`, which a program uses.
    pub(super) fn find(&self, key: &[u8], cpu: usize) -> Option<Item> {
        let found = self.look(key, cpu)?;
        if self.shape.kind.forgets() {
            self.uses.borrow_mut().used(key);
        }
        Some(found)
    }

    fn look(&self, key: &[u8], cpu: usize) -> Option<Item> {
        let (bytes, first) = match &self.store {
            Store::Array(bytes) => (Rc::clone(bytes), self.index(key)? * self.cpus),
            Store::Hash(elements) if self.shape.kind == MapKind::Lpm => {
                let (length, _) = prefix(key)?;
                let (elements, lengths) = (elements.borrow(), self.lengths.borrow());
                let mut shorter = lengths.range(..=length).rev();
                let found = shorter.find_map(|(length, _)| elements.get(&cut(key, *length)));
                (Rc::clone(found?), 0)
            }
            Store::Hash(elements) => (Rc::clone(elements.borrow().get(key)?), 0),
            Store::Maps(_) => return None,
        };
        Some(Item {
            bytes,
            start: (first + cpu % self.cpus) * self.shape.stride(),
            size: self.shape.value as usize,
        })
    }

    /// The map for `key` of a map of maps.
    pub(super) fn map(&self, key: &[u8]) -> Option<Rc<Map>> {
        let Store::Maps(maps) = &self.store else {
            return None;
        };
        maps.borrow().get(key).cloned()
    }

    /// Gives `key` the map `map`, as a process does.
    ///
    /// # Errors
    /// Those of [`Self::write`], and `EINVAL` for a map of another shape.
    pub(crate) fn put(&self, key: &[u8], map: Rc<Map>, flags: u64) -> Result<(), Errno> {
        let Store::Maps(maps) = &self.store else {
            return Err(Errno::EINVAL);
        };
        if flags > EXIST {
            return Err(Errno::EINVAL);
        }
        if self.inner.is_none_or(|inner| !inner.takes(&map.shape)) {
            return Err(Errno::EINVAL);
        }
        let mut maps = maps.borrow_mut();
        let there = maps.contains_key(key);
        if self.shape.array() {
            self.index(key).ok_or(Errno::E2BIG)?;
            if flags == NOEXIST {
                return Err(Errno::EEXIST);
            }
        } else if there && flags == NOEXIST {
            return Err(Errno::EEXIST);
        } else if !there && flags == EXIST {
            return Err(Errno::ENOENT);
        } else if !there && maps.len() >= self.shape.entries as usize {
            return Err(Errno::E2BIG);
        }
        maps.insert(key.to_vec(), map);
        Ok(())
    }

    /// `BPF_MAP_LOOKUP_ELEM`; of a map of maps the id of the one that is there.
    pub(crate) fn read(&self, key: &[u8]) -> Result<Vec<u8>, Errno> {
        if self.shape.kind.of_maps() {
            let found = self.map(key).ok_or(Errno::ENOENT)?;
            return Ok(found.id.to_le_bytes().to_vec());
        }
        let item = self.look(key, 0).ok_or(Errno::ENOENT)?;
        let bytes = item.bytes.borrow();
        Ok(bytes[item.start..item.start + self.outside()].to_vec())
    }

    /// Gives `key` the value `value`, which is as long as [`Self::outside`] says, or with a
    /// `cpu` is the value of that one alone.
    ///
    /// # Errors
    /// `EINVAL` for a flag there is not, `E2BIG` when there is no room or no such index,
    /// `EEXIST` and `ENOENT` when the flags want the element not to be there, or to be.
    pub(crate) fn write(
        &self,
        key: &[u8],
        value: &[u8],
        flags: u64,
        cpu: Option<usize>,
    ) -> Result<(), Errno> {
        if flags > EXIST {
            return Err(Errno::EINVAL);
        }
        let place = |at: &Bytes, first: usize| {
            let start = (first + cpu.unwrap_or(0) % self.cpus) * self.shape.stride();
            at.borrow_mut()[start..start + value.len()].copy_from_slice(value);
        };
        match &self.store {
            Store::Array(bytes) => {
                let index = self.index(key).ok_or(Errno::E2BIG)?;
                if flags == NOEXIST {
                    return Err(Errno::EEXIST);
                }
                place(bytes, index * self.cpus);
            }
            Store::Maps(_) => return Err(Errno::EINVAL),
            Store::Hash(elements) => {
                let trie = self.shape.kind == MapKind::Lpm;
                let key = &if trie {
                    let (length, _) = prefix(key).ok_or(Errno::EINVAL)?;
                    cut(key, length)
                } else {
                    key.to_vec()
                };
                let mut elements = elements.borrow_mut();
                let full = elements.len() >= self.shape.entries as usize;
                if self.shape.kind.forgets() {
                    let mut uses = self.uses.borrow_mut();
                    let adds = !elements.contains_key(key) && flags != EXIST;
                    if let Some(oldest) = uses.oldest().filter(|_| adds && full) {
                        elements.remove(&oldest);
                        uses.gone(&oldest);
                    }
                }
                let known = elements.get(key);
                match known {
                    Some(_) if flags == NOEXIST => return Err(Errno::EEXIST),
                    None if flags == EXIST => return Err(Errno::ENOENT),
                    None if elements.len() >= self.shape.entries as usize => {
                        return Err(if trie { Errno::ENOSPC } else { Errno::E2BIG });
                    }
                    None if trie => {
                        let (length, _) = prefix(key).ok_or(Errno::EINVAL)?;
                        *self.lengths.borrow_mut().entry(length).or_default() += 1;
                    }
                    // One processor's value changes where it is; else the element is a new
                    // one, and who found the old has that.
                    Some(known) if cpu.is_some() && self.shape.kind.per_cpu() => {
                        place(known, 0);
                        if self.shape.kind.forgets() {
                            self.uses.borrow_mut().used(key);
                        }
                        return Ok(());
                    }
                    _ => {}
                }
                let fresh = vec![0; self.shape.stride() * self.cpus];
                let fresh = Rc::new(RefCell::new(fresh));
                place(&fresh, 0);
                elements.insert(key.clone(), fresh);
                if self.shape.kind.forgets() {
                    self.uses.borrow_mut().used(key);
                }
            }
        }
        Ok(())
    }

    /// `BPF_MAP_DELETE_ELEM`.
    ///
    /// # Errors
    /// `EINVAL` of an array, whose elements stay, `ENOENT` for one that is not there.
    pub(crate) fn remove(&self, key: &[u8]) -> Result<(), Errno> {
        let elements = match &self.store {
            Store::Array(_) => return Err(Errno::EINVAL),
            Store::Maps(maps) => {
                if self.shape.array() && self.index(key).is_none() {
                    return Err(Errno::E2BIG);
                }
                let gone = maps.borrow_mut().remove(key);
                return gone.map(|_| ()).ok_or(Errno::ENOENT);
            }
            Store::Hash(elements) => elements,
        };
        if self.shape.kind == MapKind::Lpm {
            let (length, _) = prefix(key).ok_or(Errno::EINVAL)?;
            let gone = elements.borrow_mut().remove(&cut(key, length));
            gone.ok_or(Errno::ENOENT)?;
            let mut lengths = self.lengths.borrow_mut();
            if let Some(left) = lengths.get_mut(&length) {
                *left -= 1;
                if *left == 0 {
                    lengths.remove(&length);
                }
            }
            return Ok(());
        }
        self.uses.borrow_mut().gone(key);
        let gone = elements.borrow_mut().remove(key);
        gone.map(|_| ()).ok_or(Errno::ENOENT)
    }

    /// `BPF_MAP_GET_NEXT_KEY`: the key after `key`, or the first when that is none there is.
    ///
    /// # Errors
    /// `ENOENT` after the last.
    pub(crate) fn next_key(&self, key: Option<&[u8]>) -> Result<Vec<u8>, Errno> {
        fn after<T>(all: &BTreeMap<Vec<u8>, T>, key: Option<&[u8]>) -> Result<Vec<u8>, Errno> {
            let from = match key {
                Some(key) if all.contains_key(key) => Bound::Excluded(key),
                _ => Bound::Unbounded,
            };
            let mut rest = all.range::<[u8], _>((from, Bound::Unbounded));
            rest.next().map(|(key, _)| key.clone()).ok_or(Errno::ENOENT)
        }
        match &self.store {
            _ if self.shape.array() => {
                let next = key
                    .and_then(|key| self.index(key))
                    .map_or(0, |index| index + 1);
                let next = u32::try_from(next).map_err(|_| Errno::ENOENT)?;
                if next == self.shape.entries {
                    return Err(Errno::ENOENT);
                }
                Ok(next.to_le_bytes().to_vec())
            }
            Store::Hash(elements) => after(&elements.borrow(), key),
            Store::Maps(maps) => after(&maps.borrow(), key),
            Store::Array(_) => Err(Errno::ENOENT),
        }
    }
}

/// The length of the prefix a key of a trie begins with, in bits, and the bytes it is of;
/// `None` for one that is longer than they are.
fn prefix(key: &[u8]) -> Option<(u32, &[u8])> {
    let (length, data) = key.split_first_chunk::<PREFIX>()?;
    let length = u32::from_le_bytes(*length);
    (length as usize <= data.len() * 8).then_some((length, data))
}

/// The key for the first `length` bits of that of `key`, without the others.
fn cut(key: &[u8], length: u32) -> Vec<u8> {
    let mut short = key.to_vec();
    short[..PREFIX].copy_from_slice(&length.to_le_bytes());
    let mut left = length;
    for byte in &mut short[PREFIX..] {
        // The first bits are the high ones.
        *byte &= !0xff_u8.checked_shr(left).unwrap_or(0);
        left = left.saturating_sub(8);
    }
    short
}
