//! The `ioctl` requests of the loop devices: `/dev/loop-control` says which is free, and
//! `/dev/loopN` is given a file, asked what it has, and has it taken away.

use super::Cx;
use crate::abi::{Access, Errno, Fd};
use crate::file::{FileKind, OpenFile};
use crate::vfs::loopdev::{
    LO_FLAGS_AUTOCLEAR, LO_FLAGS_PARTSCAN, LO_FLAGS_READ_ONLY, LO_NAME_SIZE,
};
use crate::vfs::{InodeId, Vnode};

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

fn check_sector(size: u32) -> Result<(), Errno> {
    if size.is_power_of_two() && (512..=4096).contains(&size) {
        Ok(())
    } else {
        Err(Errno::EINVAL)
    }
}

impl Cx<'_> {
    /// `LOOP_SET_FD`: the regular file open as `fd` is what the device `number` shows. The
    /// device is read-only when the file or the device is open to be read only, and when a
    /// program serves the file: what is written back later could not wait for that.
    pub(super) fn loop_set_fd(
        &mut self,
        device: &OpenFile,
        number: u32,
        fd: i64,
    ) -> Result<(), Errno> {
        let backing = self.file(Fd::from_raw(fd))?;
        let FileKind::Regular(file) = backing.kind else {
            return Err(Errno::EINVAL);
        };
        if backing.flags.get().access() == Access::Write {
            return Err(Errno::EBADF);
        }
        let is_written = backing.access().writable()
            && device.access().writable()
            && backing.fuse.is_none()
            && !self.vfs.read_only(Vnode::Inode(file));
        let flags = if is_written { 0 } else { LO_FLAGS_READ_ONLY };
        let file = self.vfs.canon(file);
        self.vfs.loop_attach(number, file, flags)
    }

    /// `LOOP_CHANGE_FD`: another regular file, as long as the one the device has, which must be
    /// read-only.
    pub(super) fn loop_change_fd(&mut self, number: u32, fd: i64) -> Result<(), Errno> {
        let old = self.vfs.loop_device(number).ok_or(Errno::ENXIO)?;
        if old.flags & LO_FLAGS_READ_ONLY == 0 {
            return Err(Errno::EINVAL);
        }
        let old = old.file;
        let backing = self.file(Fd::from_raw(fd))?;
        let FileKind::Regular(file) = backing.kind else {
            return Err(Errno::EINVAL);
        };
        let file = self.vfs.canon(file);
        if self.vfs.inode_attr(file).size != self.vfs.inode_attr(old).size {
            return Err(Errno::EINVAL);
        }
        self.vfs.loop_change(number, file);
        Ok(())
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
        let (offset, limit) = (
            u64_at(status, info::OFFSET),
            u64_at(status, info::SIZELIMIT),
        );
        let is_mounted = self.vfs.image_on(number).is_some();
        let device = self.vfs.loop_device_mut(number).ok_or(Errno::ENXIO)?;
        // What a mounted filesystem writes goes to where it was read from.
        if is_mounted && (device.offset, device.limit) != (offset, limit) {
            return Err(Errno::EBUSY);
        }
        device.offset = offset;
        device.limit = limit;
        // To look for partitions is kept to be asked for: none are shown. It is not taken back.
        let set = u32_at(status, info::FLAGS) & (LO_FLAGS_AUTOCLEAR | LO_FLAGS_PARTSCAN);
        device.flags = (device.flags & !LO_FLAGS_AUTOCLEAR) | set;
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
    pub(super) fn loop_configure(
        &mut self,
        device: &OpenFile,
        number: u32,
        config: &[u8],
    ) -> Result<(), Errno> {
        if config.len() < 8 + info::SIZE {
            return Err(Errno::EINVAL);
        }
        let block = u32_at(config, 4);
        if block != 0 {
            check_sector(block)?;
        }
        self.loop_set_fd(device, number, i64::from(u32_at(config, 0)))?;
        let made = self.vfs.loop_device_mut(number).ok_or(Errno::ENXIO)?;
        made.flags |= u32_at(config, 8 + info::FLAGS) & LO_FLAGS_READ_ONLY;
        if block != 0 {
            made.sector = block;
        }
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
        // What is mounted shows as it is now.
        if self.vfs.image_on(number).is_some() {
            self.vfs.write_images()?;
        }
        let rest = usize::try_from(size.saturating_sub(offset)).unwrap_or(usize::MAX);
        let take = buf.len().min(rest);
        self.vfs.read(file, start + offset, &mut buf[..take])
    }

    /// Writes to the loop device `number` at `offset`, up to where it ends. One that is mounted
    /// is not written past the filesystem, which would not see it and write over it.
    pub(super) fn loop_write(
        &mut self,
        number: u32,
        offset: u64,
        buf: &[u8],
    ) -> Result<usize, Errno> {
        let (file, start, size) = self.loop_to_write(number)?;
        let rest = usize::try_from(size.saturating_sub(offset)).unwrap_or(usize::MAX);
        let take = buf.len().min(rest);
        if take == 0 {
            return if buf.is_empty() {
                Ok(0)
            } else {
                Err(Errno::ENOSPC)
            };
        }
        let now = self.now();
        let take = self.vfs.room(file, start + offset, take)?;
        self.vfs.write(file, start + offset, &buf[..take], now)?;
        self.vfs.count_written(number, take as u64);
        Ok(take)
    }

    fn loop_to_write(&self, number: u32) -> Result<(InodeId, u64, u64), Errno> {
        let Some(span) = self.vfs.loop_span(number) else {
            return Err(Errno::ENOSPC);
        };
        if !self.vfs.loop_is_written(number) {
            return Err(Errno::EPERM);
        }
        if self.vfs.image_on(number).is_some() {
            return Err(Errno::EBUSY);
        }
        Ok(span)
    }

    /// `BLKDISCARD` and `BLKZEROOUT`: the bytes of a range of the loop device `number`, two
    /// numbers of eight bytes, are zeros from now on and take no room in the file.
    pub(super) fn loop_discard(
        &mut self,
        device: &OpenFile,
        number: u32,
        range: &[u8],
    ) -> Result<(), Errno> {
        if !device.access().writable() {
            return Err(Errno::EBADF);
        }
        let (from, len) = (u64_at(range, 0), u64_at(range, 8));
        let (file, start, size) = self.loop_to_write(number)?;
        let sector = self.loop_sector(number);
        let aligned = from.is_multiple_of(sector) && len.is_multiple_of(sector);
        let inside = from.checked_add(len).is_some_and(|end| end <= size);
        if !aligned || !inside || len == 0 {
            return Err(Errno::EINVAL);
        }
        let now = self.now();
        self.vfs.punch(file, start + from, len, now)
    }

    /// The size of a sector of the loop device `number`.
    pub(super) fn loop_sector(&self, number: u32) -> u64 {
        let device = self.vfs.loop_device(number);
        device.map_or(512, |device| u64::from(device.sector))
    }

    /// `LOOP_SET_BLOCK_SIZE`.
    pub(super) fn loop_set_sector(&mut self, number: u32, size: i64) -> Result<(), Errno> {
        let size = u32::try_from(size).map_err(|_| Errno::EINVAL)?;
        let device = self.vfs.loop_device_mut(number).ok_or(Errno::ENXIO)?;
        check_sector(size)?;
        device.sector = size;
        Ok(())
    }

    /// `BLKROSET`: whether the loop device `number` is written. One whose file is not cannot be.
    pub(super) fn loop_set_read_only(&mut self, number: u32, on: bool) -> Result<(), Errno> {
        if !self.cred().can(crate::task::caps::cap::SYS_ADMIN) {
            return Err(Errno::EACCES);
        }
        let Some((file, ..)) = self.vfs.loop_span(number) else {
            return Ok(());
        };
        if !on && self.vfs.read_only(Vnode::Inode(file)) {
            return Err(Errno::EACCES);
        }
        let device = self.vfs.loop_device_mut(number).ok_or(Errno::ENXIO)?;
        if on {
            device.flags |= LO_FLAGS_READ_ONLY;
        } else {
            device.flags &= !LO_FLAGS_READ_ONLY;
        }
        Ok(())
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
