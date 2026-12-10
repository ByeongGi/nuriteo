//! Compares two runs of a script field by field after normalization.

use std::fmt::Write;

use system_core::abi::{
    EpollEvent, Errno, InotifyEvent, LinuxDirent64, Pollfd, Rlimit, Sigaction, Siginfo, StackT,
    Stat, Statfs, Statx, Timespec, Utsname, ioctl, mode, nr, syscall_info,
};

use crate::outcome::{Outcome, Run, Timing};
use crate::script::{Arg, DELIVERIES, Detail, Normalizer, Script, Step};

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
        nr::GETCWD | nr::READ | nr::PREAD64 | nr::READLINKAT | nr::READV | nr::PREADV => {
            let text = unpipe(&unroot(&outcome.out[..len], &run.root));
            format!("len {} {:?}", text.len(), String::from_utf8_lossy(&text))
        }
        nr::PIPE2 => format!("fds {:?}", &out[..8]),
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
        names.push(format!(
            "{}:{}",
            String::from_utf8_lossy(name),
            header.d_type
        ));
        bytes = &bytes[reclen..];
    }
    names.sort();
    names.join(" ")
}

/// Replaces the inode number in `pipe:[N]` link text, which differs between kernels.
fn unpipe(bytes: &[u8]) -> Vec<u8> {
    let Some(start) = bytes.windows(6).position(|window| window == b"pipe:[") else {
        return bytes.to_vec();
    };
    let digits = bytes[start + 6..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    [&bytes[..start + 6], b"N", &bytes[start + 6 + digits..]].concat()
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
