//! The guest's address space: one flat span whose first page is never mapped.

/// The lowest address a guest may touch; below it is the null page.
pub const FLOOR: u64 = 4096;

/// Guest memory as `[0, size)` of host bytes at `base`. Addresses under [`FLOOR`] and past the
/// end fault; the host's `mmap` decides which of the rest the program was given.
#[derive(Debug)]
pub struct Memory {
    base: *mut u8,
    size: u64,
}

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
    /// nothing else reads or writes through a Rust reference while it is used.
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

    access!(read8, write8, u8);
    access!(read16, write16, u16);
    access!(read32, write32, u32);
    access!(read64, write64, u64);
}
