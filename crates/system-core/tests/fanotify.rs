//! fanotify groups: those that report files by their handles, those that are given descriptors of
//! them, and those that are asked before a file is opened or read.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, catch, cstr, errno, len, openat, tgkill};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const NONBLOCK: u32 = 0x2;
const CLASS_CONTENT: u32 = 0x4;
const CLASS_PRE_CONTENT: u32 = 0x8;
const REPORT_PIDFD: u32 = 0x80;
const REPORT_FID: u32 = 0x200;
const REPORT_DFID_NAME: u32 = 0xc00;
const MARK_ADD: u32 = 0x1;
const MARK_REMOVE: u32 = 0x2;
const MARK_MOUNT: u32 = 0x10;
const MARK_IGNORED_MASK: u32 = 0x20;
const MARK_IGNORED_SURV_MODIFY: u32 = 0x40;
const MARK_FLUSH: u32 = 0x80;
const MARK_FILESYSTEM: u32 = 0x100;
const ACCESS: u64 = 0x1;
const MODIFY: u64 = 0x2;
const CLOSE_WRITE: u64 = 0x8;
const CLOSE_NOWRITE: u64 = 0x10;
const OPEN: u64 = 0x20;
const OPEN_EXEC: u64 = 0x1000;
const OPEN_PERM: u64 = 0x1_0000;
const ACCESS_PERM: u64 = 0x2_0000;
const OPEN_EXEC_PERM: u64 = 0x4_0000;
const ALLOW: u32 = 1;
const DENY: u32 = 2;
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
    assert_eq!(
        init(kernel, admin, CLASS_CONTENT | REPORT_FID),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        init(kernel, admin, CLASS_CONTENT | 0x8),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        init(kernel, admin, REPORT_PIDFD | 0x100),
        errno(Errno::EINVAL)
    );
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
        mark(kernel, admin, group, MARK_ADD | MARK_MOUNT, CREATE, "/tmp"),
        errno(Errno::EINVAL),
        "a mount is told of open files alone"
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

/// One event of a group that is given descriptors: its mask, the descriptor, who did it, and
/// what follows it.
#[derive(Debug, PartialEq, Eq)]
struct Given {
    mask: u64,
    fd: i64,
    pid: u32,
    rest: Vec<u8>,
}

fn given(kernel: &mut Kernel, task: TaskId, group: i64) -> Vec<Given> {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, group).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &frame);
    if count == errno(Errno::EAGAIN) {
        return Vec::new();
    }
    let mut events = Vec::new();
    let mut rest = &out[..usize::try_from(count).expect("a count")];
    while !rest.is_empty() {
        let word =
            |from: usize| u32::from_le_bytes(rest[from..from + 4].try_into().expect("in it"));
        let length = word(0) as usize;
        events.push(Given {
            mask: u64::from(word(8)),
            fd: i64::from(word(16).cast_signed()),
            pid: word(20),
            rest: rest[24..length].to_vec(),
        });
        rest = &rest[length..];
    }
    events
}

/// The one event there is, whose descriptor is closed again.
fn asked(kernel: &mut Kernel, task: TaskId, group: i64) -> (u64, i64) {
    let events = given(kernel, task, group);
    assert_eq!(events.len(), 1, "{events:?}");
    close(kernel, task, events[0].fd);
    (events[0].mask, events[0].fd)
}

fn close(kernel: &mut Kernel, task: TaskId, fd: i64) {
    let mut frame = FrameBuilder::new(nr::CLOSE, 1);
    frame.arg(0, fd);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

fn answer(kernel: &mut Kernel, task: TaskId, group: i64, fd: i64, response: u32) -> i64 {
    let fd = i32::try_from(fd).expect("a descriptor");
    let bytes = [fd.to_le_bytes(), response.to_le_bytes()].concat();
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, group).input(1, &bytes).arg(2, 8);
    call(kernel, task, &frame).0
}

fn read_frame(fd: i64) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 16).arg(2, 16);
    frame
}

fn blocks(kernel: &mut Kernel, task: TaskId, frame: &FrameBuilder) {
    assert_eq!(
        kernel.submit(task, Slot::Sync, frame.build()),
        SysOutcome::Blocked
    );
}

/// The result of the one call that ended.
fn ended(kernel: &mut Kernel) -> i64 {
    let ended: Vec<_> = kernel.completions().map(|reply| reply.ret).collect();
    assert_eq!(ended.len(), 1, "{ended:?}");
    ended[0]
}

#[test]
fn a_group_without_handles_is_given_a_descriptor_of_the_file() {
    let mut session = Session::new();
    let me = session.task;
    let admin = root(&mut session);
    session.write_file("/tmp/file", b"what is in it");
    let kernel = &mut session.kernel;
    let group = init(kernel, admin, NONBLOCK | REPORT_PIDFD);
    assert!(group >= 0, "{group}");
    for (flags, mask, want) in [
        (MARK_ADD, CREATE, Errno::EINVAL),
        (MARK_ADD, DELETE_SELF, Errno::EINVAL),
        (MARK_ADD, OPEN_PERM, Errno::EINVAL),
    ] {
        assert_eq!(
            mark(kernel, admin, group, flags, mask, "/tmp/file"),
            errno(want),
            "{mask:#x}"
        );
    }
    let all = ACCESS | MODIFY | CLOSE_WRITE | CLOSE_NOWRITE | OPEN | OPEN_EXEC;
    assert_eq!(mark(kernel, admin, group, MARK_ADD, all, "/tmp/file"), 0);
    session.read_file("/tmp/file").expect("it is there");
    let who = session.task.as_u32();
    let kernel = &mut session.kernel;
    let events = given(kernel, admin, group);
    assert_eq!(events.len(), 1, "one process and one file: {events:?}");
    assert_eq!(events[0].mask, OPEN | ACCESS | CLOSE_NOWRITE);
    assert_eq!(events[0].pid, who);
    assert_eq!(events[0].rest[..4], [4, 0, 8, 0], "a record of a pidfd");
    let pidfd = i32::from_le_bytes(events[0].rest[4..8].try_into().unwrap());
    assert!(pidfd >= 0 && i64::from(pidfd) != events[0].fd);

    // It is the file, to be read, and reading and closing it is no event.
    let (count, out) = call(kernel, admin, &read_frame(events[0].fd));
    assert_eq!(&out[..usize::try_from(count).unwrap()], b"what is in it");
    close(kernel, admin, events[0].fd);
    close(kernel, admin, i64::from(pidfd));
    assert!(given(kernel, admin, group).is_empty());

    // An event holds its file when the last name of it goes.
    session.write_file("/tmp/file", b"kept");
    let mut unlink = FrameBuilder::new(nr::UNLINKAT, 1);
    unlink
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/file"))
        .arg(2, 0);
    assert_eq!(session.ret(&unlink), 0);
    let kernel = &mut session.kernel;
    let events = given(kernel, admin, group);
    assert_eq!(events[0].mask & !OPEN, MODIFY | CLOSE_WRITE);
    let (count, out) = call(kernel, admin, &read_frame(events[0].fd));
    assert_eq!(&out[..usize::try_from(count).unwrap()], b"kept");

    // A file of `/proc` has no handle, and a descriptor as any other.
    let handles = init(kernel, admin, REPORT_FID);
    let path = "/proc/version";
    assert_eq!(
        mark(kernel, admin, handles, MARK_ADD, OPEN, path),
        errno(Errno::ENODEV)
    );
    assert_eq!(mark(kernel, admin, group, MARK_ADD, OPEN, path), 0);
    let (fd, _) = call(kernel, me, &openat(path, open::O_RDONLY, 0));
    assert!(fd >= 0);
    let events = given(kernel, admin, group);
    assert_eq!((events.len(), events[0].mask), (1, OPEN));
}

#[test]
fn a_mark_on_a_mount_is_told_of_what_is_opened_through_it() {
    let mut session = Session::new();
    let admin = root(&mut session);
    for dir in ["/tmp/here", "/tmp/there"] {
        let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
        mkdir
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(dir))
            .arg(2, 0o777);
        assert_eq!(session.ret(&mkdir), 0);
    }
    session.write_file("/tmp/here/file", b"x");
    let kernel = &mut session.kernel;
    let mut bind = FrameBuilder::new(nr::MOUNT, 1);
    bind.input(0, &cstr("/tmp/here"))
        .input(1, &cstr("/tmp/there"))
        .arg(2, 0)
        .arg(3, 0x1000)
        .arg(4, 0);
    assert_eq!(call(kernel, admin, &bind).0, 0);
    let group = init(kernel, admin, NONBLOCK);
    let mask = OPEN | CLOSE_NOWRITE;
    let mount = MARK_ADD | MARK_MOUNT;
    assert_eq!(mark(kernel, admin, group, mount, mask, "/tmp/there"), 0);
    session.read_file("/tmp/here/file").expect("it is there");
    assert!(given(&mut session.kernel, admin, group).is_empty());
    session.read_file("/tmp/there/file").expect("and there");
    let kernel = &mut session.kernel;
    let events = given(kernel, admin, group);
    assert_eq!((events.len(), events[0].mask), (1, mask));
    let mut link = FrameBuilder::new(nr::READLINKAT, 1);
    link.arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(&format!("/proc/self/fd/{}", events[0].fd)))
        .output(2, 64)
        .arg(3, 64);
    let (count, out) = call(kernel, admin, &link);
    assert_eq!(
        &out[..usize::try_from(count).unwrap()],
        b"/tmp/there/file",
        "by the name it was opened by"
    );
    // A directory is for a mark with FAN_ONDIR alone, and the descriptor tells that it is one.
    let list = openat("/tmp/there", open::O_RDONLY | open::O_DIRECTORY, 0);
    assert!(call(kernel, admin, &list).0 >= 0);
    assert!(given(kernel, admin, group).is_empty());
    assert_eq!(mark(kernel, admin, group, mount, ONDIR, "/tmp/there"), 0);
    assert!(call(kernel, admin, &list).0 >= 0);
    assert_eq!(given(kernel, admin, group)[0].mask, OPEN);
    // The marks of the mount go with the flush of those, and with no other.
    assert_eq!(mark(kernel, admin, group, MARK_FLUSH, 0, "/tmp"), 0);
    assert!(call(kernel, admin, &list).0 >= 0);
    assert_eq!(given(kernel, admin, group).len(), 1);
    let flush = MARK_FLUSH | MARK_MOUNT;
    assert_eq!(mark(kernel, admin, group, flush, 0, "/tmp"), 0);
    assert!(call(kernel, admin, &list).0 >= 0);
    assert!(given(kernel, admin, group).is_empty());
}

#[test]
fn an_open_and_a_read_wait_for_the_group_that_is_asked() {
    let mut session = Session::new();
    let me = session.task;
    let admin = root(&mut session);
    session.write_file("/tmp/file", b"secret");
    let kernel = &mut session.kernel;
    let group = init(kernel, admin, CLASS_CONTENT | NONBLOCK);
    let perms = OPEN_PERM | ACCESS_PERM;
    assert_eq!(mark(kernel, admin, group, MARK_ADD, perms, "/tmp/file"), 0);
    assert_eq!(
        mark(kernel, admin, group, MARK_ADD, perms, "/proc/version"),
        errno(Errno::EINVAL)
    );
    let open = openat("/tmp/file", open::O_RDONLY, 0);

    blocks(kernel, me, &open);
    let (mask, fd) = asked(kernel, admin, group);
    assert_eq!(mask, OPEN_PERM);
    assert_eq!(
        answer(kernel, admin, group, fd, 7),
        errno(Errno::EINVAL),
        "neither yes nor no"
    );
    assert_eq!(
        answer(kernel, admin, group, fd + 1, ALLOW),
        errno(Errno::ENOENT)
    );
    assert_eq!(answer(kernel, admin, group, fd, DENY), 8);
    assert_eq!(ended(kernel), errno(Errno::EPERM));

    blocks(kernel, me, &open);
    let (_, fd) = asked(kernel, admin, group);
    assert_eq!(answer(kernel, admin, group, fd, ALLOW), 8);
    let file = ended(kernel);
    assert!(file >= 0, "{file}");

    // Each read is asked for again, also by offset.
    blocks(kernel, me, &read_frame(file));
    let (mask, fd) = asked(kernel, admin, group);
    assert_eq!(mask, ACCESS_PERM);
    assert_eq!(answer(kernel, admin, group, fd, ALLOW), 8);
    assert_eq!(ended(kernel), 6);
    let mut pread = FrameBuilder::new(nr::PREAD64, 1);
    pread.arg(0, file).output(1, 16).arg(2, 16).arg(3, 0);
    blocks(kernel, me, &pread);
    let (_, fd) = asked(kernel, admin, group);
    assert_eq!(answer(kernel, admin, group, fd, DENY), 8);
    assert_eq!(ended(kernel), errno(Errno::EPERM));

    // `nuriteo_readfile` opens and reads at once: it is asked for both.
    let mut whole = FrameBuilder::new(nr::NURITEO_READFILE, 1);
    whole
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/file"))
        .arg(2, 0)
        .output(3, 128)
        .output(4, 16)
        .arg(5, 16);
    blocks(kernel, me, &whole);
    for want in [OPEN_PERM, ACCESS_PERM] {
        let (mask, fd) = asked(kernel, admin, group);
        assert_eq!(mask, want);
        assert_eq!(answer(kernel, admin, group, fd, ALLOW), 8);
    }
    assert_eq!(ended(kernel), 6);

    // The group closes with a question open: it has nothing against it any more.
    blocks(kernel, me, &open);
    close(kernel, admin, group);
    assert!(ended(kernel) >= 0);
    assert!(call(kernel, me, &open).0 >= 0, "nobody is asked");
}

#[test]
fn groups_are_asked_in_the_order_of_their_class_and_a_made_file_once() {
    let mut session = Session::new();
    let me = session.task;
    let admin = root(&mut session);
    let kernel = &mut session.kernel;
    let content = init(kernel, admin, CLASS_CONTENT | NONBLOCK);
    let before = init(kernel, admin, CLASS_PRE_CONTENT | NONBLOCK);
    for group in [content, before] {
        let flags = MARK_ADD | MARK_MOUNT;
        assert_eq!(mark(kernel, admin, group, flags, OPEN_PERM, "/tmp"), 0);
    }
    // Made by the call that waits, which finds it there when it runs again. Its mode would
    // not let it be opened.
    let make = openat("/tmp/new", open::O_WRONLY | open::O_CREAT | open::O_EXCL, 0);
    blocks(kernel, me, &make);
    assert!(given(kernel, admin, content).is_empty(), "not its turn");
    let (_, fd) = asked(kernel, admin, before);
    assert_eq!(answer(kernel, admin, before, fd, ALLOW), 8);
    let (_, fd) = asked(kernel, admin, content);
    assert_eq!(answer(kernel, admin, content, fd, ALLOW), 8);
    assert!(ended(kernel) >= 0);
    assert_eq!(call(kernel, me, &make).0, errno(Errno::EEXIST));

    // A signal with a handler does not end the wait. One that kills does, and with it goes
    // the question nobody read.
    let open = openat("/tmp/new", open::O_WRONLY, 0);
    let other = root(&mut session);
    let kernel = &mut session.kernel;
    catch(kernel, other, 10, 0);
    blocks(kernel, other, &open);
    tgkill(kernel, admin, other.as_u32(), other, 10);
    assert_eq!(kernel.completions().count(), 0);
    tgkill(kernel, admin, other.as_u32(), other, 9);
    assert!(given(kernel, admin, before).is_empty());
}

#[test]
fn a_program_is_asked_for_and_told_of_as_opened_to_run() {
    let mut session = Session::new();
    let me = session.task;
    let admin = root(&mut session);
    session.write_file("/tmp/script", b"#!/tmp/program\n");
    session.write_file("/tmp/program", b"\x7fELF");
    for path in ["/tmp/script", "/tmp/program"] {
        let mut chmod = FrameBuilder::new(nr::FCHMODAT, 1);
        chmod
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(path))
            .arg(2, 0o755);
        assert_eq!(session.ret(&chmod), 0, "{path}");
    }
    let kernel = &mut session.kernel;
    let group = init(kernel, admin, CLASS_CONTENT | NONBLOCK);
    let told = init(kernel, admin, NONBLOCK);
    let mount = MARK_ADD | MARK_MOUNT;
    let perms = OPEN_EXEC_PERM;
    assert_eq!(mark(kernel, admin, group, mount, perms, "/tmp"), 0);
    let mask = OPEN | OPEN_EXEC;
    assert_eq!(mark(kernel, admin, told, mount, mask, "/tmp"), 0);
    let mut block = vec![0; 24];
    block.extend_from_slice(&1_u32.to_le_bytes());
    block.extend_from_slice(&[0; 12]);
    block.extend_from_slice(b"it\0");
    let mut exec = FrameBuilder::new(nr::NURITEO_EXEC, 1);
    exec.arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/script"))
        .input(2, &block)
        .arg(3, len(block.len()));

    blocks(kernel, me, &exec);
    let (mask, fd) = asked(kernel, admin, group);
    assert_eq!(mask, OPEN_EXEC_PERM);
    assert_eq!(answer(kernel, admin, group, fd, DENY), 8);
    assert_eq!(ended(kernel), errno(Errno::EPERM));
    assert!(given(kernel, admin, told).is_empty(), "nothing was opened");

    // The script, and then the program its first line names.
    blocks(kernel, me, &exec);
    for _ in 0..2 {
        let (_, fd) = asked(kernel, admin, group);
        assert_eq!(answer(kernel, admin, group, fd, ALLOW), 8);
    }
    assert_eq!(kernel.completions().count(), 0, "another program runs");
    let program = call(kernel, me, &FrameBuilder::new(nr::NURITEO_PROGRAM, 1)).0;
    assert!(program >= 0);
    let masks: Vec<u64> = given(kernel, admin, told)
        .iter()
        .map(|event| event.mask)
        .collect();
    assert_eq!(masks, [OPEN | OPEN_EXEC; 2], "the script and the program");
    // Opened by who only reads it, it is no program.
    assert!(call(kernel, me, &openat("/tmp/program", open::O_RDONLY, 0)).0 >= 0);
    assert_eq!(given(kernel, admin, told)[0].mask, OPEN);
}

#[test]
fn a_file_removed_through_another_mount_takes_its_marks_along() {
    let mut session = Session::new();
    let admin = root(&mut session);
    for dir in ["/tmp/here", "/tmp/there"] {
        let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
        mkdir
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(dir))
            .arg(2, 0o777);
        assert_eq!(session.ret(&mkdir), 0);
    }
    session.write_file("/tmp/here/file", b"x");
    let kernel = &mut session.kernel;
    let mut bind = FrameBuilder::new(nr::MOUNT, 1);
    bind.input(0, &cstr("/tmp/here"))
        .input(1, &cstr("/tmp/there"))
        .arg(2, 0)
        .arg(3, 0x1000)
        .arg(4, 0);
    assert_eq!(call(kernel, admin, &bind).0, 0);
    let group = init(kernel, admin, REPORT_FID | NONBLOCK);
    let path = "/tmp/there/file";
    assert_eq!(mark(kernel, admin, group, MARK_ADD, DELETE_SELF, path), 0);
    let shown = |session: &mut Session| {
        let path = format!("/proc/{}/fdinfo/{group}", admin.as_u32());
        let fd = call(
            &mut session.kernel,
            admin,
            &openat(&path, open::O_RDONLY, 0),
        )
        .0;
        let mut read = FrameBuilder::new(nr::READ, 1);
        read.arg(0, fd).output(1, 512).arg(2, 512);
        let (count, out) = call(&mut session.kernel, admin, &read);
        close(&mut session.kernel, admin, fd);
        let count = usize::try_from(count).expect("it is read");
        String::from_utf8(out[..count].to_vec()).expect("text")
    };
    let text = shown(&mut session);
    assert!(
        text.contains("fanotify flags:200 event-flags:0\n"),
        "{text}"
    );
    assert!(
        text.contains("mflags:0 mask:400 ignored_mask:0 fhandle-bytes:c fhandle-type:81"),
        "{text}"
    );
    let mut unlink = FrameBuilder::new(nr::UNLINKAT, 1);
    unlink
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, 0);
    assert_eq!(session.ret(&unlink), 0);
    let seen = events(&mut session.kernel, admin, group);
    assert_eq!((seen.len(), seen[0].mask), (1, DELETE_SELF));
    assert!(!shown(&mut session).contains("fhandle"), "the mark is gone");
    // What is in the process is for those who may look into it.
    let path = format!("/proc/{}/fdinfo/{group}", admin.as_u32());
    assert_eq!(session.open(&path, open::O_RDONLY), errno(Errno::EACCES));
}

#[test]
fn truncate_opens_nothing() {
    let mut session = Session::new();
    let admin = root(&mut session);
    session.write_file("/tmp/file", b"what is in it");
    let kernel = &mut session.kernel;
    let group = init(kernel, admin, REPORT_FID | NONBLOCK);
    let all = OPEN | MODIFY | CLOSE_WRITE;
    assert_eq!(mark(kernel, admin, group, MARK_ADD, all, "/tmp/file"), 0);
    let mut cut = |path: &str, length: i64| {
        let mut frame = FrameBuilder::new(nr::TRUNCATE, 1);
        frame.input(0, &cstr(path)).arg(1, length);
        session.ret(&frame)
    };
    assert_eq!(cut("/tmp/file", 4), 0);
    assert_eq!(cut("/tmp/file", -1), errno(Errno::EINVAL));
    assert_eq!(cut("/tmp/none", 0), errno(Errno::ENOENT));
    assert_eq!(cut("/tmp", 0), errno(Errno::EISDIR));
    assert_eq!(cut("/dev/null", 0), errno(Errno::EINVAL));
    assert_eq!(cut("/etc/passwd", 0), errno(Errno::EACCES));
    let seen = events(&mut session.kernel, admin, group);
    assert_eq!((seen.len(), seen[0].mask), (1, MODIFY));
    assert_eq!(session.read_file("/tmp/file").as_deref(), Ok(&b"what"[..]));
}

/// Writes a setting: 0, or the error of the `open` or the `write`.
fn set(kernel: &mut Kernel, task: TaskId, path: &str, value: &str) -> i64 {
    let fd = call(kernel, task, &openat(path, open::O_WRONLY, 0)).0;
    if fd < 0 {
        return fd;
    }
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, value.as_bytes());
    let ret = call(kernel, task, frame.arg(2, len(value.len()))).0;
    close(kernel, task, fd);
    ret.min(0)
}

#[test]
fn a_user_has_so_many_groups_and_marks_and_a_namespace_may_allow_less() {
    const CLONE_NEWUSER: i64 = 0x1000_0000;
    const UNLIMITED_MARKS: u32 = 0x20;
    let mut session = Session::new();
    let root = root(&mut session);
    let user = session.task;
    let kernel = &mut session.kernel;
    let groups = "/proc/sys/fs/fanotify/max_user_groups";
    let marks = "/proc/sys/fs/fanotify/max_user_marks";
    assert_eq!(set(kernel, user, groups, "3"), errno(Errno::EACCES));
    assert_eq!(set(kernel, root, groups, "3"), 0);
    assert_eq!(set(kernel, root, marks, "2"), 0);
    let group = init(kernel, root, NONBLOCK);
    assert!(init(kernel, root, NONBLOCK) >= 0);
    let free = init(kernel, root, NONBLOCK | UNLIMITED_MARKS);
    assert!(free >= 0);
    assert_eq!(init(kernel, root, NONBLOCK), errno(Errno::EMFILE));
    let of_user = init(kernel, user, REPORT_FID);
    assert!(of_user >= 0, "another user has as many");
    for path in ["/tmp", "/dev"] {
        assert_eq!(mark(kernel, root, group, MARK_ADD, OPEN, path), 0);
    }
    assert_eq!(
        mark(kernel, root, group, MARK_ADD, OPEN, "/"),
        errno(Errno::ENOSPC)
    );
    assert_eq!(mark(kernel, root, group, MARK_ADD, MODIFY, "/tmp"), 0);
    assert_eq!(mark(kernel, root, free, MARK_ADD, OPEN, "/"), 0);
    assert_eq!(mark(kernel, root, group, MARK_REMOVE, OPEN, "/dev"), 0);
    assert_eq!(mark(kernel, root, group, MARK_ADD, OPEN, "/"), 0);
    // A group that closes makes room.
    close(kernel, root, free);
    assert!(init(kernel, root, NONBLOCK) >= 0);

    // In a user namespace its own limit holds, and that of who made it.
    close(kernel, user, of_user);
    let mut unshare = FrameBuilder::new(nr::UNSHARE, 1);
    assert_eq!(call(kernel, user, unshare.arg(0, CLONE_NEWUSER)).0, 0);
    let own = "/proc/sys/user/max_fanotify_groups";
    assert_eq!(set(kernel, user, groups, "9"), errno(Errno::EACCES));
    assert!(init(kernel, user, REPORT_FID) >= 0);
    assert_eq!(set(kernel, user, own, "1"), 0);
    assert_eq!(init(kernel, user, REPORT_FID), errno(Errno::EMFILE));
    assert_eq!(set(kernel, user, own, "100"), 0);
    assert!(init(kernel, user, REPORT_FID) >= 0);
    assert!(init(kernel, user, REPORT_FID) >= 0);
    assert_eq!(init(kernel, user, REPORT_FID), errno(Errno::EMFILE));
}
