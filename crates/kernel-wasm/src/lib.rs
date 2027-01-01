//! The virtual kernel as a WebAssembly module for the kernel worker.
//!
//! The worker owns the channels; this module owns the kernel. Per request the worker copies the
//! slot's frame into [`kernel_request`], calls [`kernel_submit`], and copies the reply's output
//! region back. Replies of parked calls queue up and leave one at a time through
//! [`kernel_next_completion`]. Every reply is read from the [`ReplyHeader`] at [`kernel_reply`].
//!
//! A panic reports its message through the `panic` import and then traps, so the worker sees
//! a `WebAssembly.RuntimeError` and must treat the instance as dead.
//!
//! A persistent boot keeps `/` in a `system_storage::Store` on the `storage_device` imports
//! (see `system_storage::HostDevice`): one module, so file bytes cross into the worker only at
//! the device call.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::RefCell;
use std::sync::atomic::{AtomicUsize, Ordering};

pub mod driver;
pub mod host;

use driver::{Driver, Outcome};
use host::{WasmHost, decode_sockaddr, encode_sockaddr};
use system_core::Kernel;
use system_core::abi::Errno;
use system_core::host::{ConnId, HostEvent};
use system_core::storage::{Error as StoreError, Policy, Store};

#[cfg(target_arch = "wasm32")]
type BootDevice = system_core::storage::HostDevice;
#[cfg(not(target_arch = "wasm32"))]
type BootDevice = system_core::storage::MemDevice;

/// Counts live heap bytes, so the host can measure what the store's index costs.
struct CountingAllocator;

static LIVE: AtomicUsize = AtomicUsize::new(0);

// SAFETY: forwards to the system allocator and only adds bookkeeping.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size(), Ordering::Relaxed);
        // SAFETY: the caller upholds `GlobalAlloc::alloc`'s contract.
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        // SAFETY: `ptr` came from `alloc` with this layout.
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        LIVE.fetch_add(new_size, Ordering::Relaxed);
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        // SAFETY: the caller upholds `GlobalAlloc::realloc`'s contract.
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

/// How [`kernel_boot`] ended; any status but [`BootStatus::Booted`] leaves its message in
/// [`kernel_scratch`], [`kernel_scratch_len`] bytes long, and no kernel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum BootStatus {
    /// The kernel runs.
    Booted = 0,
    /// Committed bytes of the store fail a check.
    Corrupt = 1,
    /// The store was written by another format version.
    Version = 2,
    /// The device failed.
    Device = 3,
    /// The store holds something where a seeded entry belongs.
    Seed = 4,
}

/// How a persistent store packs file bytes: small enough that compacting one pack, at most half
/// of it live, moves 8 MiB in one upkeep step.
fn policy() -> Policy {
    Policy {
        pack_cap: 16 << 20,
        ..Policy::default()
    }
}

fn boot(persistent: bool) -> Result<Kernel, (BootStatus, String)> {
    if !persistent {
        return Ok(Kernel::new(WasmHost));
    }
    let store = Store::open(BootDevice::default(), policy()).map_err(|err| {
        let status = match err {
            StoreError::Version { .. } => BootStatus::Version,
            StoreError::Device(_) => BootStatus::Device,
            _ => BootStatus::Corrupt,
        };
        (status, err.to_string())
    })?;
    Kernel::with_root(WasmHost, Box::new(store)).map_err(|err| (BootStatus::Seed, err.to_string()))
}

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
/// With `persistent` nonzero `/` is the store on the `storage_device` imports, opened and
/// recovered here; otherwise `/` lives in memory. Returns a [`BootStatus`].
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_boot(persistent: u32) -> u32 {
    std::panic::set_hook(Box::new(|info| host::report_panic(&info.to_string())));
    DRIVER.with(|driver| *driver.borrow_mut() = None);
    REPLY.with(|header| *header.borrow_mut() = ReplyHeader::default());
    match boot(persistent != 0) {
        Ok(kernel) => {
            DRIVER.with(|driver| *driver.borrow_mut() = Some(Driver::with_kernel(kernel)));
            BootStatus::Booted as u32
        }
        Err((status, message)) => {
            with_scratch(|scratch| {
                scratch.clear();
                scratch.extend_from_slice(message.as_bytes());
            });
            status as u32
        }
    }
}

/// Commits `/` now, as `sync` does; the host calls it when the page is hidden or the worker
/// stops. Returns `0` or `-errno`.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_sync() -> i32 {
    with_driver(|driver| driver.sync().map_or_else(errno_ret, |()| 0))
}

/// Live heap bytes of the module.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_heap_bytes() -> u32 {
    count(LIVE.load(Ordering::Relaxed))
}

/// Byte length of the scratch buffer's current contents.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_scratch_len() -> u32 {
    with_scratch(|scratch| count(scratch.len()))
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

/// Creates a child process of the process `parent` (`1` is init), which runs as root when
/// `root` is not `0`; returns its task id, or `0` when `parent` is not a live process.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_create_process(parent: u32, root: u32) -> u32 {
    with_driver(|driver| driver.create_process(parent, root != 0).unwrap_or(0))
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

/// Address of a scratch buffer of `len` bytes for the host to write an argument into, such as
/// the data of [`kernel_net_give`] or the path of [`kernel_watch`]. Valid until the next call.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_buffer(len: u32) -> u32 {
    SCRATCH.with(|scratch| {
        let mut scratch = scratch.borrow_mut();
        scratch.clear();
        scratch.resize(length(len), 0);
        address(scratch.as_ptr())
    })
}

fn with_scratch<T>(run: impl FnOnce(&mut Vec<u8>) -> T) -> T {
    SCRATCH.with(|scratch| run(&mut scratch.borrow_mut()))
}

fn errno_ret(errno: Errno) -> i32 {
    -errno.as_raw()
}

/// Reports how a relayed connection went: `kind` `0` connected, `1` failed with `errno`, `2`
/// the remote ended its stream, `3` the remote reset it. Returns how many replies wait.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_net_event(kind: u32, conn: u32, errno: u32) -> u32 {
    let conn = ConnId(conn);
    let event = match kind {
        0 => HostEvent::NetConnected(conn),
        1 => HostEvent::NetFailed(
            conn,
            i32::try_from(errno)
                .ok()
                .and_then(Errno::from_raw)
                .unwrap_or(Errno::ECONNREFUSED),
        ),
        2 => HostEvent::NetClosed(conn),
        _ => HostEvent::NetReset(conn),
    };
    with_driver(|driver| {
        driver.net_event(event);
        count(driver.pending())
    })
}

/// Moves up to `max` bytes the guest sent on `conn` to [`kernel_scratch`]. Returns `-1` for an
/// unknown connection, else twice the byte count plus `1` once the guest's stream has ended.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_net_take(conn: u32, max: u32) -> i32 {
    let max = length(max.min(1 << 28));
    with_driver(|driver| {
        let Some(out) = driver.net_take(conn, max) else {
            return -1;
        };
        let taken = i32::try_from(out.data.len()).expect("at most 2^28 bytes");
        with_scratch(|scratch| {
            scratch.clear();
            scratch.extend_from_slice(&out.data);
        });
        taken * 2 + i32::from(out.fin)
    })
}

/// Offers the first `len` bytes of [`kernel_buffer`] as bytes the remote end sent on `conn`;
/// returns how many the guest took. Fewer means wait for the `net_recv_ready` import.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_net_give(conn: u32, len: u32) -> u32 {
    with_scratch(|scratch| {
        let data = scratch.get(..length(len)).unwrap_or(scratch);
        with_driver(|driver| count(driver.net_give(conn, data)))
    })
}

/// Delivers a datagram to the guest's UDP `port`: the first `from_len` bytes of
/// [`kernel_buffer`] are the address it came from, and the `len` bytes after them what it holds.
/// Returns how many replies wait.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_net_datagram(port: u32, from_len: u32, len: u32) -> u32 {
    with_scratch(|scratch| {
        let (from, rest) = scratch.split_at(length(from_len).min(scratch.len()));
        let data = rest.get(..length(len)).unwrap_or(rest);
        with_driver(|driver| {
            if let (Some(from), Ok(port)) = (decode_sockaddr(from), u16::try_from(port)) {
                driver.net_datagram(port, from, data);
            }
            count(driver.pending())
        })
    })
}

/// Opens a host connection to the guest listener for the address in the first `dest_len` bytes
/// of [`kernel_buffer`], from the peer address in the `peer_len` bytes after it. Returns the
/// connection id, or `-errno`.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_net_accept(dest_len: u32, peer_len: u32) -> i32 {
    let (dest, peer) = with_scratch(|scratch| {
        let dest_len = length(dest_len).min(scratch.len());
        let (dest, rest) = scratch.split_at(dest_len);
        let peer = rest.get(..length(peer_len)).unwrap_or(rest);
        (decode_sockaddr(dest), decode_sockaddr(peer))
    });
    let (Some(dest), Some(peer)) = (dest, peer) else {
        return errno_ret(Errno::EAFNOSUPPORT);
    };
    with_driver(|driver| match driver.net_accept(dest, peer) {
        Ok(conn) => i32::try_from(conn).unwrap_or(i32::MAX),
        Err(errno) => errno_ret(errno),
    })
}

/// Writes every listening TCP socket to [`kernel_scratch`] as `(u32 pid, u32 address length,
/// 28 address bytes)` records; returns the record count.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_listeners() -> u32 {
    let listeners = with_driver(|driver| driver.listeners());
    with_scratch(|scratch| {
        scratch.clear();
        for event in &listeners {
            let addr = encode_sockaddr(event.addr);
            scratch.extend_from_slice(&event.pid.as_u32().to_le_bytes());
            scratch.extend_from_slice(&count(addr.len()).to_le_bytes());
            let at = scratch.len();
            scratch.extend_from_slice(&addr);
            scratch.resize(at + LISTENER_ADDRESS, 0);
        }
        count(listeners.len())
    })
}

/// Room for a `sockaddr_in6` in a [`kernel_listeners`] record.
const LISTENER_ADDRESS: usize = 28;

/// Subscribes the host to inotify events on the absolute path in the first `len` bytes of
/// [`kernel_buffer`]; returns the subscription id, or `-errno`.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_watch(len: u32, mask: u32) -> i32 {
    let path = with_scratch(|scratch| scratch.get(..length(len)).unwrap_or(scratch).to_vec());
    with_driver(|driver| match driver.watch(&path, mask) {
        Ok(watch) => i32::try_from(watch).unwrap_or(i32::MAX),
        Err(errno) => errno_ret(errno),
    })
}

/// Installs a built-in program's placeholder at the path in the first `len` bytes of
/// [`kernel_buffer`], a direct child of `/bin` or `/usr/bin`; returns `0` or `-errno`.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_install_program(len: u32) -> i32 {
    let path = with_scratch(|scratch| scratch.get(..length(len)).unwrap_or(scratch).to_vec());
    with_driver(|driver| driver.install_program(&path).map_or_else(errno_ret, |()| 0))
}

/// Ends a host subscription; returns `1` when it existed.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_unwatch(watch: u32) -> u32 {
    with_driver(|driver| u32::from(driver.unwatch(watch)))
}

/// Writes the events for host subscriptions to [`kernel_scratch`] as `struct inotify_event`
/// records, `wd` holding the subscription id or `-1` for an overflow; returns their byte length.
#[must_use]
#[unsafe(no_mangle)]
pub extern "C" fn kernel_watch_events() -> u32 {
    let events = with_driver(Driver::watch_events);
    with_scratch(|scratch| {
        scratch.clear();
        for event in events {
            let wd = event.watch.map_or(-1, |watch| watch.0.cast_signed());
            let name = event.name.unwrap_or_default();
            let padded = if name.is_empty() {
                0
            } else {
                (name.len() + 4) & !3
            };
            scratch.extend_from_slice(&wd.to_le_bytes());
            scratch.extend_from_slice(&event.mask.to_le_bytes());
            scratch.extend_from_slice(&event.cookie.to_le_bytes());
            scratch.extend_from_slice(&count(padded).to_le_bytes());
            let at = scratch.len();
            scratch.extend_from_slice(&name);
            scratch.resize(at + padded, 0);
        }
        count(scratch.len())
    })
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
