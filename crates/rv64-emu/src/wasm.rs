//! The exports of the WebAssembly build: one machine per memory, one hart per instance.
//!
//! The module imports its memory, which the host makes large enough for the module's own pages,
//! the two tables of what the program may do with each page, and the guest's address space after
//! them, and grows as the program maps more. The process's first instance calls [`rv_init`] once
//! with where these are, lays the program out in the space, fills the registers through the
//! pointer [`rv_cpu`] returns, and then alternates [`rv_run`] with answering what it returned for.
//!
//! A guest thread is a second instance over the same memory, on a host thread of its own. It
//! shares everything [`rv_init`] set up, so it calls only [`rv_run`], with registers the host
//! put somewhere in the memory, after pointing the exported `__stack_pointer` at a stack of its
//! own. Such an instance must not apply the module's data segments again: the host removes them.

use core::ptr::{addr_of, addr_of_mut};

use crate::quick::{self, Operation};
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

/// Sets up the guest's address space at offset `base` of the memory, a multiple of 8. At `own`
/// there is a byte for each of its [`crate::OWN_PAGES`] pages that says what the program may do
/// with it ([`crate::access`]), and at `window` one for each of the [`crate::WINDOW_PAGES`] of
/// the memory processes share. The host may change them whenever it likes; a page it gives any
/// access to must be there. Returns 1, or 0 when called a second time.
#[unsafe(no_mangle)]
pub extern "C" fn rv_init(base: u32, own: u32, window: u32) -> u32 {
    // SAFETY: the host calls this once, from the process's first instance, before any thread exists.
    let machine = unsafe { &mut *addr_of_mut!(MACHINE) };
    if machine.memory.is_some() || !base.is_multiple_of(8) {
        return 0;
    }
    // SAFETY: the host made the memory with these bytes for the guest and the two tables.
    machine.memory =
        Some(unsafe { Memory::new(base as *mut u8, own as *const u8, window as *const u8) });
    machine.tables = Some(Tables::new());
    1
}

/// Whether the `len` bytes at guest address `addr`, at most a page of them, are shared memory
/// the program may read, or with `write` may write: what translated code asks before
/// [`rv_far_load`] and [`rv_far_store`].
#[unsafe(no_mangle)]
pub extern "C" fn rv_far_can(addr: u64, len: u32, write: u32) -> u32 {
    // SAFETY: after `rv_init` the memory is only read.
    let memory = unsafe { &*addr_of!(MACHINE.memory) };
    u32::from(
        memory
            .as_ref()
            .is_some_and(|memory| memory.shares(addr, u64::from(len), write != 0)),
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

/// `x * y + z` with one rounding, to nearest even, for translated code: the instruction
/// WebAssembly lacks.
#[unsafe(no_mangle)]
pub extern "C" fn rv_fused(x: f64, y: f64, z: f64) -> f64 {
    crate::fused::fused(x, y, z)
}

/// The exception flags of an operation on doubles ([`crate::quick::Operation`]) whose result
/// translated code computed.
#[unsafe(no_mangle)]
pub extern "C" fn rv_flags(operation: u32, x: f64, y: f64, result: f64) -> u32 {
    quick::flags(Operation::new(operation), x, y, result) as u32
}

/// The same on singles.
#[unsafe(no_mangle)]
pub extern "C" fn rv_flags_single(operation: u32, x: f32, y: f32, result: f32) -> u32 {
    quick::flags_single(Operation::new(operation), x, y, result) as u32
}

/// The exception flags of `fcvt` from `x`, a single as a double, to an integer of `kind` in the
/// rounding mode `rm`.
#[unsafe(no_mangle)]
pub extern "C" fn rv_flags_to_integer(x: f64, kind: u32, rm: u32) -> u32 {
    quick::to_integer(x, kind, rm) as u32
}

/// The exception flags of `fcvt` from an integer of `kind`, to a double when `wide` is not 0.
#[unsafe(no_mangle)]
pub extern "C" fn rv_flags_of_integer(x: u64, kind: u32, wide: u32) -> u32 {
    quick::of_integer(x, kind, wide != 0) as u32
}

/// The exception flags of [`rv_fused`].
#[unsafe(no_mangle)]
pub extern "C" fn rv_fused_flags(x: f64, y: f64, z: f64) -> u32 {
    quick::fused(x, y, z) as u32
}

/// `x * y + z` of singles with one rounding.
#[unsafe(no_mangle)]
pub extern "C" fn rv_fused_single(x: f32, y: f32, z: f32) -> f32 {
    crate::fused::fused_single(x, y, z)
}

/// The exception flags of [`rv_fused_single`].
#[unsafe(no_mangle)]
pub extern "C" fn rv_fused_single_flags(x: f32, y: f32, z: f32) -> u32 {
    quick::fused_single(x, y, z) as u32
}

/// Runs one floating-point instruction that has registers alone as operands, for translated
/// code that has no better way: with what it reads in the registers at `cpu`, and its result and
/// flags there after. Returns 0 when it is no instruction.
///
/// # Safety
///
/// As for [`rv_run`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_compute(cpu: *mut Cpu, insn: u32) -> u32 {
    // SAFETY: the caller's contract.
    u32::from(unsafe { &mut *cpu }.compute(insn))
}

/// Runs one vector load or store for translated code. Returns 0 when it is no instruction or an
/// access faulted: interpreted again it goes on with the element that did.
///
/// # Safety
///
/// As for [`rv_run`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_vector_memory(cpu: *mut Cpu, insn: u32) -> u32 {
    // SAFETY: as in `rv_run`.
    let Some(memory) = (unsafe { &*addr_of!(MACHINE.memory) }) else {
        return 0;
    };
    // SAFETY: the caller's contract.
    let cpu = unsafe { &mut *cpu };
    u32::from(cpu.vector_memory(memory, insn, insn & 0x20 != 0).is_ok())
}

/// A number for the page of 4 KiB at `at`, for a translator to see that code is as it was.
/// That it is another after a change is certain when the change is within one of its 64-bit words
/// and else as good as certain: a program that set out to find two pages with one number would
/// have its own old code run, and nothing of another's.
///
/// # Safety
///
/// `at` is a page of the memory the emulator was made with.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rv_digest(at: *const u64) -> u64 {
    const ODD: u64 = 0x9e37_79b9_7f4a_7c15;
    // Each step can be undone, so that no two values of a word lead to one number.
    let mix = |sum: u64, value: u64| (sum ^ value).wrapping_mul(ODD).rotate_left(29);
    let mut lanes = [1, 2, 3, 4];
    for word in (0..4096 / 8).step_by(lanes.len()) {
        for (index, lane) in lanes.iter_mut().enumerate() {
            // SAFETY: inside the page. Another thread may write it meanwhile, which a volatile
            // read stands.
            *lane = mix(*lane, unsafe { at.add(word + index).read_volatile() });
        }
    }
    lanes.into_iter().fold(0, mix)
}
