//! The heap of the module, and what the kernel keeps of it for when there is no more.
//!
//! An allocation that fails ends the kernel, and with it every process. What programs fill with
//! files has its own limit, but there is more that they can make the kernel keep, and the
//! browser may refuse to grow the memory long before its 4 GiB. So a part is put aside at the
//! start: the allocation that fails gets it, the call it is for goes on, and from then until the
//! part is back together the kernel takes on nothing new (`Host::low_memory`).

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicPtr, AtomicUsize, Ordering};

/// What a 32-bit memory has at most.
pub const MOST: u64 = 1 << 32;
/// The heap that is left when the kernel takes on nothing new. One call keeps little more than
/// the megabyte of its frame, and so does each call that waits.
const SPARE: u64 = 256 << 20;
/// What is put aside, in chunks, so that there need not be one piece of that size to put it
/// back together.
const CHUNKS: usize = 64;
const CHUNK: Layout = match Layout::from_size_align(1 << 20, 16) {
    Ok(layout) => layout,
    Err(_) => panic!("a valid layout"),
};

/// Counts live heap bytes, so the host can measure what the store's index costs, and falls back
/// to what was put aside.
struct Heap;

static LIVE: AtomicUsize = AtomicUsize::new(0);
/// The chunks put aside, each of which starts with the address of the next.
static ASIDE: AtomicPtr<u8> = AtomicPtr::new(std::ptr::null_mut());
static ASIDE_COUNT: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static HEAP: Heap = Heap;

/// Runs `allocate`, and when it fails once more with what was put aside freed for it.
fn or_with_aside(mut allocate: impl FnMut() -> *mut u8) -> *mut u8 {
    let found = allocate();
    if found.is_null() && free_aside() {
        return allocate();
    }
    found
}

// SAFETY: forwards to the system allocator; a failed call is only made again.
unsafe impl GlobalAlloc for Heap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: the caller upholds `GlobalAlloc::alloc`'s contract.
        let found = or_with_aside(|| unsafe { System.alloc(layout) });
        if !found.is_null() {
            LIVE.fetch_add(layout.size(), Ordering::Relaxed);
        }
        found
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        // SAFETY: `ptr` came from `alloc` with this layout.
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: the caller upholds `GlobalAlloc::realloc`'s contract, and a block that could
        // not be moved is as it was.
        let found = or_with_aside(|| unsafe { System.realloc(ptr, layout, new_size) });
        if !found.is_null() {
            LIVE.fetch_add(new_size, Ordering::Relaxed);
            LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        }
        found
    }
}

/// Live heap bytes.
#[must_use]
pub fn live() -> usize {
    LIVE.load(Ordering::Relaxed)
}

/// Frees what is put aside; `false` when there is nothing.
fn free_aside() -> bool {
    let mut chunk = ASIDE.swap(std::ptr::null_mut(), Ordering::Relaxed);
    ASIDE_COUNT.store(0, Ordering::Relaxed);
    let any = !chunk.is_null();
    while !chunk.is_null() {
        // SAFETY: `put_aside` wrote the next address at the start of each chunk, which is
        // aligned for it, and allocated it with this layout. It is off the list by now.
        unsafe {
            let next = chunk.cast::<*mut u8>().read();
            System.dealloc(chunk, CHUNK);
            chunk = next;
        }
    }
    any
}

/// Puts aside what is not yet; `false` when there is no memory for all of it.
fn put_aside() -> bool {
    while ASIDE_COUNT.load(Ordering::Relaxed) < CHUNKS {
        // SAFETY: the layout is not of size zero.
        let chunk = unsafe { System.alloc(CHUNK) };
        if chunk.is_null() {
            return false;
        }
        // SAFETY: the chunk is this module's, larger than an address and aligned for one.
        unsafe { chunk.cast::<*mut u8>().write(ASIDE.load(Ordering::Relaxed)) };
        ASIDE.store(chunk, Ordering::Relaxed);
        ASIDE_COUNT.fetch_add(1, Ordering::Relaxed);
    }
    true
}

/// Whether there is so little left that the kernel should take on nothing new.
#[must_use]
pub fn is_low() -> bool {
    !put_aside() || live() as u64 > MOST - SPARE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_put_aside_goes_to_the_allocation_that_failed() {
        assert!(!is_low());
        assert_eq!(ASIDE_COUNT.load(Ordering::Relaxed), CHUNKS);
        let mut block = 7_u64;
        let mut tries = 0;
        let found = or_with_aside(|| {
            tries += 1;
            if tries == 1 {
                std::ptr::null_mut()
            } else {
                (&raw mut block).cast()
            }
        });
        assert!(!found.is_null());
        assert_eq!(ASIDE_COUNT.load(Ordering::Relaxed), 0);
        // Nothing is aside now, so a failure stays one.
        assert!(or_with_aside(std::ptr::null_mut).is_null());
        // The next call puts it back.
        assert!(!is_low());
        assert_eq!(ASIDE_COUNT.load(Ordering::Relaxed), CHUNKS);
    }
}
