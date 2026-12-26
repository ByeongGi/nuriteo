//! The identity the kernel reports through `uname`, `/proc`, and the seeded `/etc` files.

/// `uname` sysname.
pub(crate) const SYSNAME: &str = "Linux";
/// `uname` nodename and the host name in `/etc/hosts`.
pub(crate) const NODENAME: &str = "nuriteo";
/// `uname` release: a Linux version new enough that tools take their modern code paths.
pub(crate) const RELEASE: &str = "6.12.0-nuriteo";
/// `uname` version.
pub(crate) const VERSION: &str = "#1 SMP NURITEO";
/// `uname` machine; Node reports the same value as `process.arch` (design 5.1).
pub(crate) const MACHINE: &str = "wasm32";
/// `uname` domainname, as Linux reports an unset NIS domain.
pub(crate) const DOMAINNAME: &str = "(none)";
/// `isa` of every hart in the `/proc/cpuinfo` a riscv64 program reads: what the emulator runs.
pub(crate) const RISCV64_ISA: &str = "rv64imafdc";
/// `model name` of every CPU in `/proc/cpuinfo`.
pub(crate) const CPU_MODEL: &str = "NURITEO virtual CPU";
/// `Features` of every CPU in `/proc/cpuinfo`: the WebAssembly features every browser that
/// runs the kernel's shared-memory workers has.
pub(crate) const CPU_FEATURES: &str = "atomics bulk-memory mutable-globals sign-ext simd128";
