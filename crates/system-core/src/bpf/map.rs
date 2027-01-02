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
}

impl MapKind {
    fn from_raw(raw: u32) -> Option<Self> {
        Some(match raw {
            1 => Self::Hash,
            2 => Self::Array,
            5 => Self::PerCpuHash,
            6 => Self::PerCpuArray,
            _ => return None,
        })
    }

    pub(crate) fn raw(self) -> u32 {
        match self {
            Self::Hash => 1,
            Self::Array => 2,
            Self::PerCpuHash => 5,
            Self::PerCpuArray => 6,
        }
    }

    fn array(self) -> bool {
        matches!(self, Self::Array | Self::PerCpuArray)
    }

    fn per_cpu(self) -> bool {
        matches!(self, Self::PerCpuHash | Self::PerCpuArray)
    }
}

/// `BPF_F_*` of a new map: memory for elements when they come, who may write by a descriptor,
/// and whether programs may.
pub(crate) mod flag {
    pub(crate) const NO_PREALLOC: u32 = 1;
    pub(crate) const RDONLY: u32 = 1 << 3;
    pub(crate) const WRONLY: u32 = 1 << 4;
    pub(crate) const RDONLY_PROG: u32 = 1 << 7;
    pub(crate) const WRONLY_PROG: u32 = 1 << 8;
}

/// `BPF_NOEXIST` and `BPF_EXIST`: an element is only made, or only changed.
const NOEXIST: u64 = 1;
const EXIST: u64 = 2;

/// `MAX_BPF_STACK`, the longest key of a hash table: a program has its keys on its stack.
const LONGEST_KEY: u32 = 512;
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
        let known = if kind.array() {
            rights
        } else {
            rights | flag::NO_PREALLOC
        };
        let both = |pair| flags & pair == pair;
        if flags & !known != 0
            || both(flag::RDONLY | flag::WRONLY)
            || both(flag::RDONLY_PROG | flag::WRONLY_PROG)
            || (key == 0 || value == 0 || entries == 0)
            || (kind.array() && key != 4)
        {
            return Err(Errno::EINVAL);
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
            values + u64::from(self.key) + OVERHEAD
        };
        element.saturating_mul(u64::from(self.entries))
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
}

impl Map {
    pub(crate) fn new(id: u32, shape: Shape, cpus: usize) -> Self {
        let cpus = if shape.kind.per_cpu() { cpus } else { 1 };
        let store = if shape.kind.array() {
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

    /// The value for `key` on the processor `cpu`.
    pub(super) fn find(&self, key: &[u8], cpu: usize) -> Option<Item> {
        let (bytes, first) = match &self.store {
            Store::Array(bytes) => (Rc::clone(bytes), self.index(key)? * self.cpus),
            Store::Hash(elements) => (Rc::clone(elements.borrow().get(key)?), 0),
        };
        Some(Item {
            bytes,
            start: (first + cpu % self.cpus) * self.shape.stride(),
            size: self.shape.value as usize,
        })
    }

    /// `BPF_MAP_LOOKUP_ELEM`.
    pub(crate) fn read(&self, key: &[u8]) -> Result<Vec<u8>, Errno> {
        let item = self.find(key, 0).ok_or(Errno::ENOENT)?;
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
            Store::Hash(elements) => {
                let mut elements = elements.borrow_mut();
                let known = elements.get(key);
                match known {
                    Some(_) if flags == NOEXIST => return Err(Errno::EEXIST),
                    None if flags == EXIST => return Err(Errno::ENOENT),
                    None if elements.len() >= self.shape.entries as usize => {
                        return Err(Errno::E2BIG);
                    }
                    // One processor's value changes where it is; else the element is a new
                    // one, and who found the old has that.
                    Some(known) if cpu.is_some() && self.shape.kind.per_cpu() => {
                        place(known, 0);
                        return Ok(());
                    }
                    _ => {}
                }
                let fresh = vec![0; self.shape.stride() * self.cpus];
                let fresh = Rc::new(RefCell::new(fresh));
                place(&fresh, 0);
                elements.insert(key.to_vec(), fresh);
            }
        }
        Ok(())
    }

    /// `BPF_MAP_DELETE_ELEM`.
    ///
    /// # Errors
    /// `EINVAL` of an array, whose elements stay, `ENOENT` for one that is not there.
    pub(crate) fn remove(&self, key: &[u8]) -> Result<(), Errno> {
        let Store::Hash(elements) = &self.store else {
            return Err(Errno::EINVAL);
        };
        let gone = elements.borrow_mut().remove(key);
        gone.map(|_| ()).ok_or(Errno::ENOENT)
    }

    /// `BPF_MAP_GET_NEXT_KEY`: the key after `key`, or the first when that is none there is.
    ///
    /// # Errors
    /// `ENOENT` after the last.
    pub(crate) fn next_key(&self, key: Option<&[u8]>) -> Result<Vec<u8>, Errno> {
        match &self.store {
            Store::Array(_) => {
                let next = key
                    .and_then(|key| self.index(key))
                    .map_or(0, |index| index + 1);
                let next = u32::try_from(next).map_err(|_| Errno::ENOENT)?;
                if next == self.shape.entries {
                    return Err(Errno::ENOENT);
                }
                Ok(next.to_le_bytes().to_vec())
            }
            Store::Hash(elements) => {
                let elements = elements.borrow();
                let after = match key {
                    Some(key) if elements.contains_key(key) => Bound::Excluded(key),
                    _ => Bound::Unbounded,
                };
                let mut rest = elements.range::<[u8], _>((after, Bound::Unbounded));
                rest.next().map(|(key, _)| key.clone()).ok_or(Errno::ENOENT)
            }
        }
    }
}
