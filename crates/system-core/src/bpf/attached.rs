//! The programs of a control group: each is asked when a process of the group does what the
//! program is attached to.

use std::rc::Rc;

use super::Program;
use crate::abi::Errno;

/// `BPF_DEVCG_ACC_*`.
pub(crate) mod access {
    pub(crate) const MKNOD: u32 = 1;
    pub(crate) const READ: u32 = 2;
    pub(crate) const WRITE: u32 = 4;
}

/// `BPF_F_ALLOW_OVERRIDE`: a group below may have a program in place of this one.
pub(crate) const ALLOW_OVERRIDE: u32 = 1;
/// `BPF_F_ALLOW_MULTI`: a group has several, and they are asked along with those below.
pub(crate) const ALLOW_MULTI: u32 = 2;
/// `BPF_F_REPLACE`: in place of the one named.
pub(crate) const REPLACE: u32 = 4;

/// The most programs of one group.
const MOST: usize = 64;

/// The programs of one group for one thing, and the flags they were attached with.
#[derive(Debug, Default)]
pub(crate) struct Attached {
    pub(crate) programs: Vec<Rc<Program>>,
    pub(crate) flags: u32,
}

impl Attached {
    /// Attaches `program`, in the place of `replaced` if that is given.
    ///
    /// # Errors
    /// `EPERM` when the group has programs with other flags, `EINVAL` for one it has already,
    /// `ENOENT` when `replaced` is not there, `E2BIG` for too many.
    pub(crate) fn attach(
        &mut self,
        program: Rc<Program>,
        flags: u32,
        replaced: Option<&Rc<Program>>,
    ) -> Result<(), Errno> {
        let kept = flags & (ALLOW_OVERRIDE | ALLOW_MULTI);
        if !self.programs.is_empty() && self.flags != kept {
            return Err(Errno::EPERM);
        }
        let position = |of: &Rc<Program>| self.programs.iter().position(|at| Rc::ptr_eq(at, of));
        let place = if kept & ALLOW_MULTI == 0 {
            (!self.programs.is_empty()).then_some(0)
        } else if position(&program).is_some() {
            return Err(Errno::EINVAL);
        } else {
            let found = replaced.map(|replaced| position(replaced).ok_or(Errno::ENOENT));
            found.transpose()?
        };
        match place {
            Some(place) => self.programs[place] = program,
            None if self.programs.len() >= MOST => return Err(Errno::E2BIG),
            None => self.programs.push(program),
        }
        self.flags = kept;
        Ok(())
    }

    /// Takes `program` away, or without [`ALLOW_MULTI`] the one there is.
    ///
    /// # Errors
    /// `ENOENT` when it is not there, `EINVAL` when it has to be said which.
    pub(crate) fn detach(&mut self, program: Option<&Rc<Program>>) -> Result<(), Errno> {
        let place = if self.flags & ALLOW_MULTI == 0 {
            (!self.programs.is_empty()).then_some(0)
        } else {
            let program = program.ok_or(Errno::EINVAL)?;
            self.programs.iter().position(|at| Rc::ptr_eq(at, program))
        };
        self.programs.remove(place.ok_or(Errno::ENOENT)?);
        if self.programs.is_empty() {
            self.flags = 0;
        }
        Ok(())
    }
}
