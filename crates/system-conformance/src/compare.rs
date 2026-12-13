//! Compares two runs of a script field by field after normalization.

use std::fmt::Write;

use system_core::abi::{
    EpollEvent, Errno, InotifyEvent, LinuxDirent64, Pollfd, Rlimit, Sigaction, Siginfo, StackT,
    Stat, Statfs, Statx, Timespec, Tms, Utsname, ioctl, mode, nr, socket, syscall_info,
};

use crate::outcome::{Outcome, Run, Timing};
use crate::script::{Arg, DELIVERIES, Detail, Normalizer, READ_DRAINED, Script, Step};

/// One step whose normalized results differ.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mismatch {
    /// Step index.
    pub step: usize,
    /// The call, rendered for humans.
    pub call: String,
    /// Normalized Linux result.
    pub linux: String,
    /// Normalized virtual-kernel result.
    pub virt: String,
}

impl std::fmt::Display for Mismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "step {} {}\n    linux: {}\n    virt:  {}",
            self.step, self.call, self.linux, self.virt
        )
    }
}

/// Returns every step whose normalized results differ.
///
/// # Panics
///
/// Panics when either run has a different number of outcomes than the script has steps.
#[must_use]
pub fn compare(script: &Script, linux: &Run, virt: &Run) -> Vec<Mismatch> {
    assert_eq!(
        linux.outcomes.len(),
        script.steps.len(),
        "linux outcome count"
    );
    assert_eq!(
        virt.outcomes.len(),
        script.steps.len(),
        "virtual outcome count"
    );
    script
        .steps
        .iter()
        .enumerate()
        .filter_map(|(index, step)| {
            let normalizer = step.expect.normalizer()?;
            let left = render(step, &linux.outcomes[index], linux, normalizer);
            let right = render(step, &virt.outcomes[index], virt, normalizer);
            (left != right).then(|| Mismatch {
                step: index,
                call: describe(step),
                linux: left,
                virt: right,
            })
        })
        .collect()
}

/// Renders up to `context` steps before and including `last`, with both results, for reports.
#[must_use]
pub fn trace(script: &Script, linux: &Run, virt: &Run, last: usize, context: usize) -> String {
    let mut out = String::new();
    for index in last.saturating_sub(context)..=last {
        let step = &script.steps[index];
        let left = render(step, &linux.outcomes[index], linux, Normalizer::DEFAULT);
        let right = render(step, &virt.outcomes[index], virt, Normalizer::DEFAULT);
        let marker = if left == right { " " } else { "!" };
        writeln!(
            out,
            "  {marker}{index:3} {} => linux {left} | virt {right}",
            describe(step)
        )
        .expect("write to string");
    }
    out
}

/// Renders a call as `name(args)` for reports.
#[must_use]
pub fn describe(step: &Step) -> String {
    if step.call.nr == DELIVERIES {
        return format!("deliveries@{:?}", step.task);
    }
    if step.call.nr == READ_DRAINED {
        return format!("read_drained@{:?}{:?}", step.task, step.call.args);
    }
    let name = syscall_info(step.call.nr).map_or_else(
        || format!("syscall_{}", step.call.nr),
        |info| info.name.to_string(),
    );
    format!("{name}@{:?}{:?}", step.task, step.call.args)
}

/// Renders one outcome with filesystem-specific values erased.
#[must_use]
pub fn render(step: &Step, outcome: &Outcome, run: &Run, normalizer: Normalizer) -> String {
    match outcome.timing {
        Timing::AsExpected => render_returned(step, outcome, run, normalizer),
        Timing::Early => format!(
            "returned early: {}",
            render_returned(step, outcome, run, normalizer)
        ),
        Timing::Stuck => "never returned".to_string(),
        Timing::Exited => "process exited".to_string(),
    }
}

fn render_returned(step: &Step, outcome: &Outcome, run: &Run, normalizer: Normalizer) -> String {
    if outcome.ret < 0 {
        let errno = i32::try_from(-outcome.ret)
            .ok()
            .and_then(Errno::from_raw)
            .map(|errno| canonical_errno(step, errno));
        return errno.map_or_else(
            || format!("ret {}", outcome.ret),
            |errno| format!("-{}", errno.name()),
        );
    }
    let len = usize::try_from(outcome.ret)
        .unwrap_or(0)
        .min(outcome.out.len());
    match normalizer.detail {
        Detail::Full => {}
        Detail::Return => return format!("ret {}", outcome.ret),
        Detail::Success => return "ok".to_string(),
        Detail::Inotify => return render_inotify(&outcome.out[..len]),
        Detail::Proc(file) => return crate::proc_shape::render(file, &outcome.out[..len], run),
    }
    let out = &outcome.out;
    match step.call.nr {
        nr::FSTAT | nr::NEWFSTATAT => render_stat(&Stat::decode(out), run, normalizer),
        nr::STATX => render_statx(&Statx::decode(out), run, normalizer),
        nr::STATFS | nr::FSTATFS => render_statfs(&Statfs::decode(out)),
        nr::UNAME => {
            let uts = Utsname::decode(out);
            format!(
                "sysname {:?}",
                String::from_utf8_lossy(c_string(&uts.sysname))
            )
        }
        nr::GETUID | nr::GETEUID => format!("uid {}", owner(outcome.ret, run.uid)),
        nr::TIMES => {
            let after = match step.call.args.get(1) {
                Some(Arg::Ret(earlier)) => run.outcomes[*earlier].ret,
                _ => 0,
            };
            let fields = (!out.is_empty()).then(|| {
                let tms = Tms::decode(out);
                [tms.tms_utime, tms.tms_stime, tms.tms_cutime, tms.tms_cstime]
                    .iter()
                    .all(|ticks| *ticks >= 0)
            });
            format!(
                "ticks nondecreasing {} fields nonnegative {fields:?}",
                outcome.ret >= after
            )
        }
        nr::GETGROUPS => {
            let groups: Vec<String> = out
                .chunks_exact(4)
                .take(len)
                .map(|gid| {
                    owner(
                        u32::from_le_bytes(gid.try_into().expect("4 bytes")),
                        run.gid,
                    )
                })
                .collect();
            format!("ret {} groups {groups:?}", outcome.ret)
        }
        nr::GETGID | nr::GETEGID => format!("gid {}", owner(outcome.ret, run.gid)),
        nr::CLOCK_GETRES | nr::GETTIMEOFDAY | nr::PRLIMIT64 | nr::GETRLIMIT if out.is_empty() => {
            format!("ret {}", outcome.ret)
        }
        nr::CLOCK_GETRES => {
            let res = Timespec::decode(out);
            format!("res {}.{:09}", res.tv_sec, res.tv_nsec)
        }
        nr::GETTIMEOFDAY => format!("tz {:?}", &out[out.len().saturating_sub(8)..]),
        nr::PRLIMIT64 | nr::GETRLIMIT => {
            let limit = Rlimit::decode(out);
            format!("cur {} max {}", limit.rlim_cur, limit.rlim_max)
        }
        nr::IOCTL
            if matches!(
                step.call.args.get(1),
                Some(Arg::Int(request))
                    if *request == i64::from(ioctl::TIOCGPGRP)
                        || *request == i64::from(ioctl::TIOCGSID)
            ) && out.len() >= 4 =>
        {
            let id = i32::from_le_bytes(out[..4].try_into().expect("4 bytes"));
            format!("ret {} pid {}", outcome.ret, run.ids.name(i64::from(id)))
        }
        nr::IOCTL => format!("ret {} out {:?}", outcome.ret, out),
        nr::GETPID
        | nr::GETPPID
        | nr::GETTID
        | nr::GETPGID
        | nr::GETSID
        | nr::SETSID
        | nr::NURITEO_SPAWN => format!("pid {}", run.ids.name(outcome.ret)),
        nr::WAIT4 => {
            let status = out
                .get(..4)
                .map(|word| i32::from_le_bytes(word.try_into().expect("4 bytes")));
            match status {
                Some(status) if outcome.ret > 0 => {
                    format!("pid {} status {status:#x}", run.ids.name(outcome.ret))
                }
                _ => format!("ret {}", outcome.ret),
            }
        }
        nr::WAITID | nr::RT_SIGTIMEDWAIT if out.len() >= Siginfo::SIZE => {
            format!(
                "ret {} {}",
                outcome.ret,
                render_siginfo(&Siginfo::decode(out), run)
            )
        }
        nr::RT_SIGACTION if out.len() >= Sigaction::SIZE => {
            let old = Sigaction::decode(out);
            let handler = match old.sa_handler {
                0 => "dfl",
                1 => "ign",
                _ => "handler",
            };
            format!(
                "old {handler} flags {:#x} mask {:#x}",
                old.sa_flags, old.sa_mask
            )
        }
        nr::RT_SIGPROCMASK | nr::RT_SIGPENDING if out.len() >= 8 => format!(
            "mask {:#x}",
            u64::from_le_bytes(out[..8].try_into().expect("8 bytes"))
        ),
        nr::SIGALTSTACK if out.len() >= StackT::SIZE => {
            let old = StackT::decode(out);
            format!(
                "old sp {:#x} flags {} size {}",
                old.ss_sp, old.ss_flags, old.ss_size
            )
        }
        DELIVERIES => {
            let runs: Vec<String> = out
                .chunks_exact(8)
                .map(|run| {
                    let signo = i32::from_le_bytes(run[..4].try_into().expect("4 bytes"));
                    let code = i32::from_le_bytes(run[4..].try_into().expect("4 bytes"));
                    format!("{signo}/{code}")
                })
                .collect();
            format!("ran [{}]", runs.join(" "))
        }
        nr::GETDENTS64 => format!(
            "ret>0={} {}",
            outcome.ret > 0,
            render_dirents(&outcome.out[..len])
        ),
        nr::GETCWD
        | READ_DRAINED
        | nr::READ
        | nr::PREAD64
        | nr::READLINKAT
        | nr::READV
        | nr::PREADV => {
            let text = unpipe(&unroot(&outcome.out[..len], &run.root));
            render_text(&text)
        }
        nr::PIPE2 | nr::SOCKETPAIR => format!("fds {:?}", &out[..8]),
        nr::ACCEPT | nr::ACCEPT4 | nr::GETSOCKNAME | nr::GETPEERNAME => {
            format!("ret {} {}", outcome.ret, render_named(out, 0))
        }
        nr::RECVFROM => {
            let size = out_len(step.call.args.get(1));
            let data = &out[..len.min(size)];
            format!("{} {}", render_text(data), render_named(out, size))
        }
        nr::GETSOCKOPT
            if step.call.args.get(2) == Some(&Arg::Int(i64::from(socket::SO_PEERCRED))) =>
        {
            let cred = system_core::abi::Ucred::decode(out);
            format!(
                "pid {} uid {} gid {}",
                run.ids.name(i64::from(cred.pid)),
                owner(cred.uid, run.uid),
                owner(cred.gid, run.gid)
            )
        }
        nr::GETSOCKOPT => {
            let size = out_len(step.call.args.get(3));
            let written = word(out, size).unwrap_or(0) as usize;
            format!("len {written} value {:?}", &out[..written.min(size)])
        }
        nr::RECVMSG => render_recvmsg(step, outcome),
        nr::PPOLL => {
            let revents: Vec<i16> = out
                .chunks_exact(Pollfd::SIZE)
                .map(|entry| Pollfd::decode(entry).revents)
                .collect();
            format!("ret {} revents {revents:?}", outcome.ret)
        }
        nr::EPOLL_PWAIT | nr::EPOLL_PWAIT2 => {
            let events: Vec<(u64, u32)> = out
                .chunks_exact(EpollEvent::SIZE)
                .take(len)
                .map(|entry| {
                    let event = EpollEvent::decode(entry);
                    (event.data, event.events)
                })
                .collect();
            format!("ret {} events {events:x?}", outcome.ret)
        }
        _ => format!("ret {}", outcome.ret),
    }
}

/// Bytes read, shown whole when short and as a length and checksum when long.
fn render_text(bytes: &[u8]) -> String {
    if bytes.len() <= 512 {
        return format!("len {} \"{}\"", bytes.len(), bytes.escape_ascii());
    }
    let sum = bytes.iter().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("len {} fnv {sum:016x}", bytes.len())
}

/// The size of an output argument.
fn out_len(arg: Option<&Arg>) -> usize {
    match arg {
        Some(Arg::Out(len)) => *len,
        _ => 0,
    }
}

/// The 32-bit word at `at`, if the output holds one.
fn word(out: &[u8], at: usize) -> Option<u32> {
    out.get(at..at + 4)
        .map(|bytes| u32::from_le_bytes(bytes.try_into().expect("4 bytes")))
}

/// An address buffer at `at` followed by its `socklen_t`.
fn render_named(out: &[u8], at: usize) -> String {
    let Some(len) = word(out, at + crate::script::ADDR_OUT) else {
        return "no addr".to_string();
    };
    let shown = (len as usize).min(crate::script::ADDR_OUT);
    format!("addr {} len {len}", render_addr(&out[at..at + shown]))
}

/// Renders a `sockaddr`, with ephemeral ports and autobind names erased.
fn render_addr(bytes: &[u8]) -> String {
    let port = |raw: &[u8]| {
        let port = u16::from_be_bytes([raw[0], raw[1]]);
        if (32_768..=60_999).contains(&port) {
            "eph".to_string()
        } else {
            port.to_string()
        }
    };
    match bytes
        .get(..2)
        .map(|family| u16::from_le_bytes([family[0], family[1]]))
    {
        None => format!("short {bytes:?}"),
        Some(2) if bytes.len() >= 8 => format!(
            "in {}.{}.{}.{}:{}",
            bytes[4],
            bytes[5],
            bytes[6],
            bytes[7],
            port(&bytes[2..4])
        ),
        Some(10) if bytes.len() >= 24 => {
            let ip =
                std::net::Ipv6Addr::from(<[u8; 16]>::try_from(&bytes[8..24]).expect("16 bytes"));
            format!("in6 [{ip}]:{}", port(&bytes[2..4]))
        }
        Some(1) => {
            let path = &bytes[2..];
            match path.first() {
                None => "unix unnamed".to_string(),
                Some(0) if path.len() == 6 && path[1..].iter().all(u8::is_ascii_hexdigit) => {
                    "unix @auto".to_string()
                }
                Some(0) => format!("unix @{:?}", String::from_utf8_lossy(&path[1..])),
                Some(_) => format!("unix {:?}", String::from_utf8_lossy(c_string(path))),
            }
        }
        Some(family) => format!("family {family} {bytes:?}"),
    }
}

/// Renders a `recvmsg`: the data, the name, the header fields, and the control messages.
fn render_recvmsg(step: &Step, outcome: &Outcome) -> String {
    let Some(Arg::MsgOut { name, iov, control }) = step.call.args.get(1) else {
        return format!("ret {}", outcome.ret);
    };
    let out = &outcome.out;
    let header = system_core::abi::Msghdr::decode(&out[..system_core::abi::Msghdr::SIZE]);
    let mut at = system_core::abi::Msghdr::SIZE;
    let name_bytes = &out[at..at + name];
    at += name;
    let data_len: usize = iov.iter().sum();
    let data = &out[at..at + data_len];
    at += data_len;
    let control_bytes = &out[at..at + control];
    let shown = usize::try_from(outcome.ret).unwrap_or(0).min(data_len);
    let name_shown = (header.msg_namelen as usize).min(*name);
    let mut messages = Vec::new();
    let mut rest = &control_bytes[..usize::try_from(header.msg_controllen)
        .unwrap_or(0)
        .min(*control)];
    while rest.len() >= system_core::abi::Cmsghdr::SIZE {
        let cmsg = system_core::abi::Cmsghdr::decode(rest);
        let end = usize::try_from(cmsg.cmsg_len)
            .unwrap_or(0)
            .clamp(16, rest.len());
        let words: Vec<i32> = rest[16..end]
            .chunks_exact(4)
            .map(|word| i32::from_le_bytes(word.try_into().expect("4 bytes")))
            .collect();
        messages.push(format!("{}/{} {words:?}", cmsg.cmsg_level, cmsg.cmsg_type));
        rest = &rest[end.next_multiple_of(8).min(rest.len())..];
    }
    format!(
        "len {} {:?} name {} namelen {} controllen {} flags {:#x} cmsg [{}]",
        outcome.ret,
        String::from_utf8_lossy(&data[..shown]),
        render_addr(&name_bytes[..name_shown]),
        header.msg_namelen,
        header.msg_controllen,
        header.msg_flags,
        messages.join(", ")
    )
}

/// Renders `inotify_event` records; nonzero cookies become their order of first appearance.
fn render_inotify(mut bytes: &[u8]) -> String {
    let mut cookies: Vec<u32> = Vec::new();
    let mut events = Vec::new();
    while bytes.len() >= InotifyEvent::SIZE {
        let event = InotifyEvent::decode(bytes);
        let end = (InotifyEvent::SIZE + event.len as usize).min(bytes.len());
        let name = c_string(&bytes[InotifyEvent::SIZE..end]);
        let cookie = if event.cookie == 0 {
            0
        } else if let Some(seen) = cookies.iter().position(|cookie| *cookie == event.cookie) {
            seen + 1
        } else {
            cookies.push(event.cookie);
            cookies.len()
        };
        events.push(format!(
            "wd{} {:#x} c{cookie} len{} {:?}",
            event.wd,
            event.mask,
            event.len,
            String::from_utf8_lossy(name)
        ));
        bytes = &bytes[end..];
    }
    format!("{} events [{}]", events.len(), events.join(", "))
}

/// Renders the fields of a `siginfo` a signal or child report carries, with ids by label.
fn render_siginfo(info: &Siginfo, run: &Run) -> String {
    format!(
        "signo {} code {} pid {} uid {} status {}",
        info.si_signo,
        info.si_code,
        run.ids.name(i64::from(info.si_pid)),
        owner(info.si_uid, run.uid),
        info.si_status
    )
}

/// Folds errnos POSIX lets filesystems choose between: a plain `renameat2` onto a non-empty
/// directory fails with `ENOTEMPTY` on tmpfs and ext4 but `EEXIST` on overlayfs.
fn canonical_errno(step: &Step, errno: Errno) -> Errno {
    let plain_rename = step.call.nr == nr::RENAMEAT2 && step.call.args.get(4) == Some(&Arg::Int(0));
    if plain_rename && errno == Errno::EEXIST {
        Errno::ENOTEMPTY
    } else {
        errno
    }
}

/// An id rendered as `self` when it is the runner's own.
fn owner(id: impl Into<i64>, own: u32) -> String {
    let id = id.into();
    if id == i64::from(own) {
        "self".to_string()
    } else {
        id.to_string()
    }
}

/// The bytes of a NUL-padded C string field.
fn c_string(field: &[u8]) -> &[u8] {
    &field[..field
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(field.len())]
}

fn render_statx(stx: &Statx, run: &Run, normalizer: Normalizer) -> String {
    let kind = u32::from(stx.stx_mode) & mode::S_IFMT;
    let mut out = format!(
        "mask {:#x} mode {:o} nlink {} blksize {}",
        stx.stx_mask, stx.stx_mode, stx.stx_nlink, stx.stx_blksize
    );
    if kind != mode::S_IFDIR {
        write!(out, " size {}", stx.stx_size).expect("write to string");
    }
    if kind == mode::S_IFLNK {
        write!(out, " blocks {}", stx.stx_blocks).expect("write to string");
    }
    write!(
        out,
        " uid {} gid {} rdev {}:{} attributes {:#x}/{:#x}",
        owner(stx.stx_uid, run.uid),
        owner(stx.stx_gid, run.gid),
        stx.stx_rdev_major,
        stx.stx_rdev_minor,
        stx.stx_attributes,
        stx.stx_attributes_mask
    )
    .expect("write to string");
    if !normalizer.times {
        write!(
            out,
            " atime {}.{:09} mtime {}.{:09}",
            stx.stx_atime_sec, stx.stx_atime_nsec, stx.stx_mtime_sec, stx.stx_mtime_nsec
        )
        .expect("write to string");
    }
    out
}

/// Renders the parts of `statfs` that do not depend on the size or mount options of the
/// filesystem.
fn render_statfs(fs: &Statfs) -> String {
    format!(
        "type {:#x} bsize {} namelen {} frsize {}",
        fs.f_type, fs.f_bsize, fs.f_namelen, fs.f_frsize
    )
}

fn render_stat(stat: &Stat, run: &Run, normalizer: Normalizer) -> String {
    let kind = stat.st_mode & mode::S_IFMT;
    let mut out = format!("mode {:o} nlink {}", stat.st_mode, stat.st_nlink);
    if kind != mode::S_IFDIR {
        write!(out, " size {}", stat.st_size).expect("write to string");
    }
    if kind == mode::S_IFLNK {
        write!(out, " blocks {}", stat.st_blocks).expect("write to string");
    }
    if kind == mode::S_IFCHR {
        write!(out, " rdev {:#x}", stat.st_rdev).expect("write to string");
    }
    write!(
        out,
        " uid {} gid {}",
        owner(stat.st_uid, run.uid),
        owner(stat.st_gid, run.gid)
    )
    .expect("write to string");
    if !normalizer.times {
        write!(
            out,
            " atime {}.{:09} mtime {}.{:09}",
            stat.st_atime, stat.st_atime_nsec, stat.st_mtime, stat.st_mtime_nsec
        )
        .expect("write to string");
    }
    out
}

fn render_dirents(mut bytes: &[u8]) -> String {
    let mut names = Vec::new();
    while bytes.len() >= LinuxDirent64::SIZE {
        let header = LinuxDirent64::decode(bytes);
        let reclen = usize::from(header.d_reclen).clamp(LinuxDirent64::SIZE, bytes.len());
        let name = &bytes[LinuxDirent64::SIZE..reclen];
        let name = &name[..name
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(name.len())];
        names.push(format!("{}:{}", name.escape_ascii(), header.d_type));
        bytes = &bytes[reclen..];
    }
    names.sort();
    names.join(" ")
}

/// Replaces the inode number in `pipe:[N]` and `socket:[N]` link text, which differs between
/// kernels.
fn unpipe(bytes: &[u8]) -> Vec<u8> {
    let Some(start) = bytes.windows(2).position(|window| window == b":[") else {
        return bytes.to_vec();
    };
    let digits = bytes[start + 2..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if digits == 0 {
        return bytes.to_vec();
    }
    [&bytes[..start + 2], b"N", &bytes[start + 2 + digits..]].concat()
}

/// Replaces the runner's scratch root with `$ROOT`.
fn unroot(bytes: &[u8], root: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut rest = bytes;
    while !rest.is_empty() {
        if rest.starts_with(root) {
            out.extend_from_slice(b"$ROOT");
            rest = &rest[root.len()..];
        } else {
            out.push(rest[0]);
            rest = &rest[1..];
        }
    }
    out
}
