//! Runs a static riscv64 Linux program on the host, with just enough system calls for a libc to
//! start, print and exit. A development tool for the interpreter alone; the kernel is not involved.
//!
//!   cargo run --release -p rv64-emu --example rv64-run -- program [args...]

use std::io::Write;
use std::time::Instant;

use rv64_emu::{Cpu, Exit, Memory, OWN_PAGES, PAGE, Tables, WINDOW_PAGES, access};

const SIZE: usize = 1 << 30;
const STACK_TOP: u64 = 0x3000_0000;
const MMAP_BASE: u64 = 0x1000_0000;
const ENOSYS: u64 = (-38i64) as u64;

fn u16_at(bytes: &[u8], at: usize) -> u64 {
    u64::from(u16::from_le_bytes([bytes[at], bytes[at + 1]]))
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let image = std::fs::read(&args[0]).expect("the program is readable");
    let mut backing = vec![0u8; SIZE];
    // Everything but the null page is read, written and run.
    let (mut own, window) = (vec![0; OWN_PAGES], vec![0; WINDOW_PAGES]);
    let all = access::READ | access::WRITE | access::EXEC;
    access::set(&mut own, 1..SIZE / PAGE as usize, all);
    // SAFETY: the tables outlive `memory` too. `backing` outlives `memory` and is touched only through it and `guest` below, never at once.
    let memory = unsafe { Memory::new(backing.as_mut_ptr(), own.as_ptr(), window.as_ptr()) };
    let guest = backing.as_mut_ptr();
    let copy_in = |addr: u64, bytes: &[u8]| {
        // SAFETY: the loader and the calls below stay inside the gigabyte.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), guest.add(addr as usize), bytes.len())
        }
    };
    let slice = |addr: u64, len: u64| -> &[u8] {
        // SAFETY: as above.
        unsafe { std::slice::from_raw_parts(guest.add(addr as usize), len as usize) }
    };

    let (phoff, phentsize, phnum) = (u64_at(&image, 32), u16_at(&image, 54), u16_at(&image, 56));
    let mut end = 0;
    let mut phdr = 0;
    for index in 0..phnum {
        let at = (phoff + index * phentsize) as usize;
        if u64_at(&image, at) & 0xffff_ffff != 1 {
            continue;
        }
        let (offset, vaddr, filesz, memsz) = (
            u64_at(&image, at + 8),
            u64_at(&image, at + 16),
            u64_at(&image, at + 32),
            u64_at(&image, at + 40),
        );
        copy_in(vaddr, &image[offset as usize..(offset + filesz) as usize]);
        end = end.max(vaddr + memsz);
        if offset <= phoff && phoff < offset + filesz {
            phdr = vaddr + phoff - offset;
        }
    }
    let mut brk = (end + 4095) & !4095;
    let mut mmap_next = MMAP_BASE;

    let mut cpu = Cpu::new();
    cpu.pc = u64_at(&image, 24);
    let mut sp = STACK_TOP;
    let mut pointers = Vec::new();
    for arg in &args {
        sp -= arg.len() as u64 + 1;
        copy_in(sp, arg.as_bytes());
        pointers.push(sp);
    }
    sp &= !15;
    let auxv = [
        (3, phdr),
        (4, phentsize),
        (5, phnum),
        (6, 4096),
        (9, cpu.pc),
        (25, sp),
        (0, 0),
    ];
    let mut words: Vec<u64> = vec![args.len() as u64];
    words.extend(&pointers);
    words.extend([0, 0]);
    for (key, value) in auxv {
        words.extend([key, value]);
    }
    sp -= words.len() as u64 * 8;
    sp &= !15;
    for (index, word) in words.iter().enumerate() {
        copy_in(sp + index as u64 * 8, &word.to_le_bytes());
    }
    cpu.x[2] = sp;

    let tables = Tables::new();
    let started = Instant::now();
    let code = loop {
        match cpu.run(&memory, &tables, 1 << 24) {
            Exit::Budget => {}
            Exit::Ecall => {
                let [a0, a1, a2] = [cpu.x[10], cpu.x[11], cpu.x[12]];
                cpu.x[10] = match cpu.x[17] {
                    64 => {
                        let bytes = slice(a1, a2);
                        if a0 == 2 {
                            std::io::stderr().write_all(bytes).expect("stderr");
                        } else {
                            std::io::stdout().write_all(bytes).expect("stdout");
                        }
                        a2
                    }
                    66 => {
                        let mut total = 0;
                        for index in 0..a2 {
                            let base = memory.read64(a1 + index * 16).expect("iovec");
                            let len = memory.read64(a1 + index * 16 + 8).expect("iovec");
                            std::io::stdout()
                                .write_all(slice(base, len))
                                .expect("stdout");
                            total += len;
                        }
                        total
                    }
                    93 | 94 => break a0 as i32,
                    96 => 1,
                    29 => (-25i64) as u64,
                    134 | 135 | 73 | 226 | 215 | 99 => 0,
                    214 => {
                        if a0 >= brk {
                            brk = a0;
                        }
                        brk
                    }
                    222 => {
                        let at = mmap_next;
                        mmap_next += (a1 + 4095) & !4095;
                        at
                    }
                    113 => {
                        let now = started.elapsed();
                        memory.write64(a1, now.as_secs()).expect("timespec");
                        memory
                            .write64(a1 + 8, u64::from(now.subsec_nanos()))
                            .expect("timespec");
                        0
                    }
                    278 => a1,
                    number => {
                        eprintln!("rv64-run: system call {number} is not here");
                        ENOSYS
                    }
                };
            }
            exit => {
                eprintln!(
                    "rv64-run: {exit:?} at pc {:#x}, fault address {:#x}, after {} instructions",
                    cpu.pc, cpu.fault, cpu.executed
                );
                break 128;
            }
        }
    };
    let seconds = started.elapsed().as_secs_f64();
    eprintln!(
        "rv64-run: {} instructions in {seconds:.2} s, {:.0} MIPS",
        cpu.executed,
        cpu.executed as f64 / seconds / 1e6
    );
    std::process::exit(code);
}
