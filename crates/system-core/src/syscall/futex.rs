//! `futex` wait and wake queues for runners that cannot use `memory.atomic.wait`.
//!
//! The kernel cannot read guest memory, so each address argument is a `nuriteo_futex_word`:
//! the guest address that names the queue and the word's value as the runner read it. A wait
//! compares that value with `val` and fails with `EAGAIN` on a mismatch. The comparison is
//! only as fresh as the runner's read: a store and `FUTEX_WAKE` by another task that reach the
//! kernel after the runner read the word but before its wait would be lost. A runner closes
//! the gap by reading the word and submitting the wait without letting another task of the
//! same address space store and wake in between, as a runner that schedules its threads on one
//! worker does. Threads that share wasm memory use `memory.atomic.wait` instead.
//!
//! Queues are per process: `FUTEX_PRIVATE_FLAG` changes nothing because processes share no
//! memory.

use std::collections::{BTreeMap, VecDeque};

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{Errno, FutexArgs, FutexTimeout, NuriteoFutexWord, Timespec, futex};
use crate::wait::{FutexKey, WaitKey};

/// Bits that select the clock and the key scope rather than the operation.
const OPTIONS: u32 = futex::FUTEX_PRIVATE_FLAG | futex::FUTEX_CLOCK_REALTIME;
/// `FUTEX_BITSET_MATCH_ANY`: the bitset plain waits and wakes use.
const ANY: u32 = u32::MAX;

#[derive(Debug, Clone, Copy)]
struct Waiter {
    token: u64,
    bitset: u32,
    woken: bool,
}

/// Waiters by futex word, in arrival order, and the word each waiting call is queued on.
#[derive(Debug, Default)]
pub(crate) struct Futexes {
    queues: BTreeMap<FutexKey, VecDeque<Waiter>>,
    keys: BTreeMap<u64, FutexKey>,
    next_token: u64,
}

impl Futexes {
    fn enqueue(&mut self, key: FutexKey, bitset: u32) -> u64 {
        self.next_token += 1;
        let token = self.next_token;
        self.queues.entry(key).or_default().push_back(Waiter {
            token,
            bitset,
            woken: false,
        });
        self.keys.insert(token, key);
        token
    }

    /// Removes a waiter, returning whether it was woken.
    fn remove(&mut self, token: u64) -> Option<bool> {
        let key = self.keys.remove(&token)?;
        let queue = self.queues.get_mut(&key).expect("keyed waiters are queued");
        let index = queue
            .iter()
            .position(|waiter| waiter.token == token)
            .expect("keyed waiters are queued");
        let waiter = queue.remove(index).expect("index in range");
        if queue.is_empty() {
            self.queues.remove(&key);
        }
        Some(waiter.woken)
    }

    /// Marks up to `count` waiting waiters on `key` whose bitset meets `bitset` woken, skipping
    /// waiters whose call is gone; `live` says whether a token's call is still parked.
    fn wake(&mut self, key: FutexKey, count: u32, bitset: u32, live: impl Fn(u64) -> bool) -> u32 {
        let Some(queue) = self.queues.get_mut(&key) else {
            return 0;
        };
        let dead: Vec<u64> = queue
            .iter()
            .filter(|waiter| !live(waiter.token))
            .map(|waiter| waiter.token)
            .collect();
        let mut woken = 0;
        for waiter in queue.iter_mut() {
            if woken == count {
                break;
            }
            if !waiter.woken && waiter.bitset & bitset != 0 && !dead.contains(&waiter.token) {
                waiter.woken = true;
                woken += 1;
            }
        }
        for token in dead {
            self.remove(token);
        }
        woken
    }

    /// Moves up to `count` waiters that are still waiting from `from` to `to`.
    fn requeue(&mut self, from: FutexKey, to: FutexKey, count: u32) -> u32 {
        let Some(queue) = self.queues.get_mut(&from) else {
            return 0;
        };
        let mut moved = Vec::new();
        queue.retain(|waiter| {
            if waiter.woken || moved.len() == count as usize {
                return true;
            }
            moved.push(*waiter);
            false
        });
        if queue.is_empty() {
            self.queues.remove(&from);
        }
        for waiter in &moved {
            self.keys.insert(waiter.token, to);
        }
        let total = u32::try_from(moved.len()).expect("at most count");
        self.queues.entry(to).or_default().extend(moved);
        total
    }
}

impl Cx<'_> {
    pub(super) fn futex(&mut self, a: FutexArgs) -> CallResult {
        if let Some(token) = self.state.futex {
            return self.futex_rewait(token);
        }
        let command = a.futex_op.cast_unsigned() & !OPTIONS;
        let realtime = a.futex_op.cast_unsigned() & futex::FUTEX_CLOCK_REALTIME != 0;
        if realtime && !matches!(command, futex::FUTEX_WAIT | futex::FUTEX_WAIT_BITSET) {
            return Err(Errno::ENOSYS.into());
        }
        let key = self.futex_key(a.uaddr)?;
        match command {
            futex::FUTEX_WAIT | futex::FUTEX_WAIT_BITSET => {
                let absolute = command == futex::FUTEX_WAIT_BITSET;
                let bitset = if absolute { a.val3 } else { ANY };
                self.futex_deadline(a.timeout, absolute, realtime)?;
                self.futex_wait(key, a.uaddr.value, a.val, bitset)
            }
            futex::FUTEX_WAKE => Ok(self.futex_wake(key, a.val, ANY)?),
            futex::FUTEX_WAKE_BITSET => Ok(self.futex_wake(key, a.val, a.val3)?),
            futex::FUTEX_REQUEUE | futex::FUTEX_CMP_REQUEUE => {
                let FutexTimeout::Value(moving) = a.timeout else {
                    unreachable!("the decoder reads val2 for requeues")
                };
                let expected = (command == futex::FUTEX_CMP_REQUEUE).then_some(a.val3);
                let target = self.futex_key(a.uaddr2.ok_or(Errno::EFAULT)?)?;
                Ok(self.futex_requeue(key, a.uaddr, target, a.val, moving, expected)?)
            }
            _ => Err(Errno::ENOSYS.into()),
        }
    }

    /// The queue a word names; Linux requires 4-byte alignment.
    fn futex_key(&self, word: NuriteoFutexWord) -> Result<FutexKey, Errno> {
        if !word.addr.is_multiple_of(4) {
            return Err(Errno::EINVAL);
        }
        Ok(FutexKey {
            pid: self.pid,
            addr: word.addr,
        })
    }

    /// Fixes the deadline of a wait on its first attempt: `timeout` is relative for
    /// `FUTEX_WAIT` and absolute for `FUTEX_WAIT_BITSET`.
    fn futex_deadline(
        &mut self,
        timeout: FutexTimeout,
        absolute: bool,
        realtime: bool,
    ) -> Result<(), Errno> {
        let timeout = match timeout {
            FutexTimeout::At(time) => crate::time::valid(time)?,
            FutexTimeout::Forever => return Ok(()),
            FutexTimeout::Value(_) | FutexTimeout::Unused => {
                unreachable!("the decoder reads a timespec for waits")
            }
        };
        if absolute {
            self.state.deadline = Some(self.monotonic_deadline(timeout, realtime));
        } else {
            self.deadline(Some(timeout));
        }
        Ok(())
    }

    fn futex_wait(&mut self, key: FutexKey, seen: u32, expected: u32, bitset: u32) -> CallResult {
        if bitset == 0 {
            return Err(Errno::EINVAL.into());
        }
        if seen != expected {
            return Err(Errno::EAGAIN.into());
        }
        if self.expired() {
            return Err(Errno::ETIMEDOUT.into());
        }
        self.state.futex = Some(self.futexes.enqueue(key, bitset));
        Err(Stop::Block(vec![WaitKey::Futex(key)]))
    }

    /// The monotonic deadline of an absolute wait on the monotonic or realtime clock.
    fn monotonic_deadline(&self, at: Timespec, realtime: bool) -> Timespec {
        if !realtime {
            return at;
        }
        let ahead = crate::time::remaining(at, self.host.now());
        crate::time::add(self.host.monotonic(), ahead)
    }

    /// A parked wait running again: woken, interrupted, timed out, or still waiting.
    fn futex_rewait(&mut self, token: u64) -> CallResult {
        let Some(key) = self.futexes.keys.get(&token).copied() else {
            return Ok(0);
        };
        let woken = self
            .futexes
            .queues
            .get(&key)
            .and_then(|queue| queue.iter().find(|waiter| waiter.token == token))
            .is_some_and(|waiter| waiter.woken);
        if woken {
            self.futexes.remove(token);
            self.state.futex = None;
            return Ok(0);
        }
        if self.state.interrupted {
            self.futexes.remove(token);
            self.state.futex = None;
            return Err(Stop::Block(Vec::new()));
        }
        if self.expired() {
            self.futexes.remove(token);
            self.state.futex = None;
            return Err(Errno::ETIMEDOUT.into());
        }
        Err(Stop::Block(vec![WaitKey::Futex(key)]))
    }

    fn futex_wake(&mut self, key: FutexKey, count: u32, bitset: u32) -> SysResult {
        if bitset == 0 {
            return Err(Errno::EINVAL);
        }
        let waits = &*self.waits;
        let woken = self
            .futexes
            .wake(key, count, bitset, |token| waits.holds_futex(token));
        if woken > 0 {
            self.woken.push(WaitKey::Futex(key));
        }
        Ok(i64::from(woken))
    }

    fn futex_requeue(
        &mut self,
        key: FutexKey,
        word: NuriteoFutexWord,
        target: FutexKey,
        waking: u32,
        moving: u32,
        expected: Option<u32>,
    ) -> SysResult {
        if moving.cast_signed() < 0 || waking.cast_signed() < 0 {
            return Err(Errno::EINVAL);
        }
        if expected.is_some_and(|expected| expected != word.value) {
            return Err(Errno::EAGAIN);
        }
        let woken = self.futex_wake(key, waking, ANY)?;
        let moved = self.futexes.requeue(key, target, moving);
        if moved > 0 {
            self.woken.push(WaitKey::Futex(key));
        }
        Ok(woken + i64::from(moved))
    }
}
