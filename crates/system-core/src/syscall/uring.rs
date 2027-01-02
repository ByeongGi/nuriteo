//! io_uring: `io_uring_setup`, `io_uring_enter`, `io_uring_register`.
//!
//! The rings are in the program's memory, where its host reads and writes them; see
//! [`crate::file::uring`]. `io_uring_enter` is how entries get here and completions get back.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Cloexec, Errno, Fd, OpenFlags, Timespec, open};
use crate::file::uring::{
    Buffer, Cancel, Done, Files, Fixed, Group, MAX_ENTRIES, Restrictions, Ring, TAKEN_HEADER,
    entries, u32_at, u64_at,
};
use crate::file::{FdEntry, FileKind, OpenFile};
use crate::time;
use crate::wait::{Resume, WaitKey};

/// `IORING_REGISTER_*`.
const REGISTER_BUFFERS: u32 = 0;
const UNREGISTER_BUFFERS: u32 = 1;
const REGISTER_FILES: u32 = 2;
const UNREGISTER_FILES: u32 = 3;
const REGISTER_EVENTFD: u32 = 4;
const UNREGISTER_EVENTFD: u32 = 5;
const REGISTER_FILES_UPDATE: u32 = 6;
const REGISTER_EVENTFD_ASYNC: u32 = 7;
const REGISTER_RESTRICTIONS: u32 = 11;
const ENABLE_RINGS: u32 = 12;
const REGISTER_BUFFERS_UPDATE: u32 = 16;
const REGISTER_PBUF_RING: u32 = 22;
const UNREGISTER_PBUF_RING: u32 = 23;
const SYNC_CANCEL: u32 = 24;
const FILE_ALLOC_RANGE: u32 = 25;
const IOWQ_MAX_WORKERS: u32 = 19;
const PBUF_STATUS: u32 = 26;
/// What a host asks to find the rings of a descriptor: where they are, how large, how they were
/// set up with the version of what follows, the rings of buffers there are, and the registered
/// buffers.
const WHERE_RINGS: u32 = 0x100;
const WHERE_ENTRIES: u32 = 0x101;
const HOW_MANY: u32 = 0x102;
const HOW_SET_UP: u32 = 0x103;
const GROUP_ADDR: u32 = 0x104;
const GROUP_SIZE: u32 = 0x105;
const FIXED_ADDR: u32 = 0x106;
const FIXED_LENGTH: u32 = 0x107;
const GROUP_TAIL: u32 = 0x108;
/// What entries ask for that is done to a ring: buffers for a group, or back from it, closing a
/// registered file, giving one a descriptor, and a message to another ring.
const FEED: u32 = 0x110;
const WITHDRAW: u32 = 0x111;
const CLOSE_FILE: u32 = 0x112;
const INSTALL_FILE: u32 = 0x113;
const MESSAGE: u32 = 0x114;
/// Gives the task a place for the ring, or takes one away.
const ADD_RING: u32 = 0x115;
const REMOVE_RING: u32 = 0x116;
/// Has the eventfd count nothing for now, or count again.
const MUTE: u32 = 0x117;
/// Puts a file in any place among the registered ones that is free, and returns which.
const PLACE_FILE: u32 = 0x118;
/// Bytes of a file, of a registered buffer and of a provided one in what the host gives.
const FILE: usize = 16;
const FIXED: usize = 24;
const BUFFER: usize = 16;
/// Most buffers of a group: their ids have 16 bits.
const MAX_BUFFERS: usize = 1 << 16;
/// `IORING_SETUP_R_DISABLED`.
const DISABLED: u32 = 1 << 6;
/// `IORING_SETUP_SINGLE_ISSUER`.
const SINGLE_ISSUER: u32 = 1 << 12;
/// `IORING_SETUP_SQPOLL` and `IORING_SETUP_DEFER_TASKRUN`.
const SQPOLL: u32 = 1 << 1;
const DEFER_TASKRUN: u32 = 1 << 13;
/// The descriptors from here on are of the rings the task registered
/// (`IORING_REGISTER_RING_FDS`), by their places.
const REGISTERED: u32 = 0x5000_0000;
/// Rings a task can register, `IO_RINGFD_REG_MAX`.
const MAX_REGISTERED: usize = 16;

/// In what `io_uring_enter` returns: completions wait to be taken, and operations still run.
const WAITING: i64 = 1 << 32;
const RUNNING: i64 = 1 << 33;
/// There is no room for as much as a host gives at once: it is to take completions first, and
/// to look again with no entries.
const FULL: i64 = 1 << 34;
/// As much: a frame of half a MiB, of the shortest entries.
const AT_ONCE: (usize, usize) = (1 << 13, 16 << 20);

impl Cx<'_> {
    /// `io_uring_setup`: a ring of `sq_entries` submissions and `cq_entries` completions,
    /// which the host mapped at `ring_addr` and `sqes_addr` of the program's memory.
    pub(super) fn io_uring_setup(
        &mut self,
        sq_entries: u32,
        cq_entries: u32,
        ring_addr: i64,
        sqes_addr: i64,
        setup: u32,
    ) -> SysResult {
        let sized = |entries: u32, most: u32| entries.is_power_of_two() && entries <= most;
        if !sized(sq_entries, MAX_ENTRIES) || !sized(cq_entries, 2 * MAX_ENTRIES) {
            return Err(Errno::EINVAL);
        }
        let aligned = |addr: i64| addr > 0 && addr % 4096 == 0;
        if cq_entries < sq_entries || !aligned(ring_addr) || !aligned(sqes_addr) {
            return Err(Errno::EINVAL);
        }
        let ring = Ring {
            ring_addr: ring_addr.cast_unsigned(),
            sqes_addr: sqes_addr.cast_unsigned(),
            sq_entries,
            cq_entries,
            setup,
            enabled: setup & DISABLED == 0,
            issuer: (single(setup) && setup & DISABLED == 0).then_some(self.task),
            ..Ring::new(self.new_file_id(), &self.vfs.rings)
        };
        self.install(
            FileKind::Ring(Rc::new(RefCell::new(ring))),
            OpenFlags::from_bits(open::O_RDWR),
            Cloexec::Close,
        )
    }

    fn ring(&self, fd: Fd) -> Result<Rc<RefCell<Ring>>, Errno> {
        let file = match fd.as_u32().checked_sub(REGISTERED) {
            Some(place) => {
                let rings = self.tasks.task(self.task).map(|task| &task.rings);
                let held = rings.and_then(|rings| rings.get(place as usize)?.as_ref());
                Rc::clone(held.ok_or(Errno::EBADF)?)
            }
            None => self.file(fd)?,
        };
        match &file.kind {
            FileKind::Ring(ring) => Ok(Rc::clone(ring)),
            _ => Err(Errno::EOPNOTSUPP),
        }
    }

    /// The submitting half of `io_uring_enter`: takes the entries in `given`, which are
    /// started before it returns. Returns their number, with [`WAITING`], [`RUNNING`] and [`FULL`] for
    /// what the ring holds then. It is less than was given where the kernel keeps no more for
    /// the ring, and when it is none the call is `EBUSY` while there are completions to take,
    /// which makes room, and else `EAGAIN`. `ESTALE` when the host's address for the rings is not this
    /// ring's: the descriptor is of another ring than the one it remembers.
    pub(super) fn io_uring_enter(&mut self, fd: Fd, ring_addr: i64, given: &[u8]) -> CallResult {
        let ring = self.ring(fd)?;
        if ring.borrow().token() != ring_addr.cast_unsigned() {
            return Err(Errno::ESTALE.into());
        }
        if !ring.borrow().enabled {
            return Err(Errno::EBADFD.into());
        }
        let taken = match self.state.resume {
            Resume::Submitted { count } => count,
            _ => {
                let mut submitted = entries(given)?;
                if let Some(restrictions) = &ring.borrow().restrictions {
                    for entry in &mut submitted {
                        restrictions.apply(entry);
                    }
                }
                if !submitted.is_empty() {
                    if ring
                        .borrow()
                        .issuer
                        .is_some_and(|issuer| issuer != self.task)
                    {
                        return Err(Errno::EEXIST.into());
                    }
                    let count = {
                        let ring = ring.borrow();
                        submitted.truncate(ring.room_for(&submitted));
                        for entry in &mut submitted {
                            ring.charge(entry);
                        }
                        submitted.len()
                    };
                    if count == 0 {
                        let full = ring.borrow().done.is_empty();
                        let errno = if full { Errno::EAGAIN } else { Errno::EBUSY };
                        return Err(errno.into());
                    }
                    self.state.resume = Resume::Submitted { count };
                    let wait = ring.borrow().queues.id;
                    self.vfs
                        .uring
                        .starts
                        .push((self.task, Rc::clone(&ring), submitted));
                    // They are started when this returns; then it says what they came to.
                    return Err(Stop::Block(vec![WaitKey::Readable(wait)]));
                }
                0
            }
        };
        let ring = ring.borrow();
        let mut ret = count(taken);
        if !ring.done.is_empty() || ring.hungry {
            ret |= WAITING;
        }
        if ring.busy() > 0 {
            ret |= RUNNING;
        }
        if !ring.tally.fits(AT_ONCE.0, AT_ONCE.1) {
            ret |= FULL;
        }
        Ok(ret)
    }

    /// The collecting half: writes the completions there are to `out`, at most `room` of
    /// them, after waiting for `wanted`. Returns the bytes written.
    pub(super) fn uring_take(
        &mut self,
        fd: Fd,
        ring_addr: i64,
        want: i64,
        out: &mut [u8],
        timeout: Option<Timespec>,
    ) -> CallResult {
        if out.len() < TAKEN_HEADER {
            return Err(Errno::EINVAL.into());
        }
        self.swap_kept_mask();
        let ring = self.ring(fd)?;
        let mut ring = ring.borrow_mut();
        if ring.token() != ring_addr.cast_unsigned() {
            return Err(Errno::ESTALE.into());
        }
        if !ring.enabled {
            return Err(Errno::EBADFD.into());
        }
        // What is to run there runs in the task that submits.
        if ring.setup & DEFER_TASKRUN != 0 && ring.issuer.is_some_and(|issuer| issuer != self.task)
        {
            return Err(Errno::EEXIST.into());
        }
        let room = usize::try_from(want >> 32).map_err(|_| Errno::EINVAL)?;
        let wanted = usize::try_from(want & 0xffff_ffff)
            .expect("masked")
            .min(room);
        let timeout = timeout.map(time::valid).transpose()?;
        if let Some(span) = timeout
            && self.state.deadline.is_none()
        {
            self.state.deadline = Some(time::add(self.host.monotonic(), span));
        }
        if ring.done.len() < wanted && !ring.hungry && !ring.rung && !self.expired() {
            if self.state.interrupted {
                return Err(Errno::EINTR.into());
            }
            return Err(Stop::Block(vec![WaitKey::Readable(ring.queues.id)]));
        }
        ring.rung = false;
        let mut written = TAKEN_HEADER;
        let mut taken = 0;
        while taken < room
            && let Some(done) = ring.done.front()
            && written + done.len() <= out.len()
        {
            done.encode(&mut out[written..]);
            written += done.len();
            taken += 1;
            ring.done.pop_front();
        }
        // One that fits no such buffer is asked for again with a larger one.
        let needs = match ring.done.front() {
            Some(done) if taken == 0 && room > 0 => TAKEN_HEADER + done.len(),
            _ => 0,
        };
        let left = u32::try_from(ring.done.len()).unwrap_or(u32::MAX);
        let needs = u32::try_from(needs).expect("a completion fits a frame");
        out[..4].copy_from_slice(&ring.busy().to_le_bytes());
        out[4..8].copy_from_slice(&left.to_le_bytes());
        out[8..12].copy_from_slice(&needs.to_le_bytes());
        let hungry = u32::from(std::mem::take(&mut ring.hungry));
        out[12..16].copy_from_slice(&hungry.to_le_bytes());
        Ok(count(written))
    }

    /// `io_uring_register`. What Linux reads from the program's memory comes in `given`, as the
    /// host lays it out; the numbers from 0x100 are the host's own.
    #[allow(clippy::too_many_lines)]
    pub(super) fn io_uring_register(
        &mut self,
        fd: Fd,
        opcode: u32,
        value: i64,
        given: &[u8],
    ) -> CallResult {
        let ring = self.ring(fd)?;
        if let Some(restrictions) = &ring.borrow().restrictions
            && ring.borrow().enabled
            && opcode < WHERE_RINGS
            && !u8::try_from(opcode).is_ok_and(|opcode| restrictions.registers.contains(&opcode))
        {
            return Err(Errno::EACCES.into());
        }
        if opcode < WHERE_RINGS
            && ring
                .borrow()
                .issuer
                .is_some_and(|issuer| issuer != self.task)
        {
            return Err(Errno::EEXIST.into());
        }
        let low = (value & 0xffff_ffff) as u32;
        let high = (value >> 32) as u32;
        // What was registered with a tag posts a completion when it goes.
        let registers = matches!(
            opcode,
            REGISTER_FILES | REGISTER_FILES_UPDATE | REGISTER_BUFFERS | REGISTER_BUFFERS_UPDATE
        );
        if registers && !ring.borrow().has_room() {
            return Err(Errno::ENOMEM.into());
        }
        match opcode {
            REGISTER_EVENTFD | REGISTER_EVENTFD_ASYNC => {
                let file = self.file(Fd::from_raw(value))?;
                let FileKind::EventFd(eventfd) = &file.kind else {
                    return Err(Errno::EINVAL.into());
                };
                let mut ring = ring.borrow_mut();
                if ring.eventfd.is_some() {
                    return Err(Errno::EBUSY.into());
                }
                ring.eventfd = Some(Rc::clone(eventfd));
            }
            UNREGISTER_EVENTFD => {
                let taken = ring.borrow_mut().eventfd.take();
                taken.ok_or(Errno::ENXIO)?;
            }
            REGISTER_FILES => {
                if ring.borrow().files.is_some() {
                    return Err(Errno::EBUSY.into());
                }
                let count = given.len() / FILE;
                if count as u64 > self.proc().limits.nofile() {
                    return Err(Errno::EMFILE.into());
                }
                let mut files = Files {
                    slots: Vec::new(),
                    tags: Vec::new(),
                    range: (0, u32::try_from(count).map_err(|_| Errno::EINVAL)?),
                };
                for one in given.chunks_exact(FILE) {
                    let asked = u32_at(one, 0).cast_signed();
                    let file = match asked {
                        -1 => None,
                        fd => match self.to_register(fd) {
                            Ok(file) => Some(file),
                            Err(errno) => {
                                self.let_go(files.slots);
                                return Err(errno.into());
                            }
                        },
                    };
                    files.slots.push(file);
                    files.tags.push(u64_at(one, 8));
                }
                ring.borrow_mut().files = Some(files);
            }
            UNREGISTER_FILES => {
                let files = ring.borrow_mut().files.take().ok_or(Errno::ENXIO)?;
                for (slot, tag) in files.slots.iter().zip(&files.tags) {
                    if slot.is_some() {
                        self.post_tag(&ring, *tag);
                    }
                }
                self.let_go(files.slots);
            }
            REGISTER_FILES_UPDATE => {
                return self.update_files(&ring, low, given).map_err(Stop::from);
            }
            FILE_ALLOC_RANGE => {
                let mut ring = ring.borrow_mut();
                let files = ring.files.as_mut().ok_or(Errno::ENXIO)?;
                let end = low.checked_add(high).ok_or(Errno::EOVERFLOW)?;
                if end as usize > files.slots.len() {
                    return Err(Errno::EINVAL.into());
                }
                files.range = (low, end);
            }
            CLOSE_FILE => {
                let (old, tag) = {
                    let mut ring = ring.borrow_mut();
                    let files = ring.files.as_mut().ok_or(Errno::ENXIO)?;
                    let at = low as usize;
                    let old = files.slots.get_mut(at).ok_or(Errno::EINVAL)?.take();
                    (
                        old.ok_or(Errno::EBADF)?,
                        std::mem::take(&mut files.tags[at]),
                    )
                };
                self.sys().release(old);
                self.post_tag(&ring, tag);
            }
            INSTALL_FILE => {
                let file = ring.borrow().file(low)?;
                let cloexec = if high == 0 {
                    Cloexec::Keep
                } else {
                    Cloexec::Close
                };
                let limit = self.fd_limit();
                let entry = FdEntry { file, cloexec };
                let fd = self.proc_mut().fds.insert_lowest(entry, 0, limit)?;
                return Ok(i64::from(fd.as_u32()));
            }
            REGISTER_BUFFERS => {
                /// `IORING_MAX_REG_BUFFERS`.
                const MOST: usize = 1 << 14;
                if given.len() / FIXED > MOST {
                    return Err(Errno::EINVAL.into());
                }
                let mut ring = ring.borrow_mut();
                if ring.fixed.is_some() {
                    return Err(Errno::EBUSY.into());
                }
                ring.fixed = Some(given.chunks_exact(FIXED).map(fixed).collect());
                ring.version += 1;
            }
            UNREGISTER_BUFFERS => {
                let gone = ring.borrow_mut().fixed.take().ok_or(Errno::ENXIO)?;
                ring.borrow_mut().version += 1;
                for buffer in gone {
                    self.post_tag(&ring, buffer.tag);
                }
            }
            REGISTER_BUFFERS_UPDATE => {
                let mut gone = Vec::new();
                let mut count = 0;
                {
                    let mut ring = ring.borrow_mut();
                    let buffers = ring.fixed.as_mut().ok_or(Errno::ENXIO)?;
                    let asked = given.len() / FIXED;
                    let end = (low as usize).checked_add(asked).ok_or(Errno::EOVERFLOW)?;
                    let places = buffers.get_mut(low as usize..end).ok_or(Errno::EINVAL)?;
                    for (place, one) in places.iter_mut().zip(given.chunks_exact(FIXED)) {
                        gone.push(std::mem::replace(place, fixed(one)).tag);
                        count += 1;
                    }
                    ring.version += 1;
                }
                for tag in gone {
                    self.post_tag(&ring, tag);
                }
                return Ok(count);
            }
            REGISTER_RESTRICTIONS => {
                let mut ring = ring.borrow_mut();
                if ring.enabled {
                    return Err(Errno::EBADFD.into());
                }
                if ring.restrictions.is_some() {
                    return Err(Errno::EBUSY.into());
                }
                let mut asked = Restrictions::default();
                for one in given.chunks_exact(2) {
                    match one[0] {
                        0 => asked.registers.push(one[1]),
                        1 => asked.opcodes.push(one[1]),
                        2 => asked.flags_allowed = one[1],
                        3 => asked.flags_required = one[1],
                        _ => return Err(Errno::EINVAL.into()),
                    }
                }
                ring.restrictions = Some(asked);
            }
            ENABLE_RINGS => {
                let mut ring = ring.borrow_mut();
                if ring.enabled {
                    return Err(Errno::EBADFD.into());
                }
                ring.enabled = true;
                ring.issuer = single(ring.setup).then_some(self.task);
            }
            REGISTER_PBUF_RING => {
                if given.len() < 12 {
                    return Err(Errno::EINVAL.into());
                }
                let mut ring = ring.borrow_mut();
                let there = ring.groups.get(&low);
                if there.is_some_and(|group| group.ring.is_some() || !group.buffers.is_empty()) {
                    return Err(Errno::EEXIST.into());
                }
                if low > u32::from(u16::MAX) {
                    return Err(Errno::EINVAL.into());
                }
                ring.groups.remove(&low);
                ring.provide(low, std::iter::empty())?;
                if let Some(group) = ring.groups.get_mut(&low) {
                    group.ring = Some((u64_at(given, 0), u32_at(given, 8)));
                }
                ring.version += 1;
            }
            UNREGISTER_PBUF_RING => {
                let mut ring = ring.borrow_mut();
                let group = ring.groups.get(&low).ok_or(Errno::ENOENT)?;
                if group.ring.is_none() {
                    return Err(Errno::EINVAL.into());
                }
                ring.groups.remove(&low);
                ring.version += 1;
            }
            PBUF_STATUS => {
                let ring = ring.borrow();
                let group = ring.groups.get(&low).ok_or(Errno::ENOENT)?;
                group.ring.ok_or(Errno::EINVAL)?;
                return Ok(i64::from(group.taken & 0xffff));
            }
            SYNC_CANCEL => return self.cancel_now(&ring, value, given),
            FEED => {
                let tail;
                {
                    let mut ring = ring.borrow_mut();
                    if low > u32::from(u16::MAX) {
                        return Err(Errno::EINVAL.into());
                    }
                    let none = Group::default();
                    let group = ring.groups.get(&low).unwrap_or(&none);
                    // A group is a ring or a list, and only a ring is fed as one.
                    if group.ring.is_some() != (high & 1 != 0) {
                        return Err(Errno::EINVAL.into());
                    }
                    // Another thread's host may have told of some of them before.
                    let known = if high & 1 != 0 {
                        group.tail().wrapping_sub((high >> 16) as u16)
                    } else {
                        0
                    };
                    let given = given.get(usize::from(known) * BUFFER..).unwrap_or_default();
                    if group.buffers.len() + given.len() / BUFFER > MAX_BUFFERS {
                        return Err(Errno::EOVERFLOW.into());
                    }
                    let buffers = given.chunks_exact(BUFFER).map(|one| Buffer {
                        addr: u64_at(one, 0),
                        length: u32_at(one, 8),
                        id: (u32_at(one, 12) & 0xffff) as u16,
                    });
                    ring.provide(low, buffers)?;
                    let group = ring.groups.get(&low).filter(|_| high & 1 != 0);
                    tail = group.map_or(0, Group::tail);
                    ring.fed = true;
                }
                self.vfs.uring.fed.push(ring);
                return Ok(i64::from(tail));
            }
            WITHDRAW => {
                let mut ring = ring.borrow_mut();
                let group = ring.groups.get(&low).ok_or(Errno::ENOENT)?;
                if group.ring.is_some() {
                    return Err(Errno::EINVAL.into());
                }
                let count = group.buffers.len().min(high as usize);
                if count == 0 {
                    return Err(Errno::ENOENT.into());
                }
                ring.consume(low, count);
                return Ok(super::count(count));
            }
            MESSAGE => return self.ring_message(&ring, given).map_err(Stop::from),
            PLACE_FILE => {
                let file = self.to_register(low.cast_signed())?;
                let placed = ring.borrow_mut().place_file(u32::MAX - 1, file);
                return match placed {
                    Ok((at, _)) => Ok(i64::from(at)),
                    Err((errno, file)) => {
                        self.sys().release(file);
                        Err(errno.into())
                    }
                };
            }
            // Returns what the two were; 0 leaves one.
            IOWQ_MAX_WORKERS => {
                let workers = &mut ring.borrow_mut().workers;
                let before = *workers;
                if low != 0 {
                    workers.0 = low;
                }
                if high != 0 {
                    workers.1 = high & 0xffff;
                }
                return Ok(i64::from(before.0) | i64::from(before.1) << 32);
            }
            MUTE => ring.borrow_mut().muted = low != 0,
            WHERE_RINGS => return Ok(ring.borrow().ring_addr.cast_signed()),
            WHERE_ENTRIES => return Ok(ring.borrow().sqes_addr.cast_signed()),
            HOW_MANY => {
                let ring = ring.borrow();
                return Ok(i64::from(ring.sq_entries) | i64::from(ring.cq_entries) << 32);
            }
            HOW_SET_UP => {
                let ring = ring.borrow();
                return Ok(i64::from(ring.setup) | i64::from(ring.version) << 32);
            }
            GROUP_ADDR | GROUP_SIZE | GROUP_TAIL => {
                let ring = ring.borrow();
                let rings = |(group, held): (&u32, &Group)| Some((*group, held.ring?, held.tail()));
                let found = ring.groups.iter().filter_map(rings).nth(low as usize);
                let (group, (addr, entries), tail) = found.ok_or(Errno::ENOENT)?;
                return Ok(match opcode {
                    GROUP_ADDR => addr.cast_signed(),
                    GROUP_TAIL => i64::from(tail),
                    _ => i64::from(group) | i64::from(entries) << 32,
                });
            }
            ADD_RING => {
                let file = self.file(fd)?;
                let rings = &mut self.tasks.task_mut(self.task).ok_or(Errno::ESRCH)?.rings;
                rings.resize(MAX_REGISTERED, None);
                let place = match low {
                    u32::MAX => rings.iter().position(Option::is_none).ok_or(Errno::EBUSY)?,
                    asked => asked as usize,
                };
                let held = rings.get_mut(place).ok_or(Errno::EINVAL)?;
                if held.is_some() {
                    return Err(Errno::EBUSY.into());
                }
                *held = Some(file);
                return Ok(super::count(place));
            }
            REMOVE_RING => {
                let rings = &mut self.tasks.task_mut(self.task).ok_or(Errno::ESRCH)?.rings;
                let held = rings.get_mut(low as usize).ok_or(Errno::EINVAL)?.take();
                self.let_go(vec![held]);
            }
            FIXED_ADDR | FIXED_LENGTH => {
                let ring = ring.borrow();
                let buffers = ring.fixed.as_deref().unwrap_or_default();
                let buffer = buffers.get(low as usize).ok_or(Errno::ENOENT)?;
                return Ok(if opcode == FIXED_ADDR {
                    buffer.addr.cast_signed()
                } else {
                    buffer.length.cast_signed()
                });
            }
            _ => return Err(Errno::EINVAL.into()),
        }
        Ok(0)
    }

    /// The file `fd` is, unless it is an io_uring, which none holds.
    fn to_register(&self, fd: i32) -> Result<Rc<OpenFile>, Errno> {
        let file = self.file(Fd::from_raw(i64::from(fd)))?;
        match file.kind {
            FileKind::Ring(_) => Err(Errno::EBADF),
            _ => Ok(file),
        }
    }

    fn let_go(&mut self, files: Vec<Option<Rc<OpenFile>>>) {
        for file in files.into_iter().flatten() {
            self.sys().release(file);
        }
    }

    /// The completion that says that what was registered with `tag` is let go.
    fn post_tag(&mut self, ring: &Rc<RefCell<Ring>>, tag: u64) {
        if tag != 0 {
            let done = Done {
                user_data: tag,
                ..Done::default()
            };
            ring.borrow_mut().post(done, true, self.woken);
            self.vfs.uring.fed.push(Rc::clone(ring));
        }
    }

    /// Sets registered files from `from` on: -1 takes one away and -2 leaves it. Returns how
    /// many it came to, and the error only when that is none.
    fn update_files(&mut self, ring: &Rc<RefCell<Ring>>, from: u32, given: &[u8]) -> SysResult {
        const SKIP: i32 = -2;
        let count = given.len() / FILE;
        {
            let ring = ring.borrow();
            let files = ring.files.as_ref().ok_or(Errno::ENXIO)?;
            let end = (from as usize).checked_add(count).ok_or(Errno::EOVERFLOW)?;
            if end > files.slots.len() {
                return Err(Errno::EINVAL);
            }
        }
        for (done, one) in given.chunks_exact(FILE).enumerate() {
            let asked = u32_at(one, 0).cast_signed();
            if asked == SKIP {
                continue;
            }
            let file = match asked {
                -1 => None,
                fd => match self.to_register(fd) {
                    Ok(file) => Some(file),
                    Err(errno) if done == 0 => return Err(errno),
                    Err(_) => return Ok(super::count(done)),
                },
            };
            let old = {
                let mut ring = ring.borrow_mut();
                let files = ring.files.as_mut().expect("looked at above");
                let at = from as usize + done;
                let tag = std::mem::replace(&mut files.tags[at], u64_at(one, 8));
                std::mem::replace(&mut files.slots[at], file).map(|old| (old, tag))
            };
            if let Some((old, tag)) = old {
                self.sys().release(old);
                self.post_tag(ring, tag);
            }
        }
        Ok(super::count(count))
    }

    /// `IORING_REGISTER_SYNC_CANCEL`: cancels once this returns, and then says what it came to.
    /// `given` holds the flags, a descriptor or the index of a registered file, and the
    /// operation.
    fn cancel_now(&mut self, ring: &Rc<RefCell<Ring>>, user_data: i64, given: &[u8]) -> CallResult {
        if let Resume::Submitted { .. } = self.state.resume {
            let res = ring.borrow_mut().cancelled.take().unwrap_or(0);
            return Ok(i64::from(res));
        }
        if given.len() < 12 {
            return Err(Errno::EINVAL.into());
        }
        let mut cancel = Cancel::of_user_data(user_data.cast_unsigned());
        cancel.flags = u32_at(given, 0);
        cancel.opcode = given[8];
        if cancel.has(Cancel::FD) {
            let file = if cancel.has(Cancel::FD_FIXED) {
                ring.borrow().file(u32_at(given, 4))?
            } else {
                self.file(Fd::from_raw(i64::from(u32_at(given, 4).cast_signed())))?
            };
            cancel.file = Rc::downgrade(&file);
        }
        self.state.resume = Resume::Submitted { count: 0 };
        let key = WaitKey::Readable(ring.borrow().queues.id);
        self.vfs.uring.cancels.push((Rc::clone(ring), cancel));
        Err(Stop::Block(vec![key]))
    }

    /// `IORING_OP_MSG_RING`: posts a completion on another ring, or gives it a registered file
    /// of this one.
    fn ring_message(&mut self, ring: &Rc<RefCell<Ring>>, given: &[u8]) -> SysResult {
        const SEND_FD: u32 = 1;
        /// `IORING_MSG_RING_CQE_SKIP` and `IORING_MSG_RING_FLAGS_PASS`.
        const QUIET: u32 = 1;
        const PASS: u32 = 2;
        if given.len() < 40 {
            return Err(Errno::EINVAL);
        }
        let (command, source, slot) = (u32_at(given, 0), u32_at(given, 4), u32_at(given, 8));
        let (flags, passed) = (u32_at(given, 12), u32_at(given, 20));
        let target = match u32_at(given, 36) {
            0 => self.file(Fd::from_raw(i64::from(u32_at(given, 32).cast_signed())))?,
            _ => ring.borrow().file(u32_at(given, 32))?,
        };
        let FileKind::Ring(other) = &target.kind else {
            return Err(Errno::EBADFD);
        };
        if flags & !(QUIET | PASS) != 0 || command > SEND_FD {
            return Err(Errno::EINVAL);
        }
        if !other.borrow().enabled {
            return Err(Errno::EBADFD);
        }
        // Linux has it where the completion ring is full, and keeps none aside for messages.
        if !other.borrow().has_room() {
            return Err(Errno::EOVERFLOW);
        }
        let mut res = u32_at(given, 16).cast_signed();
        if command == SEND_FD {
            if Rc::ptr_eq(ring, other) {
                return Err(Errno::EINVAL);
            }
            let file = ring.borrow().file(source)?;
            let slot = slot.checked_sub(1).ok_or(Errno::EINVAL)?;
            let placed = other.borrow_mut().place_file(slot, file);
            match placed {
                Ok((at, old)) => {
                    self.let_go(vec![old]);
                    res = at;
                }
                Err((errno, file)) => {
                    self.sys().release(file);
                    return Err(errno);
                }
            }
        }
        if flags & QUIET == 0 || command != SEND_FD {
            let done = Done {
                user_data: u64_at(given, 24),
                res,
                flags: if flags & PASS != 0 { passed } else { 0 },
                ..Done::default()
            };
            other.borrow_mut().post(done, true, self.woken);
            self.vfs.uring.fed.push(Rc::clone(other));
        }
        Ok(if command == SEND_FD {
            i64::from(res)
        } else {
            0
        })
    }
}

/// Whether one task alone may submit to a ring of this setup: not where a thread of the kernel
/// would do that.
fn single(setup: u32) -> bool {
    setup & SINGLE_ISSUER != 0 && setup & SQPOLL == 0
}

/// A registered buffer as the host gives it: the address, the length and the tag.
fn fixed(one: &[u8]) -> Fixed {
    Fixed {
        addr: u64_at(one, 0),
        length: u64_at(one, 8),
        tag: u64_at(one, 16),
    }
}
