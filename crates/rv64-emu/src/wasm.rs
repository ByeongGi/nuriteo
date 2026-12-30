//! The exports of the WebAssembly build: one machine per memory, one hart per instance.
//!
//! The module imports its memory, which the host makes large enough for the module's own pages
//! and the guest's address space after them, and grows as the program maps more ([`rv_resize`]). The process's first instance calls [`rv_init`] once with
//! where that space is, lays the program out in it, fills the registers through the pointer
//! [`rv_cpu`] returns, and then alternates [`rv_run`] with answering what it returned for.
//!
//! A guest thread is a second instance over the same memory, on a host thread of its own. It
//! shares everything [`rv_init`] set up, so it calls only [`rv_run`], with registers the host
//! put somewhere in the memory, after pointing the exported `__stack_pointer` at a stack of its
//! own. Such an instance must not apply the module's data segments again: the host removes them.

use core::ptr::{addr_of, addr_of_mut};

use crate::{Cpu, Exit, Memory, Tables};

struct Machine {
    cpu: Cpu,
    memory: Option<Memory>,
    tables: Option<Tables>,
}

static mut MACHINE: Machine = Machine {
    cpu: Cpu::new(),
    memory: None,
    tables: None,
};

/// Sets up the guest's address space: `size` zeroed bytes at offset `base` of the memory, with
/// `base` a multiple of 8. Returns 1, or 0 when called a second time.
#[unsafe(no_mangle)]
pub extern "C" fn rv_init(base: u32, size: u32) -> u32 {
    // SAFETY: the host calls this once, from the process's first instance, before any thread exists.
    let machine = unsafe { &mut *addr_of_mut!(MACHINE) };
    if machine.memory.is_some() || !base.is_multiple_of(8) {
        return 0;
    }
    // SAFETY: the host made the memory with these bytes for the guest alone.
    machine.memory = Some(unsafe { Memory::new(base as *mut u8, u64::from(size)) });
    machine.tables = Some(Tables::new());
    1
}

/// Makes the guest's address space `size` bytes, which the host has just grown the memory for.
/// Returns 1, or 0 before [`rv_init`].
///
/// # Safety
///
/// The memory must have `size` bytes after the `base` that [`rv_init`] was given, and `size`
/// must be no less than it was.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_resize(size: u32) -> u32 {
    // SAFETY: after `rv_init` the memory is only read; what this sets is atomic.
    let Some(memory) = (unsafe { &*addr_of!(MACHINE.memory) }) else {
        return 0;
    };
    // SAFETY: the caller's contract.
    unsafe { memory.resize(u64::from(size)) };
    1
}

/// Where the bytes of address space are counted, or null before [`rv_init`]: a host thread reads
/// it to learn that another one grew the memory.
#[unsafe(no_mangle)]
pub extern "C" fn rv_size() -> *const u64 {
    // SAFETY: after `rv_init` the memory is only read.
    let memory = unsafe { &*addr_of!(MACHINE.memory) };
    memory.as_ref().map_or(core::ptr::null(), |memory| {
        memory.size_cell().as_ptr().cast_const()
    })
}

/// From now on the byte at `held` and those after it say which pages of the memory processes
/// share this one was given, a bit for each. Returns 1, or 0 before [`rv_init`].
///
/// # Safety
///
/// `held` must point at a bit for every page of the window ([`crate::WINDOW_SIZE`] over 4096
/// of them), which stay readable while the machine runs.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_window(held: *mut u8) -> u32 {
    // SAFETY: after `rv_init` the memory is only read; what this sets is atomic.
    let Some(memory) = (unsafe { &*addr_of!(MACHINE.memory) }) else {
        return 0;
    };
    // SAFETY: the caller's contract.
    unsafe { memory.share(held) };
    1
}

/// From now on the byte at `guard` and those after it say which pages of the memory the program
/// may not read, a bit for each: a load that discards its result faults there. Returns 1, or
/// 0 before [`rv_init`].
///
/// # Safety
///
/// `guard` must point at a bit for every page of the memory, which stay readable while the
/// machine runs.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_guard(guard: *mut u8) -> u32 {
    // SAFETY: after `rv_init` the memory is only read; what this sets is atomic.
    let Some(memory) = (unsafe { &*addr_of!(MACHINE.memory) }) else {
        return 0;
    };
    // SAFETY: the caller's contract.
    unsafe { memory.guard(guard) };
    1
}

/// Whether the `len` bytes at guest address `addr` are shared memory the process was given:
/// what translated code asks before [`rv_far_load`] and [`rv_far_store`].
#[unsafe(no_mangle)]
pub extern "C" fn rv_far_can(addr: u64, len: u32) -> u32 {
    // SAFETY: after `rv_init` the memory is only read.
    let memory = unsafe { &*addr_of!(MACHINE.memory) };
    u32::from(
        memory
            .as_ref()
            .is_some_and(|memory| memory.shares(addr, u64::from(len))),
    )
}

/// What a load instruction with `funct3` of `kind` reads at `addr`, for translated code that
/// found the address outside the process's own space; 0 where nothing can be read.
#[unsafe(no_mangle)]
#[allow(clippy::cast_possible_wrap, clippy::cast_sign_loss)]
pub extern "C" fn rv_far_load(addr: u64, kind: u32) -> u64 {
    // SAFETY: as in `rv_far_can`.
    let Some(memory) = (unsafe { &*addr_of!(MACHINE.memory) }) else {
        return 0;
    };
    let value = match kind {
        0 => memory
            .read8(addr)
            .map(|value| i64::from(value as i8) as u64),
        1 => memory
            .read16(addr)
            .map(|value| i64::from(value as i16) as u64),
        2 => memory
            .read32(addr)
            .map(|value| i64::from(value as i32) as u64),
        4 => memory.read8(addr).map(u64::from),
        5 => memory.read16(addr).map(u64::from),
        6 => memory.read32(addr).map(u64::from),
        _ => memory.read64(addr),
    };
    value.unwrap_or(0)
}

/// Stores the low `1 << kind` bytes of `value` at `addr`, as [`rv_far_load`] reads them.
#[unsafe(no_mangle)]
#[allow(clippy::cast_possible_truncation)]
pub extern "C" fn rv_far_store(addr: u64, kind: u32, value: u64) {
    // SAFETY: as in `rv_far_can`.
    let Some(memory) = (unsafe { &*addr_of!(MACHINE.memory) }) else {
        return;
    };
    // Translated code asked `rv_far_can` first: what cannot be stored is not.
    let _ = match kind {
        0 => memory.write8(addr, value as u8),
        1 => memory.write16(addr, value as u16),
        2 => memory.write32(addr, value as u32),
        _ => memory.write64(addr, value),
    };
}

/// The registers of the process's first thread, laid out as [`Cpu`].
#[unsafe(no_mangle)]
pub extern "C" fn rv_cpu() -> *mut Cpu {
    // SAFETY: only the address is taken.
    unsafe { &raw mut MACHINE.cpu }
}

/// Runs the hart whose registers are at `cpu` for up to `budget` instructions and returns the
/// [`crate::Exit`] code.
///
/// # Safety
///
/// `cpu` must point at a [`Cpu`] that no other instance runs.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_run(cpu: *mut Cpu, budget: u32) -> u32 {
    // SAFETY: after `rv_init` the two are only read, by every thread.
    let (memory, tables) = unsafe { (&*addr_of!(MACHINE.memory), &*addr_of!(MACHINE.tables)) };
    match (memory, tables) {
        // SAFETY: the caller's contract.
        (Some(memory), Some(tables)) => {
            unsafe { &mut *cpu }.run(memory, tables, u64::from(budget)) as u32
        }
        _ => Exit::Fault as u32,
    }
}

/// As [`rv_run`], for a host that translates code. After every jump and taken branch it looks
/// the target up in the host's table of translations and returns [`Exit::Jump`] when the table
/// has it; otherwise it counts the visit and returns [`Exit::Hot`] at the `hot`th.
///
/// `cache` has `slots` entries of 16 bytes that start with the address translated, and `heat`
/// has `slots` counts; an address's slot is half of it modulo `slots`, a power of two.
///
/// # Safety
///
/// As for [`rv_run`]; `cache` must point at `slots * 16` readable bytes and `heat` at `slots`
/// counts, readable and writable, that nothing else writes during the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_run_watched(
    cpu: *mut Cpu,
    budget: u32,
    cache: *const u8,
    heat: *mut u16,
    slots: u32,
    hot: u32,
) -> u32 {
    // SAFETY: as in `rv_run`.
    let (memory, tables) = unsafe { (&*addr_of!(MACHINE.memory), &*addr_of!(MACHINE.tables)) };
    let (Some(memory), Some(tables)) = (memory, tables) else {
        return Exit::Fault as u32;
    };
    let mask = u64::from(slots.wrapping_sub(1));
    let watch = |pc: u64| {
        let slot = ((pc >> 1) & mask) as usize;
        // SAFETY: `slot < slots`, inside both tables by the caller's contract.
        unsafe {
            if cache.add(slot * 16).cast::<u64>().read_unaligned() == pc {
                return Some(Exit::Jump);
            }
            let count = heat.add(slot).read_unaligned().wrapping_add(1);
            heat.add(slot).write_unaligned(count);
            (u32::from(count) == hot).then_some(Exit::Hot)
        }
    };
    // SAFETY: the caller's contract.
    unsafe { &mut *cpu }.run_watched(memory, tables, u64::from(budget), watch) as u32
}

/// The 32-bit instruction a 16-bit one stands for, or 0 when it is not one: what a host that
/// translates code decodes with.
#[unsafe(no_mangle)]
pub extern "C" fn rv_expand(compressed: u32) -> u32 {
    crate::expand(compressed as u16)
}
