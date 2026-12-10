//! Runs every script on the virtual kernel with its scratch directory on each backend, requires
//! the backends to agree, and on aarch64 Linux compares each with real syscalls.

use system_conformance::script::{Script, Source};
use system_conformance::virt::Backend;
use system_conformance::{compare, outcome::Run, scripts, virt};

/// Number of generated scripts per run.
const RANDOM_SCRIPTS: u64 = 300;
/// Steps per generated script.
const RANDOM_LEN: usize = 80;
/// Steps shown before a mismatch.
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const TRACE_CONTEXT: usize = 12;

/// Steps shown before a mismatch between the backends.
const BACKEND_CONTEXT: usize = 12;

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
fn mismatches(script: &Script, runs: &[(Backend, Run)]) -> Vec<String> {
    use system_conformance::linux;
    let binary = std::path::Path::new(env!("CARGO_BIN_EXE_linux-runner"));
    let linux = linux::run_in_child(binary, script.source);
    runs.iter()
        .flat_map(|(backend, virt)| {
            let linux = &linux;
            compare::compare(script, linux, virt)
                .into_iter()
                .map(move |mismatch| {
                    let trace = compare::trace(script, linux, virt, mismatch.step, TRACE_CONTEXT);
                    format!("{:?} on {backend:?} {mismatch}\n{trace}", script.source)
                })
        })
        .collect()
}

#[cfg(not(all(target_os = "linux", target_arch = "aarch64")))]
fn mismatches(_script: &Script, _runs: &[(Backend, Run)]) -> Vec<String> {
    Vec::new()
}

fn run(source: Source) -> Vec<String> {
    let script = scripts::build(source);
    let runs: Vec<(Backend, Run)> = Backend::ALL
        .into_iter()
        .map(|backend| (backend, virt::run_on(&script, backend)))
        .collect();
    for (backend, virt) in &runs {
        assert_eq!(
            virt.outcomes.len(),
            script.steps.len(),
            "{source:?} ran every step on {backend:?}"
        );
    }
    let (memory, persistent) = (&runs[0].1, &runs[1].1);
    let mut failures: Vec<String> = compare::compare(&script, memory, persistent)
        .iter()
        .map(|mismatch| {
            let trace = compare::trace(&script, memory, persistent, mismatch.step, BACKEND_CONTEXT);
            format!("{source:?} memory and persistent backends differ: {mismatch}\n{trace}")
        })
        .collect();
    failures.extend(mismatches(&script, &runs));
    failures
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
