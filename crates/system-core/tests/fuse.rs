//! Filesystems served through `/dev/fuse`: a server in the test answers what the kernel asks,
//! well and badly.

#![cfg(feature = "kernel")]

mod common;

use std::collections::BTreeMap;

use common::{call, catch, cstr, errno, len, openat, tgkill};
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CWD: i64 = -100;
const ROOM: usize = 1 << 17;
const SIGUSR1: u32 = 10;
const SIGKILL: u32 = 9;

const LOOKUP: u32 = 1;
const FORGET: u32 = 2;
const GETATTR: u32 = 3;
const SETATTR: u32 = 4;
const READLINK: u32 = 5;
const SYMLINK: u32 = 6;
const MKNOD: u32 = 8;
const MKDIR: u32 = 9;
const UNLINK: u32 = 10;
const RMDIR: u32 = 11;
const RENAME: u32 = 12;
const LINK: u32 = 13;
const OPEN: u32 = 14;
const READ: u32 = 15;
const WRITE: u32 = 16;
const STATFS: u32 = 17;
const RELEASE: u32 = 18;
const FSYNC: u32 = 20;
const SETXATTR: u32 = 21;
const GETXATTR: u32 = 22;
const FLUSH: u32 = 25;
const INIT: u32 = 26;
const OPENDIR: u32 = 27;
const READDIR: u32 = 28;
const RELEASEDIR: u32 = 29;
const ACCESS: u32 = 34;
const CREATE: u32 = 35;
const INTERRUPT: u32 = 36;
const BATCH_FORGET: u32 = 42;
const READDIRPLUS: u32 = 44;
const RENAME2: u32 = 45;

const S_IFDIR: u32 = 0o040_000;
const S_IFREG: u32 = 0o100_000;
const S_IFLNK: u32 = 0o120_000;
const S_IFMT: u32 = 0o170_000;

fn int(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

fn long(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

/// The name at `at`, and where the next begins.
fn name(bytes: &[u8], at: usize) -> (String, usize) {
    let end = at
        + bytes[at..]
            .iter()
            .position(|byte| *byte == 0)
            .expect("zero");
    let name = String::from_utf8_lossy(&bytes[at..end]).into_owned();
    (name, end + 1)
}

fn message(error: i32, unique: u64, body: &[u8]) -> Vec<u8> {
    let length = u32::try_from(16 + body.len()).expect("small");
    let mut out = length.to_le_bytes().to_vec();
    out.extend(error.to_le_bytes());
    out.extend(unique.to_le_bytes());
    out.extend(body);
    out
}

/// A request, as the server reads it.
#[derive(Debug, Clone)]
struct Asked {
    op: u32,
    unique: u64,
    node: u64,
    uid: u32,
    pid: u32,
    body: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
struct File {
    mode: u32,
    nlink: u32,
    uid: u32,
    gid: u32,
    data: Vec<u8>,
    entries: BTreeMap<String, u64>,
    xattrs: BTreeMap<String, Vec<u8>>,
    lookups: u64,
}

/// What the server does with one operation in place of what is right.
type Instead = Box<dyn Fn(&Asked) -> Option<Vec<u8>>>;

/// A filesystem in memory.
struct Server {
    files: BTreeMap<u64, File>,
    last: u64,
    /// The `FUSE_INIT` flags it wants of those it is offered, and its minor.
    flags: u32,
    minor: u32,
    /// How long what it says is known, in seconds.
    known_for: u64,
    opened: u32,
    asked: Vec<Asked>,
    lacks: Vec<u32>,
    /// What it does not answer.
    silent: Vec<u32>,
    instead: Option<Instead>,
    handles: u64,
    /// The most bytes it takes in one write.
    most: u32,
}

impl Server {
    fn new() -> Self {
        let mut files = BTreeMap::new();
        files.insert(
            1,
            File {
                mode: S_IFDIR | 0o755,
                nlink: 2,
                ..File::default()
            },
        );
        Self {
            files,
            last: 1,
            flags: 0,
            minor: 31,
            known_for: 0,
            opened: 0,
            asked: Vec::new(),
            lacks: Vec::new(),
            silent: Vec::new(),
            instead: None,
            handles: 0,
            most: 65536,
        }
    }

    fn add(&mut self, dir: u64, name: &str, mode: u32, data: &[u8]) -> u64 {
        self.last += 1;
        let file = File {
            mode,
            nlink: if mode & S_IFMT == S_IFDIR { 2 } else { 1 },
            data: data.to_vec(),
            ..File::default()
        };
        self.files.insert(self.last, file);
        let dir = self.files.get_mut(&dir).expect("a directory");
        dir.entries.insert(name.to_owned(), self.last);
        self.last
    }

    fn attr(&self, node: u64) -> Vec<u8> {
        let file = &self.files[&node];
        let mut out = Vec::new();
        let size = file.data.len() as u64;
        for value in [node + 1000, size, size.div_ceil(512), 5, 6, 7] {
            out.extend(value.to_le_bytes());
        }
        for value in [
            0, 0, 0, file.mode, file.nlink, file.uid, file.gid, 0, 4096, 0,
        ] {
            out.extend(value.to_le_bytes());
        }
        out
    }

    fn attr_out(&self, node: u64) -> Vec<u8> {
        let mut out = self.known_for.to_le_bytes().to_vec();
        out.extend([0; 8]);
        out.extend(self.attr(node));
        out
    }

    fn entry(&mut self, node: u64) -> Vec<u8> {
        self.files.get_mut(&node).expect("a file").lookups += 1;
        let mut out = Vec::new();
        for value in [node, 0, self.known_for, self.known_for, 0] {
            out.extend(value.to_le_bytes());
        }
        out.extend(self.attr(node));
        out
    }

    fn open(&mut self) -> Vec<u8> {
        self.handles += 1;
        let mut out = self.handles.to_le_bytes().to_vec();
        out.extend(self.opened.to_le_bytes());
        out.extend([0; 4]);
        out
    }

    fn list(&mut self, asked: &Asked) -> Vec<u8> {
        let (off, size) = (long(&asked.body, 8), int(&asked.body, 16) as usize);
        let plus = asked.op == READDIRPLUS;
        let entries: Vec<_> = self.files[&asked.node]
            .entries
            .clone()
            .into_iter()
            .collect();
        let mut out = Vec::new();
        let skip = usize::try_from(off).expect("small");
        for (at, (name, node)) in entries.into_iter().enumerate().skip(skip) {
            let mut record = if plus { self.entry(node) } else { Vec::new() };
            let mode = self.files[&node].mode;
            record.extend((node + 1000).to_le_bytes());
            record.extend((at as u64 + 1).to_le_bytes());
            record.extend(u32::try_from(name.len()).expect("short").to_le_bytes());
            record.extend((mode >> 12).to_le_bytes());
            record.extend(name.as_bytes());
            record.resize(record.len().next_multiple_of(8), 0);
            if out.len() + record.len() > size {
                break;
            }
            out.extend(record);
        }
        out
    }

    fn take_name(&mut self, dir: u64, name: &str) -> Result<u64, Errno> {
        let dir = self.files.get_mut(&dir).expect("a directory");
        let node = dir.entries.remove(name).ok_or(Errno::ENOENT)?;
        self.files.get_mut(&node).expect("a file").nlink -= 1;
        Ok(node)
    }

    fn set_attr(&mut self, asked: &Asked) -> Vec<u8> {
        let valid = int(&asked.body, 0);
        let file = self.files.get_mut(&asked.node).expect("a file");
        if valid & 1 != 0 {
            file.mode = file.mode & S_IFMT | int(&asked.body, 68) & 0o7777;
        }
        if valid & 2 != 0 {
            file.uid = int(&asked.body, 76);
        }
        if valid & 4 != 0 {
            file.gid = int(&asked.body, 80);
        }
        if valid & 8 != 0 {
            let size = usize::try_from(long(&asked.body, 16)).expect("small");
            file.data.resize(size, 0);
        }
        self.attr_out(asked.node)
    }

    fn rename(&mut self, asked: &Asked) -> Result<Vec<u8>, Errno> {
        let start = if asked.op == RENAME { 8 } else { 16 };
        let flags = if asked.op == RENAME {
            0
        } else {
            int(&asked.body, 8)
        };
        let to = long(&asked.body, 0);
        let (old, next) = name(&asked.body, start);
        let (new, _) = name(&asked.body, next);
        let moved = self.take_name(asked.node, &old)?;
        let other = self.take_name(to, &new).ok();
        let mut put = |dir: u64, name: String, node: u64| {
            self.files
                .get_mut(&dir)
                .expect("a directory")
                .entries
                .insert(name, node);
            self.files.get_mut(&node).expect("a file").nlink += 1;
        };
        put(to, new, moved);
        if let Some(other) = other.filter(|_| flags & 2 != 0) {
            put(asked.node, old, other);
        }
        Ok(Vec::new())
    }

    /// The kernel knows of `node` no longer, which it was told of `count` times.
    fn forget(&mut self, node: u64, count: u64) {
        if let Some(file) = self.files.get_mut(&node) {
            file.lookups = file.lookups.saturating_sub(count);
        }
    }

    fn act(&mut self, asked: &Asked) -> Result<Vec<u8>, Errno> {
        // One there is none of is named only by an answer that was damaged.
        if asked.op != INIT && !self.files.contains_key(&asked.node) {
            return Err(Errno::ESTALE);
        }
        let body = &asked.body;
        Ok(match asked.op {
            INIT => {
                let mut out = Vec::new();
                for value in [7, self.minor, 65536, self.flags, 0, self.most, 0, 32] {
                    out.extend(value.to_le_bytes());
                }
                out.resize(64, 0);
                out
            }
            LOOKUP => {
                let found = self.files[&asked.node].entries.get(&name(body, 0).0);
                let node = *found.ok_or(Errno::ENOENT)?;
                self.entry(node)
            }
            GETATTR => self.attr_out(asked.node),
            SETATTR => self.set_attr(asked),
            READLINK => self.files[&asked.node].data.clone(),
            SYMLINK => {
                let (made, next) = name(body, 0);
                let target = name(body, next).0;
                let node = self.add(asked.node, &made, S_IFLNK | 0o777, target.as_bytes());
                self.entry(node)
            }
            MKNOD => {
                let node = self.add(asked.node, &name(body, 16).0, int(body, 0), b"");
                self.entry(node)
            }
            MKDIR => {
                let mode = S_IFDIR | int(body, 0);
                let node = self.add(asked.node, &name(body, 8).0, mode, b"");
                self.entry(node)
            }
            UNLINK | RMDIR => {
                let found = self.files[&asked.node].entries.get(&name(body, 0).0);
                if found.is_some_and(|node| !self.files[node].entries.is_empty()) {
                    return Err(Errno::ENOTEMPTY);
                }
                self.take_name(asked.node, &name(body, 0).0)?;
                Vec::new()
            }
            RENAME | RENAME2 => self.rename(asked)?,
            LINK => {
                let node = long(body, 0);
                let made = name(body, 8).0;
                self.files
                    .get_mut(&asked.node)
                    .expect("a directory")
                    .entries
                    .insert(made, node);
                self.files.get_mut(&node).expect("a file").nlink += 1;
                self.entry(node)
            }
            OPEN | OPENDIR => self.open(),
            CREATE => {
                let node = self.add(asked.node, &name(body, 16).0, int(body, 4), b"");
                let mut out = self.entry(node);
                out.extend(self.open());
                out
            }
            READ => {
                let (off, size) = (long(body, 8), int(body, 16) as usize);
                let data = &self.files[&asked.node].data;
                let off = usize::try_from(off).expect("small").min(data.len());
                data[off..data.len().min(off + size)].to_vec()
            }
            WRITE => {
                let off = usize::try_from(long(body, 8)).expect("small");
                let size = int(body, 16);
                let data = &mut self.files.get_mut(&asked.node).expect("a file").data;
                let end = off + size as usize;
                data.resize(data.len().max(end), 0);
                data[off..end].copy_from_slice(&body[40..]);
                let mut out = size.to_le_bytes().to_vec();
                out.extend([0; 4]);
                out
            }
            STATFS => {
                let mut out = Vec::new();
                for value in [100_u64, 50, 40, 30, 20] {
                    out.extend(value.to_le_bytes());
                }
                for value in [4096_u32, 200, 4096] {
                    out.extend(value.to_le_bytes());
                }
                out.resize(80, 0);
                out
            }
            SETXATTR => {
                let (made, at) = name(body, 8);
                let value = body[at..].to_vec();
                assert_eq!(value.len(), int(body, 0) as usize);
                let file = self.files.get_mut(&asked.node).expect("a file");
                file.xattrs.insert(made, value);
                Vec::new()
            }
            GETXATTR => {
                let found = self.files[&asked.node].xattrs.get(&name(body, 8).0);
                found.ok_or(Errno::ENODATA)?.clone()
            }
            READDIR | READDIRPLUS => self.list(asked),
            RELEASE | RELEASEDIR | FLUSH | FSYNC | ACCESS => Vec::new(),
            _ => return Err(Errno::ENOSYS),
        })
    }

    fn answer(&mut self, asked: &Asked) -> Option<Vec<u8>> {
        self.asked.push(asked.clone());
        match asked.op {
            FORGET => {
                let count = long(&asked.body, 0);
                self.forget(asked.node, count);
                return None;
            }
            BATCH_FORGET => {
                for one in asked.body[8..].chunks(16) {
                    self.forget(long(one, 0), long(one, 8));
                }
                return None;
            }
            INTERRUPT => return None,
            op if self.silent.contains(&op) => return None,
            _ => {}
        }
        if let Some(instead) = &self.instead
            && let Some(answer) = instead(asked)
        {
            return Some(answer);
        }
        let done = if self.lacks.contains(&asked.op) {
            Err(Errno::ENOSYS)
        } else {
            self.act(asked)
        };
        Some(match done {
            Ok(body) => message(0, asked.unique, &body),
            Err(errno) => message(-errno.as_raw(), asked.unique, &[]),
        })
    }

    fn count(&self, op: u32) -> usize {
        self.asked.iter().filter(|asked| asked.op == op).count()
    }
}

struct Machine {
    kernel: Kernel,
    clock: TestClock,
    /// Who uses the files, and who serves them.
    root: TaskId,
    daemon: TaskId,
    device: i64,
    server: Server,
    done: Vec<(TaskId, i64, Vec<u8>)>,
}

fn process(kernel: &mut Kernel) -> TaskId {
    kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists")
}

impl Machine {
    /// A machine with `server` mounted on `/tmp/m`.
    fn new(server: Server) -> Self {
        Self::with(server, "")
    }

    fn with(server: Server, options: &str) -> Self {
        let mut machine = Self::unmounted(server);
        assert_eq!(machine.mount("fuse.test", options), 0);
        machine
    }

    fn unmounted(server: Server) -> Self {
        let host = TestHost::default();
        let clock = host.clock();
        let mut kernel = Kernel::new(host);
        let _ = common::first(&mut kernel);
        let (root, daemon) = (process(&mut kernel), process(&mut kernel));
        let flags = open::O_RDWR | open::O_NONBLOCK;
        let device = call(&mut kernel, daemon, &openat("/dev/fuse", flags, 0)).0;
        assert!(device >= 0, "/dev/fuse: {device}");
        let mut machine = Self {
            kernel,
            clock,
            root,
            daemon,
            device,
            server,
            done: Vec::new(),
        };
        assert_eq!(machine.path(nr::MKDIRAT, "/tmp/m", &[0o755]), 0);
        machine
    }

    fn mount(&mut self, fstype: &str, options: &str) -> i64 {
        let data = format!(
            "fd={},rootmode=40000,user_id=0,group_id=0{options}",
            self.device
        );
        self.mount_raw(fstype, &data)
    }

    fn mount_raw(&mut self, fstype: &str, data: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::MOUNT, 1);
        frame
            .input(0, &cstr("src"))
            .input(1, &cstr("/tmp/m"))
            .input(2, &cstr(fstype))
            .arg(3, 0)
            .input(4, &cstr(data));
        call(&mut self.kernel, self.daemon, &frame).0
    }

    /// The next request.
    fn take(&mut self) -> Result<Asked, i64> {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        let room = ROOM.min(self.server.most as usize * 2);
        frame.arg(0, self.device).output(1, room).arg(2, len(room));
        let (count, out) = call(&mut self.kernel, self.daemon, &frame);
        let count = usize::try_from(count).map_err(|_| count)?;
        assert_eq!(int(&out, 0) as usize, count, "the length in the header");
        Ok(Asked {
            op: int(&out, 4),
            unique: long(&out, 8),
            node: long(&out, 16),
            uid: int(&out, 24),
            pid: int(&out, 32),
            body: out[40..count].to_vec(),
        })
    }

    fn say(&mut self, message: &[u8]) -> i64 {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, self.device)
            .input(1, message)
            .arg(2, len(message.len()));
        call(&mut self.kernel, self.daemon, &frame).0
    }

    /// Has the server answer all there is, and returns whether there was anything.
    fn serve(&mut self) -> bool {
        let mut any = false;
        while let Ok(asked) = self.take() {
            any = true;
            if let Some(answer) = self.server.answer(&asked) {
                self.say(&answer);
            }
        }
        for reply in self.kernel.completions() {
            let out = reply.output().to_vec();
            self.done.push((reply.task, reply.ret, out));
        }
        any
    }

    fn submit(&mut self, task: TaskId, frame: &FrameBuilder) -> Option<(i64, Vec<u8>)> {
        match self.kernel.submit(task, Slot::Sync, frame.build()) {
            SysOutcome::Done(reply) => Some((reply.ret, reply.output().to_vec())),
            SysOutcome::Blocked => None,
            other => panic!("unexpected outcome {other:?}"),
        }
    }

    fn finished(&mut self, task: TaskId) -> Option<(i64, Vec<u8>)> {
        let at = self.done.iter().position(|(of, _, _)| *of == task)?;
        let (_, ret, out) = self.done.remove(at);
        Some((ret, out))
    }

    fn run_as(&mut self, task: TaskId, frame: &FrameBuilder) -> (i64, Vec<u8>) {
        let mut done = self.submit(task, frame);
        loop {
            if let Some(done) = done {
                self.serve();
                return done;
            }
            let any = self.serve();
            done = self.finished(task);
            assert!(any || done.is_some(), "the call waits for nothing");
        }
    }

    fn run(&mut self, frame: &FrameBuilder) -> (i64, Vec<u8>) {
        self.run_as(self.root, frame)
    }

    fn raw(&mut self, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        self.run(&frame).0
    }

    fn path(&mut self, number: u32, path: &str, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, CWD).input(1, &cstr(path));
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index + 2, *arg);
        }
        self.run(&frame).0
    }

    fn two(&mut self, number: u32, paths: [&str; 2], flags: i64) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(paths[0]))
            .arg(2, CWD)
            .input(3, &cstr(paths[1]))
            .arg(4, flags);
        self.run(&frame).0
    }

    fn open(&mut self, path: &str, flags: u32) -> i64 {
        self.run(&openat(path, flags, 0o644)).0
    }

    fn write(&mut self, fd: i64, data: &[u8]) -> i64 {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
        self.run(&frame).0
    }

    fn read(&mut self, fd: i64, most: usize) -> Result<Vec<u8>, i64> {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, most).arg(2, len(most));
        let (count, out) = self.run(&frame);
        let count = usize::try_from(count).map_err(|_| count)?;
        Ok(out[..count].to_vec())
    }

    fn content(&mut self, path: &str) -> Result<Vec<u8>, i64> {
        let fd = self.open(path, open::O_RDONLY);
        if fd < 0 {
            return Err(fd);
        }
        let mut all = Vec::new();
        loop {
            let part = self.read(fd, 50_000);
            match part {
                Ok(part) if part.is_empty() => break,
                Ok(part) => all.extend(part),
                Err(errno) => {
                    self.close(fd);
                    return Err(errno);
                }
            }
        }
        self.close(fd);
        Ok(all)
    }

    fn close(&mut self, fd: i64) -> i64 {
        self.raw(nr::CLOSE, &[fd])
    }

    fn stat(&mut self, path: &str) -> Result<Stat, i64> {
        let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(path))
            .output(2, Stat::SIZE);
        frame.arg(3, 0x100);
        let (ret, out) = self.run(&frame);
        if ret < 0 {
            return Err(ret);
        }
        Ok(Stat::decode(&out))
    }

    fn list(&mut self, path: &str, room: usize) -> Result<Vec<String>, i64> {
        let fd = self.open(path, open::O_RDONLY | open::O_DIRECTORY);
        if fd < 0 {
            return Err(fd);
        }
        let mut names = Vec::new();
        loop {
            let mut frame = FrameBuilder::new(nr::GETDENTS64, 1);
            frame.arg(0, fd).output(1, room).arg(2, len(room));
            let (count, out) = self.run(&frame);
            if count <= 0 {
                self.close(fd);
                return if count == 0 { Ok(names) } else { Err(count) };
            }
            let mut rest = &out[..usize::try_from(count).expect("a count")];
            while !rest.is_empty() {
                let record = usize::from(u16::from_le_bytes([rest[16], rest[17]]));
                names.push(name(rest, 19).0);
                rest = &rest[record..];
            }
        }
    }

    fn umount(&mut self, flags: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
        frame.input(0, &cstr("/tmp/m")).arg(1, flags);
        self.run(&frame).0
    }
}

fn simple() -> Server {
    let mut server = Server::new();
    server.add(1, "hello", S_IFREG | 0o644, b"Hello World!\n");
    let dir = server.add(1, "dir", S_IFDIR | 0o755, b"");
    server.add(dir, "inner", S_IFREG | 0o600, &vec![7; 200_000]);
    server.add(1, "link", S_IFLNK | 0o777, b"dir/inner");
    server
}

#[test]
fn files_are_read_as_the_server_has_them() {
    let mut machine = Machine::new(simple());
    assert_eq!(machine.content("/tmp/m/hello").unwrap(), b"Hello World!\n");
    assert_eq!(machine.content("/tmp/m/link").unwrap(), vec![7; 200_000]);
    assert_eq!(
        machine.content("/tmp/m/none"),
        Err(errno(Errno::ENOENT)),
        "what the server does not have"
    );
    let stat = machine.stat("/tmp/m/hello").unwrap();
    assert_eq!(
        (stat.st_ino, stat.st_size, stat.st_mode),
        (1002, 13, 0o100_644)
    );
    assert_eq!(
        machine.list("/tmp/m", 4096).unwrap(),
        ["dir", "hello", "link"]
    );
    assert_eq!(
        machine.list("/tmp/m", 32).unwrap(),
        ["dir", "hello", "link"]
    );
    // What is opened is closed, once.
    let server = &machine.server;
    assert_eq!(server.count(OPEN), server.count(RELEASE));
    assert_eq!(server.count(OPENDIR), server.count(RELEASEDIR));
    assert_eq!(server.count(FLUSH), server.count(OPEN));
    let caller = server.asked.iter().find(|asked| asked.op == LOOKUP);
    assert_eq!(caller.unwrap().pid, machine.root.as_u32());
    assert_eq!(caller.unwrap().uid, 0);
}

#[test]
fn what_is_changed_is_changed_at_the_server() {
    for flags in [0, 1 << 3 | 1 << 5 | 1 << 13 | 1 << 14 | 1 << 22] {
        let mut server = simple();
        server.flags = flags;
        let mut machine = Machine::new(server);
        let create = open::O_RDWR | open::O_CREAT | open::O_EXCL;
        let fd = machine.open("/tmp/m/new", create);
        assert!(fd >= 0, "create: {fd}");
        assert_eq!(machine.server.count(CREATE), 1);
        let big: Vec<u8> = (0..150_000_u32).map(|at| at.to_le_bytes()[0]).collect();
        assert_eq!(machine.write(fd, &big), 150_000);
        assert_eq!(machine.raw(nr::LSEEK, &[fd, 1, 0]), 1);
        assert_eq!(machine.read(fd, 3).unwrap(), [1, 2, 3]);
        assert_eq!(machine.raw(nr::LSEEK, &[fd, -2, 2]), 149_998);
        assert_eq!(machine.raw(nr::FTRUNCATE, &[fd, 10]), 0);
        assert_eq!(machine.raw(nr::FSYNC, &[fd]), 0);
        assert_eq!(machine.close(fd), 0);
        assert_eq!(machine.content("/tmp/m/new").unwrap(), big[..10]);
        assert_eq!(machine.open("/tmp/m/new", create), errno(Errno::EEXIST));

        assert_eq!(machine.path(nr::MKDIRAT, "/tmp/m/d", &[0o700]), 0);
        assert_eq!(
            machine.path(nr::MKDIRAT, "/tmp/m/d", &[0o700]),
            errno(Errno::EEXIST)
        );
        let to = ["/tmp/m/new", "/tmp/m/d/moved"];
        assert_eq!(machine.two(nr::RENAMEAT2, to, 0), 0);
        assert_eq!(machine.content("/tmp/m/new"), Err(errno(Errno::ENOENT)));
        assert_eq!(machine.content("/tmp/m/d/moved").unwrap(), big[..10]);
        let swap = ["/tmp/m/hello", "/tmp/m/d/moved"];
        assert_eq!(machine.two(nr::RENAMEAT2, swap, 2), 0);
        assert_eq!(machine.content("/tmp/m/hello").unwrap(), big[..10]);
        assert_eq!(
            machine.content("/tmp/m/d/moved").unwrap(),
            b"Hello World!\n"
        );
        assert_eq!(machine.two(nr::RENAMEAT2, swap, 1), errno(Errno::EEXIST));
        let linked = ["/tmp/m/hello", "/tmp/m/second"];
        assert_eq!(machine.two(nr::LINKAT, linked, 0), 0);
        assert_eq!(machine.stat("/tmp/m/second").unwrap().st_nlink, 2);
        assert_eq!(
            machine.path(nr::UNLINKAT, "/tmp/m/d", &[0x200]),
            errno(Errno::ENOTEMPTY)
        );
        assert_eq!(machine.path(nr::UNLINKAT, "/tmp/m/second", &[0]), 0);
        assert_eq!(machine.stat("/tmp/m/hello").unwrap().st_nlink, 1);
        assert_eq!(machine.path(nr::FCHMODAT, "/tmp/m/hello", &[0o600]), 0);
        assert_eq!(machine.stat("/tmp/m/hello").unwrap().st_mode, 0o100_600);
        assert_eq!(machine.path(nr::FCHOWNAT, "/tmp/m/hello", &[3, 4, 0]), 0);
        let stat = machine.stat("/tmp/m/hello").unwrap();
        assert_eq!((stat.st_uid, stat.st_gid), (3, 4));
    }
}

#[test]
fn what_the_kernel_knows_is_asked_for_again_when_it_is_old() {
    let mut server = simple();
    server.known_for = 10;
    let mut machine = Machine::new(server);
    let _ = machine.stat("/tmp/m/hello").unwrap();
    let asked = machine.server.asked.len();
    let _ = machine.stat("/tmp/m/hello").unwrap();
    assert_eq!(machine.server.asked.len(), asked, "nothing is asked");
    machine.server.files.get_mut(&2).unwrap().data = b"longer than before".to_vec();
    assert_eq!(machine.stat("/tmp/m/hello").unwrap().st_size, 13);
    // The server says that it changed.
    let mut body = 2_u64.to_le_bytes().to_vec();
    body.extend([0; 16]);
    assert_eq!(machine.say(&message(2, 0, &body)), 40);
    assert_eq!(machine.stat("/tmp/m/hello").unwrap().st_size, 18);
    machine.server.files.get_mut(&2).unwrap().data.clear();
    machine.clock.advance(11_000_000_000);
    assert_eq!(machine.stat("/tmp/m/hello").unwrap().st_size, 0);
}

#[test]
fn a_waiting_caller_stops_nobody_and_a_signal_is_told() {
    let mut server = simple();
    server.silent = vec![GETATTR, LOOKUP];
    let mut machine = Machine::new(server);
    let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
    frame.arg(0, CWD).input(1, &cstr("/tmp/m/hello"));
    frame.output(2, 128).arg(3, 0);
    let task = machine.root;
    assert_eq!(machine.submit(task, &frame), None);
    machine.serve();
    assert_eq!(machine.finished(task), None);
    // Another goes on.
    let other = process(&mut machine.kernel);
    let uname = call(&mut machine.kernel, other, &openat("/tmp", 0, 0)).0;
    assert!(uname >= 0);
    catch(&mut machine.kernel, other, SIGUSR1, 0);
    let pid = task.as_u32();
    let daemon = machine.daemon;
    // A caller that catches the signal goes on waiting, and the server is told.
    let waiting = process(&mut machine.kernel);
    catch(&mut machine.kernel, waiting, SIGUSR1, 0);
    assert_eq!(machine.submit(waiting, &frame), None);
    machine.serve();
    let number = waiting.as_u32();
    tgkill(&mut machine.kernel, daemon, number, waiting, SIGUSR1);
    machine.serve();
    assert_eq!(machine.server.count(INTERRUPT), 1);
    assert_eq!(machine.finished(waiting), None);
    let asked = machine
        .server
        .asked
        .iter()
        .rfind(|asked| asked.op == LOOKUP);
    let unique = asked.unwrap().unique;
    let told = machine
        .server
        .asked
        .iter()
        .find(|asked| asked.op == INTERRUPT);
    assert_eq!(long(&told.unwrap().body, 0), unique);
    // It may say that it did not see the request yet, and is told once more: once, however
    // often it says so.
    for _ in 0..50 {
        assert_eq!(machine.say(&message(-11, unique | 1, &[])), 16);
    }
    machine.serve();
    assert_eq!(machine.server.count(INTERRUPT), 2);
    machine.say(&message(-4, unique, &[]));
    machine.serve();
    assert_eq!(machine.finished(waiting).unwrap().0, errno(Errno::EINTR));
    // One that is killed is gone, whatever the server does.
    tgkill(&mut machine.kernel, daemon, pid, task, SIGKILL);
    machine.serve();
    let asked = machine.server.asked.iter().find(|asked| asked.op == LOOKUP);
    let unique = asked.unwrap().unique;
    let entry = machine.server.entry(2);
    machine.say(&message(0, unique, &entry));
    machine.serve();
    assert_eq!(
        machine.server.files[&2].lookups, 0,
        "what it named is forgotten"
    );
}

#[test]
fn a_dead_server_and_an_unmounted_one() {
    let mut machine = Machine::new(simple());
    let fd = machine.open("/tmp/m/hello", open::O_RDONLY);
    assert!(fd >= 0);
    assert_eq!(machine.umount(0), errno(Errno::EBUSY));
    machine.server.silent = vec![READ];
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 16).arg(2, 16);
    let root = machine.root;
    assert_eq!(machine.submit(root, &frame), None);
    machine.serve();
    let (daemon, device) = (machine.daemon, machine.device);
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, device);
    assert_eq!(call(&mut machine.kernel, daemon, &close).0, 0);
    machine.serve();
    assert_eq!(
        machine.finished(root).unwrap().0,
        errno(Errno::ECONNABORTED)
    );
    let gone = Err(errno(Errno::ENOTCONN));
    assert_eq!(machine.stat("/tmp/m/hello").map(|stat| stat.st_size), gone);
    assert_eq!(machine.close(fd), errno(Errno::ENOTCONN));
    assert_eq!(machine.umount(0), 0);

    let mut machine = Machine::new(simple());
    let _ = machine.stat("/tmp/m/hello").unwrap();
    assert_eq!(machine.umount(0), 0);
    while let Ok(asked) = machine.take() {
        machine.server.answer(&asked);
    }
    assert_eq!(machine.take().err(), Some(errno(Errno::ENODEV)));
    // Given up by force with a caller that waits.
    let mut server = simple();
    server.silent = vec![LOOKUP];
    let mut machine = Machine::new(server);
    let root = machine.root;
    let frame = openat("/tmp/m/hello", 0, 0);
    assert_eq!(machine.submit(root, &frame), None);
    machine.serve();
    let mut force = FrameBuilder::new(nr::UMOUNT2, 1);
    force.input(0, &cstr("/tmp/m")).arg(1, 1);
    let _ = call(&mut machine.kernel, machine.daemon, &force);
    machine.serve();
    assert_eq!(
        machine.finished(root).unwrap().0,
        errno(Errno::ECONNABORTED)
    );
}

#[test]
fn a_bad_mount_is_refused() {
    let mut machine = Machine::unmounted(simple());
    let bad = errno(Errno::EINVAL);
    let device = machine.device;
    for data in [
        String::new(),
        format!("fd={device}"),
        format!("fd={device},rootmode=40000,user_id=0"),
        format!("fd={device},rootmode=0,user_id=0,group_id=0"),
        format!("fd={device},rootmode=99,user_id=0,group_id=0"),
        format!("fd={device},rootmode=40000,user_id=0,group_id=0,nope"),
        "fd=99,rootmode=40000,user_id=0,group_id=0".to_owned(),
        "fd=77,rootmode=40000,user_id=0,group_id=0".to_owned(),
    ] {
        assert_eq!(machine.mount_raw("fuse", &data), bad, "{data}");
    }
    assert_eq!(
        machine.take().err(),
        Some(errno(Errno::EPERM)),
        "no mount yet"
    );
    assert_eq!(
        machine.mount_raw(
            "fuse",
            &format!("fd={device},rootmode=100000,user_id=0,group_id=0")
        ),
        errno(Errno::ENOTDIR)
    );
}

#[test]
fn the_files_are_for_who_mounted_them() {
    let setuid = |machine: &mut Machine, task: TaskId, id: i64| {
        for number in [nr::SETGID, nr::SETUID] {
            let mut frame = FrameBuilder::new(number, 1);
            frame.arg(0, id);
            assert_eq!(call(&mut machine.kernel, task, &frame).0, 0);
        }
    };
    let mut machine = Machine::new(simple());
    let other = process(&mut machine.kernel);
    setuid(&mut machine, other, 7);
    let frame = openat("/tmp/m/hello", 0, 0);
    assert_eq!(machine.run_as(other, &frame).0, errno(Errno::EACCES));

    let mut machine = Machine::with(simple(), ",allow_other");
    let other = process(&mut machine.kernel);
    setuid(&mut machine, other, 7);
    assert!(machine.run_as(other, &frame).0 >= 0);
    let secret = openat("/tmp/m/dir/inner", 0, 0);
    assert!(machine.run_as(other, &secret).0 >= 0, "the server's to say");

    let mut machine = Machine::with(simple(), ",allow_other,default_permissions");
    let other = process(&mut machine.kernel);
    setuid(&mut machine, other, 7);
    assert!(machine.run_as(other, &frame).0 >= 0);
    assert_eq!(machine.run_as(other, &secret).0, errno(Errno::EACCES));
}

/// Every operation with a file, against a server that answers `op` as `instead` says. Nothing
/// of it may stop the kernel, whatever it returns.
fn try_all(op: u32, flags: u32, instead: impl Fn(&Asked) -> Vec<u8> + 'static) {
    let mut server = simple();
    server.flags = flags;
    server.instead = Some(Box::new(move |asked| {
        (asked.op == op).then(|| instead(asked))
    }));
    let mut machine = Machine::new(server);
    // Of an answer that was no answer the request is left: the next closes the device.
    let steps: Vec<FrameBuilder> = {
        let mut stat = FrameBuilder::new(nr::NEWFSTATAT, 1);
        stat.arg(0, CWD).input(1, &cstr("/tmp/m/link"));
        stat.output(2, 128).arg(3, 0);
        let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
        mkdir.arg(0, CWD).input(1, &cstr("/tmp/m/x")).arg(2, 0o755);
        let mut rmdir = FrameBuilder::new(nr::UNLINKAT, 1);
        rmdir.arg(0, CWD).input(1, &cstr("/tmp/m/x")).arg(2, 0x200);
        vec![
            stat,
            mkdir,
            rmdir,
            openat("/tmp/m/hello", open::O_RDWR, 0),
            openat("/tmp/m/made", open::O_RDWR | open::O_CREAT, 0o644),
            openat("/tmp/m", open::O_RDONLY | open::O_DIRECTORY, 0),
        ]
    };
    for (at, step) in steps.iter().enumerate() {
        let task = process(&mut machine.kernel);
        let finish = |machine: &mut Machine, frame: &FrameBuilder| {
            let mut done = machine.submit(task, frame);
            while done.is_none() && machine.serve() {
                done = machine.finished(task);
            }
            done
        };
        let Some((fd, _)) = finish(&mut machine, step) else {
            continue;
        };
        if at < 3 || fd < 0 {
            continue;
        }
        let (mut read, mut write) = (
            FrameBuilder::new(nr::READ, 1),
            FrameBuilder::new(nr::WRITE, 1),
        );
        read.arg(0, fd).output(1, 70_000).arg(2, 70_000);
        write.arg(0, fd).input(1, b"data").arg(2, 4);
        let mut list = FrameBuilder::new(nr::GETDENTS64, 1);
        list.arg(0, fd).output(1, 4096).arg(2, 4096);
        for frame in [read, write, list] {
            if finish(&mut machine, &frame).is_none() {
                break;
            }
        }
    }
    // The kernel works as before.
    assert!(call(&mut machine.kernel, machine.daemon, &openat("/tmp", 0, 0)).0 >= 0);
}

#[test]
fn a_server_that_answers_badly_harms_nobody() {
    const PLUS: u32 = 1 << 13;
    let ops = [
        INIT,
        LOOKUP,
        GETATTR,
        READLINK,
        MKDIR,
        RMDIR,
        OPEN,
        READ,
        WRITE,
        FLUSH,
        OPENDIR,
        READDIR,
        CREATE,
        READDIRPLUS,
        ACCESS,
        RELEASE,
    ];
    for op in ops {
        for fill in [0, 1, 0x7f, 0xff] {
            for size in [0, 1, 4, 8, 16, 24, 88, 104, 128, 144, 4096, 70_000] {
                try_all(op, PLUS, move |asked| {
                    message(0, asked.unique, &vec![fill; size])
                });
            }
        }
        for error in [1, 5, -1, -38, -511, -512, -4096, i32::MIN, i32::MAX] {
            try_all(op, PLUS, move |asked| message(error, asked.unique, &[]));
        }
        // Lengths that are not so, numbers of nothing, and no message at all.
        try_all(op, PLUS, |asked| message(0, asked.unique + 2, &[]));
        try_all(op, PLUS, |asked| message(0, asked.unique | 1, &[]));
        try_all(op, PLUS, |_| vec![1; 7]);
        try_all(op, PLUS, |asked| {
            let mut answer = message(0, asked.unique, &[0; 8]);
            answer[0] = 200;
            answer
        });
    }
}

#[test]
fn damaged_answers_harm_nobody() {
    // Answers that are right but for some bytes.
    let mut seed = 0x1234_5678_9abc_def0_u64;
    for round in 0..1500 {
        let mut server = simple();
        server.flags = if round % 2 == 0 { 1 << 13 } else { 0 };
        server.known_for = round % 3;
        let mut machine = Machine::new(server);
        let task = machine.root;
        let mut frames = vec![
            openat("/tmp/m/link", open::O_RDWR, 0),
            openat("/tmp/m/dir", open::O_RDONLY | open::O_DIRECTORY, 0),
            openat("/tmp/m/dir/made", open::O_RDWR | open::O_CREAT, 0o644),
        ];
        for fd in 0..3 {
            let mut list = FrameBuilder::new(nr::GETDENTS64, 1);
            list.arg(0, fd).output(1, 4096).arg(2, 4096);
            let mut read = FrameBuilder::new(nr::READ, 1);
            read.arg(0, fd).output(1, 100).arg(2, 100);
            frames.extend([list, read]);
        }
        'calls: for frame in frames {
            let mut done = machine.submit(task, &frame);
            while done.is_none() {
                let mut any = false;
                while let Ok(asked) = machine.take() {
                    any = true;
                    let Some(mut answer) = machine.server.answer(&asked) else {
                        continue;
                    };
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    if seed.is_multiple_of(3) && answer.len() > 16 {
                        let at = 16 + usize::try_from(seed >> 32).unwrap() % (answer.len() - 16);
                        answer[at] ^= seed.to_le_bytes()[2];
                    }
                    machine.say(&answer);
                }
                machine.serve();
                done = machine.finished(task);
                if !any && done.is_none() {
                    break 'calls;
                }
            }
        }
    }
}

/// A server that answers no `FUSE_RELEASE` has one waiting for each file that was closed. Past a
/// number of them no more are opened; when it answers it goes on.
#[test]
fn a_server_that_answers_no_release_gets_no_more_files() {
    let mut server = simple();
    (server.silent, server.most) = (vec![RELEASE], 4096);
    (server.lacks, server.known_for) = (vec![FLUSH], 1 << 30);
    let mut machine = Machine::new(server);
    let mut opened = 0;
    let refused = loop {
        let fd = machine.open("/tmp/m/hello", open::O_RDONLY);
        if fd < 0 {
            break fd;
        }
        assert_eq!(machine.close(fd), 0);
        machine.serve();
        opened += 1;
        assert!(opened <= 1 << 16, "there is no end to it");
    };
    assert_eq!(refused, errno(Errno::ENOMEM));
    let waiting: Vec<u64> = (machine.server.asked.iter())
        .filter(|asked| asked.op == RELEASE)
        .map(|asked| asked.unique)
        .collect();
    assert_eq!(waiting.len(), opened);
    for unique in waiting {
        let answer = message(0, unique, &[]);
        assert_eq!(machine.say(&answer), len(answer.len()));
    }
    assert!(machine.open("/tmp/m/hello", open::O_RDONLY) >= 0);
}
