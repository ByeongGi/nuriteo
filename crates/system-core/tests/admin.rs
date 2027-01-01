//! Calls of administration: the names of the system, the kernel log, the filesystem user,
//! the execution domain, resource usage, swap.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, openat};
use system_core::abi::{Errno, FrameBuilder, nr, open};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn root(kernel: &mut Kernel) -> TaskId {
    kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("a root process")
}

/// The node and domain names `uname` reports.
fn names(kernel: &mut Kernel, task: TaskId) -> (String, String) {
    let mut frame = FrameBuilder::new(nr::UNAME, 1);
    frame.output(0, 65 * 6);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    let field = |index: usize| {
        let bytes = &out[index * 65..(index + 1) * 65];
        let end = bytes
            .iter()
            .position(|byte| *byte == 0)
            .expect("a terminator");
        String::from_utf8(bytes[..end].to_vec()).expect("text")
    };
    (field(1), field(5))
}

fn set_name(kernel: &mut Kernel, task: TaskId, number: u32, name: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    frame
        .input(0, name)
        .arg(1, i64::try_from(name.len()).expect("short"));
    call(kernel, task, &frame).0
}

#[test]
fn the_names_of_the_system_are_set_by_an_administrator_and_seen_by_all() {
    let (mut kernel, user) = common::boot_first();
    let admin = root(&mut kernel);
    let (node, domain) = names(&mut kernel, user);
    assert_eq!(
        set_name(&mut kernel, user, nr::SETHOSTNAME, b"mine"),
        errno(Errno::EPERM)
    );
    assert_eq!(
        set_name(&mut kernel, admin, nr::SETHOSTNAME, b"build-host"),
        0
    );
    assert_eq!(names(&mut kernel, user), ("build-host".to_owned(), domain));
    assert_eq!(
        set_name(&mut kernel, admin, nr::SETDOMAINNAME, b"example.test"),
        0
    );
    assert_eq!(
        names(&mut kernel, user),
        ("build-host".to_owned(), "example.test".to_owned())
    );
    // 64 bytes fit a field; one more does not.
    assert_eq!(
        set_name(&mut kernel, admin, nr::SETHOSTNAME, &[b'a'; 64]),
        0
    );
    assert_eq!(names(&mut kernel, user).0.len(), 64);
    assert_eq!(
        set_name(&mut kernel, admin, nr::SETHOSTNAME, &[b'a'; 65]),
        errno(Errno::EINVAL)
    );
    assert_eq!(set_name(&mut kernel, admin, nr::SETHOSTNAME, b""), 0);
    assert_eq!(names(&mut kernel, user).0, "");
    assert_ne!(node, "");
}

fn syslog(kernel: &mut Kernel, task: TaskId, action: i64, len: usize) -> (i64, Vec<u8>) {
    let mut frame = FrameBuilder::new(nr::SYSLOG, 1);
    frame
        .arg(0, action)
        .output(1, len)
        .arg(2, i64::try_from(len).expect("short"));
    call(kernel, task, &frame)
}

#[test]
fn anyone_reads_the_kernel_log_and_only_an_administrator_clears_it() {
    let (mut kernel, user) = common::boot_first();
    let admin = root(&mut kernel);
    assert_eq!(syslog(&mut kernel, user, 10, 0).0, 1 << 14);
    let (read, log) = syslog(&mut kernel, user, 3, 4096);
    let line =
        String::from_utf8(log[..usize::try_from(read).expect("a count")].to_vec()).expect("text");
    assert!(
        line.starts_with("<5>[    0.000000] Linux version "),
        "{line}"
    );
    assert!(line.ends_with('\n'));
    // A short buffer takes the end of the log.
    let (read, tail) = syslog(&mut kernel, user, 3, 5);
    assert_eq!(read, 5);
    assert_eq!(&tail[..5], &line.as_bytes()[line.len() - 5..]);

    for action in [0, 1, 2, 4, 5, 6, 7, 9] {
        assert_eq!(
            syslog(&mut kernel, user, action, 0).0,
            errno(Errno::EPERM),
            "{action}"
        );
    }
    // Who calls is asked before what is asked.
    assert_eq!(syslog(&mut kernel, user, 11, 0).0, errno(Errno::EPERM));
    assert_eq!(syslog(&mut kernel, admin, 11, 0).0, errno(Errno::EINVAL));
    assert_eq!(syslog(&mut kernel, admin, -1, 0).0, errno(Errno::EINVAL));

    assert_eq!(syslog(&mut kernel, admin, 9, 0).0, 0);
    assert_eq!(syslog(&mut kernel, admin, 8, 4).0, 0);
    assert_eq!(syslog(&mut kernel, admin, 8, 0).0, errno(Errno::EINVAL));
    assert_eq!(syslog(&mut kernel, admin, 8, 9).0, errno(Errno::EINVAL));
    assert_eq!(syslog(&mut kernel, admin, 5, 0).0, 0);
    assert_eq!(syslog(&mut kernel, user, 3, 4096).0, 0);
}

#[test]
fn the_filesystem_user_is_whom_file_access_is_checked_as() {
    let (mut kernel, user) = common::boot_first();
    let admin = root(&mut kernel);
    let mode = 0o600;
    let private = |kernel: &mut Kernel, task: TaskId, path: &str| {
        call(
            kernel,
            task,
            &openat(path, open::O_CREAT | open::O_RDWR, mode),
        )
        .0
    };
    assert!(private(&mut kernel, user, "/tmp/of-user") >= 0);
    assert!(private(&mut kernel, admin, "/tmp/of-root") >= 0);

    // It is the effective user until set apart, and the call returns the one before.
    assert_eq!(raw(&mut kernel, admin, nr::SETFSUID, &[1000]), 0);
    assert_eq!(raw(&mut kernel, admin, nr::SETFSUID, &[-1]), 1000);
    assert_eq!(raw(&mut kernel, admin, nr::GETEUID, &[]), 0);
    // As that user for files, root loses its way past permissions, and what it makes is the user's.
    assert_eq!(
        call(
            &mut kernel,
            admin,
            &openat("/tmp/of-root", open::O_RDONLY, 0)
        )
        .0,
        errno(Errno::EACCES)
    );
    assert!(
        call(
            &mut kernel,
            admin,
            &openat("/tmp/of-user", open::O_RDONLY, 0)
        )
        .0 >= 0
    );
    assert!(private(&mut kernel, admin, "/tmp/made-as-user") >= 0);
    assert!(
        call(
            &mut kernel,
            user,
            &openat("/tmp/made-as-user", open::O_RDWR, 0)
        )
        .0 >= 0
    );
    // Back, and root reads anything again.
    assert_eq!(raw(&mut kernel, admin, nr::SETFSUID, &[0]), 1000);
    assert!(
        call(
            &mut kernel,
            admin,
            &openat("/tmp/of-root", open::O_RDONLY, 0)
        )
        .0 >= 0
    );

    // A user may name only ids it has: the request fails without an error.
    assert_eq!(raw(&mut kernel, user, nr::SETFSUID, &[0]), 1000);
    assert_eq!(raw(&mut kernel, user, nr::SETFSUID, &[-1]), 1000);
    assert_eq!(raw(&mut kernel, user, nr::SETFSGID, &[0]), 1000);
    assert_eq!(raw(&mut kernel, user, nr::SETFSGID, &[-1]), 1000);
    assert_eq!(
        call(
            &mut kernel,
            user,
            &openat("/tmp/of-root", open::O_RDONLY, 0)
        )
        .0,
        errno(Errno::EACCES)
    );

    // Changing the effective user takes the filesystem user along.
    assert_eq!(raw(&mut kernel, admin, nr::SETFSUID, &[1000]), 0);
    assert_eq!(raw(&mut kernel, admin, nr::SETRESUID, &[-1, 0, -1]), 0);
    assert_eq!(raw(&mut kernel, admin, nr::SETFSUID, &[-1]), 0);
}

#[test]
fn the_execution_domain_is_kept_and_usage_and_swap_answer_as_linux() {
    let (mut kernel, user) = common::boot_first();
    let admin = root(&mut kernel);
    let ask = i64::from(u32::MAX);
    assert_eq!(raw(&mut kernel, user, nr::PERSONALITY, &[ask]), 0);
    // ADDR_NO_RANDOMIZE, as a debugger sets it.
    assert_eq!(raw(&mut kernel, user, nr::PERSONALITY, &[0x0004_0000]), 0);
    assert_eq!(raw(&mut kernel, user, nr::PERSONALITY, &[ask]), 0x0004_0000);
    let child = kernel
        .create_process(kernel.pid_of(user).expect("live"), ProcessImage::default())
        .expect("a child");
    assert_eq!(
        raw(&mut kernel, child, nr::PERSONALITY, &[ask]),
        0x0004_0000
    );

    for who in [0, -1, 1] {
        let mut frame = FrameBuilder::new(nr::GETRUSAGE, 1);
        frame.arg(0, who).output(1, 144);
        let (ret, out) = call(&mut kernel, user, &frame);
        assert_eq!(ret, 0, "who {who}");
        assert!(
            out[32..].iter().all(|byte| *byte == 0),
            "the two times and nothing else"
        );
    }
    let mut frame = FrameBuilder::new(nr::GETRUSAGE, 1);
    frame.arg(0, 2).output(1, 144);
    assert_eq!(call(&mut kernel, user, &frame).0, errno(Errno::EINVAL));

    let mut swapon = FrameBuilder::new(nr::SWAPON, 1);
    swapon.input(0, &common::cstr("/tmp/swap")).arg(1, 0);
    assert_eq!(call(&mut kernel, user, &swapon).0, errno(Errno::EPERM));
    assert_eq!(call(&mut kernel, admin, &swapon).0, errno(Errno::EINVAL));
    let mut swapoff = FrameBuilder::new(nr::SWAPOFF, 1);
    swapoff.input(0, &common::cstr("/tmp/swap"));
    assert_eq!(call(&mut kernel, user, &swapoff).0, errno(Errno::EPERM));
    assert_eq!(call(&mut kernel, admin, &swapoff).0, errno(Errno::EINVAL));
}
