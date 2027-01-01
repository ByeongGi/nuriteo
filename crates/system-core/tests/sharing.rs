//! Processes that `clone` made to share their descriptors (`CLONE_FILES`) or their root,
//! working directory and umask (`CLONE_FS`).

#![cfg(feature = "kernel")]

mod common;

use common::{boot_first, call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, nr, open};
use system_core::{Kernel, Pid, TaskId};

const CLONE_FS: i64 = 0x200;
const CLONE_FILES: i64 = 0x400;
const CLONE_NEWUSER: i64 = 0x1000_0000;
const SIGCHLD: i64 = 17;
const KCMP_FILES: i64 = 2;
const KCMP_FS: i64 = 3;

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

/// A child with `flags` whose runner has not taken its state yet.
fn fork(kernel: &mut Kernel, of: TaskId, flags: i64) -> TaskId {
    let pid = raw(kernel, of, nr::NURITEO_FORK, &[0, flags, SIGCHLD]);
    TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a child")))
}

/// What the runner does last before the program of a child goes on.
fn resume(kernel: &mut Kernel, task: TaskId) {
    const SIG_SETMASK: i64 = 2;
    let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    frame
        .arg(0, SIG_SETMASK)
        .input(1, &0_u64.to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

fn open(kernel: &mut Kernel, task: TaskId, path: &str) -> i64 {
    call(kernel, task, &openat(path, open::O_RDONLY, 0)).0
}

fn is_open(kernel: &mut Kernel, task: TaskId, fd: i64) -> bool {
    const F_GETFD: i64 = 1;
    raw(kernel, task, nr::FCNTL, &[fd, F_GETFD, 0]) >= 0
}

fn chdir(kernel: &mut Kernel, task: TaskId, path: &str) {
    let mut frame = FrameBuilder::new(nr::CHDIR, 1);
    frame.input(0, &cstr(path));
    assert_eq!(call(kernel, task, &frame).0, 0);
}

fn cwd(kernel: &mut Kernel, task: TaskId) -> String {
    let mut frame = FrameBuilder::new(nr::GETCWD, 1);
    frame.output(0, 256).arg(1, 256);
    let (ret, out) = call(kernel, task, &frame);
    let length = usize::try_from(ret).expect("a path") - 1;
    String::from_utf8(out[..length].to_vec()).expect("utf8")
}

fn same(kernel: &mut Kernel, one: TaskId, other: TaskId, what: i64) -> bool {
    let ids = [one, other].map(|task| i64::from(task.as_u32()));
    raw(kernel, one, nr::KCMP, &[ids[0], ids[1], what, 0, 0]) == 0
}

#[test]
fn a_child_with_clone_files_has_the_descriptors_of_its_parent_once_it_runs() {
    let (mut kernel, parent) = boot_first();
    let kernel = &mut kernel;
    let kept = open(kernel, parent, "/");
    let child = fork(kernel, parent, CLONE_FILES);
    // Its runner reads the state of the parent through a copy, and closes what it read from.
    assert_eq!(raw(kernel, child, nr::CLOSE, &[kept]), 0);
    assert!(is_open(kernel, parent, kept));
    resume(kernel, child);
    assert!(same(kernel, parent, child, KCMP_FILES));
    assert!(!same(kernel, parent, child, KCMP_FS));

    assert!(is_open(kernel, child, kept));
    assert_eq!(raw(kernel, child, nr::CLOSE, &[kept]), 0);
    assert!(!is_open(kernel, parent, kept), "closed for both");
    let theirs = open(kernel, child, "/");
    assert!(is_open(kernel, parent, theirs));

    // A copy of its own, by unshare or for closing.
    const CLOSE_RANGE_UNSHARE: i64 = 2;
    let range = [theirs, theirs, CLOSE_RANGE_UNSHARE];
    assert_eq!(raw(kernel, child, nr::CLOSE_RANGE, &range), 0);
    assert!(!is_open(kernel, child, theirs) && is_open(kernel, parent, theirs));
    let other = fork(kernel, parent, CLONE_FILES);
    resume(kernel, other);
    assert_eq!(raw(kernel, other, nr::UNSHARE, &[CLONE_FILES]), 0);
    assert!(!same(kernel, parent, other, KCMP_FILES));
    assert_eq!(raw(kernel, other, nr::CLOSE, &[theirs]), 0);
    assert!(is_open(kernel, parent, theirs));
}

#[test]
fn a_shared_table_closes_with_the_last_process_that_has_it() {
    let (mut kernel, parent) = boot_first();
    let kernel = &mut kernel;
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8).arg(1, i64::from(open::O_NONBLOCK));
    let (_, ends) = call(kernel, parent, &pipe);
    let end = |at: usize| i64::from(i32::from_le_bytes(ends[at..at + 4].try_into().unwrap()));
    let [read, write] = [end(0), end(4)];
    let middle = fork(kernel, parent, 0);
    resume(kernel, middle);
    for task in [parent, middle] {
        let closed = if task == parent { write } else { read };
        assert_eq!(raw(kernel, task, nr::CLOSE, &[closed]), 0);
    }
    // The last one never ran: it was to share what its parent leaves it.
    let last = fork(kernel, middle, CLONE_FILES);
    let ended = |kernel: &mut Kernel| {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, read).output(1, 1).arg(2, 1);
        call(kernel, parent, &frame).0 == 0
    };
    for task in [middle, last] {
        assert!(!ended(kernel), "someone may write");
        let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
        frame.arg(0, 0);
        let _ = kernel.submit(task, system_core::wait::Slot::Sync, frame.build());
    }
    assert!(ended(kernel));
}

#[test]
fn a_child_with_clone_fs_goes_where_its_parent_goes() {
    let (mut kernel, parent) = boot_first();
    let kernel = &mut kernel;
    let child = fork(kernel, parent, CLONE_FS);
    resume(kernel, child);
    assert!(same(kernel, parent, child, KCMP_FS));
    chdir(kernel, child, "/dev");
    assert_eq!(cwd(kernel, parent), "/dev");
    raw(kernel, parent, nr::UMASK, &[0o027]);
    assert_eq!(raw(kernel, child, nr::UMASK, &[0o027]), 0o027);

    assert_eq!(raw(kernel, child, nr::UNSHARE, &[CLONE_FS]), 0);
    chdir(kernel, child, "/");
    assert_eq!(cwd(kernel, parent), "/dev");
    // A user namespace is for a process that no other can move.
    assert_eq!(
        raw(
            kernel,
            parent,
            nr::NURITEO_FORK,
            &[0, CLONE_FS | CLONE_NEWUSER, SIGCHLD]
        ),
        errno(Errno::EINVAL)
    );
    let apart = fork(kernel, parent, CLONE_FS);
    resume(kernel, apart);
    assert_eq!(raw(kernel, apart, nr::UNSHARE, &[CLONE_NEWUSER]), 0);
    chdir(kernel, apart, "/");
    assert_eq!(cwd(kernel, parent), "/dev");
}
