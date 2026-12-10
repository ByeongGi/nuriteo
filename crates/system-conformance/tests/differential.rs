//! Runs every script on the virtual kernel and, on aarch64 Linux, compares it with real syscalls.

use system_conformance::script::{Script, Source};
use system_conformance::{outcome::Run, scripts, virt};

/// Number of generated scripts per run.
const RANDOM_SCRIPTS: u64 = 300;
/// Steps per generated script.
const RANDOM_LEN: usize = 80;
/// Steps shown before a mismatch.
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const TRACE_CONTEXT: usize = 12;

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
fn mismatches(script: &Script, virt: &Run) -> Vec<String> {
    use system_conformance::{compare, linux};
    let binary = std::path::Path::new(env!("CARGO_BIN_EXE_linux-runner"));
    let linux = linux::run_in_child(binary, script.source);
    compare::compare(script, &linux, virt)
        .iter()
        .map(|mismatch| {
            let trace = compare::trace(script, &linux, virt, mismatch.step, TRACE_CONTEXT);
            format!("{:?} {mismatch}\n{trace}", script.source)
        })
        .collect()
}

#[cfg(not(all(target_os = "linux", target_arch = "aarch64")))]
fn mismatches(_script: &Script, _virt: &Run) -> Vec<String> {
    Vec::new()
}

fn run(source: Source) -> Vec<String> {
    let script = scripts::build(source);
    let virt = virt::run(&script);
    assert_eq!(
        virt.outcomes.len(),
        script.steps.len(),
        "{source:?} ran every step"
    );
    mismatches(&script, &virt)
}

#[test]
fn hand_written_scripts_match_linux() {
    let failures: Vec<String> = scripts::names()
        .into_iter()
        .flat_map(|name| run(Source::Named(name)))
        .collect();
    assert!(
        failures.is_empty(),
        "{} mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn random_scripts_match_linux() {
    let failures: Vec<String> = (0..RANDOM_SCRIPTS)
        .filter_map(|seed| {
            run(Source::Random {
                seed,
                len: RANDOM_LEN,
            })
            .into_iter()
            .next()
        })
        .collect();
    assert!(
        failures.is_empty(),
        "{} of {RANDOM_SCRIPTS} scripts diverged; first mismatch of each:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
