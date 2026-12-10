//! The virtual kernel as a WebAssembly module for the kernel worker.
//!
//! The worker owns the channels; this module owns the kernel. Per request the worker copies the
//! slot's frame into [`kernel_request`], calls [`kernel_submit`], and copies the reply's output
//! region back. Replies of parked calls queue up and leave one at a time through
//! [`kernel_next_completion`]. Every reply is read from the [`ReplyHeader`] at [`kernel_reply`].
//!
//! A panic reports its message through the `panic` import and then traps, so the worker sees
//! a `WebAssembly.RuntimeError` and must treat the instance as dead.

use std::cell::RefCell;

pub mod driver;
pub mod host;

use driver::{Driver, Outcome};
use host::WasmHost;

/// Reply fields the worker reads from wasm memory, laid out for a `DataView`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[repr(C)]
pub struct ReplyHeader {
    /// Return value; negative is `-errno`.
    pub ret: i64,
    /// Task whose call finished.
    pub task: u32,
    /// Slot of the call: `0` is `sync`, `1` is `park`.
    pub slot: u32,
    /// Address of the output region.
    pub output: u32,
    /// Byte length of the output region.
    pub output_len: u32,
    /// Replies of parked calls waiting for [`kernel_next_completion`].
    pub pending: u32,
    /// Address of the whole request frame, so the host can read its header.
    pub frame: u32,
    /// Byte length of the request frame.
    pub frame_len: u32,
    /// Keeps the struct size a multiple of eight.
    pub reserved: u32,
}

thread_local! {
    static DRIVER: RefCell<Option<Driver>> = const { RefCell::new(None) };
    static REPLY: RefCell<ReplyHeader> = RefCell::new(ReplyHeader::default());
    static SCRATCH: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn with_driver<T>(run: impl FnOnce(&mut Driver) -> T) -> T {
    DRIVER.with(|driver| {
        run(driver
            .borrow_mut()
            .as_mut()
            .expect("kernel_boot runs before any other export"))
    })
}

fn address<T>(ptr: *const T) -> u32 {
    u32::try_from(ptr as usize).unwrap_or(0)
}

fn count(value: usize) -> u32 {
    u32::try_from(value).expect("wasm32 sizes fit in u32")
}

fn length(value: u32) -> usize {
    usize::try_from(value).expect("u32 fits in usize")
}

/// Copies the driver's current reply into the header; returns `false` when there is none.
fn publish_reply(driver: &Driver) -> bool {
    let reply = driver.reply();
    REPLY.with(|header| {
        let mut header = header.borrow_mut();
        header.pending = count(driver.pending());
        if let Some(reply) = reply {
            header.ret = reply.ret;
            header.task = reply.task;
            header.slot = reply.slot;
            header.output = address(reply.output.as_ptr());
            header.output_len = count(reply.output.len());
            header.frame = address(reply.frame.as_ptr());
            header.frame_len = count(reply.frame.len());
        }
    });
    reply.is_some()
}

/// Boots a fresh kernel, replacing any previous one, and routes panics to the `panic` import.
#[unsafe(no_mangle)]
pub extern "C" fn kernel_boot() {
    std::panic::set_hook(Box::new(|info| host::report_panic(&info.to_string())));
    DRIVER.with(|driver| *driver.borrow_mut() = Some(Driver::new(WasmHost::default())));
    REPLY.with(|header| *header.borrow_mut() = ReplyHeader::default());
}

/// Address of the [`ReplyHeader`]; stable for the life of the module.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_reply() -> u32 {
    REPLY.with(|header| address(header.as_ptr()))
}

/// Address of a request buffer of `len` bytes, or `0` when `len` exceeds one slot's frame.
///
/// Valid until the next call into the module.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_request(len: u32) -> u32 {
    with_driver(|driver| {
        driver
            .request_buffer(length(len))
            .map_or(0, |buffer| address(buffer.as_ptr()))
    })
}

/// Runs the first `len` bytes of the request buffer for `task` through `slot`.
///
/// Returns `0` (done; the reply is in the header), `1` (parked), or `2` (the caller exited).
/// The header's `pending` counts replies of other calls this one woke.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_submit(task: u32, slot: u32, len: u32) -> u32 {
    with_driver(|driver| {
        let outcome = driver.submit(task, slot, length(len));
        if outcome == Outcome::Done {
            publish_reply(driver);
        } else {
            REPLY.with(|header| header.borrow_mut().pending = count(driver.pending()));
        }
        outcome as u32
    })
}

/// Moves the next parked call's reply into the header; returns `0` when none is left.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_next_completion() -> u32 {
    with_driver(|driver| u32::from(driver.next_completion() && publish_reply(driver)))
}

/// Reruns parked calls whose deadline passed; returns how many replies wait.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_tick() -> u32 {
    with_driver(|driver| {
        driver.tick();
        count(driver.pending())
    })
}

/// Drops the call parked in `slot` of `task` without a reply; returns `1` when one was parked.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_cancel(task: u32, slot: u32) -> u32 {
    with_driver(|driver| u32::from(driver.cancel(task, slot)))
}

/// Creates a child process of the process `parent` (`1` is init); returns its task id, or `0`
/// when `parent` is not a live process.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_create_process(parent: u32) -> u32 {
    with_driver(|driver| driver.create_process(parent).unwrap_or(0))
}

/// The pid of the process `task` belongs to, or `0` when the task has exited.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_pid_of(task: u32) -> u32 {
    with_driver(|driver| driver.pid_of(task).unwrap_or(0))
}

/// Reports that the runner of `pid` failed to start after the `start_process` import accepted
/// it; the process exits with status 127. Returns how many replies wait.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_start_failed(pid: u32) -> u32 {
    with_driver(|driver| {
        driver.start_failed(pid);
        count(driver.pending())
    })
}

/// Reports that the runner of `task` stopped without `exit`; its process ends as killed by
/// `SIGKILL` and its parent is told. Returns how many replies wait.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_runner_lost(task: u32) -> u32 {
    with_driver(|driver| {
        driver.runner_lost(task);
        count(driver.pending())
    })
}

/// Adds a thread to the process of `sibling`; returns its task id, or `0` when unknown.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_create_thread(sibling: u32) -> u32 {
    with_driver(|driver| driver.create_thread(sibling).unwrap_or(0))
}

/// Writes the `ENOSYS` counters to [`kernel_scratch`] as `(u32 number, u32 0, u64 count)`
/// little-endian records; returns the record count.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_enosys_counts() -> u32 {
    with_driver(|driver| {
        SCRATCH.with(|scratch| {
            let mut scratch = scratch.borrow_mut();
            scratch.clear();
            for (number, calls) in driver.enosys_counts() {
                scratch.extend_from_slice(&number.to_le_bytes());
                scratch.extend_from_slice(&0_u32.to_le_bytes());
                scratch.extend_from_slice(&calls.to_le_bytes());
            }
            count(scratch.len() / 16)
        })
    })
}

/// Address of the scratch buffer [`kernel_enosys_counts`] fills.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_scratch() -> u32 {
    SCRATCH.with(|scratch| address(scratch.borrow().as_ptr()))
}

/// Panics, so tests can check how the kernel worker handles a dead kernel.
///
/// # Panics
///
/// Always.
#[unsafe(no_mangle)]
pub extern "C" fn kernel_inject_panic() {
    panic!("kernel_inject_panic called");
}
