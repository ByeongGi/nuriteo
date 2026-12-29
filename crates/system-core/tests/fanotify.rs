//! fanotify groups that report files by their handles.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const NONBLOCK: u32 = 0x2;
const REPORT_FID: u32 = 0x200;
const REPORT_DFID_NAME: u32 = 0xc00;
const MARK_ADD: u32 = 0x1;
const MARK_REMOVE: u32 = 0x2;
const MARK_IGNORED_MASK: u32 = 0x20;
const MARK_IGNORED_SURV_MODIFY: u32 = 0x40;
const MARK_FLUSH: u32 = 0x80;
const MARK_FILESYSTEM: u32 = 0x100;
const ACCESS: u64 = 0x1;
const MODIFY: u64 = 0x2;
const CLOSE_WRITE: u64 = 0x8;
const OPEN: u64 = 0x20;
const CREATE: u64 = 0x100;
const DELETE: u64 = 0x200;
const DELETE_SELF: u64 = 0x400;
const ONDIR: u64 = 0x4000_0000;
const ON_CHILD: u64 = 0x0800_0000;

fn init(kernel: &mut Kernel, task: TaskId, flags: u32) -> i64 {
    let mut frame = FrameBuilder::new(nr::FANOTIFY_INIT, 1);
    frame
        .arg(0, i64::from(flags))
        .arg(1, i64::from(open::O_RDONLY));
    call(kernel, task, &frame).0
}

fn mark(kernel: &mut Kernel, task: TaskId, group: i64, flags: u32, mask: u64, path: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::FANOTIFY_MARK, 1);
    frame
        .arg(0, group)
        .arg(1, i64::from(flags))
        .arg(2, mask.cast_signed())
        .arg(3, i64::from(at::AT_FDCWD))
        .input(4, &cstr(path));
    call(kernel, task, &frame).0
}

/// One event as read: its mask, who did it, and each record as its type, the inode number of
/// its handle, and its name.
#[derive(Debug, PartialEq, Eq)]
struct Seen {
    mask: u64,
    pid: i32,
    infos: Vec<(u8, u64, String)>,
}

/// Reads what is queued; nothing queued is no event.
fn events(kernel: &mut Kernel, task: TaskId, group: i64) -> Vec<Seen> {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, group).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &frame);
    if count == errno(Errno::EAGAIN) {
        return Vec::new();
    }
    let mut seen = Vec::new();
    let mut rest = &out[..usize::try_from(count).expect("a count")];
    while !rest.is_empty() {
        let word = |from: usize| {
            u32::from_le_bytes(rest[from..from + 4].try_into().expect("in the event"))
        };
        let length = word(0) as usize;
        assert_eq!(
            (rest[4], rest[6]),
            (3, 24),
            "the version and the metadata's length"
        );
        assert_eq!(word(16).cast_signed(), -1, "no descriptor");
        let mut infos = Vec::new();
        let mut at = 24;
        while at < length {
            let info = &rest[at..];
            let size = usize::from(u16::from_le_bytes([info[2], info[3]]));
            assert_eq!(u32::from_le_bytes(info[12..16].try_into().unwrap()), 12);
            let ino = u64::from_le_bytes(info[20..28].try_into().unwrap());
            let name = info[32..size]
                .split(|byte| *byte == 0)
                .next()
                .unwrap_or(&[]);
            infos.push((
                info[0],
                ino,
                String::from_utf8(name.to_vec()).expect("utf8"),
            ));
            at += size;
        }
        seen.push(Seen {
            mask: u64::from(word(8)) | u64::from(word(12)) << 32,
            pid: word(20).cast_signed(),
            infos,
        });
        rest = &rest[length..];
    }
    seen
}

fn ino_of(session: &mut Session, path: &str) -> u64 {
    let mut frame = FrameBuilder::new(nr::NAME_TO_HANDLE_AT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .output(2, 20)
        .arg(3, len(20))
        .arg(4, 0);
    let (ret, out) = session.run(&frame);
    assert_eq!(ret, 20, "{path}");
    u64::from_le_bytes(out[8..16].try_into().unwrap())
}

fn root(session: &mut Session) -> TaskId {
    session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists")
}

#[test]
fn a_user_has_a_group_that_reports_handles_and_marks_files() {
    let mut session = Session::new();
    let me = session.task;
    let kernel = &mut session.kernel;
    assert_eq!(init(kernel, me, 0), errno(Errno::EPERM));
    assert_eq!(init(kernel, me, REPORT_FID | 0x10), errno(Errno::EPERM));
    assert_eq!(init(kernel, me, 0x800), errno(Errno::EINVAL));
    assert_eq!(init(kernel, me, REPORT_FID | 0x1000), errno(Errno::EINVAL));
    let group = init(kernel, me, REPORT_FID | NONBLOCK);
    assert!(group >= 0);
    for (flags, mask, path, want) in [
        (MARK_ADD | MARK_FILESYSTEM, MODIFY, "/tmp", Errno::EPERM),
        (MARK_ADD | 0x10, MODIFY, "/tmp", Errno::EPERM),
        (MARK_ADD, 0, "/tmp", Errno::EINVAL),
        (MARK_ADD | MARK_REMOVE, MODIFY, "/tmp", Errno::EINVAL),
        (MARK_ADD, 1 << 32, "/tmp", Errno::EINVAL),
        (MARK_ADD, 0x1_0000, "/tmp", Errno::EINVAL),
        (MARK_ADD | 0x400, MODIFY, "/tmp", Errno::EINVAL),
        (MARK_REMOVE, MODIFY, "/tmp", Errno::ENOENT),
        (MARK_ADD, MODIFY, "/tmp/none", Errno::ENOENT),
        (MARK_ADD, MODIFY, "/proc", Errno::ENODEV),
    ] {
        assert_eq!(
            mark(kernel, me, group, flags, mask, path),
            errno(want),
            "{flags:#x} {mask:#x} {path}"
        );
    }
    assert_eq!(
        mark(kernel, me, 99, MARK_ADD, MODIFY, "/tmp"),
        errno(Errno::EBADF)
    );

    // A mark on a file: with only its handle reported, an event is the file's.
    session.write_file("/tmp/file", b"");
    let file = ino_of(&mut session, "/tmp/file");
    let me_pid = i32::try_from(me.as_u32()).expect("small");
    let kernel = &mut session.kernel;
    assert_eq!(
        mark(
            kernel,
            me,
            group,
            MARK_ADD,
            MODIFY | CLOSE_WRITE,
            "/tmp/file"
        ),
        0
    );
    assert!(events(kernel, me, group).is_empty());
    session.write_file("/tmp/file", b"more");
    assert_eq!(
        events(&mut session.kernel, me, group),
        [Seen {
            mask: MODIFY | CLOSE_WRITE,
            pid: me_pid,
            infos: vec![(1, file, String::new())],
        }],
        "the events of one file by one process are one event"
    );

    // What another does is told without who did it.
    let other = root(&mut session);
    let kernel = &mut session.kernel;
    let (fd, _) = call(kernel, other, &openat("/tmp/file", open::O_WRONLY, 0));
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b"x").arg(2, 1);
    assert_eq!(call(kernel, other, &write).0, 1);
    let seen = events(kernel, me, group);
    assert_eq!((seen.len(), seen[0].mask, seen[0].pid), (1, MODIFY, 0));

    // Taking the events away takes the mark away.
    assert_eq!(mark(kernel, me, group, MARK_REMOVE, MODIFY, "/tmp/file"), 0);
    assert_eq!(
        mark(kernel, me, group, MARK_REMOVE, CLOSE_WRITE, "/tmp/file"),
        0
    );
    assert_eq!(
        mark(kernel, me, group, MARK_REMOVE, CLOSE_WRITE, "/tmp/file"),
        errno(Errno::ENOENT)
    );
    session.write_file("/tmp/file", b"again");
    assert!(events(&mut session.kernel, me, group).is_empty());
}

#[test]
fn a_directory_is_told_of_its_entries_and_with_on_child_of_what_is_in_it() {
    let mut session = Session::new();
    let me = session.task;
    let pid = i32::try_from(me.as_u32()).expect("small");
    let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
    mkdir
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/dir"))
        .arg(2, 0o755);
    assert_eq!(session.ret(&mkdir), 0);
    let dir = ino_of(&mut session, "/tmp/dir");
    let kernel = &mut session.kernel;
    let names = init(kernel, me, REPORT_FID | REPORT_DFID_NAME | NONBLOCK);
    let plain = init(kernel, me, REPORT_FID | NONBLOCK);
    let asked = CREATE | DELETE | MODIFY | CLOSE_WRITE;
    // One group with FAN_EVENT_ON_CHILD and one without, and neither with FAN_ONDIR.
    assert_eq!(
        mark(kernel, me, names, MARK_ADD, asked | ON_CHILD, "/tmp/dir"),
        0
    );
    assert_eq!(mark(kernel, me, plain, MARK_ADD, asked, "/tmp/dir"), 0);

    session.write_file("/tmp/dir/one", b"x");
    let one = ino_of(&mut session, "/tmp/dir/one");
    let seen = |mask, infos: Vec<(u8, u64, &str)>| Seen {
        mask,
        pid,
        infos: infos
            .into_iter()
            .map(|(kind, ino, name)| (kind, ino, name.to_owned()))
            .collect(),
    };
    assert_eq!(
        events(&mut session.kernel, me, names),
        [
            seen(CREATE, vec![(2, dir, "one")]),
            seen(MODIFY | CLOSE_WRITE, vec![(2, dir, "one"), (1, one, "")]),
        ]
    );
    // Without names an entry made is the directory's event; what happens to the file inside
    // is not asked for.
    assert_eq!(
        events(&mut session.kernel, me, plain),
        [seen(CREATE, vec![(1, dir, "")])]
    );

    // A directory made in it is not told of without FAN_ONDIR.
    let mut sub = FrameBuilder::new(nr::MKDIRAT, 1);
    sub.arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/dir/sub"))
        .arg(2, 0o755);
    assert_eq!(session.ret(&sub), 0);
    assert!(events(&mut session.kernel, me, names).is_empty());
    let kernel = &mut session.kernel;
    assert_eq!(mark(kernel, me, names, MARK_ADD, ONDIR, "/tmp/dir"), 0);
    let mut rmdir = FrameBuilder::new(nr::UNLINKAT, 1);
    rmdir
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/dir/sub"))
        .arg(2, i64::from(at::AT_REMOVEDIR));
    assert_eq!(session.ret(&rmdir), 0);
    assert_eq!(
        events(&mut session.kernel, me, names),
        [seen(DELETE | ONDIR, vec![(2, dir, "sub")])]
    );

    // An ignore mask hides an event of the file it is on until the file is written, unless it
    // is to survive that.
    let kernel = &mut session.kernel;
    let ignore = MARK_ADD | MARK_IGNORED_MASK;
    assert_eq!(
        mark(kernel, me, names, ignore, CLOSE_WRITE, "/tmp/dir/one"),
        0
    );
    let fd = session.open("/tmp/dir/one", open::O_WRONLY);
    session.close(fd);
    assert!(events(&mut session.kernel, me, names).is_empty());
    session.write_file("/tmp/dir/one", b"z");
    let second = events(&mut session.kernel, me, names);
    assert_eq!(
        second[0].mask,
        MODIFY | CLOSE_WRITE,
        "the write cleared the ignore mask"
    );
    let kernel = &mut session.kernel;
    let surviving = ignore | MARK_IGNORED_SURV_MODIFY;
    assert_eq!(
        mark(kernel, me, names, surviving, MODIFY, "/tmp/dir/one"),
        0
    );
    session.write_file("/tmp/dir/one", b"1");
    session.write_file("/tmp/dir/one", b"2");
    let third = events(&mut session.kernel, me, names);
    assert_eq!(
        third,
        [seen(CLOSE_WRITE, vec![(2, dir, "one"), (1, one, "")])]
    );

    // FAN_MARK_FLUSH takes every mark of the group away.
    let kernel = &mut session.kernel;
    assert_eq!(mark(kernel, me, names, MARK_FLUSH, 0, "/tmp/dir"), 0);
    session.write_file("/tmp/dir/two", b"x");
    assert!(events(&mut session.kernel, me, names).is_empty());
    assert_eq!(events(&mut session.kernel, me, plain).len(), 1);
}

#[test]
fn root_marks_a_filesystem_and_a_read_waits_for_an_event() {
    let mut session = Session::new();
    let me = session.task;
    let admin = root(&mut session);
    let kernel = &mut session.kernel;
    // A group that reports descriptors is not here: a program that finds no call goes without.
    assert_eq!(init(kernel, admin, 0), errno(Errno::ENOSYS));
    assert_eq!(init(kernel, admin, 0x4), errno(Errno::EINVAL));
    let group = init(
        kernel,
        admin,
        REPORT_FID | REPORT_DFID_NAME | 0x100 | 0x10 | NONBLOCK,
    );
    let waiting = init(kernel, admin, REPORT_FID);
    assert!(group >= 0 && waiting >= 0, "{group} {waiting}");
    let made = CREATE | ONDIR;
    assert_eq!(
        mark(
            kernel,
            admin,
            waiting,
            MARK_ADD | MARK_FILESYSTEM,
            made,
            "/tmp"
        ),
        0
    );
    assert_eq!(
        mark(kernel, admin, group, MARK_ADD | 0x10, OPEN, "/tmp"),
        errno(Errno::EINVAL),
        "a mount mark"
    );
    let all = CREATE | OPEN | ACCESS | DELETE_SELF | ONDIR;
    assert_eq!(
        mark(
            kernel,
            admin,
            group,
            MARK_ADD | MARK_FILESYSTEM,
            all,
            "/tmp"
        ),
        0
    );

    // Nothing has happened: the read waits, and an event of the filesystem wakes it.
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, waiting).output(1, 4096).arg(2, 4096);
    assert_eq!(
        session.kernel.submit(admin, Slot::Sync, read.build()),
        SysOutcome::Blocked
    );
    let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
    mkdir
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/deep"))
        .arg(2, 0o755);
    assert_eq!(session.ret(&mkdir), 0);
    let woken: Vec<_> = session.kernel.completions().collect();
    assert_eq!(woken.len(), 1, "the read ends");
    assert!(woken[0].ret > 0);

    // Anywhere on the filesystem, and the thread that did it: root is told who.
    let top = ino_of(&mut session, "/tmp");
    let seen = events(&mut session.kernel, admin, group);
    assert_eq!(seen[0].mask, CREATE | ONDIR);
    assert_eq!(seen[0].infos, [(2, top, "deep".to_owned())]);
    session.write_file("/tmp/deep/file", b"x");
    let tmp = ino_of(&mut session, "/tmp/deep");
    let seen = events(&mut session.kernel, admin, group);
    assert_eq!(seen[0].mask, CREATE);
    assert_eq!(seen[0].infos, [(2, tmp, "file".to_owned())]);
    assert_eq!(seen[0].pid, i32::try_from(me.as_u32()).expect("small"));
    assert!(seen.iter().any(|event| event.mask & OPEN != 0));

    // Elsewhere is another filesystem.
    session.write_file("/home/user/elsewhere", b"x");
    assert!(events(&mut session.kernel, admin, group).is_empty());

    // What is ready is counted, and the group closes with its marks.
    session.write_file("/tmp/deep/other", b"x");
    let mut poll = FrameBuilder::new(nr::IOCTL, 1);
    poll.arg(0, group).arg(1, 0x541b).output(2, 4);
    let (ret, pending) = call(&mut session.kernel, admin, &poll);
    assert_eq!(ret, 0);
    assert!(i32::from_le_bytes(pending[..4].try_into().unwrap()) >= 24 + 40);
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, group);
    assert_eq!(call(&mut session.kernel, admin, &close).0, 0);
    session.write_file("/tmp/deep/last", b"x");
}
