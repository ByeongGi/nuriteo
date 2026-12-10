//! Seeded random scripts over a small namespace, so calls collide often.

use system_core::abi::{at, close_range, fcntl, ioctl, open, rename, seek, statx};

use crate::script::{Arg, Expect, Normalizer, Script, Source, cwd, p, root, sys};

/// Names every random path is built from; none of them leaves the scratch directory.
const PATHS: &[&str] = &[
    "a",
    "b",
    "c",
    "d",
    "d/x",
    "d/y",
    "d/e",
    "d/e/z",
    "a/",
    "d/",
    "d/e/",
    "/dev/null",
    "/dev/zero",
];
/// Bits `openat` ignores, mixed into random flags.
const UNKNOWN_OPEN_BITS: u32 = 0x10 | 0x0100_0000 | 0x8000_0000;
/// Modes chosen for creation and chmod.
const MODES: &[u32] = &[0o644, 0o600, 0o755, 0o700, 0o444, 0o500, 0o000];

/// A xorshift generator; small and stable across platforms.
#[derive(Debug, Clone)]
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, bound: usize) -> usize {
        usize::try_from(self.next() % bound as u64).expect("bound fits in usize")
    }

    fn pick<T: Copy>(&mut self, items: &[T]) -> T {
        items[self.below(items.len())]
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

/// Builds a script of `len` random steps from `seed`.
#[must_use]
pub fn script(seed: u64, len: usize) -> Script {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let mut script = Script::new(Source::Random { seed, len });
    while script.steps.len() < len {
        step(&mut rng, &mut script);
    }
    script
}

fn path(rng: &mut Rng) -> Arg {
    p(rng.pick(PATHS))
}

fn earlier(rng: &mut Rng, script: &Script) -> Arg {
    if script.steps.is_empty() || rng.chance(5) {
        return Arg::Int(i64::try_from(rng.below(8)).expect("small"));
    }
    Arg::Ret(rng.below(script.steps.len()))
}

fn bytes(rng: &mut Rng) -> Vec<u8> {
    let len = rng.below(24);
    (0..len)
        .map(|index| b'a' + u8::try_from((index + rng.below(26)) % 26).expect("letter"))
        .collect()
}

fn small(rng: &mut Rng, bound: usize) -> i64 {
    i64::try_from(rng.below(bound)).expect("small")
}

fn open_flags(rng: &mut Rng) -> u32 {
    let mut flags = rng.pick(&[open::O_RDONLY, open::O_WRONLY, open::O_RDWR]);
    for (flag, percent) in [
        (open::O_CREAT, 50),
        (open::O_EXCL, 15),
        (open::O_TRUNC, 20),
        (open::O_APPEND, 20),
        (open::O_DIRECTORY, 10),
        (open::O_NOFOLLOW, 10),
        (open::O_CLOEXEC, 20),
        (open::O_PATH, 5),
        (open::O_NOATIME, 5),
        (open::O_SYNC, 5),
        (UNKNOWN_OPEN_BITS, 10),
    ] {
        if rng.chance(percent) {
            flags |= flag;
        }
    }
    flags
}

fn chunks(rng: &mut Rng) -> Vec<Vec<u8>> {
    (0..rng.below(4)).map(|_| bytes(rng)).collect()
}

fn lens(rng: &mut Rng) -> Vec<usize> {
    (0..rng.below(4)).map(|_| rng.below(12)).collect()
}

fn step(rng: &mut Rng, s: &mut Script) {
    match rng.below(32) {
        0..=3 => {
            let (flags, mode) = (open_flags(rng), rng.pick(MODES));
            s.step(sys::openat(cwd(), path(rng), flags, mode));
        }
        4 => {
            let fd = earlier(rng, s);
            s.step(sys::close(fd));
        }
        5 => {
            let fd = earlier(rng, s);
            s.step(sys::read(fd, rng.below(32)));
        }
        6 => {
            let fd = earlier(rng, s);
            s.step(sys::write(fd, &bytes(rng)));
        }
        7 => {
            let (fd, offset) = (earlier(rng, s), small(rng, 40) - 2);
            s.step(sys::pread(fd, rng.below(32), offset));
        }
        8 => {
            let (fd, data, offset) = (earlier(rng, s), bytes(rng), small(rng, 40));
            s.step(sys::pwrite(fd, &data, offset));
        }
        9 => {
            let (fd, offset) = (earlier(rng, s), small(rng, 40) - 5);
            let whence = rng.pick(&[seek::SEEK_SET, seek::SEEK_CUR, seek::SEEK_END]);
            s.expect(
                sys::lseek(fd, offset, whence),
                Expect::Normalize(Normalizer::SUCCESS_ONLY),
            );
        }
        10 => {
            let fd = earlier(rng, s);
            s.step(sys::fstat(fd));
        }
        11 => {
            let flags = rng.pick(&[0, at::AT_SYMLINK_NOFOLLOW]);
            s.step(sys::fstatat(cwd(), path(rng), flags));
        }
        12 => {
            let fd = earlier(rng, s);
            s.step(sys::getdents(fd, 4096));
        }
        13 => {
            let mode = rng.pick(MODES);
            s.step(sys::mkdirat(cwd(), path(rng), mode));
        }
        14 => {
            let flags = rng.pick(&[0, at::AT_REMOVEDIR]);
            s.step(sys::unlinkat(cwd(), path(rng), flags));
        }
        15 => {
            let (from, to) = (path(rng), path(rng));
            s.step(sys::renameat2(
                cwd(),
                from,
                cwd(),
                to,
                rng.pick(&[
                    0,
                    0,
                    rename::RENAME_NOREPLACE,
                    rename::RENAME_EXCHANGE,
                    rename::RENAME_WHITEOUT,
                ]),
            ));
        }
        16 => {
            let target = p(rng.pick(&["a", "b", "d", "x", "e/z", "missing"]));
            s.step(sys::symlinkat(target, cwd(), path(rng)));
        }
        17 => {
            s.step(sys::readlinkat(cwd(), path(rng), 1 + rng.below(16)));
        }
        18 => {
            let (from, to) = (path(rng), path(rng));
            s.step(sys::linkat(
                cwd(),
                from,
                cwd(),
                to,
                rng.pick(&[0, at::AT_SYMLINK_FOLLOW]),
            ));
        }
        19 => {
            let fd = earlier(rng, s);
            s.step(sys::ftruncate(fd, small(rng, 40) - 2));
        }
        20 => match rng.below(4) {
            0 => {
                s.step(sys::chdir(path(rng)));
            }
            1 => {
                s.step(sys::chdir(root("")));
            }
            2 => {
                let fd = earlier(rng, s);
                s.step(sys::fchdir(fd));
            }
            _ => {
                s.step(sys::getcwd(256));
            }
        },
        21 => match rng.below(3) {
            0 => {
                let fd = earlier(rng, s);
                s.step(sys::dup(fd));
            }
            1 => {
                let (fd, target) = (earlier(rng, s), Arg::Int(small(rng, 12)));
                s.step(sys::dup3(fd, target, rng.pick(&[0, open::O_CLOEXEC])));
            }
            _ => {
                let fd = earlier(rng, s);
                let (cmd, arg) = match rng.below(5) {
                    0 => (fcntl::F_GETFD, 0),
                    1 => (fcntl::F_SETFD, small(rng, 2)),
                    2 => (fcntl::F_GETFL, 0),
                    3 => (
                        fcntl::F_SETFL,
                        i64::from(rng.pick(&[
                            0,
                            open::O_APPEND,
                            open::O_NONBLOCK | open::O_APPEND,
                        ])),
                    ),
                    _ => (fcntl::F_DUPFD, small(rng, 20)),
                };
                s.step(sys::fcntl(fd, cmd, arg));
            }
        },
        22 => {
            let mode = u32::try_from(rng.below(8)).expect("small");
            s.step(sys::faccessat(cwd(), path(rng), mode));
        }
        24 => {
            let fd = earlier(rng, s);
            let chunks = chunks(rng);
            let chunks: Vec<&[u8]> = chunks.iter().map(Vec::as_slice).collect();
            if rng.chance(50) {
                s.step(sys::writev(fd, &chunks));
            } else {
                let offset = small(rng, 40) - 2;
                s.step(sys::pwritev(fd, &chunks, offset));
            }
        }
        25 => {
            let fd = earlier(rng, s);
            let lens = lens(rng);
            if rng.chance(50) {
                s.step(sys::readv(fd, &lens));
            } else {
                let offset = small(rng, 40) - 2;
                s.step(sys::preadv(fd, &lens, offset));
            }
        }
        26 => {
            let flags = rng.pick(&[0, at::AT_SYMLINK_NOFOLLOW, at::AT_EMPTY_PATH]);
            let mask = rng.pick(&[
                statx::STATX_BASIC_STATS,
                statx::STATX_BASIC_STATS | statx::STATX_BTIME,
                statx::STATX_TYPE | statx::STATX_MODE,
            ]);
            if flags == at::AT_EMPTY_PATH {
                let fd = earlier(rng, s);
                s.step(sys::statx(fd, p(""), flags, mask));
            } else {
                s.step(sys::statx(cwd(), path(rng), flags, mask));
            }
        }
        27 => {
            let owner = rng.pick(&[-1, -1, 1000, 0]);
            let group = rng.pick(&[-1, -1, 1000, 0]);
            if rng.chance(70) {
                let flags = rng.pick(&[0, at::AT_SYMLINK_NOFOLLOW]);
                s.step(sys::fchownat(cwd(), path(rng), owner, group, flags));
            } else {
                let fd = earlier(rng, s);
                s.step(sys::fchown(fd, owner, group));
            }
        }
        28 => {
            let mut mode = u32::try_from(rng.below(8)).expect("small");
            let flags = rng.pick(&[0, at::AT_EACCESS, at::AT_SYMLINK_NOFOLLOW]);
            if flags == at::AT_SYMLINK_NOFOLLOW {
                // SELinux on the reference machine denies X_OK on a symlink itself; Linux
                // without an LSM grants it, as the virtual kernel does.
                mode &= !1;
            }
            s.step(sys::faccessat2(cwd(), path(rng), mode, flags));
        }
        29 => {
            let first = u32::try_from(rng.below(8)).expect("small");
            let last = first + u32::try_from(rng.below(8)).expect("small");
            let flags = rng.pick(&[0, 0, close_range::CLOSE_RANGE_CLOEXEC]);
            s.step(sys::close_range(first, last, flags));
        }
        30 => {
            let fd = earlier(rng, s);
            match rng.below(3) {
                0 => s.step(sys::fsync(fd)),
                1 => s.step(sys::ioctl(fd, ioctl::FIONREAD, Arg::Out(4))),
                _ => s.step(sys::ioctl(fd, ioctl::FIOCLEX, Arg::Int(0))),
            };
        }
        _ => {
            let mode = rng.pick(MODES);
            if rng.chance(50) {
                s.step(sys::fchmodat(cwd(), path(rng), mode));
            } else {
                let fd = earlier(rng, s);
                s.step(sys::fchmod(fd, mode));
            }
        }
    }
}
