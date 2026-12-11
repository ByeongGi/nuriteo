//! Scripts for identity, randomness, clocks, CPU affinity, and limits that real Linux shares
//! with the virtual kernel.

use system_core::abi::{clock, random};

use crate::script::{Arg, Expect, Normalizer, Script, sys};

pub(super) fn process_identity(s: &mut Script) {
    for number in [
        system_core::abi::nr::GETUID,
        system_core::abi::nr::GETEUID,
        system_core::abi::nr::GETGID,
        system_core::abi::nr::GETEGID,
    ] {
        s.step(sys::raw(number, &[]));
    }
    for number in [system_core::abi::nr::GETTID, system_core::abi::nr::GETPPID] {
        s.expect(
            sys::raw(number, &[]),
            Expect::Normalize(Normalizer::SUCCESS_ONLY),
        );
    }
    s.step(sys::uname());
    for size in [0, 1, 64, -1] {
        s.step(sys::getgroups(size));
    }
    s.expect(sys::sysinfo(), Expect::Normalize(Normalizer::RETURN_ONLY));
    s.expect(
        sys::sched_getaffinity(Arg::Int(0), 128),
        Expect::Normalize(Normalizer::RETURN_ONLY),
    );
    s.step(sys::sched_getaffinity(Arg::Int(0), 4));
    s.step(sys::sched_getaffinity(Arg::Int(0), 12));
    s.step(sys::sched_getaffinity(Arg::Int(-1), 128));
    s.step(sys::sched_getaffinity(Arg::Int(999_999), 128));
    let me = s.expect(sys::getpid(), Expect::Normalize(Normalizer::SUCCESS_ONLY));
    s.expect(
        sys::sched_getaffinity(me, 64),
        Expect::Normalize(Normalizer::RETURN_ONLY),
    );
}

pub(super) fn random_and_clocks(s: &mut Script) {
    let silent = Expect::Normalize(Normalizer::RETURN_ONLY);
    s.expect(sys::getrandom(16, 0), silent);
    s.expect(sys::getrandom(0, 0), silent);
    s.expect(sys::getrandom(70_000, 0), silent);
    s.expect(sys::getrandom(8, random::GRND_NONBLOCK), silent);
    s.expect(sys::getrandom(8, random::GRND_RANDOM), silent);
    s.expect(sys::getrandom(8, random::GRND_INSECURE), silent);
    s.step(sys::getrandom(
        8,
        random::GRND_RANDOM | random::GRND_INSECURE,
    ));
    s.step(sys::getrandom(8, 0x8));
    let success = Expect::Normalize(Normalizer::SUCCESS_ONLY);
    for id in [
        clock::CLOCK_REALTIME,
        clock::CLOCK_MONOTONIC,
        clock::CLOCK_PROCESS_CPUTIME_ID,
        clock::CLOCK_THREAD_CPUTIME_ID,
        clock::CLOCK_MONOTONIC_RAW,
        clock::CLOCK_REALTIME_COARSE,
        clock::CLOCK_MONOTONIC_COARSE,
        clock::CLOCK_BOOTTIME,
        clock::CLOCK_TAI,
    ] {
        s.expect(sys::clock_gettime(i64::from(id)), success);
        s.step(sys::clock_getres(i64::from(id), true));
    }
    for id in [10, 12, 99, -1] {
        s.step(sys::clock_gettime(id));
        s.step(sys::clock_getres(id, true));
    }
    s.step(sys::clock_getres(i64::from(clock::CLOCK_MONOTONIC), false));
    s.step(sys::clock_gettime(i64::from(clock::CLOCK_MONOTONIC)).with_null(1));
    let first = s.step(sys::times(true, None));
    let second = s.step(sys::times(true, Some(first)));
    s.step(sys::times(false, Some(second)));
    s.expect(sys::gettimeofday(true, false), success);
    s.step(sys::gettimeofday(false, true));
    s.step(sys::gettimeofday(false, false));
}
