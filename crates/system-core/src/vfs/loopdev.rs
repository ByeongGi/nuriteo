//! Loop devices: a regular file shown as the block device `/dev/loopN`, which is what a
//! filesystem in a file is mounted from.

use super::{DevNumber, InodeId, MountId, Vfs, Vnode, index};
use crate::abi::Errno;

/// How many loop devices there are: `/dev/loop0` to `/dev/loop7`.
pub(crate) const LOOPS: u32 = 8;
/// The major number of the loop devices, which are block devices.
pub(crate) const LOOP_MAJOR: u32 = 7;
/// `LO_FLAGS_READ_ONLY`.
pub(crate) const LO_FLAGS_READ_ONLY: u32 = 1;
/// `LO_FLAGS_AUTOCLEAR`: the file is let go when the last user of the device is gone.
pub(crate) const LO_FLAGS_AUTOCLEAR: u32 = 4;
/// `LO_FLAGS_PARTSCAN`.
pub(crate) const LO_FLAGS_PARTSCAN: u32 = 8;
/// `LO_NAME_SIZE`.
pub(crate) const LO_NAME_SIZE: usize = 64;

/// What is kept of a loop device whether it has a file or not.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Use {
    /// In sectors of 512 bytes, as `BLKRASET` set it.
    read_ahead: u64,
    /// How often it was written, and the sectors that were.
    pub(super) writes: u64,
    pub(super) written: u64,
}

impl Default for Use {
    fn default() -> Self {
        Self {
            read_ahead: 256,
            writes: 0,
            written: 0,
        }
    }
}

/// A loop device that has a file.
#[derive(Debug, Clone)]
pub(crate) struct Loop {
    /// The file, held while the device has it.
    pub(crate) file: InodeId,
    /// Where in the file the device starts.
    pub(crate) offset: u64,
    /// The most bytes the device shows; 0 for all there are.
    pub(crate) limit: u64,
    pub(crate) flags: u32,
    /// `lo_file_name`, which the program that set the device up wrote there.
    pub(crate) name: [u8; LO_NAME_SIZE],
    /// The size of a sector, as the program that set the device up wants it.
    pub(crate) sector: u32,
}

impl Vfs {
    /// The loop device `number`, when it has a file.
    pub(crate) fn loop_device(&self, number: u32) -> Option<&Loop> {
        self.loops.get(number as usize)?.as_ref()
    }

    /// The lowest loop device with no file.
    pub(crate) fn loop_free(&self) -> Option<u32> {
        (0..LOOPS).find(|number| self.loop_device(*number).is_none())
    }

    /// Gives the loop device `number` the file `file`.
    ///
    /// # Errors
    /// `EBUSY` when it has one.
    pub(crate) fn loop_attach(
        &mut self,
        number: u32,
        file: InodeId,
        flags: u32,
    ) -> Result<(), Errno> {
        let slot = self.loops.get(number as usize).ok_or(Errno::ENXIO)?;
        if slot.is_some() {
            return Err(Errno::EBUSY);
        }
        self.acquire(Vnode::Inode(file));
        self.loops[number as usize] = Some(Loop {
            file,
            offset: 0,
            limit: 0,
            flags,
            name: [0; LO_NAME_SIZE],
            sector: 512,
        });
        Ok(())
    }

    /// The loop device `number` to change, when it has a file.
    pub(crate) fn loop_device_mut(&mut self, number: u32) -> Option<&mut Loop> {
        self.loops.get_mut(number as usize)?.as_mut()
    }

    /// Takes the file from the loop device `number`, which one open file asks for. While
    /// there is another, or a filesystem of it is mounted, the file stays until they are gone,
    /// as on Linux.
    ///
    /// # Errors
    /// `ENXIO` when it has none.
    pub(crate) fn loop_detach(&mut self, number: u32) -> Result<(), Errno> {
        let is_shared = self.loop_opens[number as usize] > 1 || self.loop_mounted(number);
        let device = self.loop_device_mut(number).ok_or(Errno::ENXIO)?;
        if is_shared {
            device.flags |= LO_FLAGS_AUTOCLEAR;
        } else {
            self.loop_clear(number);
        }
        Ok(())
    }

    fn loop_clear(&mut self, number: u32) {
        if let Some(device) = self.loops[number as usize].take() {
            self.release(Vnode::Inode(device.file));
        }
    }

    /// Gives the loop device `number`, which has a file, the file `file` in its place.
    pub(crate) fn loop_change(&mut self, number: u32, file: InodeId) {
        self.acquire(Vnode::Inode(file));
        let old = self
            .loop_device_mut(number)
            .map(|device| std::mem::replace(&mut device.file, file));
        self.release(Vnode::Inode(old.unwrap_or(file)));
    }

    pub(crate) fn read_ahead(&self, number: u32) -> u64 {
        self.loop_use[number as usize].read_ahead
    }

    pub(crate) fn set_read_ahead(&mut self, number: u32, sectors: u64) {
        self.loop_use[number as usize].read_ahead = sectors;
    }

    /// Counts a write of `bytes` to the file of the loop device `number`.
    pub(crate) fn count_written(&mut self, number: u32, bytes: u64) {
        let used = &mut self.loop_use[number as usize];
        used.writes += 1;
        used.written += bytes.div_ceil(512);
    }

    pub(crate) fn loop_opened(&mut self, number: u32) {
        self.loop_opens[number as usize] += 1;
    }

    /// An open file of the loop device `number` is gone.
    pub(crate) fn loop_closed(&mut self, number: u32) {
        self.loop_opens[number as usize] -= 1;
        self.loop_unused(number);
    }

    /// Lets the file of the loop device `number` go when nothing uses the device and it was
    /// set up to be cleared then.
    fn loop_unused(&mut self, number: u32) {
        let clear = self
            .loop_device(number)
            .is_some_and(|device| device.flags & LO_FLAGS_AUTOCLEAR != 0);
        if clear && self.loop_opens[number as usize] == 0 && !self.loop_mounted(number) {
            self.loop_clear(number);
        }
    }

    /// The file of the loop device `number`, where in it the device starts, and how many
    /// bytes the device has.
    pub(crate) fn loop_span(&self, number: u32) -> Option<(InodeId, u64, u64)> {
        let device = self.loop_device(number)?;
        let rest = self
            .inode_attr(device.file)
            .size
            .saturating_sub(device.offset);
        let size = if device.limit == 0 {
            rest
        } else {
            rest.min(device.limit)
        };
        Some((device.file, device.offset, size))
    }

    /// Whether the file of the loop device `number` is written through it.
    pub(crate) fn loop_is_written(&self, number: u32) -> bool {
        self.loop_device(number)
            .is_some_and(|device| device.flags & LO_FLAGS_READ_ONLY == 0)
    }

    /// The loop device the filesystem of the mount `id` is on.
    pub(crate) fn loop_under(&self, id: MountId) -> Option<u32> {
        self.mount_ref(self.owner(id)).device
    }

    /// Whether a filesystem of the loop device `number` is mounted or in use.
    fn loop_mounted(&self, number: u32) -> bool {
        self.mounts.iter().enumerate().any(|(at, mount)| {
            let owner = self.owner(MountId(u32::try_from(at).expect("few mounts")));
            mount.held > 0 && self.mounts[index(owner)].device == Some(number)
        })
    }

    /// The filesystem of `owner` is unmounted: its device has one use less.
    pub(super) fn loop_unmounted(&mut self, owner: MountId) {
        if let Some(number) = self.mounts[index(owner)].device.take() {
            self.loop_unused(number);
        }
    }

    /// Says which loop device the filesystem of the mount `mount`, made just now, is in. Its
    /// files are on the device of that number.
    pub(crate) fn set_loop(&mut self, mount: MountId, device: Option<u32>) {
        let made = &mut self.mounts[index(mount)];
        made.device = device;
        if let Some(minor) = device {
            made.dev = DevNumber {
                major: LOOP_MAJOR,
                minor,
            };
        }
    }
}
