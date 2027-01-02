//! The guest's address space: one flat span, and past it a window on the memory that processes
//! share. For every page of both there is a byte that says what the program may do there
//! ([`access`]), which the host keeps and every access looks at before it does anything.
//!
//! The span is the process's own. What a program shares with other processes is in another
//! memory, which this code reaches only through the functions of [`far`]: the host's, over a
//! memory every process of the machine has. A guest address from [`WINDOW`] on is an offset
//! into that memory.

use core::sync::atomic::{AtomicU32, AtomicU64};

/// The guest address of the first byte of the shared memory.
pub const WINDOW: u64 = 1 << 36;
/// Bytes of the shared memory.
pub const WINDOW_SIZE: u64 = 1 << 30;
/// Bytes of a page: what the host gives a program access to, or does not.
pub const PAGE: u64 = 4096;
/// Bytes of a cache block, as `riscv_hwprobe` reports them: what `cbo.zero` zeroes.
pub const BLOCK: u64 = 64;
/// Pages a process's own space may have, which are all that 32 bits address.
pub const OWN_PAGES: usize = 1 << 20;
/// Pages of the shared memory.
pub const WINDOW_PAGES: usize = (WINDOW_SIZE / PAGE) as usize;

/// What the byte of a page says.
pub mod access {
    /// The page may be read.
    pub const READ: u8 = 1;
    /// It may be written.
    pub const WRITE: u8 = 2;
    /// Instructions may be fetched from it.
    pub const EXEC: u8 = 4;
    /// It and the page after it may be read: an access that starts here may run on.
    pub const READ_ON: u8 = 8;
    /// It and the page after it may be written.
    pub const WRITE_ON: u8 = 16;

    /// Makes `what` of [`READ`], [`WRITE`] and [`EXEC`] the access to `pages` of `table`, as a
    /// host does, and keeps the two other bits right there and on the page before.
    pub fn set(table: &mut [u8], pages: core::ops::Range<usize>, what: u8) {
        table[pages.clone()].fill(what);
        for page in pages.start.saturating_sub(1)..pages.end {
            let here = table[page] & (READ | WRITE | EXEC);
            let after = table.get(page + 1).copied().unwrap_or(0);
            table[page] = here | ((here & after & (READ | WRITE)) << 3);
        }
    }
}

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

/// Guest memory: host bytes at `base`, of which the program reaches the pages it was given.
#[derive(Debug)]
pub struct Memory {
    base: *mut u8,
    /// What the program may do with each of the [`OWN_PAGES`] pages at `base`.
    own: *const u8,
    /// The same for the [`WINDOW_PAGES`] of the window.
    window: *const u8,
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
            match self.at::<{ access::READ }>(addr, size_of::<$ty>() as u64)? {
                // SAFETY: the host gave the program these bytes; the read is unaligned.
                Place::Own(at) => Ok(<$ty>::from_le(unsafe { at.cast::<$ty>().read_unaligned() })),
                Place::Far(at) => Ok(far::$load(at) as $ty),
            }
        }

        /// Writes a little-endian value, or faults with nothing written.
        #[inline(always)]
        pub fn $write(&self, addr: u64, value: $ty) -> Result<(), Fault> {
            match self.at::<{ access::WRITE }>(addr, size_of::<$ty>() as u64)? {
                // SAFETY: as for the read; the memory is the guest's alone, with no Rust references into it.
                Place::Own(at) => unsafe { at.cast::<$ty>().write_unaligned(value.to_le()) },
                Place::Far(at) => far::$store(at, value.into()),
            }
            Ok(())
        }
    };
}

/// Where the bytes of an access are: in the process's own memory, or at an offset of the shared one.
enum Place {
    Own(*mut u8),
    Far(u32),
}

/// The byte of page `page` of a table.
///
/// # Safety
///
/// The table must have that page.
#[inline(always)]
unsafe fn flags(table: *const u8, page: usize) -> u8 {
    // Another thread's `mprotect` may change it meanwhile. WebAssembly has no atomic load weaker
    // than sequentially consistent, which would cost the interpreter a twentieth of its time;
    // a byte cannot tear, and what orders it is the system call that changed it.
    // SAFETY: the caller's contract.
    unsafe { table.add(page).read_volatile() }
}

impl Memory {
    /// Guest memory at `base`, of which `own` says page by page what the program may do with it,
    /// and `window` the same of the shared memory (see [`access`]).
    ///
    /// # Safety
    ///
    /// `own` must point at [`OWN_PAGES`] bytes and `window` at [`WINDOW_PAGES`], readable for as
    /// long as the value is used. The bytes at `base` of every page that `own` gives any access
    /// to must be readable and writable while it does, and nothing else may read or write them
    /// through a Rust reference. `base` must be aligned to 8 bytes for the atomic instructions.
    #[must_use]
    pub const unsafe fn new(base: *mut u8, own: *const u8, window: *const u8) -> Self {
        Self { base, own, window }
    }

    /// The `len` bytes at `addr`, at most a page of them, when the program may do with them all
    /// what `NEED` says, one of the bits of [`access`].
    #[inline(always)]
    fn at<const NEED: u8>(&self, addr: u64, len: u64) -> Result<Place, Fault> {
        let page = addr / PAGE;
        if page < OWN_PAGES as u64 {
            // The bit that covers the next page too, where there may be one.
            let bit = if len == 1 { NEED } else { NEED << 3 };
            // SAFETY: `own` has every such page.
            if unsafe { flags(self.own, page as usize) } & bit != 0 {
                // SAFETY: the host gave the program these bytes.
                return Ok(Place::Own(unsafe { self.base.add(addr as usize) }));
            }
        }
        self.edge(addr, len, NEED)
    }

    /// As [`Self::at`], for what its one look does not settle: the last page of a run of them,
    /// the shared memory, and the faults.
    #[cold]
    #[inline(never)]
    #[allow(clippy::cast_possible_truncation)]
    fn edge(&self, addr: u64, len: u64, need: u8) -> Result<Place, Fault> {
        let (table, pages, start) = if addr >= WINDOW {
            (self.window, WINDOW_PAGES as u64, addr - WINDOW)
        } else {
            (self.own, OWN_PAGES as u64, addr)
        };
        let (first, last) = (start / PAGE, (start + (len - 1)) / PAGE);
        for page in [first, last] {
            // SAFETY: the table has `pages` of them.
            if page >= pages || unsafe { flags(table, page as usize) } & need == 0 {
                // The first byte that is not there: of a later page, its start.
                let skipped = if page == first {
                    0
                } else {
                    page * PAGE - start
                };
                return Err(Fault(addr + skipped));
            }
        }
        Ok(if addr >= WINDOW {
            Place::Far(start as u32)
        } else {
            // SAFETY: the host gave the program these bytes.
            Place::Own(unsafe { self.base.add(addr as usize) })
        })
    }

    /// Whether the `len` bytes at `addr`, at most a page of them, are of the shared memory and
    /// the program may read them, or `write` them.
    #[must_use]
    pub fn shares(&self, addr: u64, len: u64, write: bool) -> bool {
        let need = if write { access::WRITE } else { access::READ };
        matches!(self.edge(addr, len, need), Ok(Place::Far(_)))
    }

    /// `cbo.zero`: zeroes the [`BLOCK`] `addr` is in, which is on one page, so it is all done or
    /// faults, at the start of the block.
    #[cold]
    #[inline(never)]
    pub fn zero_block(&self, addr: u64) -> Result<(), Fault> {
        let block = addr & !(BLOCK - 1);
        for at in (block..block + BLOCK).step_by(8) {
            self.write64(at, 0)?;
        }
        Ok(())
    }

    /// `cbo.clean` and `cbo.flush`: nothing to do in a memory without caches, but to fault where
    /// the program may neither read nor write.
    #[cold]
    #[inline(never)]
    pub fn manage_block(&self, addr: u64) -> Result<(), Fault> {
        if self.at::<{ access::READ }>(addr, 1).is_ok() {
            return Ok(());
        }
        self.at::<{ access::WRITE }>(addr, 1).map(|_| ())
    }

    /// The instruction at `pc`, or its low half when that is one: what is above a 16-bit
    /// instruction is not part of it. `pc` is even.
    #[inline(always)]
    pub fn fetch(&self, pc: u64) -> Result<u32, Fault> {
        let page = pc / PAGE;
        // SAFETY: `own` has every such page.
        if page < OWN_PAGES as u64
            && pc % PAGE <= PAGE - 4
            && unsafe { flags(self.own, page as usize) } & access::EXEC != 0
        {
            // SAFETY: the host gave the program these bytes, all on one page.
            return Ok(u32::from_le(unsafe {
                self.base.add(pc as usize).cast::<u32>().read_unaligned()
            }));
        }
        self.fetch_edge(pc)
    }

    /// As [`Self::fetch`], for an instruction in shared memory or at the end of a page. One of
    /// 32 bits may have its second half on the next, and the fault is then at that half.
    #[cold]
    #[inline(never)]
    fn fetch_edge(&self, pc: u64) -> Result<u32, Fault> {
        let half = |at: u64| {
            Ok(match self.edge(at, 2, access::EXEC)? {
                // SAFETY: the host gave the program these bytes.
                Place::Own(at) => {
                    u32::from(u16::from_le(unsafe { at.cast::<u16>().read_unaligned() }))
                }
                Place::Far(at) => far::load16(at),
            })
        };
        let low = half(pc)?;
        Ok(if low & 3 == 3 {
            low | half(pc + 2)? << 16
        } else {
            low
        })
    }

    /// The word of the shared memory at `addr` for an atomic instruction, 64 bits `wide` or
    /// 32, that only reads it or `write`s; an unaligned address faults.
    pub fn far_cell(&self, addr: u64, wide: bool, write: bool) -> Result<FarCell, Fault> {
        let len = if wide { 8 } else { 4 };
        if !addr.is_multiple_of(len) {
            return Err(Fault(addr));
        }
        match self.edge(addr, len, if write { access::WRITE } else { access::READ })? {
            Place::Far(at) => Ok(FarCell { at, wide }),
            Place::Own(_) => Err(Fault(addr)),
        }
    }

    /// The `len` bytes at `addr` for an atomic instruction that only reads them or `write`s.
    #[inline(always)]
    fn cell(&self, addr: u64, len: u64, write: bool) -> Result<*mut u8, Fault> {
        if !addr.is_multiple_of(len) {
            return Err(Fault(addr));
        }
        // Aligned, it is on one page: the bit for that page alone is enough.
        let need = if write { access::WRITE } else { access::READ };
        let page = addr / PAGE;
        // SAFETY: `own` has every such page.
        if page >= OWN_PAGES as u64 || unsafe { flags(self.own, page as usize) } & need == 0 {
            return Err(Fault(addr));
        }
        // SAFETY: the host gave the program these bytes.
        Ok(unsafe { self.base.add(addr as usize) })
    }

    /// The 32-bit word at `addr` for an atomic instruction that only reads it (`lr`) or `write`s;
    /// an unaligned address faults, as the A extension lets it.
    #[inline(always)]
    pub fn atomic32(&self, addr: u64, write: bool) -> Result<&AtomicU32, Fault> {
        // SAFETY: inside the guest's memory and aligned; that is only ever read and written
        // through raw pointers and atomics, which may race.
        Ok(unsafe { &*self.cell(addr, 4, write)?.cast() })
    }

    /// The 64-bit word at `addr` for an atomic instruction.
    #[inline(always)]
    pub fn atomic64(&self, addr: u64, write: bool) -> Result<&AtomicU64, Fault> {
        // SAFETY: as for `atomic32`.
        Ok(unsafe { &*self.cell(addr, 8, write)?.cast() })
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

    const CODE: u64 = 0x1000;

    /// Tables that give no access to anything.
    fn tables() -> (Vec<u8>, Vec<u8>) {
        (vec![0; OWN_PAGES], vec![0; WINDOW_PAGES])
    }

    const RW: u8 = access::READ | access::WRITE;

    #[test]
    fn an_access_is_made_whole_or_not_at_all() {
        let mut own = vec![0u64; 0x1000];
        let (mut pages, window) = tables();
        // Page 1 is written, 2 only read, 3 written, 4 nothing, 5 only run, 6 written.
        for (page, what) in [
            (1, RW),
            (2, access::READ),
            (3, RW),
            (5, access::EXEC),
            (6, RW),
        ] {
            access::set(&mut pages, page..page + 1, what);
        }
        // SAFETY: all three outlive `memory`, and the tables are changed no more.
        let memory =
            unsafe { Memory::new(own.as_mut_ptr().cast(), pages.as_ptr(), window.as_ptr()) };
        assert_eq!(memory.read8(8), Err(Fault(8)), "the null page");
        assert_eq!(memory.write64(PAGE + 8, 7), Ok(()));
        assert_eq!(
            memory.write8(2 * PAGE - 1, 7),
            Ok(()),
            "the last byte of it"
        );
        assert_eq!(memory.read64(2 * PAGE - 4), Ok(7 << 24), "on into the next");
        // A store across the boundary is at fault where the second page starts, and stores nothing.
        assert_eq!(memory.write64(2 * PAGE - 4, u64::MAX), Err(Fault(2 * PAGE)));
        assert_eq!(memory.read64(2 * PAGE - 4), Ok(7 << 24));
        assert_eq!(memory.write16(2 * PAGE + 2, 1), Err(Fault(2 * PAGE + 2)));
        // And one that starts on the page it may not write is at fault at its own address.
        assert_eq!(memory.write32(3 * PAGE - 2, 1), Err(Fault(3 * PAGE - 2)));
        assert_eq!(memory.write64(4 * PAGE - 8, 1), Ok(()));
        assert_eq!(memory.read32(4 * PAGE - 1), Err(Fault(4 * PAGE)));
        assert_eq!(
            memory.read8(5 * PAGE),
            Err(Fault(5 * PAGE)),
            "what is only run is not read"
        );
        for addr in [
            7 * PAGE,
            OWN_PAGES as u64 * PAGE,
            OWN_PAGES as u64 * PAGE - 4,
            WINDOW - 4,
            u64::MAX - 3,
        ] {
            assert_eq!(memory.read64(addr), Err(Fault(addr)));
            assert_eq!(memory.write64(addr, 0), Err(Fault(addr)));
        }
        assert!(memory.atomic64(2 * PAGE, false).is_ok());
        assert_eq!(memory.atomic64(2 * PAGE, true).err(), Some(Fault(2 * PAGE)));
        assert_eq!(memory.atomic32(PAGE + 2, true).err(), Some(Fault(PAGE + 2)));
    }

    #[test]
    fn an_instruction_is_fetched_only_where_it_may_run() {
        let mut own = vec![0u64; 0x1000];
        let (mut pages, window) = tables();
        access::set(&mut pages, 1..4, RW);
        // SAFETY: all three outlive `memory`; `pages` is changed only between runs, as by a host.
        let memory =
            unsafe { Memory::new(own.as_mut_ptr().cast(), pages.as_ptr(), window.as_ptr()) };
        // `addi a0, a0, 1` across the end of page 1, and a `c.addi a0, 1` at the end of page 2.
        memory.write32(2 * PAGE - 2, 0x0015_0513).expect("code");
        memory.write16(3 * PAGE - 2, 0x0505).expect("code");
        let decoded = Tables::new();
        let run = |pc: u64| {
            let mut cpu = Cpu::new();
            cpu.pc = pc;
            let exit = cpu.run(&memory, &decoded, 1);
            (exit, cpu.pc, cpu.fault, cpu.x[10])
        };
        let mut give = |page: usize, what: u8| access::set(&mut pages, page..page + 1, what);
        let split = 2 * PAGE - 2;
        assert_eq!(run(split), (Exit::Fault, split, split, 0));
        give(1, access::EXEC);
        // The half that is missing is where the fault is, with the program counter at the start.
        assert_eq!(run(split), (Exit::Fault, split, 2 * PAGE, 0));
        give(2, access::READ | access::EXEC);
        assert_eq!(run(split), (Exit::Budget, split + 4, 0, 1));
        // A short instruction asks nothing of the page after it.
        let last = 3 * PAGE - 2;
        assert_eq!(run(last), (Exit::Budget, last + 2, 0, 1));
        assert_eq!(run(last + 2), (Exit::Fault, last + 2, last + 2, 0));
    }

    #[test]
    fn an_atomic_instruction_that_may_not_store_changes_nothing() {
        let mut own = vec![0u64; 0x1000];
        let (mut pages, window) = tables();
        access::set(&mut pages, 1..4, RW);
        access::set(&mut pages, 1..2, access::READ | access::EXEC);
        access::set(&mut pages, 2..3, access::READ);
        own[2 * PAGE as usize / 8] = 41;
        // lr.d x4,(x1); amoadd.d x3,x2,(x1); sc.d x5,x2,(x1)
        for (index, word) in [0x1000_b22f_u32, 0x0020_b1af, 0x1820_b2af]
            .iter()
            .enumerate()
        {
            let at = own.as_mut_ptr().cast::<u32>();
            // SAFETY: inside the allocation.
            unsafe { at.add(PAGE as usize / 4 + index).write(word.to_le()) };
        }
        // SAFETY: all three outlive `memory`.
        let memory =
            unsafe { Memory::new(own.as_mut_ptr().cast(), pages.as_ptr(), window.as_ptr()) };
        let decoded = Tables::new();
        let mut cpu = Cpu::new();
        cpu.pc = CODE;
        cpu.x[1] = 2 * PAGE;
        cpu.x[2] = 1;
        assert_eq!(cpu.run(&memory, &decoded, 100), Exit::Fault);
        assert_eq!(
            (cpu.pc, cpu.fault, cpu.x[3], cpu.x[4]),
            (CODE + 4, 2 * PAGE, 0, 41)
        );
        // Given what it lacks, the same instruction runs, and its `sc` finds the word changed.
        access::set(&mut pages, 2..3, RW);
        assert_eq!(cpu.run(&memory, &decoded, 2), Exit::Budget);
        assert_eq!((cpu.x[3], cpu.x[5]), (41, 1));
        assert_eq!(memory.read64(2 * PAGE), Ok(42));
    }

    /// One test, since the shared memory of a test run is one.
    #[test]
    fn the_window_reaches_only_the_pages_the_process_holds() {
        let mut own = vec![0u64; 0x800];
        let mut arena = vec![0u64; 4 * PAGE as usize / 8];
        let (mut pages, mut window) = tables();
        access::set(&mut pages, 1..4, RW | access::EXEC);
        // SAFETY: `own` and both tables outlive `memory`; they change only between accesses.
        let memory =
            unsafe { Memory::new(own.as_mut_ptr().cast(), pages.as_ptr(), window.as_ptr()) };
        let at = WINDOW + PAGE + 8;
        assert_eq!(memory.read64(at), Err(Fault(at)), "before any page is held");
        // Pages 1 and 2 of the window are held; 0 and 3 are not.
        access::set(&mut window, 1..3, RW);
        // SAFETY: it lives to the end of the test and has every page the table gives access to.
        unsafe { far::set(arena.as_mut_ptr().cast()) };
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
        assert_eq!(memory.write64(out, 1), Err(Fault(out + 3)));
        assert_eq!(memory.read8(WINDOW), Err(Fault(WINDOW)));
        assert_eq!(
            memory.read8(WINDOW + 3 * PAGE),
            Err(Fault(WINDOW + 3 * PAGE))
        );
        let end = WINDOW + WINDOW_SIZE;
        assert_eq!(memory.read8(end), Err(Fault(end)));
        assert_eq!(
            memory.far_cell(at + 2, false, true).err(),
            Some(Fault(at + 2))
        );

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

        // A page of it that is only read: a load goes through, and nothing that stores does.
        access::set(&mut window, 1..2, access::READ);
        assert_eq!(memory.read64(word), Ok(5));
        assert_eq!(memory.write8(word, 1), Err(Fault(word)));
        assert!(memory.shares(word, 8, false) && !memory.shares(word, 8, true));
        assert!(memory.far_cell(word, true, false).is_ok());
        cpu.pc = CODE;
        cpu.x[1] = word;
        assert_eq!(cpu.run(&memory, &Tables::new(), 100), Exit::Fault);
        assert_eq!((cpu.pc, cpu.fault), (CODE, word));
        assert_eq!(memory.read64(word), Ok(5));
    }
}
