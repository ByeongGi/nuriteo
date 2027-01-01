//! `nuriteo_readfile` equals `openat` + `fstat` + `read` until end or a full buffer + `close` on
//! random filesystem states.

use system_conformance::outcome::Outcome;
use system_conformance::script::{Source, cwd, p, sys};
use system_conformance::{scripts, virt};
use system_core::abi::{Stat, open};

/// Filesystem states checked, one per random script.
const STATES: u64 = 150;
/// Steps that build each state.
const STATE_LEN: usize = 60;
/// Paths read in every state: the random namespace plus files whose contents stay fixed
/// between two reads.
const PATHS: &[&str] = &[
    "a",
    "b",
    "c",
    "d",
    "d/x",
    "d/y",
    "d/e/z",
    "a/",
    "missing",
    "/etc/hostname",
    "/etc/passwd",
    "/dev/zero",
    "/dev/null",
    "/proc/self/stat",
    "/proc/self/cmdline",
    "/proc/meminfo",
    "/proc/version",
    "/tmp",
];
/// Buffer sizes, including zero and one smaller than most files.
const LENS: &[usize] = &[0, 3, 64, 8192];

/// The composition `nuriteo_readfile` is defined as: return value, stat bytes, and data.
fn composed(session: &mut virt::Session, path: &str, len: usize) -> (i64, Vec<u8>, Vec<u8>) {
    let fd = session
        .call(&sys::openat(
            cwd(),
            p(path),
            open::O_RDONLY | open::O_CLOEXEC,
            0,
        ))
        .ret;
    if fd < 0 {
        return (fd, Vec::new(), Vec::new());
    }
    let fd_arg = system_conformance::script::Arg::Int(fd);
    let stat = session.call(&sys::fstat(fd_arg.clone()));
    let mut data = Vec::new();
    let mut ret = stat.ret;
    while ret == 0 && data.len() < len {
        let Outcome { ret: n, out, .. } =
            session.call(&sys::read(fd_arg.clone(), len - data.len()));
        if n < 0 {
            ret = n;
            break;
        }
        if n == 0 {
            break;
        }
        data.extend_from_slice(&out[..usize::try_from(n).expect("positive")]);
    }
    assert_eq!(session.call(&sys::close(fd_arg)).ret, 0, "close {path}");
    if ret < 0 {
        return (ret, Vec::new(), Vec::new());
    }
    let ret = i64::try_from(data.len()).expect("small");
    (ret, stat.out, data)
}

fn extension(session: &mut virt::Session, path: &str, len: usize) -> (i64, Vec<u8>, Vec<u8>) {
    let Outcome { ret, out, .. } = session.call(&sys::readfile(cwd(), p(path), len));
    if ret < 0 {
        return (ret, Vec::new(), Vec::new());
    }
    let (stat, data) = out.split_at(Stat::SIZE);
    let n = usize::try_from(ret).expect("positive");
    (ret, stat.to_vec(), data[..n].to_vec())
}

/// What one way of reading found, without the time of the last access: the other way read the
/// file before.
fn unread((ret, mut stat, data): (i64, Vec<u8>, Vec<u8>)) -> (i64, Vec<u8>, Vec<u8>) {
    if let Some(atime) = stat.get_mut(72..88) {
        atime.fill(0);
    }
    (ret, stat, data)
}

/// The lowest free descriptor, found by opening and closing `/`.
fn lowest_free(session: &mut virt::Session) -> i64 {
    let fd = session
        .call(&sys::openat(cwd(), p("/"), open::O_PATH, 0))
        .ret;
    assert!(fd >= 0, "probe open");
    session.call(&sys::close(system_conformance::script::Arg::Int(fd)));
    fd
}

#[test]
fn readfile_equals_its_composition_on_random_states() {
    let mut compared = 0;
    for seed in 0..STATES {
        let script = scripts::build(Source::Random {
            seed,
            len: STATE_LEN,
        });
        let mut session = virt::Session::new();
        for (index, step) in script.steps.iter().enumerate() {
            session.step(index, step);
        }
        for path in PATHS {
            for &len in LENS {
                let free = lowest_free(&mut session);
                let want = unread(composed(&mut session, path, len));
                let got = unread(extension(&mut session, path, len));
                assert_eq!(got, want, "seed {seed} path {path} len {len}");
                assert_eq!(
                    lowest_free(&mut session),
                    free,
                    "seed {seed} {path}: no fd leaks"
                );
                compared += 1;
            }
        }
    }
    assert_eq!(compared, STATES * (PATHS.len() * LENS.len()) as u64);
}
