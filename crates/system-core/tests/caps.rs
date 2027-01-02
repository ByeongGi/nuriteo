//! Capabilities: root's privilege in parts, given up one by one and lost with the user.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const ALL: u64 = (1 << 41) - 1;
const CAP_CHOWN: u64 = 1 << 0;
const CAP_DAC_OVERRIDE: u64 = 1 << 1;
const CAP_DAC_READ_SEARCH: u64 = 1 << 2;
const CAP_SETUID: u64 = 1 << 7;
const PR_GET_KEEPCAPS: i64 = 7;
const PR_SET_KEEPCAPS: i64 = 8;
const PR_CAPBSET_READ: i64 = 23;
const PR_CAPBSET_DROP: i64 = 24;
const PR_SET_NO_NEW_PRIVS: i64 = 38;
const PR_GET_NO_NEW_PRIVS: i64 = 39;
const SECRET: &str = "/tmp/secret";
/// A file only root reads.
const ROOTS: &str = "/tmp/roots";
/// No change, as the id arguments of `setresuid` say it.
const KEEP: i64 = -1;

fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, user) = common::boot_first();
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let made = call(
        &mut kernel,
        user,
        &openat(SECRET, open::O_CREAT | open::O_RDWR, 0o600),
    )
    .0;
    assert!(made >= 0);
    let made = call(
        &mut kernel,
        root,
        &openat(ROOTS, open::O_CREAT | open::O_RDWR, 0o600),
    )
    .0;
    assert!(made >= 0);
    (kernel, user, root)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

/// The effective, permitted and inheritable sets of the process `pid` names.
fn caps(kernel: &mut Kernel, task: TaskId, pid: i64) -> [u64; 3] {
    let mut frame = FrameBuilder::new(nr::CAPGET, 1);
    frame.arg(0, pid).output(1, 24);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    [0, 8, 16].map(|at| u64::from_le_bytes(out[at..at + 8].try_into().expect("eight bytes")))
}

fn capset(kernel: &mut Kernel, task: TaskId, sets: [u64; 3]) -> i64 {
    let [effective, permitted, inheritable] = sets.map(u64::cast_signed);
    raw(
        kernel,
        task,
        nr::CAPSET,
        &[0, effective, permitted, inheritable],
    )
}

fn reads(kernel: &mut Kernel, task: TaskId, path: &str) -> i64 {
    let fd = call(kernel, task, &openat(path, open::O_RDONLY, 0)).0;
    if fd >= 0 {
        assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
        return 0;
    }
    fd
}

fn chown(kernel: &mut Kernel, task: TaskId, path: &str, owner: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::FCHOWNAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, owner)
        .arg(3, KEEP)
        .arg(4, 0);
    call(kernel, task, &frame).0
}

#[test]
fn root_has_every_capability_and_gives_them_up_one_by_one() {
    let (mut kernel, user, root) = boot();
    assert_eq!(caps(&mut kernel, root, 0), [ALL, ALL, 0]);
    assert_eq!(caps(&mut kernel, user, 0), [0, 0, 0]);
    // Anyone reads anyone's.
    assert_eq!(
        caps(&mut kernel, user, i64::from(root.as_u32())),
        [ALL, ALL, 0]
    );
    let mut missing = FrameBuilder::new(nr::CAPGET, 1);
    missing.arg(0, 9999).output(1, 24);
    assert_eq!(call(&mut kernel, user, &missing).0, errno(Errno::ESRCH));

    assert_eq!(
        reads(&mut kernel, root, SECRET),
        0,
        "root reads a user's private file"
    );
    assert_eq!(chown(&mut kernel, root, SECRET, 1000), 0);
    // Out of effect, still permitted: the file is the user's again.
    let unread = ALL & !(CAP_DAC_OVERRIDE | CAP_DAC_READ_SEARCH);
    assert_eq!(capset(&mut kernel, root, [unread, ALL, 0]), 0);
    assert_eq!(reads(&mut kernel, root, SECRET), errno(Errno::EACCES));
    assert_eq!(
        chown(&mut kernel, root, SECRET, 1000),
        0,
        "CAP_CHOWN is in effect"
    );
    // With only the reading one it reads, and searches directories, but does not write.
    assert_eq!(
        capset(&mut kernel, root, [unread | CAP_DAC_READ_SEARCH, ALL, 0]),
        0
    );
    assert_eq!(reads(&mut kernel, root, SECRET), 0);
    let write = openat(SECRET, open::O_WRONLY, 0);
    assert_eq!(call(&mut kernel, root, &write).0, errno(Errno::EACCES));

    // Given up for good.
    let less = ALL & !CAP_CHOWN;
    assert_eq!(capset(&mut kernel, root, [less, less, 0]), 0);
    assert_eq!(chown(&mut kernel, root, SECRET, 0), errno(Errno::EPERM));
    assert_eq!(
        capset(&mut kernel, root, [ALL, ALL, 0]),
        errno(Errno::EPERM)
    );
    assert_eq!(
        capset(&mut kernel, root, [less, less, CAP_CHOWN]),
        errno(Errno::EPERM)
    );
    assert_eq!(
        capset(&mut kernel, root, [less, less, CAP_SETUID]),
        0,
        "permitted, so inheritable"
    );
    assert_eq!(caps(&mut kernel, root, 0), [less, less, CAP_SETUID]);

    assert_eq!(
        capset(&mut kernel, user, [CAP_CHOWN, CAP_CHOWN, 0]),
        errno(Errno::EPERM)
    );
    assert_eq!(
        capset(&mut kernel, user, [0, 0, 0]),
        0,
        "nothing for nothing"
    );
    let other = i64::from(user.as_u32());
    assert_eq!(
        raw(&mut kernel, root, nr::CAPSET, &[other, 0, 0, 0]),
        errno(Errno::EPERM)
    );
}

#[test]
fn the_capabilities_follow_the_user() {
    let (mut kernel, _, root) = boot();
    // A visit to a user takes them out of effect; coming back puts them in again.
    assert_eq!(
        raw(&mut kernel, root, nr::SETRESUID, &[KEEP, 1000, KEEP]),
        0
    );
    assert_eq!(caps(&mut kernel, root, 0), [0, ALL, 0]);
    assert_eq!(reads(&mut kernel, root, ROOTS), errno(Errno::EACCES));
    assert_eq!(raw(&mut kernel, root, nr::SETRESUID, &[KEEP, 0, KEEP]), 0);
    assert_eq!(caps(&mut kernel, root, 0), [ALL, ALL, 0]);
    // Leaving root for good gives up everything, and there is no way back.
    assert_eq!(
        raw(&mut kernel, root, nr::SETRESUID, &[1000, 1000, 1000]),
        0
    );
    assert_eq!(caps(&mut kernel, root, 0), [0, 0, 0]);
    assert_eq!(
        raw(&mut kernel, root, nr::SETUID, &[0]),
        errno(Errno::EPERM)
    );
}

#[test]
fn keepcaps_leaves_the_permitted_set_to_a_process_that_leaves_root() {
    let (mut kernel, user, root) = boot();
    assert_eq!(raw(&mut kernel, root, nr::PRCTL, &[PR_GET_KEEPCAPS]), 0);
    assert_eq!(
        raw(&mut kernel, root, nr::PRCTL, &[PR_SET_KEEPCAPS, 2]),
        errno(Errno::EINVAL)
    );
    assert_eq!(raw(&mut kernel, root, nr::PRCTL, &[PR_SET_KEEPCAPS, 1]), 0);
    assert_eq!(raw(&mut kernel, root, nr::PRCTL, &[PR_GET_KEEPCAPS]), 1);
    assert_eq!(
        raw(&mut kernel, root, nr::SETRESUID, &[1000, 1000, 1000]),
        0
    );
    assert_eq!(caps(&mut kernel, root, 0), [0, ALL, 0]);
    // What a server does after it drops root: keep the one capability it needs.
    assert_eq!(capset(&mut kernel, root, [CAP_CHOWN, CAP_CHOWN, 0]), 0);
    assert_eq!(
        chown(&mut kernel, root, SECRET, 0),
        0,
        "a user with CAP_CHOWN"
    );
    assert_eq!(chown(&mut kernel, user, SECRET, 1000), errno(Errno::EPERM));
    assert_eq!(reads(&mut kernel, root, ROOTS), errno(Errno::EACCES));
}

#[test]
fn prctl_reads_and_narrows_the_bounding_set() {
    let (mut kernel, user, root) = boot();
    assert_eq!(raw(&mut kernel, root, nr::PRCTL, &[PR_CAPBSET_READ, 0]), 1);
    assert_eq!(
        raw(&mut kernel, root, nr::PRCTL, &[PR_CAPBSET_READ, 41]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, user, nr::PRCTL, &[PR_CAPBSET_DROP, 0]),
        errno(Errno::EPERM)
    );
    assert_eq!(raw(&mut kernel, root, nr::PRCTL, &[PR_CAPBSET_DROP, 0]), 0);
    assert_eq!(raw(&mut kernel, root, nr::PRCTL, &[PR_CAPBSET_READ, 0]), 0);
    assert_eq!(
        caps(&mut kernel, root, 0),
        [ALL, ALL, 0],
        "the sets it has are as they were"
    );

    assert_eq!(raw(&mut kernel, user, nr::PRCTL, &[PR_GET_NO_NEW_PRIVS]), 0);
    assert_eq!(
        raw(&mut kernel, user, nr::PRCTL, &[PR_SET_NO_NEW_PRIVS, 0]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, user, nr::PRCTL, &[PR_SET_NO_NEW_PRIVS, 1]),
        0
    );
    assert_eq!(raw(&mut kernel, user, nr::PRCTL, &[PR_GET_NO_NEW_PRIVS]), 1);
    assert_eq!(
        raw(&mut kernel, user, nr::PRCTL, &[9999]),
        errno(Errno::EINVAL)
    );
    // PR_GET_DUMPABLE and PR_SET_DUMPABLE: kept, and only 0 and 1 are set.
    assert_eq!(raw(&mut kernel, user, nr::PRCTL, &[3]), 1);
    assert_eq!(raw(&mut kernel, user, nr::PRCTL, &[4, 0]), 0);
    assert_eq!(raw(&mut kernel, user, nr::PRCTL, &[3]), 0);
    assert_eq!(
        raw(&mut kernel, user, nr::PRCTL, &[4, 2]),
        errno(Errno::EINVAL)
    );

    let fd = call(
        &mut kernel,
        root,
        &openat("/proc/self/status", open::O_RDONLY, 0),
    )
    .0;
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 4096).arg(2, 4096);
    let (length, text) = call(&mut kernel, root, &read);
    let text =
        String::from_utf8_lossy(&text[..usize::try_from(length).expect("a count")]).into_owned();
    assert!(text.contains("CapEff:\t000001ffffffffff\n"), "{text}");
    assert!(text.contains("CapBnd:\t000001fffffffffe\n"), "{text}");
}

#[test]
fn the_user_a_thread_changes_to_is_its_own() {
    let (mut kernel, _, root) = boot();
    let other = kernel.create_thread(root).expect("a thread");
    let become_user = [1000, 1000, 1000];
    assert_eq!(raw(&mut kernel, other, nr::SETRESUID, &become_user), 0);
    assert_eq!(raw(&mut kernel, other, nr::GETUID, &[]), 1000);
    assert_eq!(raw(&mut kernel, root, nr::GETUID, &[]), 0);
    assert_eq!(reads(&mut kernel, other, ROOTS), errno(Errno::EACCES));
    assert_eq!(reads(&mut kernel, root, ROOTS), 0);
    // Each is asked for by its own number, and a thread starts as the one that made it.
    assert_eq!(
        caps(&mut kernel, root, i64::from(other.as_u32())),
        [0, 0, 0]
    );
    assert_eq!(caps(&mut kernel, other, 0), [0, 0, 0]);
    assert_eq!(caps(&mut kernel, root, 0), [ALL, ALL, 0]);
    let third = kernel.create_thread(other).expect("a thread");
    assert_eq!(raw(&mut kernel, third, nr::GETUID, &[]), 1000);
}

#[test]
fn the_secure_bits_say_what_changing_user_leaves() {
    const PR_GET_SECUREBITS: i64 = 27;
    const PR_SET_SECUREBITS: i64 = 28;
    const NO_SETUID_FIXUP: i64 = 1 << 2;
    const KEEP_CAPS: i64 = 1 << 4;
    const KEEP_CAPS_LOCKED: i64 = 1 << 5;
    let (mut kernel, user, root) = boot();
    let prctl = |kernel: &mut Kernel, task, args: &[i64]| raw(kernel, task, nr::PRCTL, args);
    assert_eq!(
        prctl(&mut kernel, user, &[PR_SET_SECUREBITS, NO_SETUID_FIXUP]),
        errno(Errno::EPERM)
    );
    assert_eq!(prctl(&mut kernel, root, &[PR_SET_KEEPCAPS, 1]), 0);
    assert_eq!(
        prctl(&mut kernel, root, &[PR_GET_SECUREBITS]),
        KEEP_CAPS,
        "PR_SET_KEEPCAPS is one of them"
    );
    let bits = NO_SETUID_FIXUP | KEEP_CAPS_LOCKED;
    assert_eq!(prctl(&mut kernel, root, &[PR_SET_SECUREBITS, bits]), 0);
    assert_eq!(
        prctl(&mut kernel, root, &[PR_SET_KEEPCAPS, 1]),
        errno(Errno::EPERM),
        "it is locked"
    );
    assert_eq!(
        prctl(&mut kernel, root, &[PR_SET_SECUREBITS, 0]),
        errno(Errno::EPERM)
    );
    let become_user = [1000, 1000, 1000];
    assert_eq!(raw(&mut kernel, root, nr::SETRESUID, &become_user), 0);
    assert_eq!(caps(&mut kernel, root, 0), [ALL, ALL, 0]);
}
