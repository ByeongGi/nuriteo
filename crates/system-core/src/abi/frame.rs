//! Syscall request frames: layout, a builder for callers, and the decoder into [`Syscall`].
//!
//! A pointer argument is a byte offset from the start of the frame, so `0` is `NULL`. Input
//! pointers address the input region and output pointers the output region that follows it.
//! Each output argument carries its own offset and size; outputs of one call must not overlap.
//! An `iovec` array lives in the input region and its entries are offsets into the input region
//! (`writev`) or the output region (`readv`).

use super::generated::{
    Errno, FRAME_ABI_VERSION, FRAME_ARG_COUNT, FRAME_HEADER_LENGTH, FRAME_MAGIC,
    FRAME_MAX_DATA_LENGTH, Iovec, Msghdr, NuriteoFutexWord, Syscall, Timespec, decode_args, futex,
    limits,
};
use super::types::{
    FutexTimeout, MsgIn, MsgOut, PathArg, SizedOut, SpawnRequest, sint, timespec_pair, uint,
};

const MAGIC: usize = 0;
const ABI: usize = 4;
const FLAGS: usize = 6;
const NR: usize = 8;
const TID: usize = 12;
const ARGS: usize = 16;
const RET: usize = 64;
const IN_LEN: usize = 72;
const OUT_LEN: usize = 76;

/// A decoded request: the thread id the caller claims and the typed call.
#[derive(Debug)]
pub struct Request<'f> {
    /// Thread id from the header; the channel, not this field, identifies the caller.
    pub tid: u32,
    /// The typed syscall.
    pub call: Syscall<'f>,
}

/// The call number and the six arguments of a request frame as it holds them, zero for a frame
/// too short to.
pub(crate) fn raw_call(frame: &[u8]) -> (u32, [i64; FRAME_ARG_COUNT]) {
    let mut args = [0; FRAME_ARG_COUNT];
    let mut number = 0;
    if frame.len() >= FRAME_HEADER_LENGTH {
        number = u32_at(frame, NR);
        for (index, arg) in args.iter_mut().enumerate() {
            *arg = i64_at(frame, ARGS + index * 8);
        }
    }
    (number, args)
}

/// Whether two frames hold the same call with the same input. What the output region holds, and
/// the result, are not part of it.
pub(crate) fn same_call(a: &[u8], b: &[u8]) -> bool {
    let input = |frame: &[u8]| regions(frame).map(|(input, _)| FRAME_HEADER_LENGTH + input);
    let (Ok(a_end), Ok(b_end)) = (input(a), input(b)) else {
        return false;
    };
    a.len() == b.len() && a[..RET] == b[..RET] && a[IN_LEN..a_end] == b[IN_LEN..b_end]
}

/// The lengths of the input and the output region of a frame.
///
/// # Errors
///
/// `EINVAL` for what is not a frame, or is shorter than it says.
fn regions(frame: &[u8]) -> Result<(usize, usize), Errno> {
    if frame.len() < FRAME_HEADER_LENGTH
        || u32_at(frame, MAGIC) != FRAME_MAGIC
        || u16_at(frame, ABI) != FRAME_ABI_VERSION
        || u16_at(frame, FLAGS) != 0
    {
        return Err(Errno::EINVAL);
    }
    let (input, output) = (usize_at(frame, IN_LEN), usize_at(frame, OUT_LEN));
    let length = input.checked_add(output).ok_or(Errno::EINVAL)?;
    if length > FRAME_MAX_DATA_LENGTH || length > frame.len() - FRAME_HEADER_LENGTH {
        return Err(Errno::EINVAL);
    }
    Ok((input, output))
}

/// The length of the output region of `frame`, which the kernel is to keep and run later.
///
/// # Errors
///
/// As [`decode_request`] for the header.
pub(crate) fn kept_frame(frame: &[u8]) -> Result<usize, Errno> {
    regions(frame).map(|(_, output)| output)
}

/// Whether what is written at `at` of a kept frame, a word at most, leaves it one: the lengths
/// of its regions are not its content.
pub(crate) fn may_patch(at: usize) -> bool {
    at <= IN_LEN - 8 || at >= FRAME_HEADER_LENGTH
}

/// Decodes a request frame, borrowing its input and output regions.
///
/// # Errors
///
/// `EINVAL` for a malformed header or flags the call rejects, `EFAULT` for a pointer outside its
/// region or outputs that overlap, and `ENAMETOOLONG` for a path of `PATH_MAX` bytes or more.
pub fn decode_request(frame: &mut [u8]) -> Result<Request<'_>, Errno> {
    let (in_len, out_len) = regions(frame)?;
    let data_len = in_len + out_len;
    let number = u32_at(frame, NR);
    let tid = u32_at(frame, TID);
    let mut args = [0; FRAME_ARG_COUNT];
    for (index, arg) in args.iter_mut().enumerate() {
        *arg = i64_at(frame, ARGS + index * 8);
    }
    let data = &mut frame[FRAME_HEADER_LENGTH..FRAME_HEADER_LENGTH + data_len];
    let (input, output) = data.split_at_mut(in_len);
    let mut regions = Regions {
        input,
        free: vec![(0, output)],
        out_start: FRAME_HEADER_LENGTH + in_len,
    };
    let call = decode_args(number, args, &mut regions)?;
    Ok(Request { tid, call })
}

/// Writes the return value into a frame header.
///
/// # Panics
///
/// Panics when the frame is shorter than the header.
pub fn set_frame_ret(frame: &mut [u8], ret: i64) {
    frame[RET..RET + 8].copy_from_slice(&ret.to_le_bytes());
}

/// Makes a frame a request for the call `number`, with the arguments it has.
///
/// # Panics
///
/// Panics when the frame is shorter than the header.
pub fn set_frame_nr(frame: &mut [u8], number: u32) {
    frame[NR..NR + 4].copy_from_slice(&number.to_le_bytes());
}

/// Reads the return value from a frame header.
///
/// # Panics
///
/// Panics when the frame is shorter than the header.
#[must_use]
pub fn frame_ret(frame: &[u8]) -> i64 {
    i64_at(frame, RET)
}

/// Returns the output region of a frame.
///
/// # Panics
///
/// Panics when the frame is shorter than its header says.
#[must_use]
pub fn frame_output(frame: &[u8]) -> &[u8] {
    let start = FRAME_HEADER_LENGTH + usize_at(frame, IN_LEN);
    &frame[start..start + usize_at(frame, OUT_LEN)]
}

/// Builds a request frame from raw arguments, input bytes, and output reservations.
#[derive(Debug, Clone)]
pub struct FrameBuilder {
    number: u32,
    tid: u32,
    args: [i64; FRAME_ARG_COUNT],
    input: Vec<u8>,
    outputs: Vec<(usize, usize)>,
    prefilled: Vec<(usize, Vec<u8>)>,
    iovec_outputs: Vec<(usize, usize)>,
    /// Pointer fields in the output region and the output offsets they point at.
    out_pointers: Vec<(usize, usize)>,
    out_len: usize,
}

impl FrameBuilder {
    /// Starts a frame for syscall `number` from thread `tid`.
    #[must_use]
    pub fn new(number: u32, tid: u32) -> Self {
        Self {
            number,
            tid,
            args: [0; FRAME_ARG_COUNT],
            input: Vec::new(),
            outputs: Vec::new(),
            prefilled: Vec::new(),
            iovec_outputs: Vec::new(),
            out_pointers: Vec::new(),
            out_len: 0,
        }
    }

    /// Sets argument `index` to a plain value.
    pub fn arg(&mut self, index: usize, value: i64) -> &mut Self {
        self.args[index] = value;
        self
    }

    /// Copies `bytes` into the input region and points argument `index` at them.
    pub fn input(&mut self, index: usize, bytes: &[u8]) -> &mut Self {
        self.args[index] = offset(FRAME_HEADER_LENGTH + self.input.len());
        self.input.extend_from_slice(bytes);
        self
    }

    /// Reserves `len` output bytes and points argument `index` at them.
    pub fn output(&mut self, index: usize, len: usize) -> &mut Self {
        self.outputs.push((index, self.out_len));
        self.out_len += len;
        self
    }

    /// Places `bytes` in the output region and points argument `index` at them, for arguments
    /// the kernel reads and then overwrites, such as `ppoll`'s `pollfd` array.
    pub fn inout(&mut self, index: usize, bytes: &[u8]) -> &mut Self {
        self.prefilled.push((self.out_len, bytes.to_vec()));
        self.output(index, bytes.len())
    }

    /// Copies each buffer into the input region and points argument `index` at an `iovec`
    /// array describing them.
    pub fn input_iovec(&mut self, index: usize, buffers: &[&[u8]]) -> &mut Self {
        let entries: Vec<(i64, usize)> = buffers
            .iter()
            .map(|buffer| {
                let base = offset(FRAME_HEADER_LENGTH + self.input.len());
                self.input.extend_from_slice(buffer);
                (base, buffer.len())
            })
            .collect();
        self.args[index] = offset(FRAME_HEADER_LENGTH + self.input.len());
        for (base, len) in entries {
            self.push_iovec(base, len);
        }
        self
    }

    /// Reserves one output buffer per length and points argument `index` at an `iovec` array
    /// describing them, in order.
    pub fn output_iovec(&mut self, index: usize, lens: &[usize]) -> &mut Self {
        self.args[index] = offset(FRAME_HEADER_LENGTH + self.input.len());
        for &len in lens {
            self.iovec_outputs.push((self.input.len(), self.out_len));
            self.push_iovec(0, len);
            self.out_len += len;
        }
        self
    }

    /// Places a `msghdr` for `sendmsg` in the input region with its name, buffers, and control
    /// bytes, and points argument `index` at it; an empty name or control is a null pointer.
    pub fn msghdr_in(
        &mut self,
        index: usize,
        name: Option<&[u8]>,
        iov: &[&[u8]],
        control: &[u8],
    ) -> &mut Self {
        let name_at = name.map(|name| self.append_input(name));
        let control_at = (!control.is_empty()).then(|| self.append_input(control));
        let entries: Vec<(i64, usize)> = iov
            .iter()
            .map(|buffer| (self.append_input(buffer), buffer.len()))
            .collect();
        let iov_at = offset(FRAME_HEADER_LENGTH + self.input.len());
        for (base, len) in entries {
            self.push_iovec(base, len);
        }
        let header = Msghdr {
            msg_name: name_at.unwrap_or(0),
            msg_namelen: name.map_or(0, |name| len_u32(name.len())),
            msg_iov: iov_at,
            msg_iovlen: iov.len() as u64,
            msg_control: control_at.unwrap_or(0),
            msg_controllen: control.len() as u64,
            msg_flags: 0,
        };
        let mut bytes = vec![0; Msghdr::SIZE];
        header.encode(&mut bytes);
        self.args[index] = offset(FRAME_HEADER_LENGTH + self.input.len());
        self.input.extend_from_slice(&bytes);
        self
    }

    /// Reserves a `msghdr` for `recvmsg` in the output region with a name buffer of
    /// `name_len` bytes, one output buffer per `iov` length, and `control_len` control bytes,
    /// and points argument `index` at it; a zero length is a null pointer.
    pub fn msghdr_out(
        &mut self,
        index: usize,
        name_len: usize,
        iov: &[usize],
        control_len: usize,
    ) -> &mut Self {
        let iov_at = offset(FRAME_HEADER_LENGTH + self.input.len());
        let header_at = self.out_len;
        let header = Msghdr {
            msg_name: 0,
            msg_namelen: len_u32(name_len),
            msg_iov: iov_at,
            msg_iovlen: iov.len() as u64,
            msg_control: 0,
            msg_controllen: control_len as u64,
            msg_flags: 0,
        };
        let mut bytes = vec![0; Msghdr::SIZE];
        header.encode(&mut bytes);
        self.inout(index, &bytes);
        if name_len > 0 {
            self.out_pointers
                .push((header_at + Msghdr::OFFSET_MSG_NAME, self.out_len));
            self.out_len += name_len;
        }
        for &len in iov {
            self.iovec_outputs.push((self.input.len(), self.out_len));
            self.push_iovec(0, len);
            self.out_len += len;
        }
        if control_len > 0 {
            self.out_pointers
                .push((header_at + Msghdr::OFFSET_MSG_CONTROL, self.out_len));
            self.out_len += control_len;
        }
        self
    }

    fn append_input(&mut self, bytes: &[u8]) -> i64 {
        let at = offset(FRAME_HEADER_LENGTH + self.input.len());
        self.input.extend_from_slice(bytes);
        at
    }

    fn push_iovec(&mut self, base: i64, len: usize) {
        let mut entry = [0; Iovec::SIZE];
        Iovec {
            iov_base: base,
            iov_len: len as u64,
        }
        .encode(&mut entry);
        self.input.extend_from_slice(&entry);
    }

    /// Encodes the frame.
    #[must_use]
    pub fn build(&self) -> Vec<u8> {
        let mut args = self.args;
        let out_start = FRAME_HEADER_LENGTH + self.input.len();
        for &(index, start) in &self.outputs {
            args[index] = offset(out_start + start);
        }
        let mut frame = vec![0; out_start + self.out_len];
        frame[MAGIC..MAGIC + 4].copy_from_slice(&FRAME_MAGIC.to_le_bytes());
        frame[ABI..ABI + 2].copy_from_slice(&FRAME_ABI_VERSION.to_le_bytes());
        frame[NR..NR + 4].copy_from_slice(&self.number.to_le_bytes());
        frame[TID..TID + 4].copy_from_slice(&self.tid.to_le_bytes());
        for (index, arg) in args.iter().enumerate() {
            frame[ARGS + index * 8..ARGS + index * 8 + 8].copy_from_slice(&arg.to_le_bytes());
        }
        frame[IN_LEN..IN_LEN + 4].copy_from_slice(&len_u32(self.input.len()).to_le_bytes());
        frame[OUT_LEN..OUT_LEN + 4].copy_from_slice(&len_u32(self.out_len).to_le_bytes());
        frame[FRAME_HEADER_LENGTH..out_start].copy_from_slice(&self.input);
        for (start, bytes) in &self.prefilled {
            frame[out_start + start..out_start + start + bytes.len()].copy_from_slice(bytes);
        }
        for &(entry, start) in &self.iovec_outputs {
            let at = FRAME_HEADER_LENGTH + entry + Iovec::OFFSET_IOV_BASE;
            frame[at..at + 8].copy_from_slice(&offset(out_start + start).to_le_bytes());
        }
        for &(field, target) in &self.out_pointers {
            let at = out_start + field;
            frame[at..at + 8].copy_from_slice(&offset(out_start + target).to_le_bytes());
        }
        frame
    }
}

fn offset(value: usize) -> i64 {
    i64::try_from(value).expect("frame offsets fit in i64")
}

fn len_u32(value: usize) -> u32 {
    u32::try_from(value).expect("frame regions fit in u32")
}

/// Converts a raw size argument to a byte count.
pub(super) fn len(raw: i64) -> u64 {
    raw.cast_unsigned()
}

/// The input and output regions of one frame, consumed by the generated argument decoder.
///
/// Output slices are cut from `free`, the parts of the output region not yet handed out, so
/// two outputs of one call can never alias.
pub(super) struct Regions<'f> {
    input: &'f [u8],
    free: Vec<(usize, &'f mut [u8])>,
    out_start: usize,
}

impl<'f> Regions<'f> {
    pub(super) fn input(&self, ptr: i64, len: u64) -> Result<&'f [u8], Errno> {
        if len == 0 {
            return Ok(&[]);
        }
        let start = region_start(ptr, FRAME_HEADER_LENGTH)?;
        let end = region_end(start, len, self.input.len())?;
        Ok(&self.input[start..end])
    }

    pub(super) fn output(&mut self, ptr: i64, len: u64) -> Result<&'f mut [u8], Errno> {
        if len == 0 {
            return Ok(&mut []);
        }
        let start = region_start(ptr, self.out_start)?;
        let len = usize::try_from(len).map_err(|_| Errno::EFAULT)?;
        let end = start.checked_add(len).ok_or(Errno::EFAULT)?;
        let index = self
            .free
            .iter()
            .position(|(at, chunk)| *at <= start && end <= at + chunk.len())
            .ok_or(Errno::EFAULT)?;
        let (at, chunk) = self.free.swap_remove(index);
        let (before, rest) = chunk.split_at_mut(start - at);
        let (taken, after) = rest.split_at_mut(len);
        self.free.push((at, before));
        self.free.push((end, after));
        Ok(taken)
    }

    pub(super) fn path(&self, ptr: i64) -> Result<PathArg<'f>, Errno> {
        let start = region_start(ptr, FRAME_HEADER_LENGTH)?;
        let rest = self.input.get(start..).ok_or(Errno::EFAULT)?;
        let len = rest
            .iter()
            .position(|byte| *byte == 0)
            .ok_or(Errno::EFAULT)?;
        if len >= limits::PATH_MAX {
            return Err(Errno::ENAMETOOLONG);
        }
        Ok(PathArg::new(&rest[..len]))
    }

    pub(super) fn path_or_null(&self, ptr: i64) -> Result<Option<PathArg<'f>>, Errno> {
        if ptr == 0 {
            Ok(None)
        } else {
            self.path(ptr).map(Some)
        }
    }

    pub(super) fn timespec_pair_or_null(&self, ptr: i64) -> Result<Option<[Timespec; 2]>, Errno> {
        if ptr == 0 {
            return Ok(None);
        }
        let bytes = self.input(ptr, 2 * Timespec::SIZE as u64)?;
        Ok(Some(timespec_pair(bytes)))
    }

    /// An output array of `count` structs of `size` bytes; a negative `count` is empty so the
    /// handler can reject it with Linux's errno.
    pub(super) fn array(
        &mut self,
        ptr: i64,
        count: i64,
        size: usize,
    ) -> Result<&'f mut [u8], Errno> {
        let count = u64::try_from(sint(count)).unwrap_or(0);
        self.output(ptr, count * size as u64)
    }

    /// `count` records of `size` bytes the caller passes in; a count below zero is none.
    pub(super) fn input_array(&self, ptr: i64, count: i64, size: usize) -> Result<&'f [u8], Errno> {
        let count = u64::try_from(sint(count)).unwrap_or(0);
        self.input(ptr, count * size as u64)
    }

    /// A socket address of `len` bytes, as Linux `move_addr_to_kernel` checks it: a length
    /// below zero or above `sockaddr_storage` is `EINVAL`.
    pub(super) fn sockaddr(&self, ptr: i64, len: i64) -> Result<&'f [u8], Errno> {
        let len = u64::try_from(sint(len))
            .ok()
            .filter(|len| *len <= SOCKADDR_STORAGE)
            .ok_or(Errno::EINVAL)?;
        if len > 0 && ptr == 0 {
            return Err(Errno::EFAULT);
        }
        self.input(ptr, len)
    }

    /// A socket address, or `None` for a null pointer, whose length is then ignored.
    pub(super) fn sockaddr_or_null(&self, ptr: i64, len: i64) -> Result<Option<&'f [u8]>, Errno> {
        if ptr == 0 {
            return Ok(None);
        }
        self.sockaddr(ptr, len).map(Some)
    }

    /// An option value for `setsockopt`; a negative length is `EINVAL`.
    pub(super) fn option_in(&self, ptr: i64, len: i64) -> Result<&'f [u8], Errno> {
        let len = u64::try_from(sint(len)).map_err(|_| Errno::EINVAL)?;
        self.input(ptr, len)
    }

    /// An output buffer sized by the `socklen_t` at `len_ptr`, which the call rewrites; `None`
    /// for a null buffer. A negative length is `EINVAL`.
    pub(super) fn sized_out(
        &mut self,
        ptr: i64,
        len_ptr: i64,
    ) -> Result<Option<SizedOut<'f>>, Errno> {
        if ptr == 0 {
            return Ok(None);
        }
        let len = self.output(len_ptr, 4)?;
        let capacity = i32::from_le_bytes(len[..4].try_into().expect("4 bytes"));
        let capacity = u64::try_from(capacity).map_err(|_| Errno::EINVAL)?;
        let buf = self.output(ptr, capacity)?;
        Ok(Some(SizedOut::new(buf, len)))
    }

    /// A `msghdr` for `sendmsg`: its name, iovec buffers, and control bytes in the input region.
    pub(super) fn msghdr_in(&self, ptr: i64) -> Result<MsgIn<'f>, Errno> {
        let header = Msghdr::decode(self.input(ptr, Msghdr::SIZE as u64)?);
        let name = if header.msg_name == 0 {
            None
        } else {
            Some(self.sockaddr(header.msg_name, i64::from(header.msg_namelen))?)
        };
        let iov = self.iovec_in(header.msg_iov, iovlen(header.msg_iovlen)?)?;
        let control = self.input(header.msg_control, header.msg_controllen)?;
        Ok(MsgIn { name, iov, control })
    }

    /// A `msghdr` for `recvmsg`: the header in the output region, its iovec array in the input
    /// region, and the name, data, and control buffers in the output region.
    pub(super) fn msghdr_out(&mut self, ptr: i64) -> Result<MsgOut<'f>, Errno> {
        let header_bytes = self.output(ptr, Msghdr::SIZE as u64)?;
        let header = Msghdr::decode(header_bytes);
        let name = if header.msg_name == 0 {
            None
        } else {
            Some(self.output(header.msg_name, u64::from(header.msg_namelen))?)
        };
        let iov = self.iovec_out(header.msg_iov, iovlen(header.msg_iovlen)?)?;
        let control = if header.msg_control == 0 {
            None
        } else {
            Some(self.output(header.msg_control, header.msg_controllen)?)
        };
        Ok(MsgOut::new(header_bytes, name, iov, control))
    }

    /// A `nuriteo_futex_word` record; a null pointer is `EFAULT`, as Linux faults reading it.
    pub(super) fn futex_word(&self, ptr: i64) -> Result<NuriteoFutexWord, Errno> {
        Ok(NuriteoFutexWord::decode(
            self.input(ptr, NuriteoFutexWord::SIZE as u64)?,
        ))
    }

    /// A `nuriteo_futex_word` record, or `None` for a null pointer.
    pub(super) fn futex_word_or_null(&self, ptr: i64) -> Result<Option<NuriteoFutexWord>, Errno> {
        if ptr == 0 {
            return Ok(None);
        }
        self.futex_word(ptr).map(Some)
    }

    /// The fourth `futex` argument: a `timespec` pointer for the waits, `val2` for the
    /// requeues, unused otherwise.
    pub(super) fn futex_timeout(&self, op: i64, raw: i64) -> Result<FutexTimeout, Errno> {
        let command =
            sint(op).cast_unsigned() & !(futex::FUTEX_PRIVATE_FLAG | futex::FUTEX_CLOCK_REALTIME);
        Ok(match command {
            futex::FUTEX_WAIT | futex::FUTEX_WAIT_BITSET if raw == 0 => FutexTimeout::Forever,
            futex::FUTEX_WAIT | futex::FUTEX_WAIT_BITSET => {
                FutexTimeout::At(Timespec::decode(self.input(raw, Timespec::SIZE as u64)?))
            }
            futex::FUTEX_REQUEUE | futex::FUTEX_CMP_REQUEUE | futex::FUTEX_WAKE_OP => {
                FutexTimeout::Value(uint(raw))
            }
            _ => FutexTimeout::Unused,
        })
    }

    /// A `nuriteo_spawn` block of `len` bytes.
    pub(super) fn spawn_block(&self, ptr: i64, len: i64) -> Result<SpawnRequest<'f>, Errno> {
        SpawnRequest::decode(self.input(ptr, super::frame::len(len))?)
    }

    /// A signal mask argument: `None` for a null pointer.
    ///
    /// Linux rejects any `sigsetsize` but 8 with `EINVAL` when a mask is given.
    pub(super) fn sigset(&self, ptr: i64, sigsetsize: i64) -> Result<Option<u64>, Errno> {
        if ptr == 0 {
            return Ok(None);
        }
        if sigsetsize != 8 {
            return Err(Errno::EINVAL);
        }
        let bytes = self.input(ptr, 8)?;
        Ok(Some(u64::from_le_bytes(bytes.try_into().expect("8 bytes"))))
    }

    /// Reads an `iovec` array of `count` entries, as Linux `import_iovec` checks it.
    fn iovecs(&self, ptr: i64, count: i64) -> Result<Vec<Iovec>, Errno> {
        let count = u64::try_from(count)
            .ok()
            .filter(|count| *count <= limits::UIO_MAXIOV as u64)
            .ok_or(Errno::EINVAL)?;
        let bytes = self.input(ptr, count * Iovec::SIZE as u64)?;
        let entries: Vec<Iovec> = bytes.chunks_exact(Iovec::SIZE).map(Iovec::decode).collect();
        if entries.iter().any(|entry| entry.iov_len.cast_signed() < 0) {
            return Err(Errno::EINVAL);
        }
        Ok(entries)
    }

    pub(super) fn iovec_in(&self, ptr: i64, count: i64) -> Result<Vec<&'f [u8]>, Errno> {
        self.iovecs(ptr, count)?
            .into_iter()
            .map(|entry| self.input(entry.iov_base, entry.iov_len))
            .collect()
    }

    pub(super) fn iovec_out(&mut self, ptr: i64, count: i64) -> Result<Vec<&'f mut [u8]>, Errno> {
        self.iovecs(ptr, count)?
            .into_iter()
            .map(|entry| self.output(entry.iov_base, entry.iov_len))
            .collect()
    }
}

/// Bytes of `struct sockaddr_storage`, the longest address a call takes.
const SOCKADDR_STORAGE: u64 = 128;

/// `msg_iovlen` as the count the iovec reader takes; Linux rejects counts above `UIO_MAXIOV`.
fn iovlen(raw: u64) -> Result<i64, Errno> {
    i64::try_from(raw).map_err(|_| Errno::EMSGSIZE)
}

fn region_start(ptr: i64, base: usize) -> Result<usize, Errno> {
    usize::try_from(ptr)
        .ok()
        .and_then(|ptr| ptr.checked_sub(base))
        .ok_or(Errno::EFAULT)
}

fn region_end(start: usize, len: u64, region: usize) -> Result<usize, Errno> {
    usize::try_from(len)
        .ok()
        .and_then(|len| start.checked_add(len))
        .filter(|end| *end <= region)
        .ok_or(Errno::EFAULT)
}

fn u16_at(frame: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([frame[at], frame[at + 1]])
}

fn u32_at(frame: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(frame[at..at + 4].try_into().expect("4 bytes"))
}

fn usize_at(frame: &[u8], at: usize) -> usize {
    usize::try_from(u32_at(frame, at)).expect("u32 fits in usize")
}

fn i64_at(frame: &[u8], at: usize) -> i64 {
    i64::from_le_bytes(frame[at..at + 8].try_into().expect("8 bytes"))
}
