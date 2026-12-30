//! The guest's address space: one flat span whose first page is never mapped, and past it a
//! window on the memory that processes share.
//!
//! The span is the process's own. What a program shares with other processes is in another
//! memory, which this code reaches only through the functions of [`far`]: the host's, over a
//! memory every process of the machine has. A guest address from [`WINDOW`] on is an offset
//! into that memory, and the host says page by page which of it the process was given.

use core::ptr::null_mut;
use core::sync::atomic::Ordering::Relaxed;
use core::sync::atomic::{AtomicPtr, AtomicU32, AtomicU64};

/// The guest address of the first byte of the shared memory.
pub const WINDOW: u64 = 1 << 36;
/// Bytes of the shared memory.
pub const WINDOW_SIZE: u64 = 1 << 30;
/// Bytes of a page of the shared memory: what the host gives a process, or does not.
const WINDOW_PAGE: u64 = 4096;

/// The shared memory by offset, on a host that runs this as WebAssembly: its imports.
#[cfg(target_arch = "wasm32")]
mod far {
    #[link(wasm_import_module = "far")]
    unsafe extern "C" {
        pub safe fn load8(at: u32) -> u32;
        pub safe fn load16(at: u32) -> u32;
        pub safe fn load32(at: u32) -> u32;
        pub safe fn load64(at: u32) -> u64;
        pub safe fn store8(at: u32, value: u32);
        pub safe fn store16(at: u32, value: u32);
        pub safe fn store32(at: u32, value: u32);
        pub safe fn store64(at: u32, value: u64);
        /// The 32 bits at an aligned offset, read as an atomic instruction reads them.
        pub safe fn aload32(at: u32) -> u32;
        pub safe fn aload64(at: u32) -> u64;
        /// Stores `new` when the word holds `old`; returns what it held.
        pub safe fn cas32(at: u32, old: u32, new: u32) -> u32;
        pub safe fn cas64(at: u32, old: u64, new: u64) -> u64;
    }
}

/// The shared memory by offset, elsewhere: the bytes [`far::set`] was given, for tests.
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::cast_possible_truncation)]
pub(crate) mod far {
    use core::ptr::null_mut;
    use core::sync::atomic::Ordering::SeqCst;
    use core::sync::atomic::{AtomicPtr, AtomicU32, AtomicU64};

    static ARENA: AtomicPtr<u8> = AtomicPtr::new(null_mut());

    /// Makes `arena` the shared memory.
    ///
    /// # Safety
    ///
    /// `arena` must point at [`super::WINDOW_SIZE`] readable and writable bytes, aligned to 8,
    /// that live as long as anything runs.
    #[cfg(test)]
    pub(crate) unsafe fn set(arena: *mut u8) {
        ARENA.store(arena, SeqCst);
    }

    fn at<T>(at: u32) -> *mut T {
        // SAFETY: the caller of `set` gave the whole window, and `at` is inside it.
        unsafe { ARENA.load(SeqCst).add(at as usize).cast() }
    }

    macro_rules! plain {
        ($load:ident, $store:ident, $ty:ty, $as:ty) => {
            pub(crate) fn $load(offset: u32) -> $as {
                // SAFETY: inside the window; the read is unaligned.
                <$as>::from(<$ty>::from_le(unsafe {
                    at::<$ty>(offset).read_unaligned()
                }))
            }

            pub(crate) fn $store(offset: u32, value: $as) {
                // SAFETY: as for the read.
                unsafe { at::<$ty>(offset).write_unaligned((value as $ty).to_le()) };
            }
        };
    }

    plain!(load8, store8, u8, u32);
    plain!(load16, store16, u16, u32);
    plain!(load32, store32, u32, u32);
    plain!(load64, store64, u64, u64);

    pub(crate) fn aload32(offset: u32) -> u32 {
        // SAFETY: inside the window and aligned, which the caller checked.
        unsafe { &*at::<AtomicU32>(offset) }.load(SeqCst)
    }

    pub(crate) fn aload64(offset: u32) -> u64 {
        // SAFETY: as for `aload32`.
        unsafe { &*at::<AtomicU64>(offset) }.load(SeqCst)
    }

    pub(crate) fn cas32(offset: u32, old: u32, new: u32) -> u32 {
        // SAFETY: as for `aload32`.
        let cell = unsafe { &*at::<AtomicU32>(offset) };
        cell.compare_exchange(old, new, SeqCst, SeqCst)
            .unwrap_or_else(|held| held)
    }

    pub(crate) fn cas64(offset: u32, old: u64, new: u64) -> u64 {
        // SAFETY: as for `aload32`.
        let cell = unsafe { &*at::<AtomicU64>(offset) };
        cell.compare_exchange(old, new, SeqCst, SeqCst)
            .unwrap_or_else(|held| held)
    }
}

/// The lowest address a guest may touch; below it is the null page.
pub const FLOOR: u64 = 4096;

/// Guest memory as `[0, size)` of host bytes at `base`. Addresses under [`FLOOR`] and past the
/// end fault; the host's `mmap` decides which of the rest the program was given.
#[derive(Debug)]
pub struct Memory {
    base: *mut u8,
    /// Read at every access and moved by the host alone, which only ever makes it larger.
    size: AtomicU64,
    /// One bit for each page of the window: set for those the process was given. Null until
    /// it is given the first.
    held: AtomicPtr<u8>,
    /// A bit for each page of the memory: set when the program may not read the page.
    guard: AtomicPtr<u8>,
}

/// A word of the shared memory an atomic instruction is for.
#[derive(Debug, Clone, Copy)]
pub struct FarCell {
    at: u32,
    wide: bool,
}

impl FarCell {
    /// The word; a 32-bit one as its 32 bits.
    #[must_use]
    pub fn load(self) -> u64 {
        if self.wide {
            far::aload64(self.at)
        } else {
            u64::from(far::aload32(self.at))
        }
    }

    /// Stores `new` when the word holds `old`, and says whether it did.
    #[must_use]
    #[allow(clippy::cast_possible_truncation)]
    pub fn replace(self, old: u64, new: u64) -> bool {
        if self.wide {
            far::cas64(self.at, old, new) == old
        } else {
            far::cas32(self.at, old as u32, new as u32) == old as u32
        }
    }

    /// Replaces the word by `change` of it, as one step, and returns what it held.
    pub fn update(self, change: impl Fn(u64) -> u64) -> u64 {
        loop {
            let old = self.load();
            if self.replace(old, change(old)) {
                return old;
            }
        }
    }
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
    ($read:ident, $write:ident, $ty:ty, $load:ident, $store:ident) => {
        /// Reads a little-endian value, or faults.
        #[inline(always)]
        #[allow(clippy::cast_possible_truncation)]
        pub fn $read(&self, addr: u64) -> Result<$ty, Fault> {
            let Ok(at) = self.at(addr, size_of::<$ty>() as u64) else {
                return Ok(far::$load(self.far(addr, size_of::<$ty>() as u64)?) as $ty);
            };
            // SAFETY: `at` checked that the span lies inside the allocation; the read is unaligned.
            Ok(<$ty>::from_le(unsafe { at.cast::<$ty>().read_unaligned() }))
        }

        /// Writes a little-endian value, or faults.
        #[inline(always)]
        pub fn $write(&self, addr: u64, value: $ty) -> Result<(), Fault> {
            let Ok(at) = self.at(addr, size_of::<$ty>() as u64) else {
                far::$store(self.far(addr, size_of::<$ty>() as u64)?, value.into());
                return Ok(());
            };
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
        Self {
            base,
            size: AtomicU64::new(size),
            held: AtomicPtr::new(null_mut()),
            guard: AtomicPtr::new(null_mut()),
        }
    }

    /// Makes the memory `size` bytes, for a program that maps more than it had. Every hart sees
    /// it at its next access that follows, in the program's own order, the call that mapped.
    ///
    /// # Safety
    ///
    /// The bytes at `base` up to `size` must be what [`Memory::new`] asks of them, and `size`
    /// no less than it was.
    pub unsafe fn resize(&self, size: u64) {
        self.size.store(size, Relaxed);
    }

    /// Where the number of bytes is kept: what a host reads that may have been told an old one.
    #[must_use]
    pub const fn size_cell(&self) -> &AtomicU64 {
        &self.size
    }

    /// From now on bit `n` of `guard` says that page `n` of the memory may not be read.
    ///
    /// # Safety
    ///
    /// `guard` must point at a bit for every page of the memory, readable for as long as the
    /// value is used. The host may change them meanwhile.
    pub unsafe fn guard(&self, guard: *mut u8) {
        self.guard.store(guard, Relaxed);
    }

    /// What a load does whose result goes nowhere: it is there for the fault alone, as the
    /// poll of a runtime that stops its threads by taking a page away. The memory has no page
    /// protection of its own, so only such a load looks whether the page may be read; a load
    /// that keeps its result reads the page whatever the program made of it.
    #[cold]
    #[inline(never)]
    #[allow(clippy::cast_possible_truncation)]
    pub fn probe(&self, addr: u64) -> Result<(), Fault> {
        let guard = self.guard.load(Relaxed);
        if guard.is_null() || addr >= self.size() {
            return Ok(());
        }
        let page = addr / WINDOW_PAGE;
        // SAFETY: `guard` was given a bit for every page below `size`.
        let bits = unsafe { guard.add((page / 8) as usize).read() };
        if bits & (1 << (page % 8)) == 0 {
            Ok(())
        } else {
            Err(Fault(addr))
        }
    }

    /// From now on `held` says which pages of the window the process was given: bit `n` of it
    /// for page `n`.
    ///
    /// # Safety
    ///
    /// `held` must point at a bit for every page of the window, readable for as long as the
    /// value is used. The host may change them meanwhile.
    pub unsafe fn share(&self, held: *mut u8) {
        self.held.store(held, Relaxed);
    }

    /// Where in the shared memory the `len` bytes at `addr` are, when the process was given
    /// every page of them.
    #[cold]
    #[inline(never)]
    #[allow(clippy::cast_possible_truncation)]
    fn far(&self, addr: u64, len: u64) -> Result<u32, Fault> {
        let offset = addr.wrapping_sub(WINDOW);
        let held = self.held.load(Relaxed);
        if held.is_null() || offset >= WINDOW_SIZE || WINDOW_SIZE - offset < len {
            return Err(Fault(addr));
        }
        // An access is at most eight bytes: on one page, or on two that follow each other.
        for page in [offset / WINDOW_PAGE, (offset + len - 1) / WINDOW_PAGE] {
            // SAFETY: `share` was given a bit for every page of the window.
            let bits = unsafe { held.add((page / 8) as usize).read() };
            if bits & (1 << (page % 8)) == 0 {
                return Err(Fault(addr));
            }
        }
        Ok(offset as u32)
    }

    /// Whether the `len` bytes at `addr`, at most eight, are of the shared memory and the
    /// process was given them.
    #[must_use]
    pub fn shares(&self, addr: u64, len: u64) -> bool {
        self.far(addr, len).is_ok()
    }

    /// The word of the shared memory at `addr` for an atomic instruction, 64 bits `wide` or
    /// 32; an unaligned address faults.
    pub fn far_cell(&self, addr: u64, wide: bool) -> Result<FarCell, Fault> {
        let len = if wide { 8 } else { 4 };
        if !addr.is_multiple_of(len) {
            return Err(Fault(addr));
        }
        Ok(FarCell {
            at: self.far(addr, len)?,
            wide,
        })
    }

    /// Bytes of address space.
    #[must_use]
    pub fn size(&self) -> u64 {
        // WebAssembly has no atomic load weaker than sequentially consistent, and one of those
        // at every access is a twentieth of the interpreter's time in a loop over memory. There
        // a plain load does. The size is less than 4 GiB, so the half of it that changes is one
        // word, which cannot tear. A hart that reads an old size faults, and the host tries again.
        #[cfg(target_arch = "wasm32")]
        // SAFETY: the word is this structure's own, and aligned.
        return unsafe { self.size.as_ptr().read_volatile() };
        #[cfg(not(target_arch = "wasm32"))]
        self.size.load(Relaxed)
    }

    #[inline(always)]
    fn at(&self, addr: u64, len: u64) -> Result<*mut u8, Fault> {
        let size = self.size();
        // One compare covers the null page, the end, and wrap-around.
        if addr.wrapping_sub(FLOOR) > size.wrapping_sub(FLOOR + len) || size < FLOOR + len {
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

    access!(read8, write8, u8, load8, store8);
    access!(read16, write16, u16, load16, store16);
    access!(read32, write32, u32, load32, store32);
    access!(read64, write64, u64, load64, store64);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Cpu, Exit, Tables};

    const PAGE: u64 = WINDOW_PAGE;
    const CODE: u64 = 0x1000;

    #[test]
    fn only_a_load_that_discards_its_result_looks_at_the_pages_taken_away() {
        let mut own = vec![0u64; 0x800];
        // Page 2 may not be read.
        let mut taken = [0b0100u8];
        // SAFETY: `own` outlives `memory`.
        let memory = unsafe { Memory::new(own.as_mut_ptr().cast(), 0x4000) };
        let at = 2 * PAGE + 16;
        assert_eq!(memory.probe(at), Ok(()), "before any page is taken away");
        // SAFETY: lives to the end of the test, and has a bit for each of the four pages.
        unsafe { memory.guard(taken.as_mut_ptr()) };
        assert_eq!(memory.probe(at), Err(Fault(at)));
        assert_eq!(memory.probe(PAGE + 16), Ok(()));
        assert_eq!(
            memory.probe(0x4000),
            Ok(()),
            "past the end is the load's to fault at"
        );
        // A load that keeps its result, and a store, go through.
        assert_eq!(memory.write64(at, 7), Ok(()));
        assert_eq!(memory.read64(at), Ok(7));

        // `lwu zero, 16(a0)` faults at the page; `lwu a1, 16(a0)` reads it.
        let tables = Tables::new();
        let mut cpu = Cpu::default();
        memory.write32(CODE, 0x0105_6003).expect("code");
        memory.write32(CODE + 4, 0x0105_6583).expect("code");
        cpu.pc = CODE;
        cpu.x[10] = 2 * PAGE;
        assert_eq!(cpu.run(&memory, &tables, 2), Exit::Fault);
        assert_eq!((cpu.pc, cpu.fault), (CODE, at));
        cpu.pc = CODE + 4;
        assert_eq!(cpu.run(&memory, &tables, 1), Exit::Budget);
        assert_eq!(cpu.x[11], 7);
        // Given back: the bit the machine looks at is cleared in place.
        // SAFETY: the pointer `guard` was given, still live.
        unsafe { taken.as_mut_ptr().write(0) };
        cpu.pc = CODE;
        assert_eq!(cpu.run(&memory, &tables, 1), Exit::Budget);
    }

    /// One test, since the shared memory of a test run is one.
    #[test]
    fn the_window_reaches_only_the_pages_the_process_holds() {
        let mut own = vec![0u64; 0x800];
        let mut arena = vec![0u64; 4 * PAGE as usize / 8];
        // Pages 1 and 2 of the window are held; 0 and 3 are not.
        let mut held = [0b0110u8];
        // SAFETY: `own` outlives `memory`.
        let memory = unsafe { Memory::new(own.as_mut_ptr().cast(), 0x4000) };
        let at = WINDOW + PAGE + 8;
        assert_eq!(memory.read64(at), Err(Fault(at)), "before any page is held");
        // SAFETY: both live to the end of the test, and the bits cover the pages of `arena`.
        unsafe {
            far::set(arena.as_mut_ptr().cast());
            memory.share(held.as_mut_ptr());
        }
        assert_eq!(memory.write64(at, 0x1122_3344_5566_7788), Ok(()));
        assert_eq!(memory.read64(at), Ok(0x1122_3344_5566_7788));
        assert_eq!(memory.read8(at + 1), Ok(0x77));
        assert_eq!(memory.read16(at + 2), Ok(0x5566));
        assert_eq!(memory.read32(at + 4), Ok(0x1122_3344));
        assert_eq!(arena[(PAGE as usize + 8) / 8], 0x1122_3344_5566_7788);
        // Across two pages that are held, and across one that is and one that is not.
        let across = WINDOW + 2 * PAGE - 3;
        assert_eq!(memory.write64(across, u64::MAX), Ok(()));
        assert_eq!(memory.read64(across), Ok(u64::MAX));
        let out = WINDOW + 3 * PAGE - 3;
        assert_eq!(memory.write64(out, 1), Err(Fault(out)));
        assert_eq!(memory.read8(WINDOW), Err(Fault(WINDOW)));
        assert_eq!(
            memory.read8(WINDOW + 3 * PAGE),
            Err(Fault(WINDOW + 3 * PAGE))
        );
        let end = WINDOW + WINDOW_SIZE;
        assert_eq!(memory.read8(end), Err(Fault(end)));
        assert_eq!(memory.far_cell(at + 2, false).err(), Some(Fault(at + 2)));

        // amoadd.w x3,x2,(x1); lr.d x4,(x1); sc.d x5,x2,(x1); amominu.d x6,x2,(x1); ecall
        let amo = |funct5: u32, rs2: u32, wide: u32, rd: u32| {
            (funct5 << 27) | (rs2 << 20) | (1 << 15) | ((2 + wide) << 12) | (rd << 7) | 0x2f
        };
        let program = [
            amo(0, 2, 0, 3),
            amo(2, 0, 1, 4),
            amo(3, 2, 1, 5),
            amo(24, 2, 1, 6),
            0x73,
        ];
        for (index, word) in program.iter().enumerate() {
            memory
                .write32(CODE + index as u64 * 4, *word)
                .expect("code");
        }
        let word = WINDOW + PAGE + 64;
        memory.write64(word, 0xffff_ffff).expect("held");
        let mut cpu = Cpu::new();
        cpu.pc = CODE;
        cpu.x[1] = word;
        cpu.x[2] = 5;
        assert_eq!(cpu.run(&memory, &Tables::new(), 100), Exit::Ecall);
        assert_eq!(cpu.x[3], u64::MAX, "the old 32 bits, sign-extended");
        assert_eq!(cpu.x[4], 4, "what the add left");
        assert_eq!(cpu.x[5], 0, "the store went through");
        assert_eq!(cpu.x[6], 5, "what the store left");
        assert_eq!(memory.read64(word), Ok(5));
        // An atomic instruction on a page that is not held faults, as a load does.
        cpu.pc = CODE;
        cpu.x[1] = WINDOW + 3 * PAGE;
        assert_eq!(cpu.run(&memory, &Tables::new(), 100), Exit::Fault);
        assert_eq!(cpu.fault, WINDOW + 3 * PAGE);
    }
}
