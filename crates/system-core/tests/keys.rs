//! Keys and keyrings: what the fixture that is compared with Linux leaves out. Quotas and their
//! settings, the time a key is kept after its end, users apart, and payloads in two parts.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno};
use system_core::abi::{Errno, FrameBuilder, nr};
use system_core::host::{TestClock, TestHost, TestRunners};
use system_core::wait::{Slot, SysOutcome};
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

const INSTANTIATE: i64 = 12;
const NEGATE: i64 = 13;
const ASSUME: i64 = 16;
const REJECT: i64 = 19;
const AUTHORITY: i64 = -7;
const REQUESTOR: i64 = -8;

fn put(kernel: &mut Kernel, root: TaskId, path: &str, data: &[u8], mode: i64) {
    // O_CREAT | O_WRONLY
    let fd = call(kernel, root, &common::openat(path, 0o101, mode)).0;
    assert!(fd >= 0, "{path} is made");
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, data);
    frame.arg(2, common::len(data.len()));
    assert_eq!(call(kernel, root, &frame).0, common::len(data.len()));
    assert_eq!(
        call(kernel, root, FrameBuilder::new(nr::CLOSE, 1).arg(0, fd)).0,
        0
    );
}

fn request(name: &str, callout: &str, ring: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::REQUEST_KEY, 1);
    frame.input(0, &cstr("user")).input(1, &cstr(name));
    frame.input(2, &cstr(callout)).arg(3, ring).build()
}

/// A machine with a helper, a session of the user's, and what started.
fn boot_with_helper() -> (Kernel, TestClock, TestRunners, TaskId, i64) {
    let host = TestHost::default();
    let (clock, runners) = (host.clock(), host.runners());
    let mut kernel = Kernel::new(host);
    let user = common::first(&mut kernel);
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let mut frame = FrameBuilder::new(nr::MKDIRAT, 1);
    frame.arg(0, -100).input(1, &cstr("/sbin")).arg(2, 0o755);
    call(&mut kernel, root, &frame);
    put(
        &mut kernel,
        root,
        "/sbin/request-key",
        b"\x7fELF helper",
        0o755,
    );
    let session = keyctl(&mut kernel, user, [JOIN, 0, 0, 0], b"");
    (kernel, clock, runners, user, session)
}

/// The helper that was started last, and the number of the key it is to make.
fn helper(host: &TestRunners) -> (TaskId, i64, Vec<String>) {
    let (pid, image) = host.started().pop().expect("a helper was started");
    assert_eq!(image.path, b"/sbin/request-key");
    assert_eq!(
        image.envp,
        [&b"HOME=/"[..], b"PATH=/sbin:/bin:/usr/sbin:/usr/bin"]
    );
    let text = |arg: &Vec<u8>| String::from_utf8(arg.clone()).expect("text");
    let argv: Vec<String> = image.argv.iter().map(text).collect();
    (TaskId::main(pid), argv[2].parse().expect("a number"), argv)
}

fn exit(kernel: &mut Kernel, task: TaskId) {
    let frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    assert_eq!(
        kernel.submit(task, Slot::Sync, frame.build()),
        SysOutcome::Exited
    );
}

fn reply(kernel: &mut Kernel, task: TaskId) -> Option<i64> {
    let mut replies = kernel.completions();
    replies
        .find(|reply| reply.task == task)
        .map(|reply| reply.ret)
}

#[test]
fn a_helper_makes_the_key_that_is_asked_for() {
    let (mut kernel, _, host, user, session) = boot_with_helper();
    let other = common::first(&mut kernel);
    let theirs = add(&mut kernel, user, "user", "theirs", b"x", SESSION);
    let asked = request("a", "how to", 0);
    assert_eq!(kernel.submit(user, Slot::Sync, asked), SysOutcome::Blocked);
    let (task, key, argv) = helper(&host);
    assert_eq!(
        argv,
        [
            "/sbin/request-key",
            "create",
            &key.to_string(),
            "1000",
            "1000",
            "0",
            "0",
            &session.to_string()
        ]
    );
    // It is root, and has the authority in its session.
    assert_eq!(
        call(&mut kernel, task, &FrameBuilder::new(nr::GETUID, 1)).0,
        0
    );
    assert!(read_file(&mut kernel, task, "/proc/keys").contains(&format!("key:{key:x} pid:")));
    assert!(read_file(&mut kernel, other, "/proc/keys").contains(&format!("{key:08x} ---QU--")));
    // Which it has to assume before it does anything by it.
    let make = [INSTANTIATE, key, 0, 0];
    assert_eq!(
        keyctl(&mut kernel, task, make, b"made"),
        errno(Errno::EPERM)
    );
    assert_eq!(
        get(&mut kernel, task, READ, AUTHORITY),
        Err(errno(Errno::ENOKEY))
    );
    let taken = keyctl(&mut kernel, other, [ASSUME, key, 0, 0], b"");
    assert_eq!(taken, errno(Errno::ENOKEY));
    assert!(keyctl(&mut kernel, task, [ASSUME, key, 0, 0], b"") > 0);
    assert_eq!(
        get(&mut kernel, task, READ, AUTHORITY),
        Ok(b"how to".to_vec())
    );
    assert!(
        get(&mut kernel, task, DESCRIBE, key)
            .expect("it may be seen")
            .starts_with(b"user;1000;1000;")
    );
    assert_eq!(
        keyctl(&mut kernel, task, [INSTANTIATE, key + 1, 0, 0], b"made"),
        errno(Errno::EPERM)
    );
    assert_eq!(
        keyctl(&mut kernel, task, [INSTANTIATE, key, 0, 0], b""),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        keyctl(&mut kernel, task, [INSTANTIATE, key, 0, AUTHORITY], b"made"),
        errno(Errno::EINVAL)
    );
    // What the asker has is found as by the asker.
    let found = kernel.submit(task, Slot::Sync, request("theirs", "x", 0));
    assert!(matches!(found, SysOutcome::Done(reply) if reply.ret == theirs));
    assert_eq!(
        keyctl(&mut kernel, task, [INSTANTIATE, key, 0, REQUESTOR], b"made"),
        0
    );
    assert_eq!(
        keyctl(&mut kernel, task, make, b"again"),
        errno(Errno::EPERM),
        "it is used up"
    );
    assert_eq!(reply(&mut kernel, user), None, "the helper still runs");
    exit(&mut kernel, task);
    assert_eq!(reply(&mut kernel, user), Some(key));
    assert_eq!(get(&mut kernel, user, READ, key), Ok(b"made".to_vec()));
    // It is there now: no helper is started for it again.
    let started = host.started().len();
    let again = kernel.submit(user, Slot::Sync, request("a", "how to", 0));
    assert!(matches!(again, SysOutcome::Done(reply) if reply.ret == key));
    assert_eq!(host.started().len(), started);
}

#[test]
fn a_key_that_is_not_made_is_refused_as_the_helper_says() {
    let (mut kernel, clock, host, user, _) = boot_with_helper();
    let expired = i64::from(Errno::EKEYEXPIRED.as_raw());
    for (name, how) in [("a", 0), ("b", 1), ("c", 2)] {
        let asked = request(name, "x", SESSION);
        assert_eq!(kernel.submit(user, Slot::Sync, asked), SysOutcome::Blocked);
        let (task, key, _) = helper(&host);
        // The one that ends and does nothing leaves it to the kernel.
        let expected = match how {
            0 => Errno::ENOKEY,
            1 => {
                assert!(keyctl(&mut kernel, task, [ASSUME, key, 0, 0], b"") > 0);
                assert_eq!(keyctl(&mut kernel, task, [NEGATE, key, 30, 0], b""), 0);
                Errno::ENOKEY
            }
            _ => {
                assert!(keyctl(&mut kernel, task, [ASSUME, key, 0, 0], b"") > 0);
                let refuse = [REJECT, key, 30, expired];
                assert_eq!(
                    keyctl(&mut kernel, task, [REJECT, key, 30, 512], b""),
                    errno(Errno::EINVAL)
                );
                assert_eq!(keyctl(&mut kernel, task, refuse, &0_i32.to_le_bytes()), 0);
                Errno::EKEYEXPIRED
            }
        };
        exit(&mut kernel, task);
        assert_eq!(reply(&mut kernel, user), Some(errno(expected)), "{name}");
        // And whoever asks again is told the same, until it is forgotten.
        let again = kernel.submit(user, Slot::Sync, request(name, "x", SESSION));
        assert!(matches!(again, SysOutcome::Done(reply) if reply.ret == errno(expected)));
        clock.advance(61 * SECOND);
        let later = kernel.submit(user, Slot::Sync, request(name, "x", SESSION));
        assert_eq!(later, SysOutcome::Blocked);
        let (task, ..) = helper(&host);
        exit(&mut kernel, task);
        assert_eq!(reply(&mut kernel, user), Some(errno(Errno::ENOKEY)));
    }
}

#[test]
fn others_wait_for_a_key_that_is_being_made() {
    let (mut kernel, _, host, user, _) = boot_with_helper();
    let other = common::first(&mut kernel);
    // Both are in one session.
    let session = keyctl(&mut kernel, user, [JOIN, 1, 0, 0], b"s");
    let open = [SETPERM, session, 0x3f1f_0000, 0];
    assert_eq!(keyctl(&mut kernel, user, open, b""), 0);
    assert_eq!(keyctl(&mut kernel, other, [JOIN, 1, 0, 0], b"s"), session);
    assert_eq!(
        kernel.submit(user, Slot::Sync, request("a", "x", 0)),
        SysOutcome::Blocked
    );
    let (task, key, _) = helper(&host);
    let mut read = FrameBuilder::new(nr::NURITEO_KEYCTL_GET, 1);
    read.arg(0, READ).arg(1, key).output(2, 64).arg(3, 64);
    assert_eq!(
        kernel.submit(other, Slot::Sync, read.build()),
        SysOutcome::Blocked
    );
    assert!(keyctl(&mut kernel, task, [ASSUME, key, 0, 0], b"") > 0);
    assert_eq!(
        keyctl(&mut kernel, task, [INSTANTIATE, key, 0, 0], b"made"),
        0
    );
    assert_eq!(reply(&mut kernel, other), Some(4));
    // The one who asked ends before the helper does: nothing of it is left behind.
    common::tgkill(&mut kernel, other, user.as_u32(), user, 9);
    exit(&mut kernel, task);
    let keys = read_file(&mut kernel, other, "/proc/keys");
    assert!(
        !keys.contains("_req") && !keys.contains(".request"),
        "{keys}"
    );
}

#[test]
fn a_shared_secret_is_computed_from_three_keys() {
    let (mut kernel, _, user, _) = boot();
    // Modulo 2^2048 - 1, 2^2049 is 2.
    let prime = add(&mut kernel, user, "user", "p", &[0xff; 256], SESSION);
    let base = add(&mut kernel, user, "user", "g", &[2], SESSION);
    let private = add(
        &mut kernel,
        user,
        "user",
        "x",
        &2049_u32.to_be_bytes(),
        SESSION,
    );
    let logon = add(&mut kernel, user, "logon", "a:b", &[0xff; 256], SESSION);
    let mut compute = |keys: [i64; 3], room: u32, more: &[u8]| {
        let mut data: Vec<u8> = keys
            .iter()
            .flat_map(|key| i32::try_from(*key).expect("a number").to_le_bytes())
            .collect();
        data.extend(room.to_le_bytes());
        data.extend(more);
        let length = keyctl(&mut kernel, user, [23, 0, 0, 0], &data);
        if length > 0 && room > 0 {
            get(&mut kernel, user, 23, 0)
        } else {
            Err(length)
        }
    };
    let keys = [private, prime, base];
    assert_eq!(compute(keys, 0, b""), Err(256));
    let secret = [&[0; 255][..], &[2]].concat();
    assert_eq!(compute(keys, 256, b""), Ok(secret));
    assert_eq!(compute(keys, 255, b""), Err(errno(Errno::EOVERFLOW)));
    assert_eq!(
        compute([private, logon, base], 256, b""),
        Err(errno(Errno::EACCES))
    );
    assert_eq!(
        compute([private, base, base], 256, b""),
        Err(errno(Errno::EINVAL))
    );
    assert_eq!(
        compute(keys, 32, b"sha256\0other").map(|key| key.len()),
        Ok(32)
    );
    assert_eq!(compute(keys, 32, b"md5\0"), Err(errno(Errno::ENOENT)));
    assert_eq!(
        compute(keys, 1025, b"sha256\0"),
        Err(errno(Errno::EMSGSIZE))
    );
}
