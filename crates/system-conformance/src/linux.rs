//! Runs a script with real Linux syscalls in a scratch directory, in a separate process.
//!
//! The runner process closes every descriptor below [`RESULT_FD`] so descriptor numbers start
//! at 0, as they do in a fresh virtual process.

use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::Command;

use crate::outcome::{Outcome, Run};
use crate::script::{Arg, Expect, Script, Source, TaskLabel};
use crate::virt::{nul_terminated, rooted};

/// Descriptor the runner writes its encoded [`Run`] to; it starts as a copy of stdout.
const RESULT_FD: i32 = 1000;

/// Soft and hard `RLIMIT_NOFILE` of a new virtual process, applied to the runner.
const NOFILE: (libc::rlim_t, libc::rlim_t) = (1024, 4096);

/// Runs `source` through the runner binary at `binary` and returns its results.
///
/// # Panics
///
/// Panics when the runner cannot start, fails, or prints an undecodable result.
#[must_use]
pub fn run_in_child(binary: &Path, source: Source) -> Run {
    let output = Command::new(binary)
        .args(source_args(source))
        .output()
        .expect("spawn linux-runner");
    assert!(
        output.status.success(),
        "linux-runner {source:?} failed: {}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    Run::decode(&output.stdout)
        .unwrap_or_else(|| panic!("linux-runner {source:?} printed an undecodable run"))
}

fn source_args(source: Source) -> Vec<String> {
    match source {
        Source::Named(name) => vec!["named".into(), name.into()],
        Source::Random { seed, len } => vec!["random".into(), seed.to_string(), len.to_string()],
    }
}

/// Parses the runner's command line back into a [`Source`].
#[must_use]
pub fn parse_source(args: &[String]) -> Option<Source> {
    match args {
        [kind, name] if kind == "named" => crate::scripts::names()
            .into_iter()
            .find(|known| known == name)
            .map(Source::Named),
        [kind, seed, len] if kind == "random" => Some(Source::Random {
            seed: seed.parse().ok()?,
            len: len.parse().ok()?,
        }),
        _ => None,
    }
}

/// Entry point of the runner binary: runs one script and writes the encoded run to stdout.
///
/// # Panics
///
/// Panics when run as root, when the scratch directory cannot be created, or on bad arguments.
pub fn runner_main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let source = parse_source(&args).unwrap_or_else(|| {
        panic!("usage: linux-runner named <script> | random <seed> <len>; got {args:?}")
    });
    let script = crate::scripts::build(source);
    // SAFETY: geteuid has no preconditions.
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    assert_ne!(
        uid, 0,
        "run as a non-root user: root skips the permission checks under test"
    );
    let dir = std::env::temp_dir().join(format!("vk-conformance-{}", std::process::id()));
    std::fs::create_dir(&dir).expect("create scratch dir");
    std::env::set_current_dir(&dir).expect("enter scratch dir");
    let root = std::env::current_dir()
        .expect("scratch dir path")
        .as_os_str()
        .as_bytes()
        .to_vec();
    // SAFETY: plain syscalls on descriptors this process owns; nothing else runs in this process.
    unsafe {
        libc::umask(0o022);
        let limit = libc::rlimit {
            rlim_cur: NOFILE.0,
            rlim_max: NOFILE.1,
        };
        assert_eq!(
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit),
            0,
            "lower RLIMIT_NOFILE"
        );
        assert_eq!(libc::dup2(1, RESULT_FD), RESULT_FD, "dup2 result fd");
        for fd in 0..RESULT_FD {
            libc::close(fd);
        }
    }
    let run = execute(&script, root, uid, gid);
    write_all(&run.encode());
    // SAFETY: RESULT_FD is open and owned by this process.
    unsafe { libc::close(RESULT_FD) };
    remove_tree(&dir);
}

fn execute(script: &Script, root: Vec<u8>, uid: u32, gid: u32) -> Run {
    let mut outcomes: Vec<Outcome> = Vec::new();
    for step in &script.steps {
        assert_eq!(
            step.task,
            TaskLabel(0),
            "the linux runner drives one process until phase 2"
        );
        assert!(
            !matches!(step.expect, Expect::BlocksUntil { .. }),
            "blocking steps need the phase 2 runner"
        );
        let mut buffers: Vec<Vec<u8>> = Vec::new();
        let mut outputs: Vec<Vec<u8>> = Vec::new();
        let mut regs = [0_i64; 6];
        for (index, arg) in step.call.args.iter().enumerate() {
            let owned = match arg {
                Arg::Int(value) => {
                    regs[index] = *value;
                    continue;
                }
                Arg::Ret(earlier) => {
                    regs[index] = outcomes[*earlier].ret;
                    continue;
                }
                Arg::Null => continue,
                Arg::In(bytes) => bytes.clone(),
                Arg::Str(bytes) => nul_terminated(bytes),
                Arg::RootPath(bytes) => nul_terminated(&rooted(&root, bytes)),
                Arg::Out(len) => {
                    outputs.push(vec![0; *len]);
                    regs[index] = address(outputs.last().expect("just pushed"));
                    continue;
                }
                Arg::IovIn(chunks) => {
                    buffers.extend(chunks.iter().cloned());
                    let chunks = &buffers[buffers.len() - chunks.len()..];
                    iovec_array(chunks.iter().map(|chunk| (address(chunk), chunk.len())))
                }
                Arg::IovOut(lens) => {
                    let first = outputs.len();
                    outputs.extend(lens.iter().map(|len| vec![0; *len]));
                    iovec_array(outputs[first..].iter().map(|out| (address(out), out.len())))
                }
            };
            buffers.push(owned);
            regs[index] = address(buffers.last().expect("just pushed"));
        }
        // SAFETY: every pointer argument points into a live buffer in `buffers` or `outputs` that is at least
        // as long as the length argument the script pairs with it.
        let ret = unsafe {
            libc::syscall(
                i64::from(step.call.nr),
                regs[0],
                regs[1],
                regs[2],
                regs[3],
                regs[4],
                regs[5],
            )
        };
        let ret = if ret == -1 {
            -i64::from(
                std::io::Error::last_os_error()
                    .raw_os_error()
                    .expect("errno set"),
            )
        } else {
            ret
        };
        outcomes.push(Outcome {
            ret,
            out: outputs.concat(),
        });
    }
    Run {
        root,
        uid,
        gid,
        outcomes,
    }
}

/// The user-space address of a buffer, as a register value.
fn address(buffer: &[u8]) -> i64 {
    i64::try_from(buffer.as_ptr().addr()).expect("user addresses fit in i64")
}

/// Encodes `struct iovec` entries for `(address, length)` pairs.
fn iovec_array(entries: impl Iterator<Item = (i64, usize)>) -> Vec<u8> {
    entries
        .flat_map(|(base, len)| {
            let mut entry = [0_u8; 16];
            entry[..8].copy_from_slice(&base.to_le_bytes());
            entry[8..].copy_from_slice(&(len as u64).to_le_bytes());
            entry
        })
        .collect()
}

fn write_all(mut bytes: &[u8]) {
    while !bytes.is_empty() {
        // SAFETY: `bytes` is a live slice and RESULT_FD is open.
        let written = unsafe { libc::write(RESULT_FD, bytes.as_ptr().cast(), bytes.len()) };
        let written = usize::try_from(written).expect("write to result fd");
        bytes = &bytes[written..];
    }
}

/// Restores owner permissions on everything a script may have locked, then deletes it.
fn remove_tree(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fn unlock(path: &Path) {
        let Ok(meta) = std::fs::symlink_metadata(path) else {
            return;
        };
        if meta.is_dir() {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
            if let Ok(entries) = std::fs::read_dir(path) {
                for entry in entries.flatten() {
                    unlock(&entry.path());
                }
            }
        }
    }
    unlock(dir);
    let _ = std::fs::remove_dir_all(dir);
}
