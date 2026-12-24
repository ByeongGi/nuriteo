//! The exports of the WebAssembly build: one machine per instance.
//!
//! The host calls [`rv_init`] once for the guest's address space, lays the program out in it,
//! fills the registers through the pointer [`rv_cpu`] returns, and then alternates [`rv_run`]
//! with answering what it returned for. The guest's memory is the instance's own linear memory
//! from the offset `rv_init` returned, so the host reads and writes it without a call.

use core::arch::wasm32::memory_grow;
use core::ptr::addr_of_mut;

use crate::{Cpu, Memory, Tables};

const PAGE: usize = 65_536;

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

fn machine() -> &'static mut Machine {
    // SAFETY: a wasm instance without threads runs one export at a time, and no export keeps the
    // reference past its return.
    unsafe { &mut *addr_of_mut!(MACHINE) }
}

/// Reserves `pages` 64 KiB pages of zeroed guest memory and returns the offset of guest address
/// 0 in the instance's memory, or 0 when the memory cannot grow that far. Call once.
#[unsafe(no_mangle)]
pub extern "C" fn rv_init(pages: u32) -> u32 {
    let machine = machine();
    if machine.memory.is_some() {
        return 0;
    }
    let before = memory_grow(0, pages as usize);
    if before == usize::MAX {
        return 0;
    }
    let base = before * PAGE;
    // SAFETY: the pages just grown belong to nothing else; the allocator only sees later growth.
    machine.memory = Some(unsafe { Memory::new(base as *mut u8, (pages as u64) * PAGE as u64) });
    machine.tables = Some(Tables::new());
    base as u32
}

/// The registers, laid out as [`Cpu`].
#[unsafe(no_mangle)]
pub extern "C" fn rv_cpu() -> *mut Cpu {
    &raw mut machine().cpu
}

/// Runs up to `budget` instructions and returns the [`crate::Exit`] code.
#[unsafe(no_mangle)]
pub extern "C" fn rv_run(budget: u32) -> u32 {
    let machine = machine();
    match (&machine.memory, &machine.tables) {
        (Some(memory), Some(tables)) => machine.cpu.run(memory, tables, u64::from(budget)) as u32,
        _ => crate::Exit::Fault as u32,
    }
}
