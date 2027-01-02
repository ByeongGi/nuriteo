//! The memory processes share: who holds which pages of it.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, openat};
use system_core::abi::{Errno, FrameBuilder, nr, open};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Reply, Slot, SysOutcome};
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

/// Maps `pages` shared pages with no file: four times the first page, plus one when they were used.
fn map(kernel: &mut Kernel, task: TaskId, pages: i64) -> i64 {
    raw(kernel, task, nr::NURITEO_SHARED_MAP, &[-1, 0, pages])
}

fn unmap(kernel: &mut Kernel, task: TaskId, page: i64, pages: i64) -> i64 {
    raw(kernel, task, nr::NURITEO_SHARED_UNMAP, &[page, pages])
}

#[test]
fn a_forked_child_holds_what_its_parent_held() {
    let (mut kernel, clock, parent) = boot();
    assert_eq!(map(&mut kernel, parent, 3), 4, "page 1, never used");
    assert_eq!(map(&mut kernel, parent, 2), 16, "page 4");
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    assert!(pid > 0);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(unmap(&mut kernel, parent, 1, 3), 0);
    assert_eq!(unmap(&mut kernel, parent, 4, 2), 0);
    clock.advance(3 * SECOND);
    // The child still holds every page: the next ones are new.
    assert_eq!(map(&mut kernel, parent, 3), 24, "page 6");
    assert_eq!(unmap(&mut kernel, child, 1, 3), 0);
    // Freed pages rest before they are anyone else's.
    assert_eq!(map(&mut kernel, parent, 3), 36, "page 9");
    clock.advance(3 * SECOND);
    assert_eq!(map(&mut kernel, parent, 3), 5, "page 1, to be cleared");
}

#[test]
fn a_process_that_ends_holds_nothing() {
    let (mut kernel, clock, parent) = boot();
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(map(&mut kernel, child, 4), 4);
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, 0);
    let _ = kernel.submit(child, Slot::Sync, frame.build());
    clock.advance(3 * SECOND);
    assert_eq!(map(&mut kernel, parent, 4), 5, "the pages the child held");
}

#[test]
fn what_cannot_be_mapped() {
    let (mut kernel, _clock, task) = boot();
    assert_eq!(map(&mut kernel, task, 0), errno(Errno::EINVAL));
    assert_eq!(map(&mut kernel, task, 1 << 18), errno(Errno::ENOMEM));
    assert_eq!(
        raw(&mut kernel, task, nr::NURITEO_SHARED_MAP, &[5, 0, 1]),
        errno(Errno::EBADF),
        "pages of a file that is not open"
    );
    let dir = call(&mut kernel, task, &openat("/tmp", open::O_RDONLY, 0)).0;
    assert_eq!(
        raw(&mut kernel, task, nr::NURITEO_SHARED_MAP, &[dir, 0, 1]),
        errno(Errno::ENODEV),
        "pages of what is no regular file"
    );
    assert_eq!(unmap(&mut kernel, task, 0, 1), errno(Errno::EINVAL));
    assert_eq!(unmap(&mut kernel, task, 1, 1 << 18), errno(Errno::EINVAL));
    assert_eq!(unmap(&mut kernel, task, 7, 2), 0, "pages nobody holds");
}

/// Maps `pages` pages of the file `fd` from its start.
fn map_file(kernel: &mut Kernel, task: TaskId, fd: i64, pages: i64) -> i64 {
    // The copy is above the pages; which pages it has is asked in a test of its own.
    let got = raw(kernel, task, nr::NURITEO_SHARED_MAP, &[fd, 0, pages]);
    if got < 0 { got } else { got % COPY }
}

/// What the first page of what a file held is multiplied by.
const COPY: i64 = 1 << 20;

/// The pages that are set apart for a file, however few are mapped; its copy has as many.
const AHEAD: i64 = 1 << 12;

#[test]
fn processes_that_map_a_file_are_given_the_same_pages() {
    let (mut kernel, clock, parent) = boot();
    let fd = call(
        &mut kernel,
        parent,
        &openat("/tmp/shared", open::O_RDWR | open::O_CREAT, 0o600),
    )
    .0;
    assert!(fd >= 0);
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    // The first to map it fills the pages; whoever maps it meanwhile waits.
    assert_eq!(
        map_file(&mut kernel, parent, fd, 2),
        4 + 2,
        "page 1, to fill"
    );
    let mut wait = FrameBuilder::new(nr::NURITEO_SHARED_MAP, 1);
    wait.arg(0, fd).arg(1, 0).arg(2, 2);
    assert_eq!(
        kernel.submit(child, Slot::Sync, wait.build()),
        SysOutcome::Blocked
    );
    assert_eq!(
        raw(&mut kernel, parent, nr::NURITEO_SHARED_READY, &[AHEAD + 5]),
        errno(Errno::EINVAL),
        "pages it does not fill"
    );
    assert_eq!(raw(&mut kernel, parent, nr::NURITEO_SHARED_READY, &[1]), 0);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].ret % COPY, 4, "the same pages, filled");
    assert_eq!(
        map_file(&mut kernel, parent, fd, 2),
        errno(Errno::EBUSY),
        "the very same part again"
    );
    let inside = &[fd, 4096, 1];
    let got = raw(&mut kernel, parent, nr::NURITEO_SHARED_MAP, inside);
    assert_eq!(got % COPY, 2 * 4, "a part of them, where it is");
    assert_eq!(unmap(&mut kernel, parent, 2, 1), 0);
    // After the pages of the file come as many for what it held: the next mapping is past them.
    let next = 1 + 2 * AHEAD;
    assert_eq!(map(&mut kernel, parent, 1), next * 4);
    // Both let go: the next to map the file fills new pages.
    assert_eq!(unmap(&mut kernel, parent, 1, 2), 0);
    let only = &[fd, 0, 3, 0, 1];
    assert_eq!(
        raw(&mut kernel, parent, nr::NURITEO_SHARED_MAP, only) % COPY,
        4,
        "a longer part, while the child holds some of it"
    );
    assert_eq!(
        map_file(&mut kernel, parent, fd, AHEAD + 1),
        errno(Errno::EBUSY),
        "more than is set apart"
    );
    assert_eq!(unmap(&mut kernel, parent, 1, 3), 0);
    assert_eq!(unmap(&mut kernel, child, 1, 2), 0);
    assert_eq!(
        raw(&mut kernel, parent, nr::NURITEO_SHARED_MAP, only),
        errno(Errno::ENOENT),
        "nobody has any to join"
    );
    let next = next + 1;
    assert_eq!(map_file(&mut kernel, parent, fd, 3), next * 4 + 2);
    assert_eq!(
        raw(&mut kernel, parent, nr::NURITEO_SHARED_READY, &[next]),
        0
    );
    clock.advance(3 * SECOND);
    assert_eq!(map_file(&mut kernel, child, fd, 3), next * 4);
}

#[test]
fn a_process_that_ends_while_it_fills_pages_leaves_them_to_the_next() {
    let (mut kernel, _clock, parent) = boot();
    let fd = call(
        &mut kernel,
        parent,
        &openat("/tmp/shared", open::O_RDWR | open::O_CREAT, 0o600),
    )
    .0;
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(map_file(&mut kernel, child, fd, 2), 4 + 2);
    let mut wait = FrameBuilder::new(nr::NURITEO_SHARED_MAP, 1);
    wait.arg(0, fd).arg(1, 0).arg(2, 2);
    assert_eq!(
        kernel.submit(parent, Slot::Sync, wait.build()),
        SysOutcome::Blocked
    );
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, 0);
    let _ = kernel.submit(child, Slot::Sync, frame.build());
    let replies: Vec<Reply> = kernel.completions().collect();
    let mapped: Vec<i64> = replies
        .iter()
        .map(|reply| reply.ret % COPY)
        .filter(|ret| *ret > 0)
        .collect();
    let next = 1 + 2 * AHEAD;
    assert_eq!(mapped, [next * 4 + 2], "new pages, for the parent to fill");
}

/// Maps `pages` pages at page `at`.
fn map_at(kernel: &mut Kernel, task: TaskId, fd: i64, pages: i64, at: i64) -> i64 {
    raw(kernel, task, nr::NURITEO_SHARED_MAP, &[fd, 0, pages, at])
}

#[test]
fn pages_of_an_address_are_given_when_no_process_has_them() {
    let (mut kernel, clock, parent) = boot();
    assert_eq!(map(&mut kernel, parent, 8), 4, "page 1");
    assert_eq!(
        map_at(&mut kernel, parent, -1, 1, 3),
        errno(Errno::EBUSY),
        "a page it holds"
    );
    // What it let go of it may have again at once, and the rest stays.
    assert_eq!(unmap(&mut kernel, parent, 3, 2), 0);
    assert_eq!(map_at(&mut kernel, parent, -1, 2, 3), 3 * 4 + 1);
    let fd = call(
        &mut kernel,
        parent,
        &openat("/tmp/shared", open::O_RDWR | open::O_CREAT, 0o600),
    )
    .0;
    assert_eq!(unmap(&mut kernel, parent, 3, 1), 0);
    assert_eq!(
        map_at(&mut kernel, parent, fd, 1, 3),
        9 * COPY + 3 * 4 + 1 + 2,
        "of a file: the copy is where there is room"
    );
    assert_eq!(raw(&mut kernel, parent, nr::NURITEO_SHARED_READY, &[3]), 0);
    assert_eq!(
        map_at(&mut kernel, parent, -1, 1, 9),
        errno(Errno::EBUSY),
        "the copy is in use"
    );
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(unmap(&mut kernel, parent, 5, 1), 0);
    assert_eq!(
        map_at(&mut kernel, parent, -1, 1, 5),
        errno(Errno::EBUSY),
        "the child has it"
    );
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, 0);
    let _ = kernel.submit(child, Slot::Sync, frame.build());
    assert_eq!(
        map_at(&mut kernel, parent, -1, 1, 5),
        errno(Errno::EAGAIN),
        "the runner of the child may still store to it"
    );
    clock.advance(3 * SECOND);
    assert_eq!(map_at(&mut kernel, parent, -1, 1, 5), 5 * 4 + 1);
}

#[test]
fn one_process_fills_the_pages_a_file_gets_again() {
    const PAGE: i64 = 4096;
    let (mut kernel, _clock, parent) = boot();
    let fd = call(
        &mut kernel,
        parent,
        &openat("/tmp/shared", open::O_RDWR | open::O_CREAT, 0o600),
    )
    .0;
    assert_eq!(raw(&mut kernel, parent, nr::FTRUNCATE, &[fd, 3 * PAGE]), 0);
    assert_eq!(map_file(&mut kernel, parent, fd, 4), 4 + 2);
    assert_eq!(raw(&mut kernel, parent, nr::NURITEO_SHARED_READY, &[1]), 0);
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    let refill =
        |kernel: &mut Kernel, task, page| raw(kernel, task, nr::NURITEO_SHARED_REFILL, &[page]);
    assert_eq!(refill(&mut kernel, parent, 4), 0, "past the end");
    assert_eq!(raw(&mut kernel, parent, nr::FTRUNCATE, &[fd, PAGE + 1]), 0);
    assert_eq!(refill(&mut kernel, parent, 3), 0);
    assert_eq!(raw(&mut kernel, parent, nr::FTRUNCATE, &[fd, 4 * PAGE]), 0);
    assert_eq!(
        refill(&mut kernel, parent, 3),
        3 * COPY + 5,
        "pages 3 and 4: page 2 holds the last byte there was"
    );
    let mut wait = FrameBuilder::new(nr::NURITEO_SHARED_REFILL, 1);
    wait.arg(0, 4);
    assert_eq!(
        kernel.submit(child, Slot::Sync, wait.build()),
        SysOutcome::Blocked
    );
    assert_eq!(raw(&mut kernel, parent, nr::NURITEO_SHARED_READY, &[3]), 0);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].ret, 5, "filled by the other");
    assert_eq!(refill(&mut kernel, parent, 9), errno(Errno::EINVAL));
}
