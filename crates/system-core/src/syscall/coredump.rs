//! `nuriteo_core`: the file of a core dump and the notes the kernel writes in it. The runner
//! has the memory, and writes that.

use super::{Cx, SysResult};
use crate::abi::{
    AtFlags, DirFd, Errno, Mode, OpenFlags, OpenatArgs, PathArg, UnlinkatArgs, open, rlimit,
};
use crate::task::TaskId;
use crate::task::settings::Setting;

const NT_PRSTATUS: u32 = 1;
const NT_PRFPREG: u32 = 2;
const NT_PRPSINFO: u32 = 3;
const NT_RISCV_VECTOR: u32 = 0x901;
const NT_AUXV: u32 = 6;
const NT_SIGINFO: u32 = 0x5349_4749;

/// `sizeof(struct elf_prstatus)` and `sizeof(struct elf_prpsinfo)` on riscv64.
const PRSTATUS: usize = 376;
const PRPSINFO: usize = 136;
/// Where the general registers are in the first.
const PR_REG: usize = 112;
const GENERAL: usize = 256;
const FLOATS: usize = 264;
/// The descriptor of the file, the most bytes it may have and which memory is wanted, before
/// the notes.
const HEAD: usize = 24;

impl Cx<'_> {
    /// Makes the file of the core of the calling process, which waits to end, and writes the
    /// notes about it and its threads to `out`; the bytes there are.
    pub(super) fn core(&mut self, out: &mut [u8]) -> SysResult {
        let dump = self.proc().dump.as_deref().ok_or(Errno::EPERM)?;
        if dump.task != self.task {
            return Err(Errno::EPERM);
        }
        let notes = self.core_notes();
        // Nothing is made before there is room for all of it.
        let len = HEAD + notes.len();
        if out.len() < len {
            return Err(Errno::ERANGE);
        }
        let limit = self.core_limit();
        let name = self.core_name();
        let path = PathArg::new(&name);
        let dirfd = DirFd::Cwd;
        // One that is there is replaced and not written to: it may be a link to another file.
        self.unlinkat(UnlinkatArgs {
            dirfd,
            path,
            flags: AtFlags::decode(0, 0)?,
        })
        .ok();
        let flags =
            open::O_CREAT | open::O_EXCL | open::O_WRONLY | open::O_NOFOLLOW | open::O_CLOEXEC;
        let fd = self.openat(OpenatArgs {
            dirfd,
            path,
            flags: OpenFlags::from_bits(flags),
            mode: Mode::new(0o600),
        })?;
        out[..8].copy_from_slice(&fd.to_le_bytes());
        out[8..16].copy_from_slice(&limit.to_le_bytes());
        out[16..HEAD].copy_from_slice(&u64::from(self.proc().core_filter).to_le_bytes());
        out[HEAD..len].copy_from_slice(&notes);
        Ok(super::count(len))
    }

    fn core_limit(&self) -> u64 {
        let limit = self.proc().limits.get(rlimit::RLIMIT_CORE);
        limit.map_or(0, |limit| limit.rlim_cur)
    }

    /// `core_pattern` with what stands for something replaced, as Linux `format_corename`.
    fn core_name(&self) -> Vec<u8> {
        let process = self.proc();
        let signal = process.dump.as_deref().map_or(0, |dump| dump.signal.raw());
        let (pid, task) = (self.pid.as_u32(), self.task.as_u32());
        let pattern = self.tasks.core_pattern.get();
        let mut name = Vec::new();
        let mut with_pid = false;
        let mut bytes = pattern.iter().copied();
        while let Some(byte) = bytes.next() {
            if byte != b'%' {
                name.push(byte);
                continue;
            }
            let number: u64 = match bytes.next() {
                Some(b'%') => {
                    name.push(b'%');
                    continue;
                }
                Some(b'e') => {
                    name.extend(in_a_name(&self.tasks.comm_of(self.task)));
                    continue;
                }
                Some(b'f') => {
                    let path = &process.image.path;
                    name.extend(in_a_name(
                        path.rsplit(|byte| *byte == b'/').next().unwrap_or(path),
                    ));
                    continue;
                }
                Some(b'E') => {
                    name.extend(in_a_name(&process.image.path));
                    continue;
                }
                Some(b'h') => {
                    name.extend(in_a_name(&self.me().ns.uts.names.borrow()[0]));
                    continue;
                }
                Some(b'p') => {
                    with_pid = true;
                    self.pid_out(pid).into()
                }
                Some(b'P') => pid.into(),
                Some(b'i') => self.pid_out(task).into(),
                Some(b'I') => task.into(),
                Some(b'u') => process.cred.ruid.into(),
                Some(b'g') => process.cred.rgid.into(),
                Some(b'd') => 1,
                Some(b's') => signal.unsigned_abs().into(),
                Some(b't') => self.now().tv_sec.unsigned_abs(),
                Some(b'c') => self.core_limit(),
                // Whatever else is nothing, and so is a `%` at the end.
                Some(_) => continue,
                None => break,
            };
            name.extend(number.to_string().into_bytes());
        }
        if !with_pid && self.setting(Setting::CoreUsesPid) != 0 {
            name.extend(format!(".{}", self.pid_out(pid)).into_bytes());
        }
        name
    }

    /// The notes: of the thread the signal was for first, which a debugger shows, with those of
    /// the whole process, and then of the other threads whose registers are known.
    fn core_notes(&self) -> Vec<u8> {
        let mut notes = Vec::new();
        self.thread_notes(self.task, &mut notes, |cx, notes| {
            note(notes, NT_PRPSINFO, &cx.psinfo());
            let mut sent = [0; 128];
            if let Some(dump) = cx.proc().dump.as_deref() {
                dump.sent.encode(&mut sent);
            }
            note(notes, NT_SIGINFO, &sent);
            note(notes, NT_AUXV, &cx.proc().auxv);
        });
        for task in &self.proc().tasks {
            if *task != self.task {
                self.thread_notes(*task, &mut notes, |_, _| {});
            }
        }
        notes
    }

    fn thread_notes(
        &self,
        task: TaskId,
        notes: &mut Vec<u8>,
        more: impl FnOnce(&Self, &mut Vec<u8>),
    ) {
        let mut general = [0; GENERAL];
        let mut floats = [0; FLOATS];
        if self.general_regs(task, &mut general).is_err()
            || self.float_regs(task, &mut floats).is_err()
        {
            return;
        }
        let Some(entry) = self.tasks.task(task) else {
            return;
        };
        let process = self.proc();
        let mut status = [0; PRSTATUS];
        if let Some(dump) = process.dump.as_deref() {
            put(&mut status, 0, &dump.sent.si_signo.to_le_bytes());
            put(&mut status, 4, &dump.sent.si_code.to_le_bytes());
            put(&mut status, 8, &dump.sent.si_errno.to_le_bytes());
            put(&mut status, 12, &dump.signal.raw().to_le_bytes()[..2]);
        }
        put(&mut status, 16, &entry.pending.set().raw().to_le_bytes());
        put(&mut status, 24, &entry.mask.raw().to_le_bytes());
        self.put_ids(&mut status[32..48], task.as_u32());
        put(&mut status, PR_REG, &general);
        // The floating-point registers follow in a note.
        put(&mut status, PR_REG + GENERAL, &1i32.to_le_bytes());
        note(notes, NT_PRSTATUS, &status);
        more(self, notes);
        note(notes, NT_PRFPREG, &floats);
        let mut vectors = [0; super::ptrace::VECTOR_SET];
        if self.vector_regs(task, &mut vectors).is_ok() {
            named_note(notes, b"LINUX\0", NT_RISCV_VECTOR, &vectors);
        }
    }

    /// Thread, parent, process group and session as the process knows them.
    fn put_ids(&self, out: &mut [u8], id: u32) {
        let process = self.proc();
        let ids = [
            id,
            process.parent.as_u32(),
            process.pgid.as_u32(),
            process.sid.as_u32(),
        ];
        for (at, id) in ids.into_iter().enumerate() {
            put(out, at * 4, &self.pid_out(id).to_le_bytes());
        }
    }

    /// `struct elf_prpsinfo`.
    fn psinfo(&self) -> [u8; PRPSINFO] {
        let process = self.proc();
        let mut info = [0; PRPSINFO];
        info[1] = b'R';
        info[3] = self.me().sched.nice.to_le_bytes()[0];
        put(
            &mut info,
            16,
            &self.uid_out(process.cred.ruid).to_le_bytes(),
        );
        put(
            &mut info,
            20,
            &self.gid_out(process.cred.rgid).to_le_bytes(),
        );
        self.put_ids(&mut info[24..40], self.pid.as_u32());
        let name = process.comm();
        put(&mut info, 40, &name[..name.len().min(15)]);
        let arguments = process.image.argv.join(&b' ');
        put(&mut info, 56, &arguments[..arguments.len().min(79)]);
        info
    }
}

fn put(out: &mut [u8], at: usize, bytes: &[u8]) {
    out[at..at + bytes.len()].copy_from_slice(bytes);
}

/// Appends an ELF note of the kernel's, each part of it padded to four bytes.
fn note(notes: &mut Vec<u8>, kind: u32, data: &[u8]) {
    named_note(notes, b"CORE\0", kind, data);
}

/// One of `owner`, a name with the zero that ends it.
fn named_note(notes: &mut Vec<u8>, owner: &[u8], kind: u32, data: &[u8]) {
    let len = |bytes: &[u8]| u32::try_from(bytes.len()).expect("a note is small");
    for word in [len(owner), len(data), kind] {
        notes.extend(word.to_le_bytes());
    }
    notes.extend(owner);
    notes.resize(notes.len().next_multiple_of(4), 0);
    notes.extend(data);
    notes.resize(notes.len().next_multiple_of(4), 0);
}

/// A name for use in that of a file: with no `/`, and not one of a directory.
fn in_a_name(name: &[u8]) -> Vec<u8> {
    match name {
        b"." => b"!".to_vec(),
        b".." => b"!.".to_vec(),
        name => name
            .iter()
            .map(|byte| if *byte == b'/' { b'!' } else { *byte })
            .collect(),
    }
}
