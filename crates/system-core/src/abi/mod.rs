//! aarch64 Linux syscall ABI: numbers, errno, flags, struct layouts, and the frame decoder.
//!
//! Everything except the frame codec and argument types is generated from
//! `packages/protocol/syscalls.json`.

mod frame;
#[rustfmt::skip]
mod generated;
mod types;

pub use frame::{
    FrameBuilder, Request, decode_request, frame_output, frame_ret, set_frame_nr, set_frame_ret,
};
pub(crate) use frame::{kept_frame, may_patch, raw_call, same_call};
pub use generated::*;
pub use types::{
    Access, AccessMode, AtFlags, ClockId, Cloexec, CloseRangeFlags, DirFd, Dup3Flags,
    EpollCreateFlags, EventFdFlags, FcntlCmd, Fd, FileAction, FutexTimeout, GetrandomFlags,
    KnownFlags, Mode, MsgIn, MsgOut, OpenFlags, PathArg, PipeFlags, RLIM_INFINITY, RenameFlags,
    SizedOut, SpawnBlock, SpawnRequest, StatxMask, Whence, Whiteout,
};
