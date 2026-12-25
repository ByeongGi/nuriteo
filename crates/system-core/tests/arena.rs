//! The memory processes share: who holds which pages of it.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{Errno, FrameBuilder, nr};
use system_core::host::{TestClock, TestHost};
use system_core::{Kernel, Pid, TaskId};

const SECOND: i64 = 1_000_000_000;

fn boot() -> (Kernel, TestClock, TaskId) {
    let host = TestHost::default();
    let clock = host.clock();
    let mut kernel = Kernel::new(host);
    let task = common::first(&mut kernel);
    (kernel, clock, task)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

/// Maps `pages` shared pages with no file: twice the first page, plus one when they were used.
fn map(kernel: &mut Kernel, task: TaskId, pages: i64) -> i64 {
    raw(kernel, task, nr::NURITEO_SHARED_MAP, &[-1, 0, pages])
}

fn unmap(kernel: &mut Kernel, task: TaskId, page: i64, pages: i64) -> i64 {
    raw(kernel, task, nr::NURITEO_SHARED_UNMAP, &[page, pages])
}

#[test]
fn a_forked_child_holds_what_its_parent_held() {
    let (mut kernel, clock, parent) = boot();
    assert_eq!(map(&mut kernel, parent, 3), 2, "page 1, never used");
    assert_eq!(map(&mut kernel, parent, 2), 8, "page 4");
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0]);
    assert!(pid > 0);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(unmap(&mut kernel, parent, 1, 3), 0);
    assert_eq!(unmap(&mut kernel, parent, 4, 2), 0);
    clock.advance(3 * SECOND);
    // The child still holds every page: the next ones are new.
    assert_eq!(map(&mut kernel, parent, 3), 12, "page 6");
    assert_eq!(unmap(&mut kernel, child, 1, 3), 0);
    // Freed pages rest before they are anyone else's.
    assert_eq!(map(&mut kernel, parent, 3), 18, "page 9");
    clock.advance(3 * SECOND);
    assert_eq!(map(&mut kernel, parent, 3), 3, "page 1, to be cleared");
}

#[test]
fn a_process_that_ends_holds_nothing() {
    let (mut kernel, clock, parent) = boot();
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(map(&mut kernel, child, 4), 2);
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, 0);
    let _ = kernel.submit(child, system_core::wait::Slot::Sync, frame.build());
    clock.advance(3 * SECOND);
    assert_eq!(map(&mut kernel, parent, 4), 3, "the pages the child held");
}

#[test]
fn what_cannot_be_mapped() {
    let (mut kernel, _clock, task) = boot();
    assert_eq!(map(&mut kernel, task, 0), errno(Errno::EINVAL));
    assert_eq!(map(&mut kernel, task, 1 << 18), errno(Errno::ENOMEM));
    assert_eq!(
        raw(&mut kernel, task, nr::NURITEO_SHARED_MAP, &[5, 0, 1]),
        errno(Errno::EINVAL),
        "pages of a file"
    );
    assert_eq!(unmap(&mut kernel, task, 0, 1), errno(Errno::EINVAL));
    assert_eq!(unmap(&mut kernel, task, 1, 1 << 18), errno(Errno::EINVAL));
    assert_eq!(unmap(&mut kernel, task, 7, 2), 0, "pages nobody holds");
}
