//! `bpf`: programs, maps, and where they are attached. See [`crate::bpf`].
//!
//! A call has the first [`ATTR`] bytes of `union bpf_attr`, and after them what the attributes
//! point to. What goes back to the caller besides a number is kept for `nuriteo_bpf_reply`.

use std::rc::Rc;

use super::{Cx, SysResult, count};
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, open};
use crate::bpf::attached::{ALLOW_MULTI, ALLOW_OVERRIDE, REPLACE, access};
use crate::bpf::classic::{About, Classic};
use crate::bpf::{Env, Kind, Map, MapKind, Object, Program, Request, Shape, flag, hook, run, skb};
use crate::file::FileKind;
use crate::host::Host;
use crate::task::caps::cap;
use crate::vfs::{CgFile, DevNumber, FileType, Follow, Fs, MAY_READ, MAY_WRITE, ProcNode, Vnode};

/// `BPF_*`, the commands.
mod cmd {
    pub(super) const MAP_CREATE: u32 = 0;
    pub(super) const MAP_LOOKUP: u32 = 1;
    pub(super) const MAP_UPDATE: u32 = 2;
    pub(super) const MAP_DELETE: u32 = 3;
    pub(super) const MAP_NEXT_KEY: u32 = 4;
    pub(super) const PROG_LOAD: u32 = 5;
    pub(super) const OBJ_PIN: u32 = 6;
    pub(super) const OBJ_GET: u32 = 7;
    pub(super) const PROG_ATTACH: u32 = 8;
    pub(super) const PROG_DETACH: u32 = 9;
    pub(super) const PROG_TEST_RUN: u32 = 10;
    pub(super) const PROG_NEXT_ID: u32 = 11;
    pub(super) const MAP_NEXT_ID: u32 = 12;
    pub(super) const PROG_BY_ID: u32 = 13;
    pub(super) const MAP_BY_ID: u32 = 14;
    pub(super) const OBJ_INFO: u32 = 15;
    pub(super) const PROG_QUERY: u32 = 16;
    pub(super) const MAP_LOOKUP_AND_DELETE: u32 = 21;
    pub(super) const MAP_FREEZE: u32 = 22;
}

/// The bytes of the attributes a call has, and of the licence of a program after them.
const ATTR: usize = 160;
const LICENSE: usize = 128;
/// `BPF_F_QUERY_EFFECTIVE`: with the programs of the groups above.
const QUERY_EFFECTIVE: u32 = 1;
/// `BPF_F_STRICT_ALIGNMENT`, `BPF_F_ANY_ALIGNMENT` and `BPF_F_TEST_RND_HI32`, which ask for
/// nothing here.
const LOAD_FLAGS: u32 = 7;
/// The levels of the log there are.
const LOG_LEVELS: u32 = 7;
/// What a packet has before the part that a filter of a socket is given.
const ETHERNET: usize = 14;
/// The most times one test runs a program: it runs in the kernel, which does nothing else.
const REPEATS: u32 = 1000;
/// The sizes of `struct bpf_prog_info` and `struct bpf_map_info`.
const PROG_INFO: usize = 232;
const MAP_INFO: usize = 88;

/// `union bpf_attr`.
struct Attr<'a>(&'a [u8]);

impl Attr<'_> {
    fn word(&self, at: usize) -> u32 {
        u32::from_le_bytes(self.0[at..at + 4].try_into().expect("4 bytes"))
    }

    fn long(&self, at: usize) -> u64 {
        u64::from_le_bytes(self.0[at..at + 8].try_into().expect("8 bytes"))
    }

    /// `CHECK_ATTR`: there is nothing from `at` on.
    fn ends(&self, at: usize) -> Result<(), Errno> {
        let empty = self.0[at..].iter().all(|byte| *byte == 0);
        empty.then_some(()).ok_or(Errno::EINVAL)
    }

    /// A name, as `bpf_obj_name_cpy` takes it.
    fn name(&self, at: usize) -> Result<[u8; 16], Errno> {
        let name: [u8; 16] = self.0[at..at + 16].try_into().expect("16 bytes");
        let end = name.iter().position(|byte| *byte == 0);
        let (name_of, rest) = name.split_at(end.ok_or(Errno::EINVAL)?);
        let letter = |byte: &u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.');
        let good = name_of.iter().all(letter) && rest.iter().all(|byte| *byte == 0);
        good.then_some(name).ok_or(Errno::EINVAL)
    }
}

/// Whether a program of this licence may call what is for those of the GPL alone.
fn is_gpl(license: &[u8]) -> bool {
    let end = license.iter().position(|byte| *byte == 0);
    matches!(
        &license[..end.unwrap_or(license.len())],
        b"GPL"
            | b"GPL v2"
            | b"GPL and additional rights"
            | b"Dual BSD/GPL"
            | b"Dual MIT/GPL"
            | b"Dual MPL/GPL"
    )
}

/// What says which packets a socket gets, and how much of them.
#[derive(Debug, Clone)]
pub(crate) enum Filter {
    /// `SO_ATTACH_BPF`.
    Program(Rc<Program>),
    /// `SO_ATTACH_FILTER`.
    Classic(Rc<Classic>),
}

/// What a filter of a socket says of `packet`: how much of it is kept, or `None` for nothing.
/// `interface` is the index and the type of the one it came by.
pub(crate) fn filtered(
    host: &mut dyn Host,
    filter: &Filter,
    packet: &[u8],
    protocol: u16,
    interface: Option<(u32, u32)>,
    cpu: u32,
) -> Option<usize> {
    let program = match filter {
        Filter::Program(program) => program,
        Filter::Classic(classic) => {
            let mut random = [0; 4];
            host.random(&mut random);
            let about = About {
                protocol: u32::from(protocol),
                interface,
                cpu,
                random: u32::from_le_bytes(random),
            };
            let kept = classic.run(packet, &about);
            return (kept != 0).then(|| packet.len().min(kept as usize));
        }
    };
    let mut context = [0; skb::SIZE];
    let length = u32::try_from(packet.len()).unwrap_or(u32::MAX);
    context[skb::LEN..][..4].copy_from_slice(&length.to_le_bytes());
    // In the order of the network.
    context[skb::PROTOCOL..][..2].copy_from_slice(&protocol.to_be_bytes());
    let kept = result(host, program, &mut context, packet, cpu, 0);
    (kept != 0).then(|| packet.len().min(kept as usize))
}

/// Runs `program`. One that did what it may not, which the verifier is there to keep from
/// happening, said no.
fn result(
    host: &mut dyn Host,
    program: &Program,
    context: &mut [u8],
    packet: &[u8],
    cpu: u32,
    user: u64,
) -> u32 {
    let now = nanos(host);
    let mut random = || {
        let mut word = [0; 4];
        host.random(&mut word);
        u32::from_le_bytes(word)
    };
    let mut env = Env {
        context,
        packet,
        now,
        cpu: cpu as usize,
        user,
        random: &mut random,
    };
    (run(program, &mut env).unwrap_or(0) & 0xffff_ffff) as u32
}

fn nanos(host: &dyn Host) -> u64 {
    let now = host.monotonic();
    (now.tv_sec * 1_000_000_000 + now.tv_nsec).cast_unsigned()
}

impl Cx<'_> {
    /// `bpf`. For the commands on an element of a map an `index` of 1 asks how long its key and
    /// its value are, the value's length in units of 65536; `BPF_PROG_QUERY` with 0 tells how
    /// many programs there are and above that their flags, and with another index the id of
    /// that one.
    pub(super) fn bpf(&mut self, cmd: u32, data: &[u8], index: u32) -> SysResult {
        let (attr, rest) = data.split_at_checked(ATTR).ok_or(Errno::EINVAL)?;
        let attr = Attr(attr);
        self.me_mut().bpf_reply.clear();
        self.unpin();
        let cred = self.cred();
        let admin = cred.can(cap::SYS_ADMIN);
        let may = |cap| admin || cred.can(cap);
        let allowed = match cmd {
            cmd::MAP_CREATE | cmd::PROG_LOAD => may(cap::BPF),
            cmd::PROG_ATTACH | cmd::PROG_DETACH | cmd::PROG_QUERY => {
                may(cap::BPF) && may(cap::NET_ADMIN)
            }
            cmd::PROG_NEXT_ID | cmd::MAP_NEXT_ID | cmd::PROG_BY_ID | cmd::MAP_BY_ID => admin,
            _ => true,
        };
        if !allowed {
            return Err(Errno::EPERM);
        }
        let net = may(cap::NET_ADMIN);
        match cmd {
            cmd::MAP_CREATE => self.bpf_map_create(&attr),
            cmd::MAP_LOOKUP
            | cmd::MAP_UPDATE
            | cmd::MAP_DELETE
            | cmd::MAP_NEXT_KEY
            | cmd::MAP_LOOKUP_AND_DELETE => self.bpf_element(cmd, &attr, rest, index),
            cmd::MAP_FREEZE => {
                attr.ends(4)?;
                let (map, _, write) = self.map_of(attr.word(0))?;
                if !write {
                    return Err(Errno::EPERM);
                }
                if map.frozen.replace(true) {
                    return Err(Errno::EBUSY);
                }
                Ok(0)
            }
            cmd::PROG_LOAD => self.bpf_load(&attr, rest, net),
            cmd::OBJ_PIN => self.bpf_pin(&attr, rest),
            cmd::OBJ_GET => self.bpf_get(&attr, rest),
            cmd::PROG_TEST_RUN => self.bpf_test_run(&attr, rest),
            cmd::PROG_NEXT_ID | cmd::MAP_NEXT_ID => {
                attr.ends(12)?;
                let id = attr.word(0);
                let next = if cmd == cmd::PROG_NEXT_ID {
                    self.tasks.bpf.next_program(id)
                } else {
                    self.tasks.bpf.next_map(id)
                };
                next.map(i64::from).ok_or(Errno::ENOENT)
            }
            cmd::PROG_BY_ID | cmd::MAP_BY_ID => {
                let (id, flags) = (attr.word(0), attr.word(8));
                attr.ends(12)?;
                let object = if cmd == cmd::PROG_BY_ID {
                    attr.ends(4)?;
                    self.tasks.bpf.program(id).map(Object::Program)
                } else {
                    self.tasks.bpf.map(id).map(Object::Map)
                };
                self.install_object(object.ok_or(Errno::ENOENT)?, flags)
            }
            cmd::OBJ_INFO => self.bpf_info(&attr),
            cmd::PROG_QUERY => {
                let [group, hook, flags] = [0, 4, 8].map(|at| attr.word(at));
                if !known(hook) || flags & !QUERY_EFFECTIVE != 0 {
                    return Err(Errno::EINVAL);
                }
                self.query(self.group_of(group)?, hook, flags != 0, index)
            }
            cmd::PROG_ATTACH | cmd::PROG_DETACH => {
                let [group, program, hook, flags, old] = [0, 4, 8, 12, 16].map(|at| attr.word(at));
                attr.ends(20)?;
                if cmd == cmd::PROG_ATTACH && INET.contains(&hook) {
                    return self.attach_to_packets(group, program, flags);
                }
                if !known(hook) {
                    return Err(Errno::EINVAL);
                }
                if cmd == cmd::PROG_DETACH {
                    let group = self.group_of(group)?;
                    let program = self.program_of(program).ok();
                    let found = self.tasks.cgroups.get_mut(group).ok_or(Errno::ENODEV)?;
                    let attached = found.programs.get_mut(&hook).ok_or(Errno::ENOENT)?;
                    attached.detach(program.as_ref())?;
                } else {
                    self.attach_program([group, program, old], hook, flags)?;
                }
                Ok(0)
            }
            // What is not here at all: Linux says the same to a command of a later version.
            _ => {
                let args = [i64::from(cmd), 0, 0, 0, 0, 0];
                let call = crate::task::unsupported::Kind::Syscall;
                let number = u64::from(crate::abi::nr::BPF);
                self.tasks.note_unsupported(self.pid, call, number, args);
                Err(Errno::EINVAL)
            }
        }
    }

    /// `nuriteo_bpf_reply`: what the last `bpf` of the caller had to say, from where the last
    /// call left off.
    pub(super) fn bpf_reply(&mut self, out: &mut [u8]) -> SysResult {
        let reply = &mut self.me_mut().bpf_reply;
        let given = reply.len().min(out.len());
        out[..given].copy_from_slice(&reply[..given]);
        reply.drain(..given);
        Ok(count(given))
    }

    /// Lets go of what the files of `bpf` filesystems had that are gone.
    pub(super) fn unpin(&mut self) {
        let vfs = &*self.vfs;
        self.tasks
            .bpf
            .pinned
            .retain(|id, _| vfs.stands(id.mount, Fs::Bpf) && vfs.exists(*id));
    }

    fn bpf_map_create(&mut self, attr: &Attr<'_>) -> SysResult {
        // No node of memory, and no types of what is in it.
        if attr.word(24) != 0 {
            return Err(Errno::EINVAL);
        }
        attr.ends(44)?;
        let name = attr.name(28)?;
        let sizes = [4, 8, 12, 16].map(|at| attr.word(at));
        let shape = Shape::new(attr.word(0), sizes, name)?;
        let inner = if shape.kind.of_maps() {
            let (map, ..) = self.map_of(attr.word(20))?;
            // One level, as on Linux.
            if map.shape.kind.of_maps() {
                return Err(Errno::EINVAL);
            }
            Some(map.shape)
        } else if attr.word(20) != 0 {
            return Err(Errno::EINVAL);
        } else {
            None
        };
        let cpus = self.host.cpu_count() as usize;
        let map = self.tasks.bpf.make(shape, cpus, inner)?;
        let rights = shape.flags & (flag::RDONLY | flag::WRONLY);
        self.install_object(Object::Map(map), rights)
    }

    /// The commands on one element, whose key is the first of `data` and its value after it.
    fn bpf_element(&mut self, cmd: u32, attr: &Attr<'_>, data: &[u8], index: u32) -> SysResult {
        attr.ends(if cmd == cmd::MAP_NEXT_KEY { 24 } else { 32 })?;
        let (map, read, write) = self.map_of(attr.word(0))?;
        let reads = !matches!(cmd, cmd::MAP_UPDATE | cmd::MAP_DELETE);
        let writes = !matches!(cmd, cmd::MAP_LOOKUP | cmd::MAP_NEXT_KEY);
        if reads && !read || writes && (!write || map.frozen.get()) {
            return Err(Errno::EPERM);
        }
        let (key, value) = (map.shape.key as usize, map.outside());
        if index != 0 {
            return Ok(count(value) << 16 | count(key));
        }
        let flags = attr.long(24);
        if flags != 0 && !matches!(cmd, cmd::MAP_UPDATE | cmd::MAP_NEXT_KEY) {
            return Err(Errno::EINVAL);
        }
        // The first key is asked for with none.
        let key = match data.split_at_checked(key) {
            None if cmd == cmd::MAP_NEXT_KEY => None,
            found => Some(found.ok_or(Errno::EFAULT)?),
        };
        let reply = match (cmd, key) {
            (cmd::MAP_NEXT_KEY, key) => map.next_key(key.map(|(key, _)| key))?,
            (cmd::MAP_LOOKUP, Some((key, _))) => map.read(key)?,
            (cmd::MAP_LOOKUP_AND_DELETE, Some((key, _))) => {
                if map.shape.array() || map.shape.kind.of_maps() || map.shape.kind == MapKind::Lpm {
                    return Err(Errno::EOPNOTSUPP);
                }
                let found = map.read(key)?;
                map.remove(key)?;
                found
            }
            (cmd::MAP_UPDATE, Some((key, given))) => {
                let given = given.get(..value).ok_or(Errno::EFAULT)?;
                if map.shape.kind.of_maps() {
                    let fd = u32::from_le_bytes(given.try_into().map_err(|_| Errno::EINVAL)?);
                    let (inner, ..) = self.map_of(fd)?;
                    map.put(key, inner, flags)?;
                    return Ok(0);
                }
                map.write(key, given, flags, None)?;
                Vec::new()
            }
            (_, Some((key, _))) => {
                map.remove(key)?;
                Vec::new()
            }
            (_, None) => return Err(Errno::EFAULT),
        };
        self.me_mut().bpf_reply = reply;
        Ok(0)
    }

    /// `BPF_PROG_LOAD`; `data` is the licence and then the instructions. The reply is the log.
    fn bpf_load(&mut self, attr: &Attr<'_>, data: &[u8], net: bool) -> SysResult {
        let (license, insns) = data.split_at_checked(LICENSE).ok_or(Errno::EINVAL)?;
        let [level, room] = [24, 28].map(|at| attr.word(at));
        let logs = attr.long(32) != 0;
        // Types of what a program has, other programs and devices are not here.
        let others = attr.word(64) != 0 || attr.0[72..].iter().any(|byte| *byte != 0);
        if attr.word(44) & !LOAD_FLAGS != 0
            || others
            || level > LOG_LEVELS
            || (room != 0) != logs
            || (logs && level == 0)
        {
            return Err(Errno::EINVAL);
        }
        let name = attr.name(48)?;
        let kind = Kind::new(attr.word(0), attr.word(68))?;
        if kind != Kind::SocketFilter && !net {
            return Err(Errno::EPERM);
        }
        let about = Request {
            kind,
            gpl: is_gpl(license),
            name,
            uid: self.cred().uid,
            now: nanos(self.host),
        };
        let file = |fd: i32| {
            let fd = u32::try_from(fd).map_err(|_| Errno::EBADF)?;
            match &self.file(Fd::new(fd))?.kind {
                FileKind::Bpf(Object::Map(map)) => Ok(Rc::clone(map)),
                _ => Err(Errno::EINVAL),
            }
        };
        // The maps are looked for first: the programs are changed while they are.
        let mut found = std::collections::BTreeMap::new();
        for insn in insns.chunks_exact(8) {
            let fd = i32::from_le_bytes(insn[4..].try_into().expect("4 bytes"));
            if insn[0] == 0x18 && insn[1] >> 4 != 0 {
                found.entry(fd).or_insert_with(|| file(fd));
            }
        }
        let find = |fd: i32| found.get(&fd).cloned().unwrap_or(Err(Errno::EBADF));
        let loaded = self.tasks.bpf.load(about, insns, &find);
        let (text, followed) = match &loaded {
            Ok(program) => (String::new(), program.followed),
            Err(refusal) => (format!("{}\n", refusal.text), 0),
        };
        if level != 0 {
            let mut log = text.into_bytes();
            if loaded.is_ok() {
                let most = crate::bpf::FOLLOWED;
                log.extend(format!("processed {followed} insns (limit {most})\n").into_bytes());
            }
            log.push(0);
            let fits = log.len() <= room as usize;
            log.truncate(room as usize);
            if let Some(last) = log.last_mut() {
                *last = 0;
            }
            self.me_mut().bpf_reply = log;
            if !fits {
                return Err(Errno::ENOSPC);
            }
        }
        let program = loaded.map_err(|refusal| refusal.errno)?;
        self.install_object(Object::Program(program), 0)
    }

    /// `BPF_PROG_TEST_RUN`: the reply is what the program returned, the time one run took, and
    /// the packet.
    fn bpf_test_run(&mut self, attr: &Attr<'_>, data: &[u8]) -> SysResult {
        let program = self.program_of(attr.word(0))?;
        if program.about.kind != Kind::SocketFilter {
            return Err(Errno::EOPNOTSUPP);
        }
        // No context and nothing else of the later versions.
        attr.ends(40)?;
        let repeat = attr.word(32).max(1);
        if data.len() < ETHERNET || repeat > REPEATS {
            return Err(Errno::EINVAL);
        }
        let protocol = u16::from_be_bytes([data[12], data[13]]);
        let packet = &data[ETHERNET..];
        let cpu = self.me().sched.cpu();
        let started = nanos(self.host);
        let mut returned = 0;
        for _ in 0..repeat {
            let mut context = [0; skb::SIZE];
            let length = u32::try_from(packet.len()).unwrap_or(u32::MAX);
            context[skb::LEN..][..4].copy_from_slice(&length.to_le_bytes());
            context[skb::PROTOCOL..][..2].copy_from_slice(&protocol.to_be_bytes());
            returned = result(self.host, &program, &mut context, packet, cpu, 0);
        }
        let took = (nanos(self.host) - started) / u64::from(repeat);
        let took = u32::try_from(took).unwrap_or(u32::MAX);
        let mut reply = [returned.to_le_bytes(), took.to_le_bytes()].concat();
        // The header is taken off for the run and put back empty.
        reply.extend([0; ETHERNET]);
        reply.extend(packet);
        self.me_mut().bpf_reply = reply;
        Ok(0)
    }

    /// `BPF_OBJ_GET_INFO_BY_FD`: the reply is the struct, and for a program the ids of its maps
    /// and its instructions after it.
    fn bpf_info(&mut self, attr: &Attr<'_>) -> SysResult {
        attr.ends(16)?;
        let object = self.object_of(attr.word(0))?;
        let mut reply = Vec::new();
        let mut put = |at: usize, bytes: &[u8]| {
            let end = at + bytes.len();
            reply.resize(reply.len().max(end), 0);
            reply[at..end].copy_from_slice(bytes);
        };
        match object {
            Object::Map(map) => {
                let shape = &map.shape;
                let words = [
                    shape.kind.raw(),
                    map.id,
                    shape.key,
                    shape.value,
                    shape.entries,
                    shape.flags,
                ];
                for (index, word) in words.into_iter().enumerate() {
                    put(index * 4, &word.to_le_bytes());
                }
                put(24, &shape.name);
                put(MAP_INFO, &[]);
            }
            Object::Program(program) => {
                let about = &program.about;
                let insns = program.instructions();
                let maps = u32::try_from(program.maps.len()).expect("few maps");
                let length = u32::try_from(insns.len()).expect("a short program");
                let followed = u32::try_from(program.followed).unwrap_or(u32::MAX);
                put(0, &about.kind.raw().to_le_bytes());
                put(4, &program.id.to_le_bytes());
                put(8, &program.tag);
                put(20, &length.to_le_bytes());
                put(40, &about.now.to_le_bytes());
                put(48, &self.uid_out(about.uid).to_le_bytes());
                put(52, &maps.to_le_bytes());
                put(64, &about.name);
                put(84, &u32::from(about.gpl).to_le_bytes());
                put(216, &followed.to_le_bytes());
                put(PROG_INFO, &[]);
                for (index, map) in program.maps.iter().enumerate() {
                    put(PROG_INFO + index * 4, &map.id.to_le_bytes());
                }
                put(PROG_INFO + program.maps.len() * 4, &insns);
            }
        }
        self.me_mut().bpf_reply = reply;
        Ok(0)
    }

    /// `BPF_OBJ_PIN`: a program or a map gets a name in a `bpf` filesystem.
    fn bpf_pin(&mut self, attr: &Attr<'_>, path: &[u8]) -> SysResult {
        attr.ends(12)?;
        let object = self.object_of(attr.word(8))?;
        let parent = self.walk_at(DirFd::Cwd, path, &mut 0)?;
        let name = parent.name().ok_or(Errno::EEXIST)?.to_vec();
        if self.walker().entry(parent.dir, &name).is_some() {
            return Err(Errno::EEXIST);
        }
        let dir = match parent.dir {
            Vnode::Inode(dir) if self.vfs.mount_entry(dir.mount).fs == Fs::Bpf => dir,
            _ => return Err(Errno::EPERM),
        };
        self.landlock(parent.dir, None, crate::task::landlock::access::MAKE_REG)?;
        self.walker().require_dir_writable(parent.dir)?;
        let perm = 0o600 & !self.place().umask.get().bits();
        let (cred, now) = (self.fs_cred(), self.now());
        let made = self.vfs.create_pinned(dir, name, perm, &cred, now)?;
        self.tasks.bpf.pinned.insert(self.vfs.canon(made), object);
        Ok(0)
    }

    /// `BPF_OBJ_GET`: a descriptor for what has the name.
    fn bpf_get(&mut self, attr: &Attr<'_>, path: &[u8]) -> SysResult {
        attr.ends(16)?;
        let flags = attr.word(12);
        if attr.word(8) != 0 || flags & !(flag::RDONLY | flag::WRONLY) != 0 {
            return Err(Errno::EINVAL);
        }
        let node = self.resolve_at(DirFd::Cwd, path, Follow::Yes)?;
        let want = match flags {
            flag::RDONLY => MAY_READ,
            flag::WRONLY => MAY_WRITE,
            _ => MAY_READ | MAY_WRITE,
        };
        if !self.walker().permits(node, want) {
            return Err(Errno::EACCES);
        }
        let Vnode::Inode(id) = node else {
            return Err(Errno::EACCES);
        };
        let found = self.tasks.bpf.pinned.get(&self.vfs.canon(id));
        let object = found.cloned().ok_or(Errno::EACCES)?;
        if matches!(object, Object::Program(_)) && flags != 0 {
            return Err(Errno::EINVAL);
        }
        self.install_object(object, flags)
    }

    /// What an attachment for packets is told: that it was asked for as it should be.
    fn attach_to_packets(&self, group: u32, program: u32, flags: u32) -> SysResult {
        if flags & !(ALLOW_OVERRIDE | ALLOW_MULTI | REPLACE) != 0
            || !matches!(self.program_of(program)?.about.kind, Kind::Packets(_))
        {
            return Err(Errno::EINVAL);
        }
        self.group_of(group)?;
        // No packet is shown to a program, so none is attached as if it were.
        Err(Errno::EOPNOTSUPP)
    }

    fn attach_program(
        &mut self,
        [group, program, old]: [u32; 3],
        hook: u32,
        flags: u32,
    ) -> Result<(), Errno> {
        let both = ALLOW_OVERRIDE | ALLOW_MULTI;
        if flags & !(both | REPLACE) != 0 {
            return Err(Errno::EINVAL);
        }
        let program = self.program_of(program)?;
        if program.about.kind.hook() != Some(hook) {
            return Err(Errno::EINVAL);
        }
        let group = self.group_of(group)?;
        let replaces = flags & REPLACE != 0;
        if flags & both == both || (replaces && flags & ALLOW_MULTI == 0) {
            return Err(Errno::EINVAL);
        }
        let old = replaces.then(|| self.program_of(old)).transpose()?;
        if !self.tasks.cgroups.may_attach_below(group, hook) {
            return Err(Errno::EPERM);
        }
        let found = self.tasks.cgroups.get_mut(group).ok_or(Errno::ENODEV)?;
        let attached = found.programs.entry(hook).or_default();
        attached.attach(program, flags, old.as_ref())
    }

    fn query(&self, group: u32, hook: u32, effective: bool, index: u32) -> SysResult {
        let groups = &self.tasks.cgroups;
        let own = groups.get(group).ok_or(Errno::ENODEV)?;
        let (programs, flags) = if effective {
            (groups.asked(group, hook), 0)
        } else {
            let attached = own.programs.get(&hook);
            attached.map_or((Vec::new(), 0), |at| (at.programs.clone(), at.flags))
        };
        let Some(place) = (index as usize).checked_sub(1) else {
            return Ok(i64::from(flags) << 32 | count(programs.len()));
        };
        programs
            .get(place)
            .map(|program| i64::from(program.id))
            .ok_or(Errno::ENOENT)
    }

    /// A descriptor for `object`, with which a map is only read or only written when `rights`
    /// has one of `BPF_F_RDONLY` and `BPF_F_WRONLY`.
    fn install_object(&mut self, object: Object, rights: u32) -> SysResult {
        let access = match rights {
            0 => open::O_RDWR,
            flag::RDONLY => open::O_RDONLY,
            flag::WRONLY => open::O_WRONLY,
            _ => return Err(Errno::EINVAL),
        };
        let flags = OpenFlags::from_bits(access);
        self.install(FileKind::Bpf(object), flags, Cloexec::Close)
    }

    fn object_of(&self, fd: u32) -> Result<Object, Errno> {
        match &self.file(Fd::new(fd))?.kind {
            FileKind::Bpf(object) => Ok(object.clone()),
            _ => Err(Errno::EINVAL),
        }
    }

    /// The program behind a descriptor.
    pub(super) fn program_of(&self, fd: u32) -> Result<Rc<Program>, Errno> {
        match self.object_of(fd)? {
            Object::Program(program) => Ok(program),
            Object::Map(_) => Err(Errno::EINVAL),
        }
    }

    /// The map behind a descriptor, and whether that lets one read and write it.
    fn map_of(&self, fd: u32) -> Result<(Rc<Map>, bool, bool), Errno> {
        use crate::abi::Access;
        let file = self.file(Fd::new(fd))?;
        let access = file.flags.get().access();
        match &file.kind {
            FileKind::Bpf(Object::Map(map)) => Ok((
                Rc::clone(map),
                access != Access::Write,
                access != Access::Read,
            )),
            _ => Err(Errno::EINVAL),
        }
    }

    /// The control group whose directory the descriptor is.
    fn group_of(&self, fd: u32) -> Result<u32, Errno> {
        match self.file(Fd::new(fd))?.kind {
            FileKind::Directory(Vnode::Proc(_, ProcNode::Cgroup(group, CgFile::Dir))) => Ok(group),
            _ => Err(Errno::EBADF),
        }
    }

    /// Asks the programs the caller's control group and those above it have for `hook`, which
    /// may change `context`. Returns what all of them said together, and `None` without any.
    ///
    /// # Errors
    /// `EPERM` when one says no.
    pub(super) fn ask_group(
        &mut self,
        hook: u32,
        context: &mut [u8],
    ) -> Result<Option<u32>, Errno> {
        let programs = self.tasks.cgroups.asked(self.proc().cgroup, hook);
        if programs.is_empty() {
            return Ok(None);
        }
        let (cpu, cred) = (self.me().sched.cpu(), self.cred());
        let user = u64::from(cred.gid) << 32 | u64::from(cred.uid);
        let (mut all, mut any) = (1, 0);
        // Every one is asked, whatever the others said.
        for program in programs {
            let said = result(self.host, &program, context, &[], cpu, user);
            all &= said;
            any |= said;
        }
        if all == 0 {
            return Err(Errno::EPERM);
        }
        Ok(Some(any))
    }

    /// Whether the control group of the caller lets it open the device for `want`.
    pub(super) fn group_lets_open(
        &mut self,
        kind: FileType,
        device: DevNumber,
        want: u32,
    ) -> Result<(), Errno> {
        let read = if want & MAY_READ != 0 {
            access::READ
        } else {
            0
        };
        let write = if want & MAY_WRITE != 0 {
            access::WRITE
        } else {
            0
        };
        // Asked to be there and no more, or not a device.
        if read | write == 0 {
            return Ok(());
        }
        self.group_lets(kind, device, read | write)
    }

    /// Whether the control group of the caller, and those above it, let it do `access`.
    pub(super) fn group_lets(
        &mut self,
        kind: FileType,
        device: DevNumber,
        access: u32,
    ) -> Result<(), Errno> {
        let kind = match kind {
            FileType::BlockDev => 1,
            FileType::CharDev => 2,
            _ => return Ok(()),
        };
        let words = [access << 16 | kind, device.major, device.minor];
        let mut context = words.map(u32::to_le_bytes).concat();
        self.ask_group(hook::DEVICE, &mut context).map(|_| ())
    }
}

/// `BPF_CGROUP_INET_INGRESS` and `EGRESS`: packets that come in and go out.
const INET: [u32; 2] = [0, 1];

/// Whether a control group has programs for `hook`.
fn known(hook: u32) -> bool {
    matches!(
        hook,
        hook::SOCK_CREATE
            | hook::DEVICE
            | hook::BIND4
            | hook::BIND6
            | hook::CONNECT4
            | hook::CONNECT6
            | hook::SENDMSG4
            | hook::SENDMSG6
    )
}
