//! Keys and keyrings: what the fixture that is compared with Linux leaves out. Quotas and their
//! settings, the time a key is kept after its end, users apart, and payloads in two parts.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno};
use system_core::abi::{Errno, FrameBuilder, nr};
use system_core::host::{TestClock, TestHost};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const SESSION: i64 = -3;
const PROCESS: i64 = -2;
const USER: i64 = -4;
const JOIN: i64 = 1;
const REVOKE: i64 = 3;
const SETPERM: i64 = 5;
const DESCRIBE: i64 = 6;
const LINK: i64 = 8;
const UNLINK: i64 = 9;
const SEARCH: i64 = 10;
const READ: i64 = 11;
const TIMEOUT: i64 = 15;
const PERSISTENT: i64 = 22;
const SECOND: i64 = 1_000_000_000;

fn boot() -> (Kernel, TestClock, TaskId, TaskId) {
    let host = TestHost::default();
    let clock = host.clock();
    let mut kernel = Kernel::new(host);
    let user = common::first(&mut kernel);
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    (kernel, clock, user, root)
}

fn add(kernel: &mut Kernel, task: TaskId, kind: &str, name: &str, data: &[u8], ring: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::ADD_KEY, 1);
    frame
        .input(0, &cstr(kind))
        .input(1, &cstr(name))
        .input(2, data)
        .arg(3, common::len(data.len()))
        .arg(4, ring);
    call(kernel, task, &frame).0
}

fn keyctl(kernel: &mut Kernel, task: TaskId, args: [i64; 4], data: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::KEYCTL, 1);
    for (index, arg) in args.into_iter().enumerate() {
        frame.arg(index, arg);
    }
    frame.input(4, data).arg(5, common::len(data.len()));
    call(kernel, task, &frame).0
}

fn get(kernel: &mut Kernel, task: TaskId, option: i64, key: i64) -> Result<Vec<u8>, i64> {
    let mut frame = FrameBuilder::new(nr::NURITEO_KEYCTL_GET, 1);
    let room = (1 << 20) - 1;
    frame
        .arg(0, option)
        .arg(1, key)
        .output(2, room)
        .arg(3, common::len(room));
    let (ret, mut out) = call(kernel, task, &frame);
    let length = usize::try_from(ret).map_err(|_| ret)?;
    out.truncate(length);
    Ok(out)
}

fn read_file(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let fd = call(kernel, task, &common::openat(path, 0, 0)).0;
    assert!(fd >= 0, "{path} opens");
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 65_536).arg(2, 65_536);
    let (ret, out) = call(kernel, task, &frame);
    let text = out[..usize::try_from(ret).expect("it is read")].to_vec();
    String::from_utf8(text).expect("text")
}

fn write_file(kernel: &mut Kernel, task: TaskId, path: &str, data: &[u8]) -> i64 {
    let fd = call(kernel, task, &common::openat(path, 1, 0)).0;
    assert!(fd >= 0, "{path} opens");
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame
        .arg(0, fd)
        .input(1, data)
        .arg(2, common::len(data.len()));
    call(kernel, task, &frame).0
}

#[test]
fn a_user_has_as_many_keys_as_the_settings_say() {
    let (mut kernel, _, user, root) = boot();
    let set = "/proc/sys/kernel/keys/maxkeys";
    assert_eq!(read_file(&mut kernel, root, set), "200\n");
    assert_eq!(write_file(&mut kernel, root, set, b"5\n"), 2);
    assert_eq!(
        write_file(&mut kernel, root, set, b"0\n"),
        errno(Errno::EINVAL)
    );
    // With these its two keyrings and its session, which is made with the first.
    assert!(add(&mut kernel, user, "user", "one", b"x", SESSION) > 0);
    assert!(add(&mut kernel, user, "user", "two", b"x", SESSION) > 0);
    assert_eq!(
        add(&mut kernel, user, "user", "three", b"x", SESSION),
        errno(Errno::EDQUOT)
    );
    assert!(add(&mut kernel, root, "user", "three", b"x", SESSION) > 0);
}

#[test]
fn bytes_are_charged_and_given_back() {
    let (mut kernel, _, user, root) = boot();
    keyctl(&mut kernel, user, [JOIN, 0, 0, 0], b"");
    let used = |kernel: &mut Kernel| -> i64 {
        let users = read_file(kernel, root, "/proc/key-users");
        let line = users.lines().find(|line| line.starts_with(" 1000:"));
        let last = line.expect("the user has keys").rsplit(' ').next();
        let bytes = last.and_then(|counts| counts.split('/').next());
        bytes.expect("a count").parse().expect("a number")
    };
    let before = used(&mut kernel);
    let key = add(&mut kernel, user, "user", "name", &[7; 100], SESSION);
    // The name with its NUL, the payload and the link.
    assert_eq!(used(&mut kernel) - before, 5 + 100 + 4);
    assert_eq!(
        add(&mut kernel, user, "user", "more", &[7; 19_900], SESSION),
        errno(Errno::EDQUOT)
    );
    assert_eq!(used(&mut kernel) - before, 5 + 100 + 4);
    assert_eq!(keyctl(&mut kernel, user, [REVOKE, key, 0, 0], b""), 0);
    assert_eq!(used(&mut kernel) - before, 5 + 4);
}

#[test]
fn a_key_is_let_go_some_time_after_its_end() {
    let (mut kernel, clock, user, _) = boot();
    let key = add(&mut kernel, user, "user", "brief", b"x", SESSION);
    assert_eq!(keyctl(&mut kernel, user, [TIMEOUT, key, 10, 0], b""), 0);
    clock.advance(11 * SECOND);
    assert_eq!(
        get(&mut kernel, user, READ, key),
        Err(errno(Errno::EKEYEXPIRED))
    );
    assert!(read_file(&mut kernel, user, "/proc/keys").contains("expd 3f010000"));
    clock.advance(300 * SECOND);
    assert_eq!(get(&mut kernel, user, READ, key), Err(errno(Errno::ENOKEY)));
    assert!(!read_file(&mut kernel, user, "/proc/keys").contains("brief"));
    assert_eq!(get(&mut kernel, user, READ, SESSION), Ok(Vec::new()));
}

#[test]
fn a_persistent_keyring_outlives_the_session() {
    let (mut kernel, clock, user, _) = boot();
    keyctl(&mut kernel, user, [JOIN, 0, 0, 0], b"");
    let ring = keyctl(&mut kernel, user, [PERSISTENT, -1, SESSION, 0], b"");
    let key = add(&mut kernel, user, "user", "kept", b"x", ring);
    keyctl(&mut kernel, user, [JOIN, 0, 0, 0], b"");
    assert_eq!(get(&mut kernel, user, READ, key), Err(errno(Errno::EACCES)));
    assert_eq!(
        keyctl(&mut kernel, user, [PERSISTENT, -1, SESSION, 0], b""),
        ring
    );
    assert_eq!(get(&mut kernel, user, READ, key), Ok(b"x".to_vec()));
    // Three days, and the five minutes an ended key is kept.
    clock.advance((259_200 + 301) * SECOND);
    let another = keyctl(&mut kernel, user, [PERSISTENT, -1, SESSION, 0], b"");
    assert!(another > 0 && another != ring);
}

#[test]
fn users_see_and_reach_only_what_they_may() {
    let (mut kernel, _, user, root) = boot();
    let key = add(&mut kernel, root, "user", "secret", b"x", SESSION);
    assert_eq!(get(&mut kernel, user, READ, key), Err(errno(Errno::EACCES)));
    assert!(!read_file(&mut kernel, user, "/proc/keys").contains("secret"));
    // To view, to read, to search and to link it, for everyone.
    let all = 0x3f3f_001b;
    assert_eq!(keyctl(&mut kernel, root, [SETPERM, key, all, 0], b""), 0);
    assert_eq!(get(&mut kernel, user, READ, key), Ok(b"x".to_vec()));
    assert!(read_file(&mut kernel, user, "/proc/keys").contains("secret: 1"));
    assert_eq!(
        get(&mut kernel, user, DESCRIBE, key),
        Ok(b"user;0;0;3f3f001b;secret\0".to_vec())
    );
    assert_eq!(
        keyctl(&mut kernel, user, [REVOKE, key, 0, 0], b""),
        errno(Errno::EACCES)
    );
    assert_eq!(keyctl(&mut kernel, user, [LINK, key, SESSION, 0], b""), 0);
    assert_eq!(
        keyctl(&mut kernel, user, [SEARCH, SESSION, 0, 0], b"user\0secret"),
        key
    );
}

#[test]
fn a_named_session_is_joined_by_who_may_search_it() {
    let (mut kernel, _, user, root) = boot();
    let ring = keyctl(&mut kernel, root, [JOIN, 1, 0, 0], b"shared");
    let other = keyctl(&mut kernel, user, [JOIN, 1, 0, 0], b"shared");
    assert!(other > 0 && other != ring);
    assert_eq!(
        keyctl(&mut kernel, root, [SETPERM, ring, 0x3f3f_003f, 0], b""),
        0
    );
    keyctl(&mut kernel, user, [JOIN, 0, 0, 0], b"");
    assert_eq!(
        keyctl(&mut kernel, user, [JOIN, 1, 0, 0], b"shared"),
        ring,
        "the other one went with its only session"
    );
}

#[test]
fn a_long_payload_comes_in_two_parts() {
    let (mut kernel, _, _, root) = boot();
    let payload: Vec<u8> = (0..(1 << 20) - 1_usize)
        .map(|at| at.to_le_bytes()[0])
        .collect();
    let (first, rest) = payload.split_at(1 << 19);
    let mut frame = FrameBuilder::new(nr::NURITEO_KEY_DATA, 1);
    frame.input(0, first).arg(1, common::len(first.len()));
    assert_eq!(call(&mut kernel, root, &frame).0, 0);
    let key = add(&mut kernel, root, "big_key", "large", rest, SESSION);
    assert!(key > 0);
    assert_eq!(get(&mut kernel, root, READ, key), Ok(payload));
    // It was used up.
    let small = add(&mut kernel, root, "user", "small", b"x", SESSION);
    assert_eq!(get(&mut kernel, root, READ, small), Ok(b"x".to_vec()));
}

#[test]
fn a_thread_shares_the_rings_of_its_process() {
    let (mut kernel, _, user, _) = boot();
    let key = add(&mut kernel, user, "user", "ours", b"x", PROCESS);
    let thread = kernel.create_thread(user).expect("there is room");
    assert_eq!(get(&mut kernel, thread, READ, key), Ok(b"x".to_vec()));
    let mut end = FrameBuilder::new(nr::EXIT, 1);
    end.arg(0, 0);
    kernel.submit(thread, system_core::wait::Slot::Sync, end.build());
    assert_eq!(get(&mut kernel, user, READ, key), Ok(b"x".to_vec()));
}

#[test]
fn keyrings_one_in_another_end_without_a_deep_stack() {
    let (mut kernel, _, _, root) = boot();
    keyctl(&mut kernel, root, [JOIN, 0, 0, 0], b"");
    let mut ring = SESSION;
    for _ in 0..50_000 {
        // So far down it is not in the session any more: its owner has to be let do all.
        let next = add(&mut kernel, root, "keyring", "in", b"", PROCESS);
        let all = 0x3f3f_0000;
        assert_eq!(keyctl(&mut kernel, root, [SETPERM, next, all, 0], b""), 0);
        assert_eq!(keyctl(&mut kernel, root, [LINK, next, ring, 0], b""), 0);
        assert_eq!(
            keyctl(&mut kernel, root, [UNLINK, next, PROCESS, 0], b""),
            0
        );
        ring = next;
    }
    assert!(keyctl(&mut kernel, root, [JOIN, 0, 0, 0], b"") > 0);
    assert_eq!(
        get(&mut kernel, root, DESCRIBE, ring),
        Err(errno(Errno::ENOKEY))
    );
}

#[test]
fn a_users_keyring_is_the_same_in_every_process() {
    let (mut kernel, _, user, _) = boot();
    let key = add(&mut kernel, user, "user", "everywhere", b"x", USER);
    let other = common::first(&mut kernel);
    assert_eq!(get(&mut kernel, other, READ, key), Ok(b"x".to_vec()));
    assert_eq!(
        keyctl(
            &mut kernel,
            other,
            [SEARCH, USER, 0, 0],
            b"user\0everywhere"
        ),
        key
    );
}

#[test]
fn a_request_in_vain_is_remembered_where_it_may_be() {
    let (mut kernel, _, user, _) = boot();
    keyctl(&mut kernel, user, [JOIN, 0, 0, 0], b"");
    let request = |kernel: &mut Kernel, name: &str, with: Option<&str>| -> i64 {
        let mut frame = FrameBuilder::new(nr::REQUEST_KEY, 1);
        frame.input(0, &cstr("user")).input(1, &cstr(name));
        if let Some(with) = with {
            frame.input(2, &cstr(with));
        }
        call(kernel, user, frame.arg(3, 0)).0
    };
    assert_eq!(request(&mut kernel, "a", None), errno(Errno::ENOKEY));
    assert_eq!(request(&mut kernel, "a", Some("x")), errno(Errno::ENOENT));
    assert_eq!(request(&mut kernel, "a", Some("x")), errno(Errno::ENOKEY));
    assert!(read_file(&mut kernel, user, "/proc/keys").contains("I--Q-N-"));
    // All but to write, for who has it and for its owner.
    let perm = 0x3b3b_0000;
    assert_eq!(
        keyctl(&mut kernel, user, [SETPERM, SESSION, perm, 0], b""),
        0
    );
    assert_eq!(request(&mut kernel, "b", Some("x")), errno(Errno::EACCES));
}

/// Who joined a thread goes on before the kernel has seen the last of it: the runner says so
/// beforehand, and the process counts as one of a single thread.
#[test]
fn a_thread_that_is_about_to_end_does_not_keep_its_process_from_what_takes_one_thread() {
    const CLONE_NEWUSER: i64 = 0x1000_0000;
    let (mut kernel, _, user, _) = boot();
    let thread = kernel.create_thread(user).expect("a thread");
    let mut unshare = FrameBuilder::new(nr::UNSHARE, 1);
    unshare.arg(0, CLONE_NEWUSER);
    assert_eq!(call(&mut kernel, user, &unshare).0, errno(Errno::EINVAL));
    let mut leaving = FrameBuilder::new(nr::NURITEO_ASLEEP, 1);
    assert_eq!(call(&mut kernel, thread, leaving.arg(0, 2)).0, 0);
    assert_eq!(call(&mut kernel, user, &unshare).0, 0);
}
