//! Loop devices: a regular file shown as the block device `/dev/loopN`, which is what a
//! filesystem in a file is mounted from.

use super::{InodeId, MountId, Vfs, Vnode, index};
use crate::abi::Errno;

/// How many loop devices there are: `/dev/loop0` to `/dev/loop7`.
pub(crate) const LOOPS: u32 = 8;
/// The major number of the loop devices, which are block devices.
pub(crate) const LOOP_MAJOR: u32 = 7;
/// `LO_FLAGS_READ_ONLY`.
pub(crate) const LO_FLAGS_READ_ONLY: u32 = 1;
/// `LO_FLAGS_AUTOCLEAR`: the file is let go when the last user of the device is gone.
pub(crate) const LO_FLAGS_AUTOCLEAR: u32 = 4;
/// `LO_NAME_SIZE`.
pub(crate) const LO_NAME_SIZE: usize = 64;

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
        });
        Ok(())
    }

    /// The loop device `number` to change, when it has a file.
    pub(crate) fn loop_device_mut(&mut self, number: u32) -> Option<&mut Loop> {
        self.loops.get_mut(number as usize)?.as_mut()
    }

    /// Takes the file from the loop device `number`. While a filesystem of it is mounted the
    /// file stays until that is unmounted, as on Linux.
    ///
    /// # Errors
    /// `ENXIO` when it has none.
    pub(crate) fn loop_detach(&mut self, number: u32) -> Result<(), Errno> {
        if self.loop_mounted(number) {
            let device = self.loop_device_mut(number).ok_or(Errno::ENXIO)?;
            device.flags |= LO_FLAGS_AUTOCLEAR;
            return Ok(());
        }
        let slot = self.loops.get_mut(number as usize).ok_or(Errno::ENXIO)?;
        let device = slot.take().ok_or(Errno::ENXIO)?;
        self.release(Vnode::Inode(device.file));
        Ok(())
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

    /// Whether a filesystem of the loop device `number` is mounted or in use.
    fn loop_mounted(&self, number: u32) -> bool {
        self.mounts.iter().enumerate().any(|(at, mount)| {
            let owner = self.owner(MountId(u32::try_from(at).expect("few mounts")));
            mount.held > 0 && self.mounts[index(owner)].device == Some(number)
        })
    }

    /// Lets the file of a loop device go when the filesystem of `owner`, the last that was
    /// mounted from it, is unmounted, and the device was set up to be cleared so.
    pub(super) fn loop_unmounted(&mut self, owner: MountId) {
        let Some(number) = self.mounts[index(owner)].device.take() else {
            return;
        };
        let clear = self
            .loop_device(number)
            .is_some_and(|device| device.flags & LO_FLAGS_AUTOCLEAR != 0);
        if clear && !self.loop_mounted(number) {
            let _ = self.loop_detach(number);
        }
    }

    /// Says which loop device the filesystem of the mount `mount`, made just now, is in.
    pub(crate) fn set_loop(&mut self, mount: MountId, device: Option<u32>) {
        self.mounts[index(mount)].device = device;
    }
}
