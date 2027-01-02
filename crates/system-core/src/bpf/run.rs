//! Runs a program that [`super::verify`] let through.
//!
//! An address is not a number here but says what it is an address of, so there is none to make
//! up, and every access is of bytes that were looked for and found. What may not be done ends
//! the program, and so does too long a run: a mistake of the verifier is a refusal and nothing
//! that hurts the kernel.

use std::rc::Rc;

use super::insn::{
    FRAME, Insn, LOAD_64, PSEUDO_MAP_FD, PSEUDO_MAP_VALUE, REGISTERS, STACK, atomic, class,
    compute, compute_32, holds, low, mode, op, ordered, sign_extended,
};
use super::map::{Item, Map};
use super::verify::FOLLOWED;
use super::{Program, helper};

/// What a program runs with.
pub(crate) struct Env<'a> {
    pub(crate) context: &'a mut [u8],
    /// The bytes the loads from a packet read.
    pub(crate) packet: &'a [u8],
    /// Nanoseconds since the start.
    pub(crate) now: u64,
    pub(crate) cpu: usize,
    /// The group of the caller in the high half and its user in the low.
    pub(crate) user: u64,
    pub(crate) random: &'a mut dyn FnMut() -> u32,
}

/// A program did what it may not, or did not end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Fault;

#[derive(Debug, Clone)]
enum Value {
    Number(u64),
    Context(i64),
    Stack(i64),
    Map(Rc<Map>),
    Item(Item, i64),
}

struct Machine<'a, 'b> {
    program: &'a Program,
    env: &'a mut Env<'b>,
    registers: [Value; REGISTERS],
    stack: [u8; STACK],
    /// The addresses that were put on the stack, where there is 0 in their place.
    kept: Vec<(usize, Value)>,
}

/// `size` bytes at `at`, as far as `bytes` has them.
fn part(bytes: &[u8], at: i64, size: usize) -> Result<&[u8], Fault> {
    let start = usize::try_from(at).map_err(|_| Fault)?;
    let end = start.checked_add(size).ok_or(Fault)?;
    bytes.get(start..end).ok_or(Fault)
}

fn part_mut(bytes: &mut [u8], at: i64, size: usize) -> Result<&mut [u8], Fault> {
    let start = usize::try_from(at).map_err(|_| Fault)?;
    let end = start.checked_add(size).ok_or(Fault)?;
    bytes.get_mut(start..end).ok_or(Fault)
}

fn word(bytes: &[u8]) -> u64 {
    let mut word = [0; 8];
    word[..bytes.len()].copy_from_slice(bytes);
    u64::from_le_bytes(word)
}

impl Item {
    fn read(&self, at: i64, size: usize) -> Result<Vec<u8>, Fault> {
        let bytes = self.bytes.borrow();
        let own = bytes.get(self.start..self.start + self.size).ok_or(Fault)?;
        part(own, at, size).map(<[u8]>::to_vec)
    }

    fn load(&self, at: i64, size: usize) -> Result<u64, Fault> {
        let bytes = self.bytes.borrow();
        let own = bytes.get(self.start..self.start + self.size).ok_or(Fault)?;
        part(own, at, size).map(word)
    }

    fn write(&self, at: i64, data: &[u8]) -> Result<(), Fault> {
        let mut bytes = self.bytes.borrow_mut();
        let own = bytes.get_mut(self.start..self.start + self.size);
        part_mut(own.ok_or(Fault)?, at, data.len())?.copy_from_slice(data);
        Ok(())
    }
}

const TOP: i64 = STACK as i64;

/// Runs `program` and gives what it returns.
///
/// # Errors
/// [`Fault`] when it does what it may not.
pub(crate) fn run(program: &Program, env: &mut Env<'_>) -> Result<u64, Fault> {
    let mut registers = [const { Value::Number(0) }; REGISTERS];
    registers[1] = Value::Context(0);
    registers[FRAME] = Value::Stack(0);
    let mut machine = Machine {
        program,
        env,
        registers,
        stack: [0; STACK],
        kept: Vec::new(),
    };
    let mut pc = 0;
    // As many as the verifier followed: no way is longer.
    for _ in 0..=FOLLOWED {
        match machine.step(pc)? {
            Some(next) => pc = next,
            None => return machine.number(0),
        }
    }
    Err(Fault)
}

impl Machine<'_, '_> {
    /// Does the instruction at `pc`, and says which is next.
    fn step(&mut self, pc: usize) -> Result<Option<usize>, Fault> {
        let insn = *self.program.insns.get(pc).ok_or(Fault)?;
        if insn.to >= REGISTERS || insn.from >= REGISTERS {
            return Err(Fault);
        }
        let off = i64::from(insn.off);
        match insn.class() {
            class::LD if insn.code == LOAD_64 => {
                self.registers[insn.to] = self.load_64(pc, insn)?;
                return Ok(Some(pc + 2));
            }
            class::LD => {
                let by = if insn.mode() == mode::IND {
                    low(self.number(insn.from)?)
                } else {
                    0
                };
                // Past the end of the packet the program is over, with 0.
                let at = i64::from(insn.imm) + i64::from(by);
                let Ok(bytes) = part(self.env.packet, at, insn.size()) else {
                    self.registers[0] = Value::Number(0);
                    return Ok(None);
                };
                let value = bytes
                    .iter()
                    .fold(0, |all, byte| all << 8 | u64::from(*byte));
                self.registers[0] = Value::Number(value);
            }
            class::LDX => self.registers[insn.to] = self.load(insn.from, off, insn.size())?,
            class::ST => self.store(insn.to, off, insn.size(), Value::Number(insn.constant()))?,
            class::STX if insn.mode() == mode::ATOMIC => self.atomic(insn)?,
            class::STX => {
                self.store(insn.to, off, insn.size(), self.registers[insn.from].clone())?;
            }
            class::ALU | class::ALU64 => self.arithmetic(insn)?,
            _ => match insn.operation() {
                op::CALL => self.call(insn.imm)?,
                op::EXIT => return Ok(None),
                op::JA => return insn.target(pc).map(Some).ok_or(Fault),
                _ if self.jumps(insn)? => return insn.target(pc).map(Some).ok_or(Fault),
                _ => {}
            },
        }
        Ok(Some(pc + 1))
    }

    fn number(&self, register: usize) -> Result<u64, Fault> {
        match self.registers[register] {
            Value::Number(number) => Ok(number),
            _ => Err(Fault),
        }
    }

    fn load_64(&self, pc: usize, insn: Insn) -> Result<Value, Fault> {
        let second = self.program.insns.get(pc + 1).ok_or(Fault)?;
        let found = self.program.refs.get(pc).copied().flatten();
        let map = || {
            found
                .and_then(|found| self.program.maps.get(found.map))
                .ok_or(Fault)
        };
        Ok(match insn.from {
            0 => {
                let high = u64::from(second.imm.cast_unsigned());
                Value::Number(high << 32 | u64::from(insn.imm.cast_unsigned()))
            }
            PSEUDO_MAP_FD => Value::Map(Rc::clone(map()?)),
            PSEUDO_MAP_VALUE => {
                let item = map()?.find(&[0; 4], self.env.cpu).ok_or(Fault)?;
                Value::Item(item, i64::from(found.ok_or(Fault)?.offset))
            }
            _ => return Err(Fault),
        })
    }

    fn load(&self, register: usize, off: i64, size: usize) -> Result<Value, Fault> {
        Ok(Value::Number(match &self.registers[register] {
            Value::Stack(at) => {
                let at = at + off + TOP;
                if let Some((_, kept)) = self.kept.iter().find(|(slot, _)| *slot as i64 == at)
                    && size == 8
                {
                    return Ok(kept.clone());
                }
                word(part(&self.stack, at, size)?)
            }
            Value::Context(at) => word(part(self.env.context, at + off, size)?),
            Value::Item(item, at) => item.load(at + off, size)?,
            Value::Number(_) | Value::Map(_) => return Err(Fault),
        }))
    }

    fn store(&mut self, register: usize, off: i64, size: usize, value: Value) -> Result<(), Fault> {
        let number = match value {
            Value::Number(number) => number,
            // An address goes to the stack, whole.
            _ if size == 8 && matches!(self.registers[register], Value::Stack(_)) => 0,
            _ => return Err(Fault),
        };
        let bytes = number.to_le_bytes();
        self.write(register, off, &bytes[..size])?;
        if let (Value::Stack(at), false) =
            (&self.registers[register], matches!(value, Value::Number(_)))
        {
            let slot = usize::try_from(at + off + TOP).map_err(|_| Fault)?;
            self.kept.push((slot, value));
        }
        Ok(())
    }

    /// Puts `data` where the register has the address of.
    fn write(&mut self, register: usize, off: i64, data: &[u8]) -> Result<(), Fault> {
        match &self.registers[register] {
            Value::Stack(at) => {
                let at = at + off + TOP;
                part_mut(&mut self.stack, at, data.len())?.copy_from_slice(data);
                let end = at + data.len() as i64;
                self.kept.retain(|(slot, _)| {
                    let slot = *slot as i64;
                    slot + 8 <= at || slot >= end
                });
                Ok(())
            }
            Value::Context(at) => {
                let (at, context) = (at + off, &mut *self.env.context);
                part_mut(context, at, data.len())?.copy_from_slice(data);
                Ok(())
            }
            Value::Item(item, at) => item.write(at + off, data),
            Value::Number(_) | Value::Map(_) => Err(Fault),
        }
    }

    /// The `size` bytes the register has the address of.
    fn bytes(&self, register: usize, size: usize) -> Result<Vec<u8>, Fault> {
        match &self.registers[register] {
            Value::Stack(at) => part(&self.stack, at + TOP, size).map(<[u8]>::to_vec),
            Value::Item(item, at) => item.read(*at, size),
            _ => Err(Fault),
        }
    }

    fn atomic(&mut self, insn: Insn) -> Result<(), Fault> {
        let (off, size) = (i64::from(insn.off), insn.size());
        let Value::Number(old) = self.load(insn.to, off, size)? else {
            return Err(Fault);
        };
        let by = self.number(insn.from)?;
        let mask = if size == 8 {
            u64::MAX
        } else {
            u64::from(u32::MAX)
        };
        let new = match insn.imm {
            atomic::XCHG => by,
            atomic::CMPXCHG if self.number(0)? & mask == old => by,
            atomic::CMPXCHG => old,
            // ADD, OR, AND and XOR are as in arithmetic.
            operation => compute((operation & 0xf0) as u8, old, by),
        };
        self.store(insn.to, off, size, Value::Number(new))?;
        if insn.imm == atomic::CMPXCHG {
            self.registers[0] = Value::Number(old);
        } else if insn.imm & atomic::FETCH != 0 {
            self.registers[insn.from] = Value::Number(old);
        }
        Ok(())
    }

    fn arithmetic(&mut self, insn: Insn) -> Result<(), Fault> {
        let (operation, wide) = (insn.operation(), insn.class() == class::ALU64);
        if operation == op::END {
            let value = ordered(self.number(insn.to)?, insn.imm, insn.by_register());
            self.registers[insn.to] = Value::Number(value);
            return Ok(());
        }
        let operand = if insn.by_register() {
            self.registers[insn.from].clone()
        } else {
            Value::Number(insn.constant())
        };
        if operation == op::MOV && wide {
            self.registers[insn.to] = operand;
            return Ok(());
        }
        let back = operation == op::SUB;
        let moves = wide && (back || operation == op::ADD);
        let moved = |at: i64, by: u64| {
            let by = by.cast_signed();
            let to = if back {
                at.checked_sub(by)
            } else {
                at.checked_add(by)
            };
            // Further than the verifier lets it go: nothing is there either.
            to.filter(|to| to.unsigned_abs() < 1 << 40).ok_or(Fault)
        };
        let result = match (&self.registers[insn.to], operand) {
            (_, Value::Number(b)) if operation == op::MOV => Value::Number(b & u64::from(u32::MAX)),
            (Value::Number(a), Value::Number(b)) if wide => {
                Value::Number(compute(operation, *a, b))
            }
            (Value::Number(a), Value::Number(b)) => Value::Number(compute_32(operation, *a, b)),
            (Value::Stack(at), Value::Number(by)) if moves => Value::Stack(moved(*at, by)?),
            (Value::Context(at), Value::Number(by)) if moves => Value::Context(moved(*at, by)?),
            (Value::Item(item, at), Value::Number(by)) if moves => {
                Value::Item(item.clone(), moved(*at, by)?)
            }
            (Value::Number(by), address) if moves && !back => match address {
                Value::Stack(at) => Value::Stack(moved(at, *by)?),
                Value::Context(at) => Value::Context(moved(at, *by)?),
                Value::Item(item, at) => Value::Item(item, moved(at, *by)?),
                _ => return Err(Fault),
            },
            _ => return Err(Fault),
        };
        self.registers[insn.to] = result;
        Ok(())
    }

    fn jumps(&self, insn: Insn) -> Result<bool, Fault> {
        let wide = insn.class() == class::JMP;
        let operand = if insn.by_register() {
            self.number(insn.from)?
        } else {
            insn.constant()
        };
        let value = match &self.registers[insn.to] {
            Value::Number(value) => *value,
            // An address is compared with 0, which it is not.
            _ if wide && operand == 0 => 1,
            _ => return Err(Fault),
        };
        Ok(if wide {
            holds(insn.operation(), value, operand)
        } else {
            holds(
                insn.operation(),
                sign_extended(value),
                sign_extended(operand),
            )
        })
    }

    fn call(&mut self, id: i32) -> Result<(), Fault> {
        let result = match id {
            helper::MAP_LOOKUP => {
                let (map, key) = self.key()?;
                if map.shape.kind.of_maps() {
                    self.registers[1..6].fill(Value::Number(0));
                    self.registers[0] = map.map(&key).map_or(Value::Number(0), Value::Map);
                    return Ok(());
                }
                let found = map.find(&key, self.env.cpu);
                found.map_or(Value::Number(0), |item| Value::Item(item, 0))
            }
            helper::MAP_UPDATE => {
                let (map, key) = self.key()?;
                let value = self.bytes(3, map.shape.value as usize)?;
                told(map.write(&key, &value, self.number(4)?, Some(self.env.cpu)))
            }
            helper::MAP_DELETE => {
                let (map, key) = self.key()?;
                told(map.remove(&key))
            }
            helper::SKB_LOAD_BYTES => {
                let (off, size) = (self.number(2)?, self.number(4)?);
                let (off, size) = (i64::from(low(off)), low(size) as usize);
                match part(self.env.packet, off, size) {
                    Ok(bytes) => {
                        let bytes = bytes.to_vec();
                        self.write(3, 0, &bytes)?;
                        Value::Number(0)
                    }
                    Err(Fault) => {
                        self.write(3, 0, &vec![0; size])?;
                        told(Err(crate::abi::Errno::EFAULT))
                    }
                }
            }
            helper::KTIME | helper::KTIME_BOOT => Value::Number(self.env.now),
            helper::RANDOM => Value::Number(u64::from((self.env.random)())),
            helper::PROCESSOR => Value::Number(self.env.cpu as u64),
            helper::USER => Value::Number(self.env.user),
            _ => return Err(Fault),
        };
        self.registers[1..6].fill(Value::Number(0));
        self.registers[0] = result;
        Ok(())
    }

    /// The map and the key a helper is given first.
    fn key(&self) -> Result<(Rc<Map>, Vec<u8>), Fault> {
        let Value::Map(map) = &self.registers[1] else {
            return Err(Fault);
        };
        Ok((Rc::clone(map), self.bytes(2, map.shape.key as usize)?))
    }
}

/// What a helper returns: 0, or an errno below it.
fn told(result: Result<(), crate::abi::Errno>) -> Value {
    Value::Number(match result {
        Ok(()) => 0,
        Err(errno) => (-i64::from(errno.as_raw())).cast_unsigned(),
    })
}
