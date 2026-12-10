//! Runs one conformance script with real Linux syscalls and writes the encoded results to stdout.

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
fn main() {
    system_conformance::linux::runner_main();
}

#[cfg(not(all(target_os = "linux", target_arch = "aarch64")))]
fn main() {
    eprintln!("linux-runner runs only on aarch64 Linux");
    std::process::exit(2);
}
