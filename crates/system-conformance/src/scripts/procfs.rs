//! `/proc` contents as `ps`, `top`, and Node read them, compared through
//! [`crate::proc_shape`]: ids and states by value, machine-specific numbers by shape.
//!
//! The reads that describe a process run in a child spawned into its own session: the Linux
//! runner's first process is multithreaded and runs its steps off the main thread. Its
//! `environ` is opened from the first process instead, because the Linux runner makes children
//! undumpable, which gives their `/proc` files to root.

use super::RDONLY;
use super::process::{L0, L1, spawn};
use crate::proc_shape::ProcFile;
use crate::script::{Expect, Normalizer, Script, Spawn, TaskLabel, cwd, p, sys};

/// Large enough for every file here in one read.
const READ_LEN: usize = 16 * 1024;

/// Opens `path` in `label`, reads it once, compares the text as `file`, and closes it.
fn read_as(s: &mut Script, label: TaskLabel, path: &str, file: ProcFile) {
    let fd = s.step_with(label, sys::openat(cwd(), p(path), RDONLY, 0), Expect::Same);
    s.step_with(
        label,
        sys::read(fd.clone(), READ_LEN),
        Expect::Normalize(Normalizer::proc(file)),
    );
    s.step_with(label, sys::close(fd), Expect::Same);
}

pub(super) fn proc_self_stat_status(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1).setsid());
    read_as(s, L1, "/proc/self/stat", ProcFile::PidStat);
    read_as(s, L1, "/proc/self/status", ProcFile::PidStatus);
    s.step_with(L1, sys::exit_group(0), Expect::Same);
    s.step(sys::wait4(crate::script::Arg::Pid(L1), 0));
}

pub(super) fn proc_system_files(s: &mut Script) {
    for (path, file) in [
        ("/proc/meminfo", ProcFile::Meminfo),
        ("/proc/loadavg", ProcFile::Loadavg),
        ("/proc/uptime", ProcFile::Uptime),
        ("/proc/cpuinfo", ProcFile::Cpuinfo),
        ("/proc/version", ProcFile::Version),
        ("/proc/mounts", ProcFile::Mounts),
        ("/proc/self/mounts", ProcFile::Mounts),
        ("/proc/stat", ProcFile::Stat),
    ] {
        read_as(s, L0, path, file);
    }
    s.step(sys::readlinkat(cwd(), p("/proc/mounts"), 64));
    for path in ["/proc/self/environ", "/proc/self/cmdline"] {
        let fd = s.step(sys::openat(cwd(), p(path), RDONLY, 0));
        s.step(sys::close(fd));
    }
}
