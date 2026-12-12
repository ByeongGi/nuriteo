//! Hand-written scripts covering every implemented syscall, including error cases.

use system_core::abi::{Timespec, access, at, fcntl, open, rename, seek, utime};

mod blocking;
mod io;
mod metadata;
mod notify;
mod process;
mod procfs;
mod pty;
mod readiness;
mod signals;
mod sockets;
mod special;
mod system;

use crate::random;
use crate::script::{Arg, Expect, Normalizer, Script, Source, cwd, p, root, sys};

const RDONLY: u32 = open::O_RDONLY;
const WRONLY: u32 = open::O_WRONLY;
const RDWR: u32 = open::O_RDWR;
const CREAT: u32 = open::O_CREAT;
const DIRECTORY: u32 = open::O_DIRECTORY;

type Builder = fn(&mut Script);

const SCRIPTS: &[(&str, Builder)] = &[
    ("open_create_write_read", open_create_write_read),
    ("open_errors", open_errors),
    ("open_trunc_append", open_trunc_append),
    ("open_permissions", open_permissions),
    ("fcntl_flags", fcntl_flags),
    ("dup_shares_offset", dup_shares_offset),
    ("pread_pwrite", pread_pwrite),
    ("lseek_whence", lseek_whence),
    ("stat_variants", stat_variants),
    ("getdents_listing", getdents_listing),
    ("non_utf8_names", non_utf8_names),
    ("mkdir_rmdir_unlink", mkdir_rmdir_unlink),
    ("rename_rules", rename_rules),
    ("symlinks", symlinks),
    ("symlink_loop_limit", symlink_loop_limit),
    ("hard_links", hard_links),
    ("unlink_while_open", unlink_while_open),
    ("ftruncate", ftruncate),
    ("cwd", cwd_ops),
    ("deleted_cwd", deleted_cwd),
    ("access_and_modes", access_and_modes),
    ("utimensat", utimensat),
    ("umask_getpid", umask_getpid),
    ("dirfd_relative", dirfd_relative),
    ("path_dots_and_slashes", path_dots_and_slashes),
    ("open_flag_bits", special::open_flag_bits),
    ("open_path", special::open_path),
    ("o_tmpfile", special::o_tmpfile),
    ("dev_files", special::dev_files),
    ("proc_links", special::proc_links),
    ("proc_self_stat_status", procfs::proc_self_stat_status),
    ("proc_system_files", procfs::proc_system_files),
    ("mount_boundaries", special::mount_boundaries),
    ("statx_variants", metadata::statx_variants),
    ("symlink_blocks", metadata::symlink_blocks),
    ("ownership", metadata::ownership),
    ("access_checks", metadata::access_checks),
    ("vectored_io", io::vectored_io),
    ("close_range_fds", io::close_range_fds),
    ("nofile_limit", io::nofile_limit),
    ("fsync_and_ioctl", io::fsync_and_ioctl),
    ("rename_exchange_whiteout", io::rename_exchange_whiteout),
    ("process_identity", system::process_identity),
    ("random_and_clocks", system::random_and_clocks),
    ("pipe_basics", blocking::pipe_basics),
    (
        "pipe_read_blocks_until_write",
        blocking::pipe_read_blocks_until_write,
    ),
    (
        "pipe_write_blocks_while_full",
        blocking::pipe_write_blocks_while_full,
    ),
    ("pipe_eof_and_epipe", blocking::pipe_eof_and_epipe),
    (
        "pipe_close_while_reading",
        blocking::pipe_close_while_reading,
    ),
    ("pipe_buf_atomicity", blocking::pipe_buf_atomicity),
    ("pipe_packets", blocking::pipe_packets),
    ("sleeps", blocking::sleeps),
    ("ppoll_basics", readiness::ppoll_basics),
    (
        "ppoll_blocks_until_write",
        readiness::ppoll_blocks_until_write,
    ),
    ("epoll_basics", readiness::epoll_basics),
    (
        "epoll_level_edge_oneshot",
        readiness::epoll_level_edge_oneshot,
    ),
    (
        "epoll_close_while_watched",
        readiness::epoll_close_while_watched,
    ),
    ("epoll_ready_order", readiness::epoll_ready_order),
    (
        "epoll_blocks_until_write",
        readiness::epoll_blocks_until_write,
    ),
    ("eventfd_counters", readiness::eventfd_counters),
    ("exit_statuses", process::exit_statuses),
    ("zombies_and_waitid", process::zombies_and_waitid),
    ("wait_selectors", process::wait_selectors),
    ("stop_and_continue", process::stop_and_continue),
    ("reparenting", process::reparenting),
    ("orphaned_stopped_group", process::orphaned_stopped_group),
    ("groups_and_sessions", process::groups_and_sessions),
    ("kill_targets", process::kill_targets),
    ("sigchld_reports", process::sigchld_reports),
    ("spawn_descriptors", process::spawn_descriptors),
    ("sigpipe_kills_child", process::sigpipe_kills_child),
    ("sigaction_rules", signals::sigaction_rules),
    ("signal_masks", signals::signal_masks),
    ("handler_order", signals::handler_order),
    ("sigsuspend_and_altstack", signals::sigsuspend_and_altstack),
    ("interrupted_calls", signals::interrupted_calls),
    ("pty_line_discipline", pty::pty_line_discipline),
    ("pty_job_control", pty::pty_job_control),
    ("pty_session_hangup", pty::pty_session_hangup),
    ("pty_hangup_jobs", pty::pty_hangup_jobs),
    ("inotify_watches", notify::inotify_watches),
    ("inotify_file_events", notify::inotify_file_events),
    (
        "inotify_moves_and_deletes",
        notify::inotify_moves_and_deletes,
    ),
    ("inotify_watch_flags", notify::inotify_watch_flags),
    ("inotify_overflow", notify::inotify_overflow),
    ("inotify_blocking_read", notify::inotify_blocking_read),
    ("socket_basics", sockets::socket_basics),
    ("tcp_loopback", sockets::tcp_loopback),
    ("tcp_errors", sockets::tcp_errors),
    ("tcp_nonblocking_connect", sockets::tcp_nonblocking_connect),
    ("tcp_transfer", sockets::tcp_transfer),
    (
        "tcp_half_close_and_reset",
        sockets::tcp_half_close_and_reset,
    ),
    ("tcp_listener_queue", sockets::tcp_listener_queue),
    ("tcp_dual_stack", sockets::tcp_dual_stack),
    ("tcp_across_processes", sockets::tcp_across_processes),
    ("udp_exchange", sockets::udp_exchange),
    ("unix_stream_pairs", sockets::unix_stream_pairs),
    ("unix_path_sockets", sockets::unix_path_sockets),
    ("unix_datagrams", sockets::unix_datagrams),
    ("unix_seqpacket", sockets::unix_seqpacket),
    ("scm_rights", sockets::scm_rights),
    ("socketpair_across_spawn", sockets::socketpair_across_spawn),
    ("socket_options", sockets::socket_options),
    ("socket_epoll", sockets::socket_epoll),
    ("socket_sigpipe", sockets::socket_sigpipe),
];

/// Names of every hand-written script.
#[must_use]
pub fn names() -> Vec<&'static str> {
    SCRIPTS.iter().map(|(name, _)| *name).collect()
}

/// Builds the script a [`Source`] names.
///
/// # Panics
///
/// Panics when a named script does not exist.
#[must_use]
pub fn build(source: Source) -> Script {
    match source {
        Source::Named(name) => {
            let (_, builder) = SCRIPTS
                .iter()
                .find(|(known, _)| *known == name)
                .unwrap_or_else(|| panic!("no script {name}"));
            let mut script = Script::new(source);
            builder(&mut script);
            script
        }
        Source::Random { seed, len } => random::script(seed, len),
    }
}

fn create(s: &mut Script, path: &str, data: &[u8]) {
    let fd = s.step(sys::openat(
        cwd(),
        p(path),
        CREAT | WRONLY | open::O_TRUNC,
        0o644,
    ));
    s.step(sys::write(fd.clone(), data));
    s.step(sys::close(fd));
}

fn open_create_write_read(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("a"), CREAT | RDWR, 0o644));
    s.step(sys::write(fd.clone(), b"hello world"));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_CUR));
    s.step(sys::read(fd.clone(), 16));
    s.step(sys::lseek(fd.clone(), 6, seek::SEEK_SET));
    s.step(sys::read(fd.clone(), 16));
    s.step(sys::read(fd.clone(), 16));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::close(fd.clone()));
    s.step(sys::close(fd));
    let again = s.step(sys::openat(cwd(), p("a"), RDONLY, 0));
    s.step(sys::read(again.clone(), 5));
    s.step(sys::write(again.clone(), b"x"));
    s.step(sys::read(again.clone(), 0));
    s.step(sys::close(again));
    s.step(sys::close(Arg::Int(-1)));
    s.step(sys::close(Arg::Int(77)));
}

fn open_errors(s: &mut Script) {
    create(s, "f", b"data");
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::openat(
        cwd(),
        p("f"),
        CREAT | open::O_EXCL | WRONLY,
        0o644,
    ));
    s.step(sys::openat(cwd(), p("missing"), RDONLY, 0));
    s.step(sys::openat(cwd(), p("missing/x"), CREAT | WRONLY, 0o644));
    s.step(sys::openat(cwd(), p("f"), RDONLY | DIRECTORY, 0));
    s.step(sys::openat(cwd(), p("d"), WRONLY, 0));
    s.step(sys::openat(cwd(), p("d"), RDWR, 0));
    s.step(sys::openat(cwd(), p("d"), CREAT | RDONLY, 0o644));
    s.step(sys::openat(
        cwd(),
        p("new"),
        CREAT | DIRECTORY | RDONLY,
        0o644,
    ));
    s.step(sys::openat(cwd(), p("f/"), RDONLY, 0));
    s.step(sys::openat(cwd(), p("new/"), CREAT | WRONLY, 0o644));
    s.step(sys::openat(cwd(), p("f/x"), RDONLY, 0));
    s.step(sys::openat(cwd(), p(""), RDONLY, 0));
    s.step(sys::openat(Arg::Int(99), p("f"), RDONLY, 0));
    let abs = s.step(sys::openat(Arg::Int(99), root("f"), RDONLY, 0));
    s.step(sys::read(abs.clone(), 8));
    s.step(sys::close(abs));
    let dir = s.step(sys::openat(cwd(), p("d"), RDONLY | DIRECTORY, 0));
    s.step(sys::close(dir));
    let file = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::openat(file.clone(), p("x"), RDONLY, 0));
    s.step(sys::close(file));
    s.step(sys::openat(cwd(), p("d/"), RDONLY, 0));
    let long = "n".repeat(256);
    s.step(sys::openat(cwd(), p(&long), CREAT | WRONLY, 0o644));
}

fn open_trunc_append(s: &mut Script) {
    create(s, "f", b"0123456789");
    let fd = s.step(sys::openat(cwd(), p("f"), WRONLY | open::O_TRUNC, 0));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::write(fd.clone(), b"abc"));
    s.step(sys::close(fd));
    let app = s.step(sys::openat(cwd(), p("f"), RDWR | open::O_APPEND, 0));
    s.step(sys::lseek(app.clone(), 0, seek::SEEK_SET));
    s.step(sys::write(app.clone(), b"def"));
    s.step(sys::lseek(app.clone(), 0, seek::SEEK_CUR));
    s.step(sys::pwrite(app.clone(), b"XY", 0));
    s.step(sys::pread(app.clone(), 32, 0));
    s.step(sys::close(app));
    let ro = s.step(sys::openat(cwd(), p("f"), RDONLY | open::O_TRUNC, 0));
    s.step(sys::fstat(ro.clone()));
    s.step(sys::close(ro));
    let excl = s.step(sys::openat(
        cwd(),
        p("g"),
        CREAT | open::O_EXCL | RDWR,
        0o600,
    ));
    s.step(sys::fstat(excl.clone()));
    s.step(sys::close(excl));
}

fn open_permissions(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("locked"), CREAT | RDWR, 0o000));
    s.step(sys::write(
        fd.clone(),
        b"still writable through the creating fd",
    ));
    s.step(sys::close(fd));
    s.step(sys::openat(cwd(), p("locked"), RDONLY, 0));
    s.step(sys::fchmodat(cwd(), p("locked"), 0o400));
    s.step(sys::openat(cwd(), p("locked"), WRONLY, 0));
    s.step(sys::openat(cwd(), p("locked"), RDONLY | open::O_TRUNC, 0));
    let ro = s.step(sys::openat(cwd(), p("locked"), RDONLY, 0));
    s.step(sys::close(ro));
    s.step(sys::mkdirat(cwd(), p("closed"), 0o755));
    create(s, "closed/inner", b"x");
    s.step(sys::fchmodat(cwd(), p("closed"), 0o000));
    s.step(sys::openat(cwd(), p("closed/inner"), RDONLY, 0));
    s.step(sys::fstatat(cwd(), p("closed/inner"), 0));
    s.step(sys::fchmodat(cwd(), p("closed"), 0o500));
    s.step(sys::openat(cwd(), p("closed/new"), CREAT | WRONLY, 0o644));
    s.step(sys::unlinkat(cwd(), p("closed/inner"), 0));
    let inner = s.step(sys::openat(cwd(), p("closed/inner"), RDONLY, 0));
    s.step(sys::close(inner));
    s.step(sys::fchmodat(cwd(), p("closed"), 0o400));
    let listing = s.step(sys::openat(cwd(), p("closed"), RDONLY | DIRECTORY, 0));
    s.step(sys::getdents(listing.clone(), 4096));
    s.step(sys::close(listing));
    s.step(sys::fstatat(cwd(), p("closed/inner"), 0));
    s.step(sys::fchmodat(cwd(), p("closed"), 0o755));
}

fn fcntl_flags(s: &mut Script) {
    let fd = s.step(sys::openat(
        cwd(),
        p("f"),
        CREAT | RDWR | open::O_CLOEXEC,
        0o644,
    ));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_SETFD, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(
        fd.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_APPEND | open::O_NONBLOCK | open::O_WRONLY),
    ));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_SETFL, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    let high = s.step(sys::fcntl(fd.clone(), fcntl::F_DUPFD, 10));
    s.step(sys::fcntl(high.clone(), fcntl::F_GETFD, 0));
    let cloexec = s.step(sys::fcntl(fd.clone(), fcntl::F_DUPFD_CLOEXEC, 5));
    s.step(sys::fcntl(cloexec.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_DUPFD, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_DUPFD, -1));
    s.step(sys::fcntl(fd.clone(), 1234, 0));
    s.step(sys::close(high.clone()));
    s.step(sys::fcntl(high, fcntl::F_GETFL, 0));
    let ro = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::fcntl(ro.clone(), fcntl::F_GETFL, 0));
    let dir = s.step(sys::openat(cwd(), p("."), RDONLY | DIRECTORY, 0));
    s.step(sys::fcntl(dir, fcntl::F_GETFL, 0));
    let path_flags = s.step(sys::openat(
        cwd(),
        p("f"),
        RDONLY | open::O_NOFOLLOW | open::O_NOATIME,
        0,
    ));
    s.step(sys::fcntl(path_flags, fcntl::F_GETFL, 0));
}

fn dup_shares_offset(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    let copy = s.step(sys::dup(fd.clone()));
    s.step(sys::write(fd.clone(), b"abcdef"));
    s.step(sys::lseek(copy.clone(), 0, seek::SEEK_CUR));
    s.step(sys::lseek(copy.clone(), 2, seek::SEEK_SET));
    s.step(sys::read(fd.clone(), 2));
    s.step(sys::fcntl(
        fd.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_APPEND),
    ));
    s.step(sys::fcntl(copy.clone(), fcntl::F_GETFL, 0));
    let seven = s.step(sys::dup3(fd.clone(), Arg::Int(7), open::O_CLOEXEC));
    s.step(sys::fcntl(seven.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFD, 0));
    s.step(sys::dup3(fd.clone(), fd.clone(), 0));
    s.step(sys::dup3(fd.clone(), Arg::Int(8), open::O_APPEND));
    s.step(sys::dup3(Arg::Int(55), Arg::Int(8), 0));
    let other = s.step(sys::openat(cwd(), p("g"), CREAT | RDWR, 0o644));
    s.step(sys::dup3(fd.clone(), other.clone(), 0));
    s.step(sys::read(other.clone(), 16));
    s.step(sys::close(fd.clone()));
    s.step(sys::read(copy.clone(), 16));
    s.step(sys::dup(Arg::Int(40)));
    s.step(sys::close(Arg::Int(0)));
    let reuse = s.step(sys::openat(cwd(), p("g"), RDONLY, 0));
    s.step(sys::close(reuse));
    s.step(sys::dup3(copy.clone(), Arg::Int(5000), 0));
    s.step(sys::close(copy));
}

fn pread_pwrite(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    s.step(sys::pwrite(fd.clone(), b"tail", 10));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_CUR));
    s.step(sys::pread(fd.clone(), 32, 0));
    s.step(sys::pread(fd.clone(), 4, 12));
    s.step(sys::pread(fd.clone(), 4, 100));
    s.step(sys::pread(fd.clone(), 4, -1));
    s.step(sys::pwrite(fd.clone(), b"x", -1));
    s.step(sys::close(fd));
    let wo = s.step(sys::openat(cwd(), p("f"), WRONLY, 0));
    s.step(sys::pread(wo.clone(), 4, 0));
    s.step(sys::read(wo.clone(), 4));
    s.step(sys::close(wo));
    let ro = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::pwrite(ro.clone(), b"x", 0));
    s.step(sys::close(ro));
    let dir = s.step(sys::openat(cwd(), p("."), RDONLY | DIRECTORY, 0));
    s.step(sys::read(dir.clone(), 4));
    s.step(sys::pread(dir.clone(), 4, 0));
    s.step(sys::close(dir));
}

fn lseek_whence(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    s.step(sys::write(fd.clone(), b"0123456789"));
    s.step(sys::lseek(fd.clone(), -3, seek::SEEK_END));
    s.step(sys::read(fd.clone(), 8));
    s.step(sys::lseek(fd.clone(), -20, seek::SEEK_CUR));
    s.step(sys::lseek(fd.clone(), -1, seek::SEEK_SET));
    s.step(sys::lseek(fd.clone(), 0, 7));
    s.step(sys::lseek(fd.clone(), 3, seek::SEEK_DATA));
    s.step(sys::lseek(fd.clone(), 3, seek::SEEK_HOLE));
    s.step(sys::lseek(fd.clone(), 10, seek::SEEK_DATA));
    s.step(sys::lseek(fd.clone(), 10, seek::SEEK_HOLE));
    s.step(sys::lseek(fd.clone(), 20, seek::SEEK_SET));
    s.step(sys::write(fd.clone(), b"!"));
    s.step(sys::pread(fd.clone(), 32, 8));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::lseek(Arg::Int(99), 0, seek::SEEK_SET));
    s.step(sys::close(fd));
    let dir = s.step(sys::openat(cwd(), p("."), RDONLY | DIRECTORY, 0));
    s.step(sys::lseek(dir.clone(), 0, seek::SEEK_SET));
    s.step(sys::close(dir));
}

fn stat_variants(s: &mut Script) {
    create(s, "f", b"12345");
    s.step(sys::mkdirat(cwd(), p("d"), 0o750));
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    s.step(sys::fstatat(cwd(), p("f"), 0));
    s.step(sys::fstatat(cwd(), p("d"), 0));
    s.step(sys::fstatat(cwd(), p("l"), 0));
    s.step(sys::fstatat(cwd(), p("l"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::fstatat(cwd(), p("."), 0));
    s.step(sys::fstatat(cwd(), p("missing"), 0));
    s.step(sys::fstatat(cwd(), p(""), 0));
    s.step(sys::fstatat(cwd(), p(""), at::AT_EMPTY_PATH));
    s.step(sys::fstatat(cwd(), p("f"), 0x1));
    s.step(sys::fstatat(cwd(), p("f"), at::AT_REMOVEDIR));
    let fd = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::fstatat(fd.clone(), p(""), at::AT_EMPTY_PATH));
    s.step(sys::fstatat(fd.clone(), p("x"), 0));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::close(fd));
    s.step(sys::fstat(Arg::Int(99)));
    let dir = s.step(sys::openat(cwd(), p("d"), RDONLY | DIRECTORY, 0));
    s.step(sys::fstatat(dir.clone(), p(".."), 0));
    s.step(sys::fstat(dir));
}

/// Names are bytes: one that is not UTF-8 is created, listed, linked to, renamed, stated, and
/// entered unchanged.
fn non_utf8_names(s: &mut Script) {
    let name = |bytes: &[u8]| Arg::Str(bytes.to_vec());
    s.step(sys::mkdirat(cwd(), p("names"), 0o755));
    let file = s.step(sys::openat(
        cwd(),
        name(b"names/caf\xff-\x80"),
        WRONLY | CREAT,
        0o644,
    ));
    s.step(sys::close(file));
    s.step(sys::symlinkat(
        name(b"to-\xfe\x80"),
        cwd(),
        name(b"names/link\xff"),
    ));
    let dir = s.step(sys::openat(cwd(), p("names"), RDONLY | DIRECTORY, 0));
    s.step(sys::getdents(dir.clone(), 4096));
    s.step(sys::close(dir));
    s.step(sys::readlinkat(cwd(), name(b"names/link\xff"), 64));
    s.step(sys::renameat2(
        cwd(),
        name(b"names/caf\xff-\x80"),
        cwd(),
        name(b"names/\xc3(moved"),
        0,
    ));
    s.step(sys::fstatat(cwd(), name(b"names/\xc3(moved"), 0));
    s.step(sys::fstatat(cwd(), name(b"names/caf\xff-\x80"), 0));
    s.step(sys::fstatat(cwd(), name(b"names/caf\xfe-\x80"), 0));
    let dir = s.step(sys::openat(cwd(), p("names"), RDONLY | DIRECTORY, 0));
    s.step(sys::getdents(dir.clone(), 4096));
    s.step(sys::close(dir));
    s.step(sys::mkdirat(cwd(), name(b"names/d\x80ir"), 0o755));
    s.step(sys::chdir(name(b"names/d\x80ir")));
    s.step(sys::getcwd(256));
    s.step(sys::chdir(root("")));
}

fn getdents_listing(s: &mut Script) {
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    create(s, "d/file", b"x");
    s.step(sys::mkdirat(cwd(), p("d/sub"), 0o755));
    s.step(sys::symlinkat(p("file"), cwd(), p("d/link")));
    let fd = s.step(sys::openat(cwd(), p("d"), RDONLY | DIRECTORY, 0));
    s.step(sys::getdents(fd.clone(), 8));
    s.step(sys::getdents(fd.clone(), 4096));
    s.step(sys::getdents(fd.clone(), 4096));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_SET));
    s.step(sys::getdents(fd.clone(), 4096));
    s.step(sys::close(fd));
    let file = s.step(sys::openat(cwd(), p("d/file"), RDONLY, 0));
    s.step(sys::getdents(file.clone(), 4096));
    s.step(sys::close(file));
    s.step(sys::getdents(Arg::Int(99), 4096));
    let empty = s.step(sys::openat(cwd(), p("d/sub"), RDONLY | DIRECTORY, 0));
    s.step(sys::getdents(empty.clone(), 4096));
    s.step(sys::fstat(empty));
    s.step(sys::fstatat(cwd(), p("d"), 0));
}

fn mkdir_rmdir_unlink(s: &mut Script) {
    s.step(sys::mkdirat(cwd(), p("d"), 0o777));
    s.step(sys::fstatat(cwd(), p("d"), 0));
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::mkdirat(cwd(), p("e/"), 0o755));
    s.step(sys::mkdirat(cwd(), p("."), 0o755));
    s.step(sys::mkdirat(cwd(), p(".."), 0o755));
    s.step(sys::mkdirat(cwd(), p("missing/x"), 0o755));
    s.step(sys::mkdirat(cwd(), p("sticky"), 0o1777));
    s.step(sys::fstatat(cwd(), p("sticky"), 0));
    create(s, "d/f", b"x");
    s.step(sys::mkdirat(cwd(), p("d/f/x"), 0o755));
    s.step(sys::unlinkat(cwd(), p("d"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("d/f"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("d/."), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("d/.."), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("d"), 0));
    s.step(sys::unlinkat(cwd(), p("d/"), 0));
    s.step(sys::unlinkat(cwd(), p("d/f/"), 0));
    s.step(sys::unlinkat(cwd(), p("."), 0));
    s.step(sys::unlinkat(cwd(), p("d/f"), 0x4));
    s.step(sys::unlinkat(cwd(), p("d/missing"), 0));
    s.step(sys::unlinkat(cwd(), p("d/f"), 0));
    s.step(sys::unlinkat(cwd(), p("d/f"), 0));
    s.step(sys::unlinkat(cwd(), p("e/"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("d"), at::AT_REMOVEDIR));
    s.step(sys::fstatat(cwd(), p("d"), 0));
    s.step(sys::symlinkat(p("sticky"), cwd(), p("link")));
    s.step(sys::unlinkat(cwd(), p("link"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("link/"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("link"), 0));
    s.step(sys::fstatat(cwd(), p("sticky"), 0));
}

fn rename_rules(s: &mut Script) {
    create(s, "a", b"aaa");
    create(s, "b", b"bbb");
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::mkdirat(cwd(), p("empty"), 0o755));
    s.step(sys::mkdirat(cwd(), p("full"), 0o755));
    create(s, "full/x", b"x");
    s.step(sys::renameat2(cwd(), p("a"), cwd(), p("a2"), 0));
    s.step(sys::fstatat(cwd(), p("a"), 0));
    s.step(sys::renameat2(cwd(), p("a2"), cwd(), p("b"), 0));
    let b = s.step(sys::openat(cwd(), p("b"), RDONLY, 0));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::close(b));
    s.step(sys::renameat2(cwd(), p("d"), cwd(), p("empty"), 0));
    s.step(sys::fstatat(cwd(), p("empty"), 0));
    s.step(sys::renameat2(cwd(), p("empty"), cwd(), p("full"), 0));
    s.step(sys::renameat2(cwd(), p("b"), cwd(), p("full"), 0));
    s.step(sys::renameat2(cwd(), p("full"), cwd(), p("b"), 0));
    s.step(sys::renameat2(cwd(), p("full"), cwd(), p("full/inside"), 0));
    s.step(sys::renameat2(cwd(), p("full/x"), cwd(), p("full"), 0));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("full/x"),
        rename::RENAME_NOREPLACE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("c"),
        rename::RENAME_NOREPLACE,
    ));
    s.step(sys::renameat2(cwd(), p("c"), cwd(), p("c"), 0));
    s.step(sys::linkat(cwd(), p("c"), cwd(), p("c2"), 0));
    s.step(sys::renameat2(cwd(), p("c"), cwd(), p("c2"), 0));
    s.step(sys::fstatat(cwd(), p("c"), 0));
    s.step(sys::renameat2(cwd(), p("c"), cwd(), p("d2"), 0x8));
    s.step(sys::renameat2(cwd(), p("."), cwd(), p("x"), 0));
    s.step(sys::renameat2(cwd(), p("c"), cwd(), p("."), 0));
    s.step(sys::renameat2(
        cwd(),
        p("c"),
        cwd(),
        p(".."),
        rename::RENAME_NOREPLACE,
    ));
    s.step(sys::renameat2(cwd(), p("missing"), cwd(), p("x"), 0));
    s.step(sys::renameat2(cwd(), p("c/"), cwd(), p("x"), 0));
    s.step(sys::renameat2(cwd(), p("c"), cwd(), p("x/"), 0));
    s.step(sys::renameat2(cwd(), p("empty/"), cwd(), p("moved/"), 0));
    s.step(sys::mkdirat(cwd(), p("moved/inner"), 0o755));
    s.step(sys::renameat2(
        cwd(),
        p("moved/inner"),
        cwd(),
        p("moved"),
        0,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("moved/inner"),
        cwd(),
        p("inner"),
        0,
    ));
    s.step(sys::fstatat(cwd(), p("moved"), 0));
    s.step(sys::fstatat(cwd(), p("."), 0));
    s.step(sys::renameat2(cwd(), p("inner"), cwd(), p("missing/x"), 0));
    let fd = s.step(sys::openat(cwd(), p("c"), RDONLY, 0));
    s.step(sys::renameat2(cwd(), p("full/x"), cwd(), p("c"), 0));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::read(fd, 8));
}

fn symlinks(s: &mut Script) {
    create(s, "f", b"target data");
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    s.step(sys::symlinkat(p("../f"), cwd(), p("d/up")));
    s.step(sys::symlinkat(p("d"), cwd(), p("ld")));
    s.step(sys::symlinkat(p("nowhere"), cwd(), p("dangling")));
    s.step(sys::symlinkat(root("f"), cwd(), p("abs")));
    s.step(sys::readlinkat(cwd(), p("l"), 64));
    s.step(sys::readlinkat(cwd(), p("d/up"), 2));
    s.step(sys::readlinkat(cwd(), p("abs"), 256));
    s.step(sys::readlinkat(cwd(), p("f"), 64));
    s.step(sys::readlinkat(cwd(), p("missing"), 64));
    s.step(sys::readlinkat(cwd(), p("l"), 0));
    s.step(sys::readlinkat(cwd(), p(""), 64));
    let via = s.step(sys::openat(cwd(), p("d/up"), RDONLY, 0));
    s.step(sys::read(via.clone(), 6));
    s.step(sys::close(via));
    let abs = s.step(sys::openat(cwd(), p("abs"), RDONLY, 0));
    s.step(sys::read(abs.clone(), 6));
    s.step(sys::close(abs));
    s.step(sys::openat(cwd(), p("l"), RDONLY | open::O_NOFOLLOW, 0));
    s.step(sys::openat(cwd(), p("dangling"), RDONLY, 0));
    s.step(sys::openat(
        cwd(),
        p("dangling"),
        CREAT | open::O_EXCL | WRONLY,
        0o644,
    ));
    s.step(sys::openat(
        cwd(),
        p("dangling"),
        CREAT | open::O_NOFOLLOW | WRONLY,
        0o644,
    ));
    let created = s.step(sys::openat(cwd(), p("dangling"), CREAT | WRONLY, 0o644));
    s.step(sys::close(created));
    s.step(sys::fstatat(cwd(), p("nowhere"), 0));
    s.step(sys::fstatat(cwd(), p("ld/"), 0));
    s.step(sys::fstatat(cwd(), p("ld/"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::fstatat(cwd(), p("ld"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::fstatat(cwd(), p("l/"), 0));
    s.step(sys::openat(cwd(), p("ld/up"), RDONLY | open::O_NOFOLLOW, 0));
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    s.step(sys::symlinkat(p(""), cwd(), p("empty")));
    s.step(sys::symlinkat(p("f"), cwd(), p("newdir/")));
    s.step(sys::symlinkat(p("f"), cwd(), p("l/")));
    s.step(sys::symlinkat(p("x"), cwd(), p("missing/l")));
    s.step(sys::chdir(p("ld")));
    s.step(sys::getcwd(256));
    s.step(sys::chdir(root("")));
}

fn symlink_loop_limit(s: &mut Script) {
    s.step(sys::symlinkat(p("loop_b"), cwd(), p("loop_a")));
    s.step(sys::symlinkat(p("loop_a"), cwd(), p("loop_b")));
    s.step(sys::openat(cwd(), p("loop_a"), RDONLY, 0));
    s.step(sys::fstatat(cwd(), p("loop_a/x"), 0));
    s.step(sys::fstatat(cwd(), p("loop_a"), at::AT_SYMLINK_NOFOLLOW));
    create(s, "end", b"end");
    let mut previous = "end".to_string();
    for hop in 1..=41 {
        let name = format!("chain{hop}");
        s.step(sys::symlinkat(p(&previous), cwd(), p(&name)));
        previous = name;
    }
    s.step(sys::fstatat(cwd(), p("chain40"), 0));
    s.step(sys::fstatat(cwd(), p("chain41"), 0));
    s.step(sys::openat(cwd(), p("chain40"), RDONLY, 0));
    s.step(sys::openat(cwd(), p("chain41"), RDONLY, 0));
}

fn hard_links(s: &mut Script) {
    create(s, "f", b"shared");
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    s.step(sys::linkat(cwd(), p("f"), cwd(), p("g"), 0));
    s.step(sys::fstatat(cwd(), p("f"), 0));
    s.step(sys::linkat(cwd(), p("d"), cwd(), p("d2"), 0));
    s.step(sys::linkat(cwd(), p("f"), cwd(), p("g"), 0));
    s.step(sys::linkat(cwd(), p("missing"), cwd(), p("h"), 0));
    s.step(sys::linkat(cwd(), p("f"), cwd(), p("h/"), 0));
    s.step(sys::linkat(cwd(), p("f"), cwd(), p("."), 0));
    s.step(sys::linkat(cwd(), p("f"), cwd(), p("h"), 0x2));
    s.step(sys::linkat(cwd(), p("l"), cwd(), p("lcopy"), 0));
    s.step(sys::fstatat(cwd(), p("lcopy"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::linkat(
        cwd(),
        p("l"),
        cwd(),
        p("lfollow"),
        at::AT_SYMLINK_FOLLOW,
    ));
    s.step(sys::fstatat(cwd(), p("lfollow"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::unlinkat(cwd(), p("f"), 0));
    let g = s.step(sys::openat(cwd(), p("g"), RDONLY, 0));
    s.step(sys::read(g.clone(), 16));
    s.step(sys::fstat(g));
}

fn unlink_while_open(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    s.step(sys::write(fd.clone(), b"survives"));
    s.step(sys::unlinkat(cwd(), p("f"), 0));
    s.step(sys::fstatat(cwd(), p("f"), 0));
    s.step(sys::pread(fd.clone(), 16, 0));
    s.step(sys::write(fd.clone(), b"+more"));
    s.step(sys::fstat(fd.clone()));
    let copy = s.step(sys::dup(fd.clone()));
    s.step(sys::close(fd));
    s.step(sys::pread(copy.clone(), 32, 0));
    let recreated = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    s.step(sys::fstat(recreated.clone()));
    s.step(sys::close(recreated));
    s.step(sys::close(copy));
}

fn ftruncate(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    s.step(sys::write(fd.clone(), b"0123456789"));
    s.step(sys::ftruncate(fd.clone(), 4));
    s.step(sys::pread(fd.clone(), 32, 0));
    s.step(sys::ftruncate(fd.clone(), 8));
    s.step(sys::pread(fd.clone(), 32, 0));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_CUR));
    s.step(sys::ftruncate(fd.clone(), -1));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::ftruncate(fd.clone(), 1 << 23));
    s.step(sys::pwrite(fd.clone(), b"z", (1 << 23) + 3));
    s.step(sys::pread(fd.clone(), 8, (1 << 23) - 2));
    s.step(sys::pread(fd.clone(), 4, 4));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::ftruncate(fd.clone(), 2));
    s.step(sys::pread(fd.clone(), 32, 0));
    s.step(sys::close(fd));
    let ro = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::ftruncate(ro.clone(), 0));
    s.step(sys::close(ro));
    let dir = s.step(sys::openat(cwd(), p("."), RDONLY | DIRECTORY, 0));
    s.step(sys::ftruncate(dir, 0));
    s.step(sys::ftruncate(Arg::Int(99), 0));
}

fn cwd_ops(s: &mut Script) {
    s.step(sys::getcwd(256));
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::mkdirat(cwd(), p("d/e"), 0o755));
    create(s, "f", b"x");
    s.step(sys::chdir(p("d/e")));
    s.step(sys::getcwd(256));
    s.step(sys::getcwd(2));
    s.step(sys::chdir(p("..")));
    s.step(sys::getcwd(256));
    s.step(sys::chdir(p("../f")));
    s.step(sys::chdir(p("missing")));
    s.step(sys::chdir(p("")));
    let dir = s.step(sys::openat(cwd(), p("e"), RDONLY | DIRECTORY, 0));
    s.step(sys::chdir(root("")));
    s.step(sys::fchdir(dir.clone()));
    s.step(sys::getcwd(256));
    let file = s.step(sys::openat(cwd(), root("f"), RDONLY, 0));
    s.step(sys::fchdir(file));
    s.step(sys::fchdir(Arg::Int(99)));
    s.step(sys::chdir(root("")));
    s.step(sys::mkdirat(cwd(), p("noexec"), 0o600));
    s.step(sys::chdir(p("noexec")));
    let noexec = s.step(sys::openat(cwd(), p("noexec"), RDONLY | DIRECTORY, 0));
    s.step(sys::fchdir(noexec));
    s.step(sys::getcwd(256));
}

fn deleted_cwd(s: &mut Script) {
    s.step(sys::mkdirat(cwd(), p("gone"), 0o755));
    let dir = s.step(sys::openat(cwd(), p("gone"), RDONLY | DIRECTORY, 0));
    s.step(sys::chdir(p("gone")));
    s.step(sys::unlinkat(cwd(), root("gone"), at::AT_REMOVEDIR));
    s.step(sys::getcwd(256));
    s.step(sys::openat(cwd(), p("new"), CREAT | WRONLY, 0o644));
    s.step(sys::mkdirat(cwd(), p("sub"), 0o755));
    s.step(sys::fstatat(cwd(), p("."), 0));
    s.step(sys::fstatat(cwd(), p(".."), 0));
    s.step(sys::getdents(dir.clone(), 4096));
    s.step(sys::fstat(dir));
    s.step(sys::chdir(p("..")));
    s.step(sys::getcwd(256));
}

fn access_and_modes(s: &mut Script) {
    create(s, "f", b"x");
    s.step(sys::faccessat(cwd(), p("f"), access::F_OK));
    s.step(sys::faccessat(cwd(), p("f"), access::R_OK | access::W_OK));
    s.step(sys::faccessat(cwd(), p("f"), access::X_OK));
    s.step(sys::faccessat(cwd(), p("f"), 8));
    s.step(sys::faccessat(cwd(), p("missing"), access::F_OK));
    s.step(sys::symlinkat(p("missing"), cwd(), p("dangling")));
    s.step(sys::faccessat(cwd(), p("dangling"), access::F_OK));
    let fd = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::fchmod(fd.clone(), 0o755));
    s.step(sys::faccessat(cwd(), p("f"), access::X_OK));
    s.step(sys::fchmod(fd.clone(), 0o170_640));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::fchmod(fd.clone(), 0o4755));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::fchmodat(cwd(), p("f"), 0o000));
    s.step(sys::faccessat(cwd(), p("f"), access::R_OK));
    s.step(sys::faccessat(cwd(), p("f"), access::F_OK));
    s.step(sys::fchmodat(cwd(), p("missing"), 0o644));
    s.step(sys::fchmod(Arg::Int(99), 0o644));
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    s.step(sys::fchmodat(cwd(), p("l"), 0o600));
    s.step(sys::fstatat(cwd(), p("f"), 0));
    s.step(sys::fstatat(cwd(), p("l"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::fchmodat(cwd(), root(""), 0o755));
    s.step(sys::fchmodat(cwd(), p(".."), 0o755));
    s.step(sys::close(fd));
}

fn ts(sec: i64, nsec: i64) -> Timespec {
    Timespec {
        tv_sec: sec,
        tv_nsec: nsec,
    }
}

fn utimensat(s: &mut Script) {
    let keep = Expect::Normalize(Normalizer::KEEP_TIMES);
    create(s, "f", b"x");
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    s.step(sys::utimensat(
        cwd(),
        p("f"),
        Some([ts(1_000, 5), ts(2_000, 6)]),
        0,
    ));
    s.expect(sys::fstatat(cwd(), p("f"), 0), keep);
    s.step(sys::utimensat(
        cwd(),
        p("f"),
        Some([ts(3_000, 0), ts(0, utime::UTIME_OMIT)]),
        0,
    ));
    s.expect(sys::fstatat(cwd(), p("f"), 0), keep);
    s.step(sys::utimensat(
        cwd(),
        p("f"),
        Some([ts(0, utime::UTIME_OMIT), ts(0, utime::UTIME_OMIT)]),
        0,
    ));
    s.expect(sys::fstatat(cwd(), p("f"), 0), keep);
    s.step(sys::utimensat(
        cwd(),
        p("f"),
        Some([ts(1, 1_000_000_000), ts(1, 0)]),
        0,
    ));
    s.step(sys::utimensat(
        cwd(),
        p("f"),
        Some([ts(1, -1), ts(1, 0)]),
        0,
    ));
    s.step(sys::utimensat(
        cwd(),
        p("l"),
        Some([ts(4_000, 0), ts(5_000, 0)]),
        at::AT_SYMLINK_NOFOLLOW,
    ));
    s.expect(sys::fstatat(cwd(), p("l"), at::AT_SYMLINK_NOFOLLOW), keep);
    s.expect(sys::fstatat(cwd(), p("f"), 0), keep);
    let fd = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::utimensat(
        fd.clone(),
        Arg::Null,
        Some([ts(6_000, 0), ts(7_000, 0)]),
        0,
    ));
    s.expect(sys::fstat(fd.clone()), keep);
    s.step(sys::utimensat(
        fd.clone(),
        p(""),
        Some([ts(8_000, 0), ts(9_000, 0)]),
        at::AT_EMPTY_PATH,
    ));
    s.expect(sys::fstat(fd.clone()), keep);
    s.step(sys::utimensat(cwd(), Arg::Null, None, 0));
    s.step(sys::utimensat(cwd(), p("f"), None, 0));
    s.step(sys::utimensat(cwd(), p("f"), None, 0x1));
    s.step(sys::utimensat(cwd(), p("missing"), None, 0));
    s.step(sys::utimensat(cwd(), p(""), None, 0));
    s.step(sys::utimensat(cwd(), p(".."), None, 0));
    s.step(sys::utimensat(
        cwd(),
        p(".."),
        Some([ts(1, 0), ts(1, 0)]),
        0,
    ));
    s.step(sys::close(fd));
}

fn umask_getpid(s: &mut Script) {
    s.step(sys::umask(0o077));
    let fd = s.step(sys::openat(cwd(), p("f"), CREAT | WRONLY, 0o666));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::close(fd));
    s.step(sys::mkdirat(cwd(), p("d"), 0o777));
    s.step(sys::fstatat(cwd(), p("d"), 0));
    s.step(sys::umask(0o7777));
    s.step(sys::umask(0o022));
    s.step(sys::getpid());
}

fn dirfd_relative(s: &mut Script) {
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    let dir = s.step(sys::openat(cwd(), p("d"), RDONLY | DIRECTORY, 0));
    let fd = s.step(sys::openat(dir.clone(), p("f"), CREAT | WRONLY, 0o644));
    s.step(sys::close(fd));
    s.step(sys::fstatat(cwd(), p("d/f"), 0));
    s.step(sys::mkdirat(dir.clone(), p("sub"), 0o755));
    s.step(sys::symlinkat(p("f"), dir.clone(), p("l")));
    s.step(sys::readlinkat(dir.clone(), p("l"), 16));
    s.step(sys::linkat(dir.clone(), p("f"), cwd(), p("top"), 0));
    s.step(sys::renameat2(cwd(), p("top"), dir.clone(), p("moved"), 0));
    s.step(sys::faccessat(dir.clone(), p("moved"), access::R_OK));
    s.step(sys::fchmodat(dir.clone(), p("moved"), 0o600));
    s.step(sys::unlinkat(dir.clone(), p("moved"), 0));
    s.step(sys::unlinkat(dir.clone(), p("sub"), at::AT_REMOVEDIR));
    s.step(sys::renameat2(cwd(), p("d"), cwd(), p("d2"), 0));
    s.step(sys::fstatat(dir.clone(), p("f"), 0));
    s.step(sys::fstatat(dir.clone(), p(".."), 0));
    let file = s.step(sys::openat(dir.clone(), p("f"), RDONLY, 0));
    s.step(sys::mkdirat(file.clone(), p("x"), 0o755));
    s.step(sys::unlinkat(file, p("x"), 0));
    s.step(sys::mkdirat(Arg::Int(99), p("x"), 0o755));
    s.step(sys::close(dir));
}

fn path_dots_and_slashes(s: &mut Script) {
    s.step(sys::mkdirat(cwd(), p("a"), 0o755));
    s.step(sys::mkdirat(cwd(), p("a/b"), 0o755));
    create(s, "a/b/f", b"deep");
    let fd = s.step(sys::openat(cwd(), p("a//b/./../b///f"), RDONLY, 0));
    s.step(sys::read(fd.clone(), 8));
    s.step(sys::close(fd));
    s.step(sys::fstatat(cwd(), p("a/b/.."), 0));
    s.step(sys::fstatat(cwd(), p("a/b/f/."), 0));
    s.step(sys::fstatat(cwd(), p("a/b/f/.."), 0));
    s.step(sys::fstatat(cwd(), p("./a/"), 0));
    s.step(sys::fstatat(cwd(), p("a/b//"), 0));
    s.step(sys::fstatat(cwd(), root("a/b/f"), 0));
    s.expect(
        sys::fstatat(cwd(), p("/"), 0),
        Expect::Normalize(Normalizer::RETURN_ONLY),
    );
    s.step(sys::unlinkat(cwd(), p("a/b/f/"), 0));
    s.step(sys::mkdirat(cwd(), p("a/b/f/g"), 0o755));
    s.step(sys::openat(cwd(), p("a/b/f/"), CREAT | WRONLY, 0o644));
}
