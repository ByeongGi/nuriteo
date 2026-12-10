//! Host watch subscriptions: the editor and the module cache see every change without an fd.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, openat};
use system_core::abi::{Errno, FrameBuilder, at, inotify, nr, open};
use system_core::host::TestHost;
use system_core::{Kernel, WatchEvent, WatchId};

fn mkdir(kernel: &mut Kernel, task: system_core::TaskId, path: &str) {
    let mut frame = FrameBuilder::new(nr::MKDIRAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, 0o755);
    assert_eq!(call(kernel, task, &frame).0, 0, "mkdir {path}");
}

fn event(watch: WatchId, mask: u32, cookie: u32, name: Option<&str>) -> WatchEvent {
    WatchEvent {
        watch: Some(watch),
        mask,
        cookie,
        name: name.map(|name| name.as_bytes().to_vec()),
    }
}

#[test]
fn a_host_subscription_sees_writes_renames_and_its_own_end() {
    let host = TestHost::default();
    let notices = host.notices();
    let mut kernel = Kernel::new(host);
    let task = common::first(&mut kernel);
    mkdir(&mut kernel, task, "/workspace/src");
    let mask = inotify::IN_CREATE
        | inotify::IN_CLOSE_WRITE
        | inotify::IN_MOVED_FROM
        | inotify::IN_MOVED_TO
        | inotify::IN_DELETE;
    let dir = kernel
        .watch(b"/workspace/src", mask)
        .expect("watch the directory");
    assert_eq!(
        kernel.watch(b"/workspace/src", mask),
        Ok(dir),
        "same node, same id"
    );
    assert_eq!(kernel.watch(b"/workspace/none", mask), Err(Errno::ENOENT));
    assert_eq!(
        kernel.watch(b"/workspace/src", inotify::IN_ONESHOT),
        Err(Errno::EINVAL)
    );

    let fd = call(
        &mut kernel,
        task,
        &openat("/workspace/src/a.ts", open::O_CREAT | open::O_WRONLY, 0o644),
    )
    .0;
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b"export {}").arg(2, 9);
    call(&mut kernel, task, &write);
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, fd);
    call(&mut kernel, task, &close);
    assert_eq!(
        notices.watch_ready(),
        1,
        "one notice for a burst into an empty queue"
    );
    let mut rename = FrameBuilder::new(nr::RENAMEAT2, 1);
    rename
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/workspace/src/a.ts"))
        .arg(2, i64::from(at::AT_FDCWD))
        .input(3, &cstr("/workspace/src/b.ts"));
    call(&mut kernel, task, &rename);

    let events: Vec<WatchEvent> = kernel.watch_events().collect();
    let cookie = events[2].cookie;
    assert_ne!(cookie, 0);
    assert_eq!(
        events,
        [
            event(dir, inotify::IN_CREATE, 0, Some("a.ts")),
            event(dir, inotify::IN_CLOSE_WRITE, 0, Some("a.ts")),
            event(dir, inotify::IN_MOVED_FROM, cookie, Some("a.ts")),
            event(dir, inotify::IN_MOVED_TO, cookie, Some("b.ts")),
        ]
    );
    assert!(kernel.unwatch(dir));
    assert!(!kernel.unwatch(dir));
    assert_eq!(
        kernel.watch_events().collect::<Vec<_>>(),
        [event(dir, inotify::IN_IGNORED, 0, None)]
    );
    assert_eq!(notices.watch_ready(), 2);
}
