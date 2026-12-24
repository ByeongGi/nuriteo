//! The guest's address space: one flat span whose first page is never mapped.

use core::sync::atomic::{AtomicU32, AtomicU64};

/// The lowest address a guest may touch; below it is the null page.
pub const FLOOR: u64 = 4096;

/// Guest memory as `[0, size)` of host bytes at `base`. Addresses under [`FLOOR`] and past the
/// end fault; the host's `mmap` decides which of the rest the program was given.
#[derive(Debug)]
pub struct Memory {
    base: *mut u8,
    size: u64,
}

// SAFETY: the bytes are the guest's. Its harts run on several host threads and reach them only
// through raw pointers and atomics, never through a Rust reference; two harts that race on a
// plain load and store are the guest program's own data race, as on hardware.
unsafe impl Send for Memory {}
// SAFETY: as for `Send`.
unsafe impl Sync for Memory {}

/// The guest address an access faulted at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fault(pub u64);

macro_rules! access {
    ($read:ident, $write:ident, $ty:ty) => {
        /// Reads a little-endian value, or faults.
        #[inline(always)]
        pub fn $read(&self, addr: u64) -> Result<$ty, Fault> {
            let at = self.at(addr, size_of::<$ty>() as u64)?;
            // SAFETY: `at` checked that the span lies inside the allocation; the read is unaligned.
            Ok(<$ty>::from_le(unsafe { at.cast::<$ty>().read_unaligned() }))
        }

        /// Writes a little-endian value, or faults.
        #[inline(always)]
        pub fn $write(&self, addr: u64, value: $ty) -> Result<(), Fault> {
            let at = self.at(addr, size_of::<$ty>() as u64)?;
            // SAFETY: as for the read; the memory is the guest's alone, with no Rust references into it.
            unsafe { at.cast::<$ty>().write_unaligned(value.to_le()) };
            Ok(())
        }
    };
}

impl Memory {
    /// Guest memory over `size` bytes at `base`.
    ///
    /// # Safety
    ///
    /// `base` must point at `size` readable and writable bytes that outlive the value and that
    /// nothing else reads or writes through a Rust reference while it is used. `base` must be
    /// aligned to 8 bytes for the atomic instructions.
    #[must_use]
    pub const unsafe fn new(base: *mut u8, size: u64) -> Self {
        Self { base, size }
    }

    /// Bytes of address space.
    #[must_use]
    pub const fn size(&self) -> u64 {
        self.size
    }

    #[inline(always)]
    fn at(&self, addr: u64, len: u64) -> Result<*mut u8, Fault> {
        // One compare covers the null page, the end, and wrap-around.
        if addr.wrapping_sub(FLOOR) > self.size.wrapping_sub(FLOOR + len) || self.size < FLOOR + len
        {
            return Err(Fault(addr));
        }
        // SAFETY: `addr + len <= size`, inside the allocation `new` was given.
        Ok(unsafe { self.base.add(addr as usize) })
    }

    /// The 32-bit word at `addr` for an atomic instruction; an unaligned address faults, as the
    /// A extension lets it.
    #[inline(always)]
    pub fn atomic32(&self, addr: u64) -> Result<&AtomicU32, Fault> {
        if !addr.is_multiple_of(4) {
            return Err(Fault(addr));
        }
        // SAFETY: inside the allocation and aligned; the guest's memory is only ever read and
        // written through raw pointers and atomics, which may race.
        Ok(unsafe { &*self.at(addr, 4)?.cast() })
    }

    /// The 64-bit word at `addr` for an atomic instruction.
    #[inline(always)]
    pub fn atomic64(&self, addr: u64) -> Result<&AtomicU64, Fault> {
        if !addr.is_multiple_of(8) {
            return Err(Fault(addr));
        }
        // SAFETY: as for `atomic32`.
        Ok(unsafe { &*self.at(addr, 8)?.cast() })
    }

    access!(read8, write8, u8);
    access!(read16, write16, u16);
    access!(read32, write32, u32);
    access!(read64, write64, u64);
}
