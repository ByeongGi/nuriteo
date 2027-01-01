//! `bpf`, as far as a container runtime needs it: programs that say which devices a control
//! group may use. See [`crate::task::device`].

use std::rc::Rc;

use super::{Cx, Fd, SysResult};
use crate::abi::{Cloexec, Errno, OpenFlags, open};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::device::{ALLOW_MULTI, ALLOW_OVERRIDE, About, Program, REPLACE, access};
use crate::vfs::{CgFile, DevNumber, FileType, MAY_READ, MAY_WRITE, ProcNode, Vnode};

const PROG_LOAD: u32 = 5;
const PROG_ATTACH: u32 = 8;
const PROG_DETACH: u32 = 9;
const PROG_GET_FD_BY_ID: u32 = 13;
const PROG_QUERY: u32 = 16;

/// `BPF_PROG_TYPE_CGROUP_DEVICE`, and `BPF_CGROUP_DEVICE`, where one is attached.
const PROG_TYPE_CGROUP_DEVICE: u32 = 15;
const CGROUP_DEVICE: u32 = 6;
/// `BPF_PROG_TYPE_CGROUP_SKB`, and where one would be attached: what comes in and goes out.
const PROG_TYPE_CGROUP_SKB: u32 = 8;
const CGROUP_INET: [u32; 2] = [0, 1];
/// `BPF_F_QUERY_EFFECTIVE`: with the programs of the groups above.
const QUERY_EFFECTIVE: u32 = 1;

impl Cx<'_> {
    /// `bpf`: `data` is the program for `BPF_PROG_LOAD`, and the first words of `union bpf_attr`
    /// for the others. `BPF_PROG_QUERY` with an `index` of zero tells how many programs there
    /// are and above that their flags, and with another the id of that one.
    pub(super) fn bpf(&mut self, cmd: u32, kind: u32, data: &[u8], index: u32) -> SysResult {
        let known = [
            PROG_LOAD,
            PROG_ATTACH,
            PROG_DETACH,
            PROG_GET_FD_BY_ID,
            PROG_QUERY,
        ];
        // What is not here at all says so, and not that it was asked wrongly.
        if !known.contains(&cmd) {
            let args = [i64::from(cmd), i64::from(kind), 0, 0, 0, 0];
            let call = crate::task::unsupported::Kind::Syscall;
            let number = u64::from(crate::abi::nr::BPF);
            self.tasks.note_unsupported(self.pid, call, number, args);
            return Err(Errno::ENOSYS);
        }
        // `CAP_BPF` lets one load a program, and `CAP_NET_ADMIN` one of this type.
        let cred = self.cred();
        let able = cred.can(cap::BPF) && cred.can(cap::NET_ADMIN) && cmd != PROG_GET_FD_BY_ID;
        if !able && !cred.can(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        if cmd == PROG_LOAD {
            let about = match kind {
                PROG_TYPE_CGROUP_DEVICE => About::Devices,
                PROG_TYPE_CGROUP_SKB => About::Packets,
                _ => return Err(Errno::EINVAL),
            };
            let program = self.tasks.cgroups.load(about, data)?;
            return self.install_program(program);
        }
        let (words, _) = data.as_chunks::<4>();
        let &[a, b, c, d, e] = words else {
            return Err(Errno::EINVAL);
        };
        let [a, b, c, d, e] = [a, b, c, d, e].map(u32::from_le_bytes);
        match cmd {
            PROG_GET_FD_BY_ID => {
                if b != 0 || c != 0 {
                    return Err(Errno::EINVAL);
                }
                let program = self.tasks.cgroups.program(a).ok_or(Errno::ENOENT)?;
                self.install_program(program)
            }
            PROG_QUERY => {
                if b != CGROUP_DEVICE || c & !QUERY_EFFECTIVE != 0 {
                    return Err(Errno::EINVAL);
                }
                self.query(self.group_of(a)?, c & QUERY_EFFECTIVE != 0, index)
            }
            _ => {
                if cmd == PROG_ATTACH && CGROUP_INET.contains(&c) {
                    self.attachable(a, b, d, About::Packets)?;
                    // No packet is shown to a program, so none is attached as if it were.
                    return Err(Errno::EOPNOTSUPP);
                }
                if c != CGROUP_DEVICE {
                    return Err(Errno::EINVAL);
                }
                if cmd == PROG_DETACH {
                    let group = self.group_of(a)?;
                    let program = self.program_of(b).ok();
                    let found = self.tasks.cgroups.get_mut(group).ok_or(Errno::ENODEV)?;
                    found.devices.detach(program.as_ref())?;
                } else {
                    self.attach_program(a, b, d, e)?;
                }
                Ok(0)
            }
        }
    }

    /// The group and the program of an attachment that is asked for as it should be.
    fn attachable(
        &self,
        group: u32,
        program: u32,
        flags: u32,
        about: About,
    ) -> Result<(u32, Rc<Program>), Errno> {
        if flags & !(ALLOW_OVERRIDE | ALLOW_MULTI | REPLACE) != 0 {
            return Err(Errno::EINVAL);
        }
        let program = self.program_of(program)?;
        if program.about != about {
            return Err(Errno::EINVAL);
        }
        Ok((self.group_of(group)?, program))
    }

    fn attach_program(
        &mut self,
        group: u32,
        program: u32,
        flags: u32,
        old: u32,
    ) -> Result<(), Errno> {
        let both = ALLOW_OVERRIDE | ALLOW_MULTI;
        let (group, program) = self.attachable(group, program, flags, About::Devices)?;
        let replaces = flags & REPLACE != 0;
        if flags & both == both || (replaces && flags & ALLOW_MULTI == 0) {
            return Err(Errno::EINVAL);
        }
        let old = replaces.then(|| self.program_of(old)).transpose()?;
        if !self.tasks.cgroups.may_attach_below(group) {
            return Err(Errno::EPERM);
        }
        let found = self.tasks.cgroups.get_mut(group).ok_or(Errno::ENODEV)?;
        found.devices.attach(program, flags, old.as_ref())
    }

    fn query(&self, group: u32, effective: bool, index: u32) -> SysResult {
        let groups = &self.tasks.cgroups;
        let own = groups.get(group).ok_or(Errno::ENODEV)?;
        let (programs, flags): (Vec<_>, _) = if effective {
            let asked = groups.asked(group);
            (asked.flat_map(|at| &at.programs).collect(), 0)
        } else {
            (own.devices.programs.iter().collect(), own.devices.flags)
        };
        let Some(place) = (index as usize).checked_sub(1) else {
            return Ok(i64::from(flags) << 32 | programs.len() as i64);
        };
        programs
            .get(place)
            .map(|program| i64::from(program.id))
            .ok_or(Errno::ENOENT)
    }

    fn install_program(&mut self, program: Rc<Program>) -> SysResult {
        let flags = OpenFlags::from_bits(open::O_RDWR);
        self.install(FileKind::Program(program), flags, Cloexec::Close)
    }

    fn program_of(&self, fd: u32) -> Result<Rc<Program>, Errno> {
        match &self.file(Fd::new(fd))?.kind {
            FileKind::Program(program) => Ok(Rc::clone(program)),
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

    /// Whether the control group of the caller lets it open the device for `want`.
    pub(super) fn group_lets_open(
        &self,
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
        &self,
        kind: FileType,
        device: DevNumber,
        access: u32,
    ) -> Result<(), Errno> {
        let block = match kind {
            FileType::BlockDev => true,
            FileType::CharDev => false,
            _ => return Ok(()),
        };
        let mut asked = self.tasks.cgroups.asked(self.proc().cgroup);
        let allowed = asked.all(|programs| programs.allow(block, device, access));
        allowed.then_some(()).ok_or(Errno::EPERM)
    }
}
