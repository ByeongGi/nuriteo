// The numbers of the tests are small, or cut off on purpose.
#![allow(clippy::cast_possible_truncation)]

use std::rc::Rc;

use super::classic::{About, Classic};
use super::insn::{atomic, class, compute, compute_32, holds, mode, op, sign_extended};
use super::scalar::Scalar;
use super::{Env, Kind, Map, Program, Request, Shape, hook, run, sha1};
use crate::abi::Errno;

fn insn(code: u8, to: u8, from: u8, off: i16, imm: i32) -> [u8; 8] {
    let [o0, o1] = off.to_le_bytes();
    let [i0, i1, i2, i3] = imm.to_le_bytes();
    [code, from << 4 | to, o0, o1, i0, i1, i2, i3]
}

const EXIT: [u8; 8] = [0x95, 0, 0, 0, 0, 0, 0, 0];
/// `ld_imm64` of the map behind descriptor 3, and its second half.
const MAP_R1: [[u8; 8]; 2] = [[0x18, 0x11, 0, 0, 3, 0, 0, 0], [0; 8]];

fn mov(to: u8, imm: i32) -> [u8; 8] {
    insn(0xb7, to, 0, 0, imm)
}

fn copy(to: u8, from: u8) -> [u8; 8] {
    insn(0xbf, to, from, 0, 0)
}

fn add(to: u8, imm: i32) -> [u8; 8] {
    insn(0x07, to, 0, 0, imm)
}

fn call(id: i32) -> [u8; 8] {
    insn(0x85, 0, 0, 0, id)
}

fn map(kind: u32, key: u32, value: u32, entries: u32) -> Rc<Map> {
    let shape = Shape::new(kind, [key, value, entries, 0], [0; 16]).expect("a map");
    Rc::new(Map::new(7, shape, 2, None))
}

fn load(kind: Kind, insns: &[[u8; 8]], map: Option<&Rc<Map>>) -> Result<Program, (Errno, String)> {
    let about = Request {
        kind,
        gpl: true,
        name: [0; 16],
        uid: 0,
        now: 0,
    };
    let find = |fd: i32| {
        let map = map.filter(|_| fd == 3);
        map.cloned().ok_or(Errno::EBADF)
    };
    Program::new(1, about, &insns.concat(), &find).map_err(|refusal| (refusal.errno, refusal.text))
}

fn filter(insns: &[[u8; 8]], map: Option<&Rc<Map>>) -> Result<Program, (Errno, String)> {
    load(Kind::SocketFilter, insns, map)
}

fn go(program: &Program, packet: &[u8]) -> Result<u64, super::run::Fault> {
    let mut state = 1_u32;
    let mut random = || {
        state = state.wrapping_mul(0x0019_660d).wrapping_add(0x3c6e_f35f);
        state
    };
    let mut context = [0; 192];
    context[0] = packet.len() as u8;
    let mut env = Env {
        context: &mut context,
        packet,
        now: 5,
        cpu: 1,
        user: 0,
        random: &mut random,
    };
    run(program, &mut env)
}

/// What a filter of these returns.
fn result(insns: &[[u8; 8]]) -> u64 {
    let all = [insns, &[EXIT]].concat();
    go(&filter(&all, None).expect("a program"), b"packet").expect("it ends")
}

fn refused(insns: &[[u8; 8]], map: Option<&Rc<Map>>) -> Errno {
    filter(insns, map).expect_err("refused").0
}

#[test]
fn arithmetic_is_of_64_or_32_bits() {
    let minus_one = mov(0, -1);
    assert_eq!(result(&[minus_one]), u64::MAX);
    assert_eq!(result(&[minus_one, insn(0x04, 0, 0, 0, 0)]), 0xffff_ffff);
    assert_eq!(result(&[minus_one, insn(0x77, 0, 0, 0, 60)]), 15);
    assert_eq!(result(&[minus_one, insn(0xc4, 0, 0, 0, 4)]), 0xffff_ffff);
    assert_eq!(result(&[minus_one, insn(0x74, 0, 0, 0, 28)]), 15);
    // Division by a register that is zero gives zero, and the remainder is the number.
    let zero = mov(2, 0);
    assert_eq!(result(&[minus_one, zero, insn(0x3f, 0, 2, 0, 0)]), 0);
    assert_eq!(result(&[minus_one, zero, insn(0x9f, 0, 2, 0, 0)]), u64::MAX);
    // Below zero with a sign, far above it without; the same of the low halves.
    for jump in [0xc5, 0x25, 0xc6, 0x26] {
        let skips = [minus_one, insn(jump, 0, 0, 1, 0), mov(0, 7)];
        assert_eq!(result(&skips), u64::MAX, "{jump:#x}");
    }
    // The order of the network, and the low bytes as they are.
    let word = mov(0, 0x0102_0304);
    assert_eq!(result(&[word, insn(0xdc, 0, 0, 0, 16)]), 0x0403);
    assert_eq!(result(&[word, insn(0xdc, 0, 0, 0, 32)]), 0x0403_0201);
    assert_eq!(result(&[word, insn(0xd4, 0, 0, 0, 16)]), 0x0304);
}

#[test]
fn a_filter_reads_the_packet_and_what_is_said_of_it() {
    // `ld_abs` of two bytes, in the order of the network.
    let read = [copy(6, 1), insn(0x28, 0, 0, 0, 1), EXIT];
    let program = filter(&read, None).expect("a program");
    assert_eq!(go(&program, &[1, 2, 3]), Ok(0x0203));
    assert_eq!(go(&program, &[1, 2]), Ok(0), "past the end is the end");
    // The length is in the context.
    assert_eq!(result(&[insn(0x61, 0, 1, 0, 0)]), 6);
    // `skb_load_bytes` to the stack.
    let bytes = [
        mov(2, 1),
        copy(3, 10),
        add(3, -8),
        mov(4, 2),
        call(26),
        insn(0x69, 0, 10, -8, 0),
    ];
    assert_eq!(result(&bytes), u64::from(u16::from_le_bytes(*b"ac")));
}

#[test]
fn a_program_linux_would_not_take_is_refused() {
    let one = mov(0, 1);
    assert_eq!(refused(&[], None), Errno::E2BIG);
    // No way out, a loop, an instruction nothing leads to, a helper and an instruction there
    // are not.
    assert_eq!(refused(&[one], None), Errno::EINVAL);
    assert_eq!(
        refused(&[one, insn(0x05, 0, 0, -1, 0), EXIT], None),
        Errno::EINVAL
    );
    assert_eq!(refused(&[insn(0x05, 0, 0, -1, 0)], None), Errno::EINVAL);
    assert_eq!(refused(&[one, EXIT, EXIT], None), Errno::EINVAL);
    assert_eq!(refused(&[call(999), EXIT], None), Errno::EINVAL);
    assert_eq!(
        refused(&[insn(0xff, 0, 0, 0, 0), EXIT], None),
        Errno::EINVAL
    );
    assert_eq!(
        refused(&[one, insn(0x37, 0, 0, 0, 0), EXIT], None),
        Errno::EINVAL
    );
    assert_eq!(
        refused(&[insn(0x05, 0, 0, -7, 0), EXIT], None),
        Errno::EINVAL
    );
    // Half of a long instruction, and a jump into one.
    assert_eq!(refused(&[insn(0x18, 0, 0, 0, 1)], None), Errno::EINVAL);
    let into = [
        one,
        insn(0x15, 0, 0, 1, 0),
        insn(0x18, 0, 0, 0, 1),
        [0; 8],
        EXIT,
    ];
    assert_eq!(refused(&into, None), Errno::EINVAL);
    // A register without a value, on one way or on all; what is behind the context; an address
    // as a number.
    assert_eq!(refused(&[EXIT], None), Errno::EACCES);
    let word = insn(0x61, 2, 1, 0, 0);
    let maybe = [word, insn(0x55, 2, 0, 1, 0), one, EXIT];
    assert_eq!(refused(&maybe, None), Errno::EACCES);
    assert_eq!(
        refused(&[insn(0x61, 0, 1, 76, 0), EXIT], None),
        Errno::EACCES
    );
    assert_eq!(
        refused(&[insn(0x61, 0, 1, -4, 0), EXIT], None),
        Errno::EACCES
    );
    assert_eq!(refused(&[copy(0, 1), EXIT], None), Errno::EACCES);
    assert_eq!(
        refused(&[insn(0xbc, 0, 1, 0, 0), EXIT], None),
        Errno::EACCES
    );
    // The stack: what was not written, above it and below it, and its end as a target.
    assert_eq!(
        refused(&[insn(0x79, 0, 10, -8, 0), EXIT], None),
        Errno::EACCES
    );
    assert_eq!(
        refused(&[insn(0x7a, 10, 0, 0, 0), one, EXIT], None),
        Errno::EACCES
    );
    assert_eq!(
        refused(&[insn(0x7a, 10, 0, -520, 0), one, EXIT], None),
        Errno::EACCES
    );
    assert_eq!(refused(&[mov(10, 0), one, EXIT], None), Errno::EACCES);
    // A program for a control group says yes or no.
    let device = |insns: &[[u8; 8]]| load(Kind::Device, insns, None).map(|_| ());
    assert_eq!(device(&[one, EXIT]), Ok(()));
    assert_eq!(device(&[mov(0, 2), EXIT]).expect_err("no").0, Errno::EINVAL);
    let major = insn(0x61, 0, 1, 4, 0);
    assert_eq!(device(&[major, EXIT]).expect_err("no").0, Errno::EINVAL);
    assert_eq!(device(&[major, insn(0x57, 0, 0, 0, 1), EXIT]), Ok(()));
}

#[test]
fn loops_that_end_are_followed_to_their_end() {
    let counted = |to: i32| {
        [
            mov(0, 0),
            mov(2, 0),
            add(0, 2),
            add(2, 1),
            insn(0xa5, 2, 0, -3, to),
        ]
    };
    assert_eq!(result(&counted(1000)), 2000);
    let endless = [&counted(i32::MAX)[..], &[EXIT]].concat();
    assert_eq!(refused(&endless, None), Errno::E2BIG);
}

#[test]
fn a_map_is_shared_with_programs() {
    for kind in [1, 2] {
        let map = map(kind, 4, 8, 2);
        if kind == 1 {
            map.write(&[0; 4], &[0; 8], 0, None).expect("an element");
        }
        let count = [
            insn(0x62, 10, 0, -4, 0),
            MAP_R1[0],
            MAP_R1[1],
            copy(2, 10),
            add(2, -4),
            call(1),
            insn(0x15, 0, 0, 2, 0),
            mov(1, 1),
            insn(0xdb, 0, 1, 0, 0),
            mov(0, 0),
            EXIT,
        ];
        let program = filter(&count, Some(&map)).expect("a program");
        for _ in 0..3 {
            assert_eq!(go(&program, b""), Ok(0));
        }
        assert_eq!(map.read(&[0; 4]), Ok(3_u64.to_le_bytes().to_vec()));

        // Not looked at whether it is there, past its end, before its start, and its address
        // where a process could read it.
        let after = |more: &[[u8; 8]]| {
            let all = [&count[..6], more, &[mov(0, 0), EXIT]].concat();
            refused(&all, Some(&map))
        };
        assert_eq!(after(&[insn(0x7a, 0, 0, 0, 1)]), Errno::EACCES);
        let found = insn(0x55, 0, 0, 1, 0);
        for bad in [
            insn(0x7a, 0, 0, 8, 1),
            insn(0x7a, 0, 0, -8, 1),
            insn(0x7b, 0, 0, 0, 0),
        ] {
            assert_eq!(after(&[found, EXIT, bad]), Errno::EACCES);
        }
    }
}

/// The programs of LTP's `bpf_prog03` and `bpf_prog04`, which once got out of the verifier.
#[test]
fn known_ways_out_of_the_verifier_are_closed() {
    let map = map(2, 4, 8, 32);
    let find = [
        MAP_R1[0],
        MAP_R1[1],
        insn(0x62, 10, 0, -4, 0),
        copy(2, 10),
        add(2, -4),
        call(1),
        insn(0x55, 0, 0, 1, 0),
        EXIT,
    ];
    let sign = [
        insn(0xb4, 1, 0, 0, -1),
        add(1, 1),
        insn(0x77, 1, 0, 0, 26),
        insn(0x7b, 0, 1, 0, 0),
        copy(2, 0),
        insn(0x1f, 2, 1, 0, 0),
        insn(0x7a, 2, 0, 0, 1),
        mov(0, 0),
        EXIT,
    ];
    assert_eq!(
        refused(&[&find[..], &sign].concat(), Some(&map)),
        Errno::EACCES
    );
    let shift = [
        mov(8, 2),
        insn(0x67, 8, 0, 0, 31),
        insn(0x74, 8, 0, 0, 31),
        insn(0x14, 8, 0, 0, 2),
    ];
    let store = [
        insn(0x0f, 0, 8, 0, 0),
        insn(0x7b, 0, 8, 0, 0),
        mov(0, 0),
        EXIT,
    ];
    let all = [&shift[..], &find, &store].concat();
    assert_eq!(refused(&all, Some(&map)), Errno::EACCES);

    // `bpf_prog05`: the low half of 1 << 32 is nothing to divide by.
    let divide = |code| {
        let big = [insn(0x18, 6, 0, 0, 0), [0, 0, 0, 0, 1, 0, 0, 0]];
        result(&[big[0], big[1], mov(0, -1), insn(code, 0, 6, 0, 0)])
    };
    assert_eq!(divide(0x3c), 0);
    assert_eq!(divide(0x9c), 0xffff_ffff);
}

#[test]
fn a_range_from_a_packet_is_an_index_once_it_is_compared() {
    let map = map(2, 4, 16, 1);
    let program = |compared: [u8; 8]| {
        [
            copy(6, 1),
            insn(0x62, 10, 0, -4, 0),
            MAP_R1[0],
            MAP_R1[1],
            copy(2, 10),
            add(2, -4),
            call(1),
            insn(0x15, 0, 0, 7, 0),
            copy(7, 0),
            // The length, by a copy of which it is known how long it is.
            insn(0x61, 8, 6, 0, 0),
            copy(9, 8),
            compared,
            insn(0x0f, 7, 8, 0, 0),
            insn(0x72, 7, 0, 0, 9),
            insn(0x05, 0, 0, 0, 0),
            mov(0, 0),
            EXIT,
        ]
    };
    let good = filter(&program(insn(0x25, 9, 0, 3, 15)), Some(&map)).expect("a program");
    assert_eq!(go(&good, &[0; 5]), Ok(0));
    assert_eq!(go(&good, &[0; 100]), Ok(0));
    let value = map.read(&[0; 4]).expect("there");
    assert_eq!(value.iter().position(|byte| *byte == 9), Some(5));
    assert_eq!(value.iter().filter(|byte| **byte == 9).count(), 1);
    assert_eq!(
        refused(&program(insn(0x25, 9, 0, 3, 16)), Some(&map)),
        Errno::EACCES
    );
}

/// What was found out of a register by its copy is not so where there is no copy.
#[test]
fn ways_meet_only_when_copies_are_copies() {
    let map = map(2, 4, 16, 1);
    let program = |other: [u8; 8]| {
        [
            insn(0x61, 7, 1, 0, 0),
            insn(0x61, 9, 1, 16, 0),
            insn(0x62, 10, 0, -4, 0),
            MAP_R1[0],
            MAP_R1[1],
            copy(2, 10),
            add(2, -4),
            call(1),
            insn(0x55, 0, 0, 1, 0),
            EXIT,
            other,
            copy(9, 7),
            insn(0x25, 9, 0, 2, 8),
            insn(0x0f, 0, 7, 0, 0),
            insn(0x72, 0, 0, 0, 9),
            mov(0, 0),
            EXIT,
        ]
    };
    assert!(filter(&program(mov(3, 0)), Some(&map)).is_ok());
    let without = program(insn(0x15, 9, 0, 1, 5));
    assert_eq!(refused(&without, Some(&map)), Errno::EACCES);
}

#[test]
fn a_program_may_change_an_address_and_no_more_of_its_context() {
    let connect = Kind::new(18, hook::CONNECT4).expect("a type");
    let write = |off, size| [mov(0, 1), mov(2, 5), insn(size, 1, 2, off, 0), EXIT];
    let loads = |kind, insns: &[[u8; 8]]| load(kind, insns, None).is_ok();
    assert!(loads(connect, &write(4, 0x63)));
    assert!(loads(connect, &write(24, 0x63)));
    assert!(!loads(connect, &write(0, 0x63)));
    assert!(
        !loads(connect, &write(8, 0x63)),
        "that is of the other family"
    );
    assert!(!loads(connect, &write(4, 0x73)));
    assert!(loads(
        Kind::new(18, hook::BIND6).expect("a type"),
        &write(8, 0x7b)
    ));
    assert!(!loads(Kind::Sock, &write(4, 0x63)));
    let packets = Kind::new(8, 0).expect("a type");
    assert!(loads(packets, &[mov(0, 1), EXIT]));
    let looks = [insn(0x61, 2, 1, 0, 0), mov(0, 1), EXIT];
    assert!(!loads(packets, &looks), "there is none");
    assert_eq!(Kind::new(2, 0), Err(Errno::EINVAL), "kprobe");
}

#[test]
fn maps_keep_to_their_flags_and_sizes() {
    let hash = map(1, 2, 3, 2);
    let put = |key: &[u8], flags| hash.write(key, b"abc", flags, None);
    assert_eq!(put(b"aa", 2), Err(Errno::ENOENT));
    assert_eq!(put(b"aa", 1), Ok(()));
    assert_eq!(put(b"aa", 1), Err(Errno::EEXIST));
    assert_eq!(put(b"bb", 0), Ok(()));
    assert_eq!(put(b"cc", 0), Err(Errno::E2BIG));
    assert_eq!(put(b"aa", 4), Err(Errno::EINVAL));
    assert_eq!(hash.next_key(None), Ok(b"aa".to_vec()));
    assert_eq!(hash.next_key(Some(b"aa")), Ok(b"bb".to_vec()));
    assert_eq!(hash.next_key(Some(b"bb")), Err(Errno::ENOENT));
    assert_eq!(hash.remove(b"aa"), Ok(()));
    assert_eq!(hash.read(b"aa"), Err(Errno::ENOENT));
    let each = map(6, 4, 4, 1);
    each.write(&[0; 4], &[1; 4], 0, Some(1)).expect("there");
    let value = each.read(&[0; 4]).expect("there");
    assert_eq!(value, [[0; 8], [1, 1, 1, 1, 0, 0, 0, 0]].concat());
    assert_eq!(each.remove(&[0; 4]), Err(Errno::EINVAL));
    let shape = |kind, sizes| Shape::new(kind, sizes, [0; 16]).map(|_| ());
    assert_eq!(shape(2, [8, 8, 1, 0]), Err(Errno::EINVAL));
    assert_eq!(
        shape(27, [0, 0, 4096, 0]),
        Err(Errno::EINVAL),
        "a ring buffer"
    );
    assert_eq!(shape(1, [513, 8, 1, 0]), Err(Errno::E2BIG));
}

#[test]
fn a_tag_is_of_sha1() {
    let hex = |bytes: &[u8]| {
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    assert_eq!(
        hex(&sha1(b"abc")),
        "a9993e364706816aba3e25717850c26c9cd0d89d"
    );
    assert_eq!(hex(&sha1(&[b'a'; 119])), hex(&sha1(&[b'a'; 119])));
    // What bpftool shows of `r0 = 0; exit` on every Linux.
    assert_eq!(
        hex(&sha1(&[mov(0, 0), EXIT].concat())[..8]),
        "a04f5eef06a7f555"
    );
}

/// A generator of numbers that are the same each time.
struct Dice(u64);

impl Dice {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut word = self.0;
        word = (word ^ word >> 30).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        word = (word ^ word >> 27).wrapping_mul(0x94d0_49bb_1331_11eb);
        word ^ word >> 31
    }

    fn below(&mut self, most: usize) -> usize {
        (self.next() % most as u64) as usize
    }

    fn of<T: Copy>(&mut self, from: &[T]) -> T {
        from[self.below(from.len())]
    }

    /// A number of any size, often a small one or one at an edge.
    fn number(&mut self) -> u64 {
        let word = self.next();
        match self.below(6) {
            0 => word % 20,
            1 => (word % 20).wrapping_neg(),
            2 => word >> self.below(64),
            3 => i64::MAX
                .cast_unsigned()
                .wrapping_add(word % 5)
                .wrapping_sub(2),
            4 => u64::from(u32::MAX).wrapping_add(word % 5).wrapping_sub(2),
            _ => word,
        }
    }
}

/// A range and two numbers in it.
fn range(dice: &mut Dice) -> (Scalar, u64) {
    let (a, b) = (dice.number(), dice.number());
    let made = if dice.below(3) == 0 {
        Scalar::exact(a)
    } else {
        Scalar::within(a.min(b), a.max(b))
    };
    (
        made,
        dice.of(&[made.min, made.max, made.min + (made.max - made.min) / 2]),
    )
}

fn has(range: Scalar, value: u64) -> bool {
    range.covers(Scalar::exact(value))
}

#[test]
fn what_is_known_of_a_number_is_so() {
    let mut dice = Dice(1);
    for _ in 0..400_000 {
        let ((a, x), (b, y)) = (range(&mut dice), range(&mut dice));
        let operation = dice.of(&[
            op::ADD,
            op::SUB,
            op::MUL,
            op::DIV,
            op::OR,
            op::AND,
            op::LSH,
            op::RSH,
            op::NEG,
            op::MOD,
            op::XOR,
            op::MOV,
            op::ARSH,
        ]);
        let wide = dice.below(2) == 0;
        let now = if wide {
            compute(operation, x, y)
        } else {
            compute_32(operation, x, y)
        };
        let known = Scalar::computed(operation, wide, a, b);
        assert!(
            has(known, now),
            "{operation:#x} {wide} {a:?} {x:#x} {b:?} {y:#x}: {known:?} {now:#x}"
        );

        let jump = dice.of(&[
            op::JEQ,
            op::JGT,
            op::JGE,
            op::JSET,
            op::JNE,
            op::JSGT,
            op::JSGE,
            op::JLT,
            op::JLE,
            op::JSLT,
            op::JSLE,
        ]);
        let made = if wide {
            holds(jump, x, y)
        } else {
            holds(jump, sign_extended(x), sign_extended(y))
        };
        let after = Scalar::compared(jump, wide, made, a, b);
        let told = format!("{jump:#x} {wide} {made} {a:?} {x:#x} {b:?} {y:#x}: {after:?}");
        let (a, b) = after.expect(&told);
        assert!(has(a, x) && has(b, y), "{told}");
    }
}

/// An instruction that is likely to be taken after the ones before it.
fn likely(dice: &mut Dice, left: usize) -> Vec<[u8; 8]> {
    let (to, from) = (dice.below(10) as u8, dice.below(11) as u8);
    let size = dice.of(&[0x00, 0x08, 0x10, 0x18_u8]);
    let bytes = [4, 2, 1, 8][usize::from(size >> 3)];
    let small = dice.of(&[0, 1, 4, 7, 8, 15, 16, 31, 64, -1, -8, i32::MAX]);
    let place = -(bytes * (1 + dice.below(8)) as i16);
    let jump = dice.below(left.max(1)).min(12) as i16;
    let jump = if dice.below(12) == 0 { -jump } else { jump };
    let operations = [
        0x00, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0_u8,
    ];
    let jumps = [
        0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0xa0, 0xb0, 0xc0, 0xd0_u8,
    ];
    let wide = dice.of(&[class::ALU, class::ALU64]);
    match dice.below(15) {
        0 => vec![mov(to, small)],
        1 => vec![copy(to, from)],
        2 => vec![insn(wide | dice.of(&operations), to, 0, 0, small)],
        3 => vec![insn(wide | op::X | dice.of(&operations), to, from, 0, 0)],
        4 => vec![insn(class::LDX | mode::MEM | size, to, 10, place, 0)],
        5 => vec![insn(class::STX | mode::MEM | size, 10, from, place, 0)],
        6 => vec![insn(class::ST | mode::MEM | size, 10, 0, place, small)],
        7 => vec![insn(
            class::LDX | mode::MEM | size,
            to,
            from,
            dice.below(20) as i16,
            0,
        )],
        8 => vec![insn(
            class::STX | mode::MEM | size,
            to,
            from,
            dice.below(20) as i16,
            0,
        )],
        9 => {
            let class = dice.of(&[class::JMP, class::JMP32]);
            vec![insn(class | dice.of(&jumps), to, 0, jump, small)]
        }
        10 => vec![insn(
            class::JMP | op::X | dice.of(&jumps),
            to,
            from,
            jump,
            0,
        )],
        // An element of the map, which is often looked at.
        11 | 12 => {
            let found = [
                insn(0x62, 10, 0, -4, dice.below(3) as i32),
                MAP_R1[0],
                MAP_R1[1],
                copy(2, 10),
                add(2, -4),
                call(1),
                insn(0x55, 0, 0, 2, 0),
                mov(0, 0),
                EXIT,
                copy(6 + dice.below(4) as u8, 0),
            ];
            found[..dice.of(&[6, 10, 10, 10])].to_vec()
        }
        13 => {
            let what = dice.of(&[
                0x00,
                0x40,
                0x50,
                0xa0,
                1,
                0x41,
                atomic::XCHG,
                atomic::CMPXCHG,
            ]);
            let off = dice.of(&[place, 0, 8]);
            vec![insn(
                class::STX | mode::ATOMIC | size,
                dice.of(&[10, to]),
                from,
                off,
                what,
            )]
        }
        _ => vec![call(dice.of(&[2, 3, 5, 7, 8, 26]))],
    }
}

/// What the verifier lets through never does what it may not. Most programs of chance are
/// refused, so those here begin with registers that have something.
#[test]
fn a_program_that_is_taken_does_no_wrong() {
    let mut dice = Dice(2);
    let (mut taken, mut elements) = (0, 0);
    for round in 0..60_000 {
        let map = map(dice.of(&[1, 2]), 4, 16, 2);
        let mut insns = vec![
            insn(0x61, 7, 1, 0, 0),
            copy(6, 1),
            mov(0, 0),
            mov(8, 3),
            copy(9, 7),
        ];
        let length = 2 + dice.below(14);
        while insns.len() < length + 5 {
            let more = likely(&mut dice, length + 5 - insns.len());
            insns.extend(more);
        }
        insns.extend([mov(0, 1), EXIT]);
        let Ok(program) = filter(&insns, Some(&map)) else {
            continue;
        };
        taken += 1;
        elements += usize::from(!program.maps.is_empty());
        let packet: Vec<u8> = (0..dice.below(40)).map(|byte| byte as u8).collect();
        for _ in 0..3 {
            let ended = go(&program, &packet);
            assert!(ended.is_ok(), "round {round}: {insns:x?}");
        }
    }
    assert!(taken > 2000 && elements > 200, "{taken} {elements}");
}

/// The same of programs that come to an element of a map with an index they compute.
#[test]
fn an_index_that_is_taken_is_in_the_element() {
    let mut dice = Dice(5);
    let (mut taken, mut bounded) = (0, 0);
    for round in 0..20_000 {
        let map = map(2, 4, 16, 2);
        let mut insns = vec![
            insn(0x61, 7, 1, 0, 0),
            insn(0x62, 10, 0, -4, 0),
            MAP_R1[0],
            MAP_R1[1],
            copy(2, 10),
            add(2, -4),
            call(1),
            insn(0x55, 0, 0, 1, 0),
            EXIT,
            copy(8, 0),
            copy(9, 7),
        ];
        // Any way out of this leads to the access.
        let length = 1 + dice.below(8);
        for left in (0..length).rev() {
            let (to, from) = (dice.of(&[7, 9]), dice.of(&[7, 9]));
            let small = dice.below(18) as i32;
            let jump = dice.below(left + 1) as i16;
            let compare = dice.of(&[
                0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0xa0, 0xb0, 0xc0, 0xd0,
            ]);
            let wide = dice.of(&[class::ALU, class::ALU64]);
            let operation = dice.of(&[0x00, 0x10, 0x20, 0x30, 0x40, 0x50, 0x70, 0x90, 0xa0, 0xc0]);
            insns.push(match dice.below(8) {
                0 => mov(to, small),
                1 => copy(to, from),
                2 => insn(wide | operation, to, 0, 0, small.max(1)),
                3 => insn(wide | op::X | operation, to, from, 0, 0),
                4 => insn(class::JMP | op::X | compare, to, from, jump, 0),
                5 => insn(class::JMP32 | compare, to, 0, jump, small),
                _ => insn(class::JMP | compare, to, 0, jump, small),
            });
        }
        let size = dice.of(&[0x00, 0x08, 0x10, 0x18_u8]);
        let most = dice.below(17) as i32;
        insns.extend([
            insn(dice.of(&[0x25, 0x35, 0x2d]), 7, 0, 2, 0),
            insn(0x0f, 8, 7, 0, 0),
            insn(
                class::STX | mode::MEM | size,
                8,
                7,
                dice.below(17) as i16,
                0,
            ),
            mov(0, 0),
            EXIT,
        ]);
        let guard = insns.len() - 5;
        insns[guard] = match insns[guard][0] {
            // A register to compare with, of which more or less is known.
            0x2d => insn(0x2d, 7, 9, 2, 0),
            code => insn(code, 7, 0, 2, most),
        };
        let Ok(program) = filter(&insns, Some(&map)) else {
            continue;
        };
        taken += 1;
        for length in 0..24 {
            let ended = go(&program, &vec![0; length]);
            assert!(ended.is_ok(), "round {round}: {length} {insns:x?}");
        }
        let written = map.read(&[0; 4]).expect("there");
        bounded += usize::from(written.iter().any(|byte| *byte != 0));
    }
    assert!(taken > 2000 && bounded > 700, "{taken} {bounded}");
}

/// Neither do programs of any bytes at all, or good ones with something changed, hurt.
#[test]
fn a_malformed_program_is_refused_and_no_more() {
    let mut dice = Dice(3);
    let map = map(2, 4, 16, 2);
    for _ in 0..40_000 {
        let length = 1 + dice.below(12);
        let mut insns: Vec<[u8; 8]> = (0..length).map(|_| dice.next().to_le_bytes()).collect();
        let kind = dice.of(&[
            Kind::SocketFilter,
            Kind::Device,
            Kind::Sock,
            Kind::SockAddr(hook::CONNECT4),
        ]);
        if dice.below(2) == 0 {
            insns = vec![insn(0x61, 7, 1, 0, 0), mov(0, 0)];
            for _ in 0..length {
                insns.extend(likely(&mut dice, length));
            }
            insns.push(EXIT);
            for _ in 0..1 + dice.below(3) {
                let at = dice.below(insns.len());
                insns[at][dice.below(8)] ^= 1 << dice.below(8);
            }
        }
        if let Ok(program) = load(kind, &insns, Some(&map)) {
            assert!(go(&program, b"some bytes").is_ok(), "{insns:x?}");
        }
    }
}

/// A program the verifier never saw, as if it had let all through, ends in a fault at worst.
#[test]
fn running_checks_again() {
    let mut dice = Dice(4);
    let map = map(2, 4, 16, 2);
    let about = Request {
        kind: Kind::SocketFilter,
        gpl: true,
        name: [0; 16],
        uid: 0,
        now: 0,
    };
    let mut faults = 0;
    for _ in 0..40_000 {
        let length = 1 + dice.below(12);
        let mut insns = Vec::new();
        for _ in 0..length {
            if dice.below(4) == 0 {
                insns.push(dice.next().to_le_bytes());
            } else {
                insns.extend(likely(&mut dice, length));
            }
        }
        insns.push(EXIT);
        // One that runs on is no news, and takes long.
        insns.retain(|insn| insn[0] & 6 != 4 && insn[3] < 0x80 || insn[0] & 7 == class::ALU64);
        let insns: Vec<_> = insns.iter().map(|insn| super::Insn::decode(insn)).collect();
        let program = Program {
            id: 1,
            about,
            tag: [0; 8],
            followed: 0,
            maps: vec![Rc::clone(&map)],
            refs: vec![Some(super::MapRef { map: 0, offset: 0 }); insns.len()],
            insns,
        };
        faults += usize::from(go(&program, b"some bytes").is_err());
    }
    assert!(faults > 1000, "{faults}");
}

#[test]
fn a_map_that_is_full_forgets_what_was_used_longest_ago() {
    for kind in [9, 10] {
        let map = map(kind, 4, 8, 3);
        let long = map.outside();
        let put = |key: u32, flags| {
            let value = vec![key as u8; long];
            map.write(&key.to_le_bytes(), &value, flags, None)
        };
        let has = |key: u32| map.read(&key.to_le_bytes()).is_ok();
        for key in 1..=3 {
            put(key, 0).expect("there is room");
        }
        // A program used the first, and a process that looks uses nothing.
        assert!(map.find(&1_u32.to_le_bytes(), 0).is_some());
        assert!(has(2));
        assert_eq!(put(4, 2), Err(Errno::ENOENT));
        assert!(has(2), "what is not added takes no room");
        put(4, 1).expect("another goes");
        assert_eq!([1, 2, 3, 4].map(has), [true, false, true, true]);
        put(3, 2).expect("it is there");
        put(5, 0).expect("another goes");
        assert_eq!([1, 3, 4, 5].map(has), [false, true, true, true]);
        map.remove(&3_u32.to_le_bytes()).expect("it is there");
        put(6, 0).expect("there is room");
        assert_eq!([4, 5, 6].map(has), [true; 3]);
    }
}

#[test]
fn the_longest_prefix_of_an_address_is_found() {
    let shape = |key, value, flags| Shape::new(11, [key, value, 4, flags], [0; 16]);
    for (key, value, flags) in [(8, 4, 0), (4, 4, 1), (261, 4, 1), (8, 0, 1)] {
        let refused = shape(key, value, flags).expect_err("refused");
        assert_eq!(refused, Errno::EINVAL, "{key} {value} {flags}");
    }
    let map = Map::new(1, shape(8, 4, 1).expect("a trie"), 1, None);
    let key = |length: u32, address: [u8; 4]| [length.to_le_bytes(), address].concat();
    let put = |length, address, value: u32| {
        map.write(&key(length, address), &value.to_le_bytes(), 0, None)
    };
    let get = |length, address| {
        let found = map.read(&key(length, address)).ok()?;
        Some(u32::from_le_bytes(found.try_into().expect("four bytes")))
    };
    assert_eq!(get(32, [10, 1, 2, 3]), None);
    put(8, [10, 9, 9, 9], 1).expect("the rest of the address is not looked at");
    put(15, [10, 2, 0, 0], 2).expect("a prefix within a byte");
    put(32, [10, 2, 0, 1], 3).expect("a whole address");
    assert_eq!(put(33, [0; 4], 0), Err(Errno::EINVAL));
    assert_eq!(get(32, [10, 1, 2, 3]), Some(1));
    assert_eq!(get(32, [10, 3, 0, 1]), Some(2));
    assert_eq!(get(32, [10, 2, 0, 1]), Some(3));
    assert_eq!(get(24, [10, 2, 0, 1]), Some(2), "no longer than is asked");
    assert_eq!(get(32, [11, 0, 0, 1]), None);
    put(0, [1; 4], 9).expect("everything");
    assert_eq!(get(32, [11, 0, 0, 1]), Some(9));
    assert_eq!(put(9, [0; 4], 0), Err(Errno::ENOSPC));
    put(8, [10, 0, 0, 0], 7).expect("it is there");
    assert_eq!(get(32, [10, 1, 2, 3]), Some(7));
    map.remove(&key(8, [10, 5, 5, 5])).expect("it is there");
    assert_eq!(map.remove(&key(8, [10, 0, 0, 0])), Err(Errno::ENOENT));
    assert_eq!(get(32, [10, 1, 2, 3]), Some(9));
}

#[test]
fn a_map_of_maps_gives_a_program_one_to_look_in() {
    let inner = Shape::new(2, [4, 8, 2, 0], [0; 16]).expect("an array");
    for kind in [12, 13] {
        let shape = Shape::new(kind, [4, 4, 2, 0], [0; 16]).expect("a map of maps");
        let outer = Rc::new(Map::new(7, shape, 2, Some(inner)));
        // r0 = 5; r6 = &key; outer[0]; if none exit; its [0]; if none exit; r0 = the value
        let key = [insn(0x62, 10, 0, -4, 0), copy(2, 10), add(2, -4)];
        let none = |over| [insn(0x55, 0, 0, 2, 0), mov(0, 5), over];
        let program = [
            &key[..],
            &MAP_R1,
            &[call(1)],
            &none(EXIT),
            &[copy(1, 0), copy(2, 10), add(2, -4), call(1)],
            &none(EXIT),
            &[insn(0x79, 0, 0, 0, 0), EXIT],
        ]
        .concat();
        let found = filter(&program, Some(&outer)).expect("a program");
        assert_eq!(go(&found, b""), Ok(5));
        let small = map(2, 4, 8, 1);
        let put = |map: &Rc<Map>| outer.put(&[0; 4], Rc::clone(map), 0);
        assert_eq!(put(&small), Err(Errno::EINVAL), "of another length");
        let one = map(2, 4, 8, 2);
        one.write(&[0; 4], &77_u64.to_le_bytes(), 0, None)
            .expect("there");
        put(&one).expect("alike");
        assert_eq!(go(&found, b""), Ok(77));
        assert_eq!(outer.read(&[0; 4]), Ok(7_u32.to_le_bytes().to_vec()));
        outer.remove(&[0; 4]).expect("it is there");
        assert_eq!(go(&found, b""), Ok(5));

        // What may not be there is not used, and no program changes which maps there are.
        let unchecked = [
            &key[..],
            &MAP_R1,
            &[call(1), copy(1, 0), copy(2, 10), add(2, -4), call(1)],
            &[mov(0, 0), EXIT],
        ]
        .concat();
        assert_eq!(refused(&unchecked, Some(&outer)), Errno::EACCES);
        let past = [
            &program[..program.len() - 2],
            &[insn(0x79, 0, 0, 8, 0), EXIT],
        ]
        .concat();
        assert_eq!(refused(&past, Some(&outer)), Errno::EACCES);
        let changes = [&key[..], &MAP_R1, &[call(3), mov(0, 0), EXIT]].concat();
        assert_eq!(refused(&changes, Some(&outer)), Errno::EINVAL);
    }
}

/// `struct sock_filter`.
fn old(code: u16, yes: u8, no: u8, k: u32) -> [u8; 8] {
    let ([c0, c1], [k0, k1, k2, k3]) = (code.to_le_bytes(), k.to_le_bytes());
    [c0, c1, yes, no, k0, k1, k2, k3]
}

const ABOUT: About = About {
    protocol: 0x0800,
    interface: None,
    cpu: 3,
    random: 9,
};

#[test]
fn a_classic_filter_reads_a_packet() {
    let run = |insns: &[[u8; 8]], packet: &[u8]| {
        let filter = Classic::new(&insns.concat()).expect("a filter");
        filter.run(packet, &ABOUT)
    };
    let (ret_a, ret) = (old(0x16, 0, 0, 0), |k| old(0x06, 0, 0, k));
    let packet = [0x45, 1, 2, 3, 4, 5, 6, 7];
    assert_eq!(run(&[ret(7)], &packet), 7);
    assert_eq!(run(&[old(0x20, 0, 0, 1), ret_a], &packet), 0x0102_0304);
    assert_eq!(run(&[old(0x28, 0, 0, 1), ret_a], &packet), 0x0102);
    assert_eq!(run(&[old(0x30, 0, 0, 7), ret_a], &packet), 7);
    // From past the end there is nothing, and the program is over.
    assert_eq!(run(&[old(0x20, 0, 0, 5), ret(1)], &packet), 0);
    assert_eq!(run(&[old(0x80, 0, 0, 0), ret_a], &packet), 8);
    // The length of a header, and a load as far in as that.
    let header = [old(0xb1, 0, 0, 0), old(0x87, 0, 0, 0), ret_a];
    assert_eq!(run(&header, &packet), 20);
    let further = [old(0x01, 0, 0, 2), old(0x50, 0, 0, 3), ret_a];
    assert_eq!(run(&further, &packet), 5);
    let compares = [
        old(0x30, 0, 0, 0),
        old(0x54, 0, 0, 0xf0),
        old(0x15, 0, 1, 0x40),
        ret(11),
        ret(12),
    ];
    assert_eq!(run(&compares, &packet), 11);
    assert_eq!(run(&compares, &[0x60]), 12);
    // What is known of the packet.
    for (what, is) in [(0, 0x0800), (4, 0), (36, 3), (56, 9)] {
        let asks = [old(0x20, 0, 0, 0xffff_f000 + what), ret_a];
        assert_eq!(run(&asks, &packet), is, "{what}");
    }
    assert_eq!(run(&[old(0x20, 0, 0, 0xffff_f008), ret(1)], &packet), 0);
    // A division by an X of 0 ends it too.
    assert_eq!(run(&[old(0x3c, 0, 0, 0), ret(1)], &packet), 0);
}

/// One instruction looks at every attribute of a packet, and a filter may have thousands.
#[test]
fn a_classic_filter_looks_at_so_many_attributes_and_no_more() {
    // 16 Ki attributes without a value, of type 0.
    let packet = [4, 0, 0, 0].repeat(1 << 14);
    let run = |times: usize| {
        // The place of the first of type 7 from 0 on, which is not there.
        let look = [old(0x00, 0, 0, 0), old(0x20, 0, 0, 0xffff_f00c)];
        let mut insns = vec![old(0x01, 0, 0, 7)];
        insns.extend(look.repeat(times));
        insns.push(old(0x06, 0, 0, 1));
        let filter = Classic::new(&insns.concat()).expect("a filter");
        filter.run(&packet, &ABOUT)
    };
    assert_eq!(run(16), 1);
    assert_eq!(run(17), 0);
    assert_eq!(run(2000), 0);
}

#[test]
fn a_classic_filter_linux_would_not_take_is_refused() {
    let ret = old(0x06, 0, 0, 1);
    for (insns, what) in [
        (vec![], "nothing"),
        (vec![old(0, 0, 0, 0)], "no return"),
        (vec![old(0x05, 0, 0, 1), ret], "a jump out"),
        (vec![old(0x05, 0, 0, u32::MAX), ret], "a jump back"),
        (vec![old(0x15, 0, 1, 0), ret], "a branch out"),
        (vec![old(0x34, 0, 0, 0), ret], "a division by 0"),
        (vec![old(0x64, 0, 0, 32), ret], "a long shift"),
        (vec![old(0x60, 0, 0, 1), ret], "a slot nothing wrote"),
        (vec![old(0x02, 0, 0, 16), ret], "a slot there is not"),
        (vec![old(0x18, 0, 0, 0), ret], "an instruction of eBPF"),
        (vec![old(0x0e, 0, 0, 0)], "a return of X"),
        (vec![old(0x20, 0, 0, 0xffff_f040), ret], "what is not known"),
        (vec![ret; 4097], "too long"),
    ] {
        assert_eq!(Classic::new(&insns.concat()), Err(Errno::EINVAL), "{what}");
    }
    let headers = [old(0x20, 0, 0, (-0x10_0000_i32).cast_unsigned()), ret];
    assert_eq!(Classic::new(&headers.concat()), Err(Errno::EOPNOTSUPP));
}

#[test]
fn a_malformed_classic_filter_does_no_wrong() {
    let mut dice = Dice(11);
    let codes = [
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0c, 0x15, 0x16, 0x1d, 0x20, 0x25, 0x28,
        0x30, 0x34, 0x35, 0x3c, 0x40, 0x45, 0x48, 0x50, 0x60, 0x61, 0x64, 0x6c, 0x74, 0x80, 0x81,
        0x84, 0x87, 0x94, 0x9c, 0xa4, 0xb1,
    ];
    let mut taken = 0;
    for _ in 0..50_000 {
        let length = 1 + dice.below(12);
        let mut insns: Vec<[u8; 8]> = (0..length)
            .map(|_| {
                let code = if dice.below(40) == 0 {
                    dice.next() as u16
                } else {
                    dice.of(&codes)
                };
                let k = match dice.below(4) {
                    0 => dice.next() as u32,
                    1 => 0xffff_f000 + dice.below(70) as u32,
                    _ => dice.below(20) as u32,
                };
                old(code, dice.below(4) as u8, dice.below(4) as u8, k)
            })
            .collect();
        insns.push(old(0x16, 0, 0, 0));
        let Ok(filter) = Classic::new(&insns.concat()) else {
            continue;
        };
        taken += 1;
        let packet = vec![dice.next() as u8; dice.below(24)];
        filter.run(&packet, &ABOUT);
    }
    assert!(taken > 1000, "{taken}");
}
