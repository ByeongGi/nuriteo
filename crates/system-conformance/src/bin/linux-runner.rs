//! Runs one conformance script with real Linux syscalls and writes the encoded results to stdout.
//!
//! On Linux the binary defines the C `main` itself: the Rust runtime would set `SIGPIPE` to
//! `SIG_IGN` at startup, hiding the disposition a spawned child inherits across exec.

#![cfg_attr(all(target_os = "linux", target_arch = "aarch64"), no_main)]

/// The C entry point; `std::env::args` still works because glibc passes them to std.
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
#[unsafe(no_mangle)]
pub extern "C" fn main(_argc: std::ffi::c_int, _argv: *const *const std::ffi::c_char) -> i32 {
    system_conformance::linux::runner_main();
    0
}

#[cfg(not(all(target_os = "linux", target_arch = "aarch64")))]
fn main() {
    eprintln!("linux-runner runs only on aarch64 Linux");
    std::process::exit(2);
}
