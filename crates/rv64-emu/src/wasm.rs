//! The exports of the WebAssembly build: one machine per memory, one hart per instance.
//!
//! The module imports its memory, which the host makes large enough for the guest's address
//! space after the module's own pages. The process's first instance calls [`rv_init`] once with
//! where that space is, lays the program out in it, fills the registers through the pointer
//! [`rv_cpu`] returns, and then alternates [`rv_run`] with answering what it returned for.
//!
//! A guest thread is a second instance over the same memory, on a host thread of its own. It
//! shares everything [`rv_init`] set up, so it calls only [`rv_run`], with registers the host
//! put somewhere in the memory, after pointing the exported `__stack_pointer` at a stack of its
//! own. Such an instance must not apply the module's data segments again: the host removes them.

use core::ptr::{addr_of, addr_of_mut};

use crate::{Cpu, Memory, Tables};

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
        _ => crate::Exit::Fault as u32,
    }
}
