//! Whether a program may be loaded: it ends on every way through it, and reads and writes
//! nothing but what it is given.
//!
//! As the verifier of Linux does, this follows every way with what is known of each register
//! and of the stack. A way that comes to where one was that knew no more is not followed again.
//! The rules are those Linux has for one without `CAP_PERFMON`: an address is no number, and
//! what was not written is not read. [`super::run`] checks every access again, so a mistake
//! here is a wrong answer and never a way out.

use std::rc::Rc;

use super::insn::{
    FRAME, Insn, LOAD_64, PSEUDO_MAP_FD, PSEUDO_MAP_VALUE, REGISTERS, STACK, atomic, class, mode,
    op,
};
use super::map::{Map, Shape, flag};
use super::scalar::Scalar;
use super::{Kind, MapRef, helper};
use crate::abi::Errno;

/// The instructions followed on all ways together: what Linux allowed before 5.2, which now
/// follows a million. The kernel does nothing else meanwhile.
pub(crate) const FOLLOWED: usize = 1 << 17;
/// `BPF_COMPLEXITY_LIMIT_JMP_SEQ`: the ways that wait to be followed.
const WAITING: usize = 8192;
/// The states kept of one instruction, and the bytes of all of them, about.
const KEPT: usize = 64;
const KEPT_BYTES: usize = 32 << 20;
/// How far from its map a program may move an address, and by how much at a time.
const FAR: i64 = 1 << 29;

/// Why a program is refused: the errno, and what the log says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub(crate) errno: Errno,
    pub(crate) text: String,
}

fn refuse<T>(errno: Errno, text: impl Into<String>) -> Result<T, Refusal> {
    Err(Refusal {
        errno,
        text: text.into(),
    })
}

/// What a register has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reg {
    Unset,
    Number(Scalar),
    /// The address of the context, and how far from its start.
    Context(i64),
    /// An address below the end of the stack.
    Stack(i64),
    /// The map with this place in the program's list, or one of those in it: see
    /// [`Verifier::shapes`].
    Map(usize),
    /// The same or 0.
    MaybeMap {
        map: usize,
        id: u32,
    },
    /// The address of a value of that map, from `low` to `high` bytes from its start.
    Item {
        map: usize,
        low: i64,
        high: i64,
    },
    /// The same or 0; registers with the same `id` are alike.
    Maybe {
        map: usize,
        id: u32,
    },
}

/// Eight bytes of the stack: which of them were written, or the register that was put there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Slot {
    Bytes(u8),
    Kept(Reg),
}

const SLOTS: usize = STACK / 8;

#[derive(Debug, Clone)]
struct State {
    registers: [Reg; REGISTERS],
    stack: Rc<[Slot; SLOTS]>,
}

/// A state the program was in before an instruction.
#[derive(Debug)]
struct Seen {
    state: State,
    /// The ways that waited when it came there: with fewer, all from there are followed.
    waiting: usize,
    done: bool,
}

pub(super) struct Verifier<'a> {
    kind: Kind,
    gpl: bool,
    insns: &'a [Insn],
    /// What is known of the maps: of each of the program's, and then of those in them.
    shapes: Vec<Shape>,
    /// For each map of maps the place in `shapes` of what is in it.
    inner: Vec<Option<usize>>,
    refs: &'a [Option<MapRef>],
    /// The registers that are read after an instruction begins, before they are written.
    live: Vec<u16>,
    seen: Vec<Vec<Seen>>,
    /// The states in `seen` from which not all was followed, the last last.
    open: Vec<(usize, usize)>,
    kept: usize,
    next_id: u32,
    pub(super) followed: usize,
}

impl State {
    fn first() -> Self {
        let mut registers = [Reg::Unset; REGISTERS];
        registers[1] = Reg::Context(0);
        registers[FRAME] = Reg::Stack(0);
        Self {
            registers,
            stack: Rc::new([Slot::Bytes(0); SLOTS]),
        }
    }

    /// Changes every register and place on the stack that is like `id` says.
    fn each(&mut self, mut change: impl FnMut(&mut Reg) -> bool) {
        for register in &mut self.registers {
            change(register);
        }
        for index in 0..SLOTS {
            if let Slot::Kept(mut kept) = self.stack[index]
                && change(&mut kept)
            {
                Rc::make_mut(&mut self.stack)[index] = Slot::Kept(kept);
            }
        }
    }

    /// Forgets the numbers of scalars that no two registers share, so that they compare.
    fn tidy(&mut self) {
        let mut ids: Vec<u32> = Vec::new();
        self.each(|reg| {
            if let Reg::Number(Scalar { id, .. }) = reg
                && *id != 0
            {
                ids.push(*id);
            }
            false
        });
        ids.sort_unstable();
        let shared =
            |id| ids.partition_point(|at| *at <= id) - ids.partition_point(|at| *at < id) > 1;
        self.each(|reg| match reg {
            Reg::Number(number) if number.id != 0 && !shared(number.id) => {
                number.id = 0;
                true
            }
            _ => false,
        });
    }

    /// Whether what was found out from this state is so from `other` too, of which the
    /// registers `live` matter.
    fn covers(&self, other: &Self, live: u16) -> bool {
        let mut names = Vec::new();
        let registers = self.registers.iter().zip(&other.registers).enumerate();
        for (index, (old, new)) in registers {
            if live & 1 << index != 0 && !alike(*old, *new, &mut names) {
                return false;
            }
        }
        if Rc::ptr_eq(&self.stack, &other.stack) && names.is_empty() {
            return true;
        }
        self.stack
            .iter()
            .zip(other.stack.iter())
            .all(|(old, new)| match (*old, *new) {
                (Slot::Bytes(old), Slot::Bytes(new)) => old & !new == 0,
                (Slot::Bytes(old), Slot::Kept(new)) => old == 0 || matches!(new, Reg::Number(_)),
                (Slot::Kept(old), Slot::Kept(new)) => alike(old, new, &mut names),
                (Slot::Kept(Reg::Number(old)), Slot::Bytes(new)) => {
                    new == 0xff && old.id == 0 && old.covers(Scalar::ANY)
                }
                (Slot::Kept(_), Slot::Bytes(_)) => false,
            })
    }
}

/// Whether `old` allows for all that `new` may be; `names` has which number of the one is which
/// of the other.
fn alike(old: Reg, new: Reg, names: &mut Vec<(u32, u32)>) -> bool {
    let mut same = |old: u32, new: u32| match names.iter().find(|(at, _)| *at == old) {
        Some((_, known)) => *known == new,
        None => {
            names.push((old, new));
            new != 0
        }
    };
    match (old, new) {
        (Reg::Unset, _) => true,
        (Reg::Number(old), Reg::Number(new)) => {
            old.covers(new) && (old.id == 0 || same(old.id, new.id))
        }
        (
            Reg::Item { map, low, high },
            Reg::Item {
                map: other,
                low: from,
                high: to,
            },
        ) => map == other && low <= from && high >= to,
        (
            Reg::Maybe { map, id },
            Reg::Maybe {
                map: other,
                id: new,
            },
        )
        | (
            Reg::MaybeMap { map, id },
            Reg::MaybeMap {
                map: other,
                id: new,
            },
        ) => map == other && same(id, new),
        _ => old == new,
    }
}

/// The instructions that may come after the one at `pc`.
fn after(insns: &[Insn], pc: usize) -> [Option<usize>; 2] {
    let insn = insns[pc];
    match (insn.class(), insn.operation()) {
        (class::LD, _) if insn.code == LOAD_64 => [Some(pc + 2), None],
        (class::JMP, op::EXIT) => [None, None],
        (class::JMP, op::CALL) => [Some(pc + 1), None],
        // One that is before the program is as far out of it as one behind it.
        (class::JMP, op::JA) => [Some(insn.target(pc).unwrap_or(usize::MAX)), None],
        (class::JMP | class::JMP32, _) => {
            [Some(pc + 1), Some(insn.target(pc).unwrap_or(usize::MAX))]
        }
        _ => [Some(pc + 1), None],
    }
}

/// That every instruction is come to and none leads out of the program.
fn reached(insns: &[Insn]) -> Result<(), Refusal> {
    let mut seen = vec![false; insns.len()];
    let mut next = vec![0];
    while let Some(pc) = next.pop() {
        if std::mem::replace(&mut seen[pc], true) {
            continue;
        }
        for to in after(insns, pc).into_iter().flatten() {
            if to >= insns.len() {
                return refuse(Errno::EINVAL, format!("jump out of range from insn {pc}"));
            }
            next.push(to);
        }
    }
    let mut pc = 0;
    while pc < insns.len() {
        if !seen[pc] {
            return refuse(Errno::EINVAL, format!("unreachable insn {pc}"));
        }
        let long = insns[pc].code == LOAD_64;
        if long && seen.get(pc + 1).is_none_or(|second| *second) {
            return refuse(
                Errno::EINVAL,
                format!("jump into the middle of ldimm64 insn {pc}"),
            );
        }
        pc += if long { 2 } else { 1 };
    }
    Ok(())
}

/// For each instruction, the registers that may be read from there on before they are written.
fn live(insns: &[Insn]) -> Vec<u16> {
    let mut before: Vec<Vec<usize>> = vec![Vec::new(); insns.len()];
    for pc in 0..insns.len() {
        for to in after(insns, pc).into_iter().flatten() {
            if let Some(before) = before.get_mut(to) {
                before.push(pc);
            }
        }
    }
    let mut live = vec![0_u16; insns.len()];
    let mut left: Vec<usize> = (0..insns.len()).collect();
    while let Some(pc) = left.pop() {
        let mut out = 0;
        for to in after(insns, pc).into_iter().flatten() {
            out |= live.get(to).copied().unwrap_or(0);
        }
        let (reads, writes) = insns[pc].touches();
        let now = reads | out & !writes;
        if now != live[pc] {
            live[pc] = now;
            left.extend(&before[pc]);
        }
    }
    live
}

impl<'a> Verifier<'a> {
    pub(super) fn new(
        kind: Kind,
        gpl: bool,
        insns: &'a [Insn],
        maps: &'a [Rc<Map>],
        refs: &'a [Option<MapRef>],
    ) -> Self {
        let mut shapes: Vec<Shape> = maps.iter().map(|map| map.shape).collect();
        let mut inner = Vec::new();
        for map in maps {
            inner.push(map.inner.map(|shape| {
                shapes.push(shape);
                shapes.len() - 1
            }));
        }
        Self {
            kind,
            gpl,
            insns,
            shapes,
            inner,
            refs,
            live: Vec::new(),
            seen: Vec::new(),
            open: Vec::new(),
            kept: 0,
            next_id: 0,
            followed: 0,
        }
    }

    /// Follows every way through the program.
    pub(super) fn check(&mut self) -> Result<(), Refusal> {
        reached(self.insns)?;
        self.live = live(self.insns);
        self.seen.resize_with(self.insns.len(), Vec::new);
        // Where ways come together: what something jumps to.
        let mut meets = vec![false; self.insns.len()];
        for pc in 0..self.insns.len() {
            let jumps = matches!(self.insns[pc].class(), class::JMP | class::JMP32);
            for to in after(self.insns, pc).into_iter().flatten() {
                meets[to] |= jumps && to != pc + 1;
            }
        }
        let mut waiting = vec![(0, State::first())];
        while let Some((mut pc, mut state)) = waiting.pop() {
            while let Some((at, kept)) = self
                .open
                .pop_if(|(at, kept)| self.seen[*at][*kept].waiting > waiting.len())
            {
                self.seen[at][kept].done = true;
            }
            loop {
                if meets[pc] && self.known(pc, &mut state, waiting.len())? {
                    break;
                }
                self.followed += 1;
                if self.followed > FOLLOWED {
                    let text =
                        format!("BPF program is too large. Processed {} insn", self.followed);
                    return refuse(Errno::E2BIG, text);
                }
                let (next, jumped) = self.step(pc, state)?;
                if let Some(jumped) = jumped {
                    if waiting.len() >= WAITING {
                        let text = format!("The sequence of {WAITING} jumps is too complex.");
                        return refuse(Errno::E2BIG, text);
                    }
                    waiting.push(jumped);
                }
                let Some(next) = next else { break };
                (pc, state) = next;
            }
        }
        Ok(())
    }

    /// Whether all that comes of `state` at `pc` is known already; if not it is kept.
    fn known(&mut self, pc: usize, state: &mut State, waiting: usize) -> Result<bool, Refusal> {
        state.tidy();
        let live = self.live[pc];
        for seen in &self.seen[pc] {
            if !seen.state.covers(state, live) {
                continue;
            }
            if seen.done {
                return Ok(true);
            }
            // It came back to where it is now: when nothing changed, nothing ever will.
            if state.covers(&seen.state, live) {
                return refuse(
                    Errno::EINVAL,
                    format!("infinite loop detected at insn {pc}"),
                );
            }
        }
        let size = size_of::<Seen>() + size_of::<[Slot; SLOTS]>();
        if self.seen[pc].len() < KEPT && self.kept + size <= KEPT_BYTES {
            self.kept += size;
            self.open.push((pc, self.seen[pc].len()));
            self.seen[pc].push(Seen {
                state: state.clone(),
                waiting,
                done: false,
            });
        }
        Ok(false)
    }

    fn fresh(&mut self) -> u32 {
        self.next_id += 1;
        self.next_id
    }

    /// Does the instruction at `pc`: where the program goes on, and where else.
    #[allow(clippy::type_complexity)]
    fn step(
        &mut self,
        pc: usize,
        mut state: State,
    ) -> Result<(Option<(usize, State)>, Option<(usize, State)>), Refusal> {
        let insn = self.insns[pc];
        if insn.to >= REGISTERS || insn.from >= REGISTERS {
            let wrong = insn.to.max(insn.from);
            return refuse(Errno::EINVAL, format!("R{wrong} is invalid"));
        }
        let mut next = pc + 1;
        match insn.class() {
            class::LD if insn.code == LOAD_64 => {
                state.registers[insn.to] = self.load_64(pc, insn)?;
                writable(insn.to)?;
                next = pc + 2;
            }
            class::LD => self.load_packet(&mut state, insn)?,
            class::LDX => {
                if insn.mode() != mode::MEM || insn.imm != 0 {
                    return unknown(insn);
                }
                writable(insn.to)?;
                let off = i64::from(insn.off);
                state.registers[insn.to] = self.load(&state, insn.from, off, insn.size())?;
            }
            class::ST => {
                if insn.mode() != mode::MEM || insn.from != 0 {
                    return unknown(insn);
                }
                let value = Reg::Number(Scalar::exact(insn.constant()));
                self.store(&mut state, insn, value)?;
            }
            class::STX if insn.mode() == mode::ATOMIC => self.atomic(&mut state, insn)?,
            class::STX => {
                if insn.mode() != mode::MEM || insn.imm != 0 {
                    return unknown(insn);
                }
                let value = has(&state, insn.from)?;
                self.store(&mut state, insn, value)?;
            }
            class::ALU | class::ALU64 => self.arithmetic(&mut state, insn)?,
            _ => match insn.operation() {
                op::CALL => {
                    if insn.code != class::JMP | op::CALL || insn.off != 0 || insn.to != 0 {
                        return unknown(insn);
                    }
                    if insn.from != 0 {
                        let text = "calls to functions of the program are not supported";
                        return refuse(Errno::EINVAL, text);
                    }
                    self.call(&mut state, insn.imm)?;
                }
                op::EXIT => {
                    let exit = Insn {
                        code: class::JMP | op::EXIT,
                        ..Insn::decode(&[0; 8])
                    };
                    if insn != exit {
                        return unknown(insn);
                    }
                    self.exit(&state)?;
                    return Ok((None, None));
                }
                op::JA => {
                    if insn.code != class::JMP | op::JA
                        || (insn.to, insn.from, insn.imm) != (0, 0, 0)
                    {
                        return unknown(insn);
                    }
                    next = insn.target(pc).expect("checked by `reached`");
                }
                _ => {
                    let target = insn.target(pc).expect("checked by `reached`");
                    let (not, made) = self.branch(&state, insn)?;
                    let not = not.map(|state| (next, state));
                    let made = made.map(|state| (target, state));
                    return Ok(if not.is_some() {
                        (not, made)
                    } else {
                        (made, None)
                    });
                }
            },
        }
        Ok((Some((next, state)), None))
    }

    /// `ld_imm64`: a number, a map, or the address of a value of one.
    fn load_64(&self, pc: usize, insn: Insn) -> Result<Reg, Refusal> {
        let second = self.insns[pc + 1];
        if insn.off != 0 || (second.code, second.to, second.from, second.off) != (0, 0, 0, 0) {
            return refuse(Errno::EINVAL, "invalid bpf_ld_imm64 insn");
        }
        match (insn.from, self.refs[pc]) {
            (0, _) => {
                let low = u64::from(insn.imm.cast_unsigned());
                let high = u64::from(second.imm.cast_unsigned());
                Ok(Reg::Number(Scalar::exact(high << 32 | low)))
            }
            (PSEUDO_MAP_FD, Some(MapRef { map, .. })) => Ok(Reg::Map(map)),
            (PSEUDO_MAP_VALUE, Some(MapRef { map, offset })) => Ok(Reg::Item {
                map,
                low: i64::from(offset),
                high: i64::from(offset),
            }),
            _ => refuse(Errno::EINVAL, "unrecognized bpf_ld_imm64 insn"),
        }
    }

    /// The loads from a packet, of the order of the network, which end the program when the
    /// packet is shorter.
    fn load_packet(&self, state: &mut State, insn: Insn) -> Result<(), Refusal> {
        let indirect = insn.mode() == mode::IND;
        if !indirect && insn.mode() != mode::ABS
            || insn.size() == 8
            || insn.off != 0
            || insn.to != 0
            || !indirect && insn.from != 0
        {
            return unknown(insn);
        }
        if self.kind != Kind::SocketFilter {
            let text = "BPF_LD_[ABS|IND] instructions not allowed for this program type";
            return refuse(Errno::EINVAL, text);
        }
        if has(state, 6)? != Reg::Context(0) {
            let text = "at the time of BPF_LD_ABS|IND R6 != pointer to skb";
            return refuse(Errno::EINVAL, text);
        }
        if indirect {
            number(state, insn.from)?;
        }
        called(state, Scalar::of_size(insn.size()));
        Ok(())
    }

    /// What is in `size` bytes `off` from the address in `register`.
    fn load(&self, state: &State, register: usize, off: i64, size: usize) -> Result<Reg, Refusal> {
        match has(state, register)? {
            Reg::Stack(at) => {
                let (slot, bytes) = on_stack(register, at + off, size)?;
                match state.stack[slot] {
                    Slot::Kept(kept) if size == 8 => Ok(kept),
                    Slot::Kept(Reg::Number(_)) => Ok(Reg::Number(Scalar::of_size(size))),
                    Slot::Bytes(written) if bytes & !written == 0 => {
                        Ok(Reg::Number(Scalar::of_size(size)))
                    }
                    _ => {
                        let text =
                            format!("invalid read from stack off {}+0 size {size}", at + off);
                        refuse(Errno::EACCES, text)
                    }
                }
            }
            Reg::Context(at) => {
                if at != 0 {
                    let text =
                        format!("dereference of modified ctx ptr R{register} off={at} disallowed");
                    return refuse(Errno::EACCES, text);
                }
                if !self.kind.context(off, size, false) {
                    let text = format!("invalid bpf_context access off={off} size={size}");
                    return refuse(Errno::EACCES, text);
                }
                Ok(Reg::Number(Scalar::of_size(size)))
            }
            other => {
                self.item(register, other, off, size, false)?;
                Ok(Reg::Number(Scalar::of_size(size)))
            }
        }
    }

    /// That `size` bytes `off` from the address `value` are in a value of a map.
    fn item(
        &self,
        register: usize,
        value: Reg,
        off: i64,
        size: usize,
        write: bool,
    ) -> Result<(), Refusal> {
        let Reg::Item { map, low, high } = value else {
            let what = named(value);
            return refuse(
                Errno::EACCES,
                format!("R{register} invalid mem access '{what}'"),
            );
        };
        let shape = &self.shapes[map];
        let wrong = if write {
            flag::RDONLY_PROG
        } else {
            flag::WRONLY_PROG
        };
        if shape.flags & wrong != 0 {
            let what = if write { "write into" } else { "read from" };
            return refuse(
                Errno::EACCES,
                format!("{what} map forbidden, value_size={}", shape.value),
            );
        }
        let end = high + off + i64::try_from(size).unwrap_or(FAR);
        if low + off < 0 || end > i64::from(shape.value) {
            let text = format!(
                "invalid access to map value, value_size={} off={} size={size}",
                shape.value,
                if low + off < 0 { low + off } else { high + off }
            );
            return refuse(Errno::EACCES, text);
        }
        Ok(())
    }

    /// Puts `value`, as much of it as `insn` says, where it says.
    fn store(&self, state: &mut State, insn: Insn, value: Reg) -> Result<(), Refusal> {
        let (off, size) = (i64::from(insn.off), insn.size());
        match has(state, insn.to)? {
            Reg::Stack(at) => {
                let (slot, bytes) = on_stack(insn.to, at + off, size)?;
                let now = match (size, value, state.stack[slot]) {
                    (8, _, _) => Slot::Kept(value),
                    (_, Reg::Number(_), Slot::Bytes(written)) => Slot::Bytes(written | bytes),
                    (_, Reg::Number(_), Slot::Kept(Reg::Number(_))) => Slot::Bytes(0xff),
                    // Nothing is left of an address that is written over.
                    (_, Reg::Number(_), Slot::Kept(_)) => Slot::Bytes(bytes),
                    _ => return refuse(Errno::EACCES, "invalid size of register spill"),
                };
                if state.stack[slot] != now {
                    Rc::make_mut(&mut state.stack)[slot] = now;
                }
                Ok(())
            }
            other => {
                if !matches!(value, Reg::Number(_)) {
                    let text = format!("R{} leaks addr into mem", insn.from);
                    return refuse(Errno::EACCES, text);
                }
                let Reg::Context(at) = other else {
                    return self.item(insn.to, other, off, size, true);
                };
                if at != 0 || !self.kind.context(off, size, true) {
                    let text = format!("invalid bpf_context access off={off} size={size}");
                    return refuse(Errno::EACCES, text);
                }
                Ok(())
            }
        }
    }

    /// An instruction that reads and writes at once.
    fn atomic(&self, state: &mut State, insn: Insn) -> Result<(), Refusal> {
        let size = insn.size();
        let plain = matches!(
            insn.imm & !atomic::FETCH,
            0x00 | 0x40 | 0x50 | 0xa0 // ADD, OR, AND and XOR
        );
        let exchange = matches!(insn.imm, atomic::XCHG | atomic::CMPXCHG);
        if size < 4 || !plain && !exchange {
            let text = format!("BPF_ATOMIC uses invalid atomic opcode {:02x}", insn.imm);
            return refuse(Errno::EINVAL, text);
        }
        number(state, insn.from)?;
        if insn.imm == atomic::CMPXCHG {
            number(state, 0)?;
        }
        let place = has(state, insn.to)?;
        if !matches!(place, Reg::Stack(_) | Reg::Item { .. }) {
            let text = format!(
                "BPF_ATOMIC stores into R{} {} is not allowed",
                insn.to,
                named(place)
            );
            return refuse(Errno::EACCES, text);
        }
        let old = self.load(state, insn.to, i64::from(insn.off), size)?;
        if !matches!(old, Reg::Number(_)) {
            return refuse(Errno::EACCES, "leaking pointer from stack");
        }
        self.store(state, insn, Reg::Number(Scalar::of_size(size)))?;
        if insn.imm == atomic::CMPXCHG {
            state.registers[0] = Reg::Number(Scalar::of_size(size));
        } else if insn.imm & atomic::FETCH != 0 {
            writable(insn.from)?;
            state.registers[insn.from] = Reg::Number(Scalar::of_size(size));
        }
        Ok(())
    }

    fn arithmetic(&mut self, state: &mut State, insn: Insn) -> Result<(), Refusal> {
        let (operation, wide) = (insn.operation(), insn.class() == class::ALU64);
        let bits = if wide { 64 } else { 32 };
        writable(insn.to)?;
        if operation == op::END {
            if wide || !matches!(insn.imm, 16 | 32 | 64) || insn.off != 0 || insn.from != 0 {
                return unknown(insn);
            }
            let value = number(state, insn.to)?;
            let ordered = value.ordered(insn.imm, insn.by_register());
            state.registers[insn.to] = Reg::Number(ordered);
            return Ok(());
        }
        let shift = matches!(operation, op::LSH | op::RSH | op::ARSH);
        let divides = matches!(operation, op::DIV | op::MOD);
        if operation > op::END
            || insn.off != 0
            || insn.by_register() && insn.imm != 0
            || !insn.by_register() && insn.from != 0
            || operation == op::NEG && (insn.by_register() || insn.imm != 0)
        {
            return unknown(insn);
        }
        if !insn.by_register() && divides && insn.imm == 0 {
            return refuse(Errno::EINVAL, "div by zero");
        }
        if !insn.by_register() && shift && !(0..bits).contains(&insn.imm) {
            return refuse(Errno::EINVAL, format!("invalid shift {}", insn.imm));
        }
        let operand = if insn.by_register() {
            has(state, insn.from)?
        } else {
            Reg::Number(Scalar::exact(insn.constant()))
        };
        if operation == op::MOV {
            state.registers[insn.to] = match operand {
                Reg::Number(from) if wide => {
                    let mut from = from;
                    if insn.by_register() && from.value().is_none() {
                        if from.id == 0 {
                            from.id = self.fresh();
                            state.registers[insn.from] = Reg::Number(from);
                        }
                    } else {
                        from.id = 0;
                    }
                    Reg::Number(from)
                }
                Reg::Number(from) => {
                    Reg::Number(Scalar::computed(operation, false, Scalar::ANY, from))
                }
                address if wide => address,
                _ => {
                    let text = format!("R{} partial copy of pointer", insn.from);
                    return refuse(Errno::EACCES, text);
                }
            };
            return Ok(());
        }
        let value = has(state, insn.to)?;
        state.registers[insn.to] = match (value, operand) {
            (Reg::Number(a), Reg::Number(b)) => {
                Reg::Number(Scalar::computed(operation, wide, a, b))
            }
            (address, Reg::Number(by)) if wide && matches!(operation, op::ADD | op::SUB) => {
                moved(insn.to, address, by, operation == op::SUB)?
            }
            (Reg::Number(by), address) if wide && operation == op::ADD => {
                moved(insn.from, address, by, false)?
            }
            (Reg::Number(_), _) | (_, Reg::Number(_)) => {
                let text = format!(
                    "R{} pointer arithmetic with this operator prohibited",
                    insn.to
                );
                return refuse(Errno::EACCES, text);
            }
            _ => {
                let text = format!("R{} pointer {{+,-}} pointer prohibited", insn.to);
                return refuse(Errno::EACCES, text);
            }
        };
        Ok(())
    }

    /// The states after a jump that compares: that it was not made, and that it was. One that
    /// cannot be is left out.
    fn branch(&self, state: &State, insn: Insn) -> Result<(Option<State>, Option<State>), Refusal> {
        let (operation, wide) = (insn.operation(), insn.class() == class::JMP);
        if operation > op::JSLE
            || insn.by_register() && insn.imm != 0
            || !insn.by_register() && insn.from != 0
        {
            return unknown(insn);
        }
        let value = has(state, insn.to)?;
        let operand = if insn.by_register() {
            has(state, insn.from)?
        } else {
            Reg::Number(Scalar::exact(insn.constant()))
        };
        let (Reg::Number(a), Reg::Number(b)) = (value, operand) else {
            let equal = matches!(operation, op::JEQ | op::JNE);
            let zero = matches!(operand, Reg::Number(number) if number.value() == Some(0));
            if !wide || !equal || !zero {
                let text = format!("R{} pointer comparison prohibited", insn.to);
                return refuse(Errno::EACCES, text);
            }
            // Compared with 0: only a value of a map may not be there.
            let there = match value {
                Reg::Maybe { map, id } | Reg::MaybeMap { map, id } => {
                    let all = |now: Reg| {
                        let mut state = state.clone();
                        state.each(|reg| {
                            let same = matches!(
                                reg,
                                Reg::Maybe { id: other, .. } | Reg::MaybeMap { id: other, .. }
                                    if *other == id
                            );
                            if same {
                                *reg = now;
                            }
                            same
                        });
                        Some(state)
                    };
                    let found = if matches!(value, Reg::MaybeMap { .. }) {
                        Reg::Map(map)
                    } else {
                        Reg::Item {
                            map,
                            low: 0,
                            high: 0,
                        }
                    };
                    (all(found), all(Reg::Number(Scalar::exact(0))))
                }
                _ => (Some(state.clone()), None),
            };
            let (found, none) = there;
            return Ok(if operation == op::JEQ {
                (found, none)
            } else {
                (none, found)
            });
        };
        let when = |made: bool| {
            let (x, y) = Scalar::compared(operation, wide, made, a, b)?;
            let mut state = state.clone();
            state.registers[insn.to] = Reg::Number(x);
            if insn.by_register() {
                state.registers[insn.from] = Reg::Number(y);
            }
            // What is found out of a number is so of its copies.
            for known in [x, y].into_iter().filter(|known| known.id != 0) {
                state.each(|reg| {
                    let same = matches!(reg, Reg::Number(number) if number.id == known.id);
                    if same {
                        *reg = Reg::Number(known);
                    }
                    same
                });
            }
            Some(state)
        };
        Ok((when(false), when(true)))
    }

    fn exit(&self, state: &State) -> Result<(), Refusal> {
        let Reg::Number(value) = has(state, 0)? else {
            return refuse(Errno::EACCES, "R0 leaks addr as return value");
        };
        let Some(most) = self.kind.most() else {
            return Ok(());
        };
        if value.max > most {
            let text = format!(
                "At program exit the register R0 has unknown scalar value should have been in [0, {most}]"
            );
            return refuse(Errno::EINVAL, text);
        }
        Ok(())
    }

    /// The bytes the register `register` has the address of: `size` of them, which the helper
    /// reads, or writes when `write`.
    fn memory(
        &self,
        state: &mut State,
        register: usize,
        size: usize,
        exact: bool,
        write: bool,
    ) -> Result<(), Refusal> {
        let value = has(state, register)?;
        let Reg::Stack(at) = value else {
            return self.item(register, value, 0, size, write);
        };
        let start = usize::try_from(at + STACK as i64).ok();
        let Some(start) = start.filter(|start| start + size <= STACK) else {
            let text = format!("invalid indirect access to stack R{register} off={at} size={size}");
            return refuse(Errno::EACCES, text);
        };
        for byte in start..start + size {
            let (slot, bit) = (byte / 8, 1_u8 << (byte % 8));
            let written = match state.stack[slot] {
                Slot::Bytes(written) => written & bit != 0,
                Slot::Kept(kept) => matches!(kept, Reg::Number(_)),
            };
            if write && exact {
                let before = match state.stack[slot] {
                    Slot::Bytes(written) => written,
                    Slot::Kept(Reg::Number(_)) => 0xff,
                    Slot::Kept(_) => 0,
                };
                Rc::make_mut(&mut state.stack)[slot] = Slot::Bytes(before | bit);
            } else if !written {
                let text =
                    format!("invalid indirect read from stack R{register} off {at} size {size}");
                return refuse(Errno::EACCES, text);
            } else if write {
                Rc::make_mut(&mut state.stack)[slot] = Slot::Bytes(0xff);
            }
        }
        Ok(())
    }

    fn map(&self, state: &State, register: usize) -> Result<usize, Refusal> {
        match has(state, register)? {
            Reg::Map(map) => Ok(map),
            other => {
                let what = named(other);
                refuse(
                    Errno::EACCES,
                    format!("R{register} type={what} expected=map_ptr"),
                )
            }
        }
    }

    fn call(&mut self, state: &mut State, id: i32) -> Result<(), Refusal> {
        let mut result = Reg::Number(Scalar::ANY);
        if !self.kind.calls(id) {
            return refuse(
                Errno::EINVAL,
                format!("program of this type cannot use helper #{id}"),
            );
        }
        match id {
            helper::MAP_LOOKUP | helper::MAP_UPDATE | helper::MAP_DELETE => {
                let map = self.map(state, 1)?;
                let shape = self.shapes[map];
                self.memory(state, 2, shape.key as usize, true, false)?;
                if id != helper::MAP_LOOKUP && shape.flags & flag::RDONLY_PROG != 0 {
                    return refuse(Errno::EACCES, "write into map forbidden");
                }
                if id == helper::MAP_UPDATE {
                    self.memory(state, 3, shape.value as usize, true, false)?;
                    number(state, 4)?;
                }
                let inner = self.inner.get(map).copied().flatten();
                if inner.is_some() && id != helper::MAP_LOOKUP {
                    let raw = shape.kind.raw();
                    let text = format!("cannot pass map_type {raw} into func #{id}");
                    return refuse(Errno::EINVAL, text);
                }
                if id == helper::MAP_LOOKUP {
                    let id = self.fresh();
                    result = match inner {
                        Some(map) => Reg::MaybeMap { map, id },
                        None => Reg::Maybe { map, id },
                    };
                }
            }
            helper::SKB_LOAD_BYTES => {
                if has(state, 1)? != Reg::Context(0) {
                    return refuse(Errno::EACCES, "R1 type expected=ctx");
                }
                number(state, 2)?;
                let size = number(state, 4)?;
                if size.min == 0 {
                    return refuse(Errno::EACCES, "R4 invalid zero-sized read");
                }
                if size.max >= FAR.cast_unsigned() {
                    let text =
                        "R4 unbounded memory access, use 'var &= const' or 'if (var < const)'";
                    return refuse(Errno::EACCES, text);
                }
                let exact = size.value().is_some();
                let most = usize::try_from(size.max).unwrap_or(usize::MAX);
                self.memory(state, 3, most, exact, true)?;
            }
            helper::KTIME | helper::KTIME_BOOT if !self.gpl => {
                let text = "cannot call GPL-restricted function from non-GPL compatible program";
                return refuse(Errno::EINVAL, text);
            }
            helper::RANDOM | helper::PROCESSOR => result = Reg::Number(Scalar::of_size(4)),
            _ => {}
        }
        called(state, Scalar::ANY);
        state.registers[0] = result;
        Ok(())
    }
}

/// After a call: a result, and nothing in the registers for arguments.
fn called(state: &mut State, result: Scalar) {
    state.registers[0] = Reg::Number(result);
    state.registers[1..6].fill(Reg::Unset);
}

fn unknown<T>(insn: Insn) -> Result<T, Refusal> {
    refuse(Errno::EINVAL, format!("unknown opcode {:02x}", insn.code))
}

fn writable(register: usize) -> Result<(), Refusal> {
    if register == FRAME {
        return refuse(Errno::EACCES, "frame pointer is read only");
    }
    Ok(())
}

fn has(state: &State, register: usize) -> Result<Reg, Refusal> {
    match state.registers[register] {
        Reg::Unset => refuse(Errno::EACCES, format!("R{register} !read_ok")),
        value => Ok(value),
    }
}

fn number(state: &State, register: usize) -> Result<Scalar, Refusal> {
    match has(state, register)? {
        Reg::Number(number) => Ok(number),
        other => {
            let what = named(other);
            refuse(
                Errno::EACCES,
                format!("R{register} type={what} expected=scalar"),
            )
        }
    }
}

fn named(value: Reg) -> &'static str {
    match value {
        Reg::Unset => "?",
        Reg::Number(_) => "scalar",
        Reg::Context(_) => "ctx",
        Reg::Stack(_) => "fp",
        Reg::Map(_) => "map_ptr",
        Reg::Item { .. } => "map_value",
        Reg::Maybe { .. } => "map_value_or_null",
        Reg::MaybeMap { .. } => "map_ptr_or_null",
    }
}

/// The eight bytes of the stack that the `size` bytes at `at` are in, and which of them.
fn on_stack(register: usize, at: i64, size: usize) -> Result<(usize, u8), Refusal> {
    let start = usize::try_from(at + STACK as i64).ok();
    let Some(start) = start.filter(|start| start + size <= STACK) else {
        let text = format!("invalid stack access off={at} size={size} by R{register}");
        return refuse(Errno::EACCES, text);
    };
    if !start.is_multiple_of(size) {
        let text = format!("misaligned stack access off {at} size {size}");
        return refuse(Errno::EACCES, text);
    }
    Ok((start / 8, u8::MAX >> (8 - size) << (start % 8)))
}

/// The address `value` moved by a number, back when `back`.
fn moved(register: usize, value: Reg, by: Scalar, back: bool) -> Result<Reg, Refusal> {
    let (mut least, mut most) = (by.least, by.most);
    if !(-FAR < least && most < FAR) {
        let what = named(value);
        let text = format!(
            "math between {what} pointer and register with unbounded min or max value is not allowed (R{register})"
        );
        return refuse(Errno::EACCES, text);
    }
    if back {
        (least, most) = (-most, -least);
    }
    let near = |at: i64| -FAR < at && at < FAR;
    let moved = match value {
        Reg::Item { map, low, high } => Reg::Item {
            map,
            low: low + least,
            high: high + most,
        },
        Reg::Stack(at) if least == most => Reg::Stack(at + least),
        Reg::Context(at) if least == most => Reg::Context(at + least),
        Reg::Maybe { .. } => {
            let text = format!(
                "R{register} pointer arithmetic on map_value_or_null prohibited, null-check it first"
            );
            return refuse(Errno::EACCES, text);
        }
        _ => {
            let what = named(value);
            return refuse(
                Errno::EACCES,
                format!("R{register} variable access to {what} prohibited"),
            );
        }
    };
    let inside = match moved {
        Reg::Item { low, high, .. } => near(low) && near(high),
        Reg::Stack(at) | Reg::Context(at) => near(at),
        _ => false,
    };
    if !inside {
        let what = named(value);
        return refuse(
            Errno::EACCES,
            format!("value makes {what} pointer be out of bounds"),
        );
    }
    Ok(moved)
}
