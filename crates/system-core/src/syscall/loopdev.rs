//! The `ioctl` requests of the loop devices: `/dev/loop-control` says which is free, and
//! `/dev/loopN` is given a file, asked what it has, and has it taken away.

use super::Cx;
use crate::abi::{Access, Errno, Fd};
use crate::file::{FileKind, OpenFile};
use crate::vfs::loopdev::{LO_FLAGS_AUTOCLEAR, LO_FLAGS_READ_ONLY, LO_NAME_SIZE};

/// `struct loop_info64`: where the fields read and written here are.
mod info {
    pub(super) const SIZE: usize = 232;
    pub(super) const DEVICE: usize = 0;
    pub(super) const INODE: usize = 8;
    pub(super) const OFFSET: usize = 24;
    pub(super) const SIZELIMIT: usize = 32;
    pub(super) const NUMBER: usize = 40;
    pub(super) const ENCRYPT_TYPE: usize = 44;
    pub(super) const FLAGS: usize = 52;
    pub(super) const FILE_NAME: usize = 56;
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

impl Cx<'_> {
    /// `LOOP_SET_FD`: the regular file open as `fd` is what the device `number` shows. The
    /// device is read-only: nothing is written through it here.
    pub(super) fn loop_set_fd(&mut self, number: u32, fd: i64) -> Result<(), Errno> {
        let backing = self.file(Fd::from_raw(fd))?;
        let FileKind::Regular(file) = backing.kind else {
            return Err(Errno::EINVAL);
        };
        if backing.flags.get().access() == Access::Write {
            return Err(Errno::EBADF);
        }
        let file = self.vfs.canon(file);
        self.vfs.loop_attach(number, file, LO_FLAGS_READ_ONLY)
    }

    /// `LOOP_SET_STATUS64`: where in the file the device starts, how much of it there is,
    /// whether the file is let go with the last mount, and the name to show.
    pub(super) fn loop_set_status(&mut self, number: u32, status: &[u8]) -> Result<(), Errno> {
        if status.len() < info::SIZE {
            return Err(Errno::EINVAL);
        }
        // A transfer that encrypts is one Linux no longer has either.
        if u32_at(status, info::ENCRYPT_TYPE) != 0 {
            return Err(Errno::EINVAL);
        }
        let device = self.vfs.loop_device_mut(number).ok_or(Errno::ENXIO)?;
        device.offset = u64_at(status, info::OFFSET);
        device.limit = u64_at(status, info::SIZELIMIT);
        let autoclear = u32_at(status, info::FLAGS) & LO_FLAGS_AUTOCLEAR;
        device.flags = (device.flags & !LO_FLAGS_AUTOCLEAR) | autoclear;
        device
            .name
            .copy_from_slice(&status[info::FILE_NAME..info::FILE_NAME + LO_NAME_SIZE]);
        // The name ends, however it was written.
        device.name[LO_NAME_SIZE - 1] = 0;
        Ok(())
    }

    /// `LOOP_GET_STATUS64`; `ENXIO` says the device has no file, which is how a free one is
    /// found.
    pub(super) fn loop_status(&mut self, number: u32, out: &mut [u8]) -> Result<(), Errno> {
        let device = self.vfs.loop_device(number).ok_or(Errno::ENXIO)?.clone();
        let attr = self.vfs.inode_attr(device.file);
        out.fill(0);
        let mut put = |at: usize, bytes: &[u8]| out[at..at + bytes.len()].copy_from_slice(bytes);
        let dev = self.vfs.mount_entry(attr.mount).dev;
        put(info::DEVICE, &dev.encode().to_le_bytes());
        put(info::INODE, &attr.ino.to_le_bytes());
        put(info::OFFSET, &device.offset.to_le_bytes());
        put(info::SIZELIMIT, &device.limit.to_le_bytes());
        put(info::NUMBER, &number.to_le_bytes());
        put(info::FLAGS, &device.flags.to_le_bytes());
        put(info::FILE_NAME, &device.name);
        Ok(())
    }

    /// `LOOP_CONFIGURE`: `LOOP_SET_FD` and `LOOP_SET_STATUS64` as one request, of a
    /// `struct loop_config`: the descriptor, a block size, and the status.
    pub(super) fn loop_configure(&mut self, number: u32, config: &[u8]) -> Result<(), Errno> {
        if config.len() < 8 + info::SIZE {
            return Err(Errno::EINVAL);
        }
        let block = u32_at(config, 4);
        if block != 0 && !(block.is_power_of_two() && (512..=4096).contains(&block)) {
            return Err(Errno::EINVAL);
        }
        self.loop_set_fd(number, i64::from(u32_at(config, 0)))?;
        let set = self.loop_set_status(number, &config[8..8 + info::SIZE]);
        if set.is_err() {
            self.vfs.loop_detach(number)?;
        }
        set
    }

    /// Reads the loop device `number` at `offset`: the bytes of its file, and nothing past
    /// its end or from a device with no file.
    pub(super) fn loop_read(
        &mut self,
        number: u32,
        offset: u64,
        buf: &mut [u8],
    ) -> Result<usize, Errno> {
        let Some((file, start, size)) = self.vfs.loop_span(number) else {
            return Ok(0);
        };
        let rest = usize::try_from(size.saturating_sub(offset)).unwrap_or(usize::MAX);
        let take = buf.len().min(rest);
        self.vfs.read(file, start + offset, &mut buf[..take])
    }

    /// How many bytes the loop device `number` has; none without a file.
    pub(super) fn loop_size(&self, number: u32) -> u64 {
        self.vfs.loop_span(number).map_or(0, |(_, _, size)| size)
    }

    /// The loop device an open file is, when it is one.
    pub(super) fn loop_of(file: &OpenFile) -> Option<u32> {
        match file.kind {
            FileKind::Device(_, crate::file::Device::Loop(number)) => Some(number),
            _ => None,
        }
    }
}
