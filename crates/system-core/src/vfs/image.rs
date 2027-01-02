//! Filesystems in an image on a loop device that are written: what changed in them goes to the
//! file of the device when it is asked for, with the changes to `/`, and when they are
//! unmounted.

use super::{Fs, MountId, Vfs, index, kernel_time, store_errno, stored_time};
use crate::abi::{Errno, Timespec};

impl Vfs {
    /// The filesystem on the loop device `number`, when one is mounted or in use.
    pub(crate) fn image_on(&self, number: u32) -> Option<MountId> {
        self.mounts()
            .find(|(_, mount)| mount.device == Some(number))
            .map(|(id, _)| id)
    }

    /// Lets the image that is the filesystem `owner` be written.
    ///
    /// # Errors
    /// `EROFS` for one with something that is only read, `EUCLEAN` for a damaged one and for a
    /// journal with something to replay.
    pub(crate) fn begin_image(&mut self, owner: MountId, now: Timespec) -> Result<(), Errno> {
        self.store_mut(owner)
            .begin_writing(stored_time(now))
            .map_err(image_errno)
    }

    /// Ends the writing of the image that is the filesystem `owner`, which is then whole on
    /// its device.
    ///
    /// # Errors
    /// What writing the file of the device failed with.
    pub(crate) fn end_image(&mut self, owner: MountId) -> Result<(), Errno> {
        self.store_mut(owner).end_writing().map_err(image_errno)?;
        self.write_image(owner)
    }

    fn is_image_dirty(&self, id: MountId) -> bool {
        let mount = self.mount_ref(id);
        let is_store = matches!(mount.fs, Fs::Ext(_)) && mount.store.is_some();
        is_store && mount.device.is_some() && self.store(id).dirty()
    }

    /// The filesystems with changes that are not in the files of their devices.
    fn dirty_images(&self) -> Vec<MountId> {
        let all = self.mounts().map(|(id, _)| id);
        all.filter(|id| self.is_image_dirty(*id)).collect()
    }

    pub(super) fn has_dirty_image(&self) -> bool {
        self.mounts().any(|(id, _)| self.is_image_dirty(id))
    }

    /// Writes what changed in every image to the file of its device. The file may be in
    /// another image, which then changed too.
    ///
    /// # Errors
    /// What writing one of the files failed with first; the others are written all the same.
    pub(crate) fn write_images(&mut self) -> Result<(), Errno> {
        let mut done = Ok(());
        for _ in 0..=super::loopdev::LOOPS {
            let dirty = self.dirty_images();
            if dirty.is_empty() {
                break;
            }
            for id in dirty {
                done = done.and(self.write_image(id));
            }
            if done.is_err() {
                break;
            }
        }
        done
    }

    /// Writes what changed in the image that is the filesystem `owner`. What could not be
    /// written is tried again the next time.
    fn write_image(&mut self, owner: MountId) -> Result<(), Errno> {
        let Some(number) = self.mounts[index(owner)].device else {
            return Ok(());
        };
        self.store_mut(owner).commit().map_err(image_errno)?;
        let changed = self.store(owner).unwritten();
        if changed.pieces.is_empty() {
            return Ok(());
        }
        let (file, start, size) = self.loop_span(number).ok_or(Errno::EIO)?;
        let when = kernel_time(changed.newest);
        for (at, bytes) in changed.pieces {
            if at + bytes.len() as u64 > size {
                return Err(Errno::EIO);
            }
            self.write(file, start + at, &bytes, when)?;
            self.count_written(number, bytes.len() as u64);
        }
        self.store_mut(owner).was_written();
        Ok(())
    }
}

/// The errno for an image that cannot be mounted as it was asked for.
pub(crate) fn image_errno(err: system_storage::Error) -> Errno {
    match err {
        system_storage::Error::Corrupt(_) => Errno::EUCLEAN,
        err => store_errno(err),
    }
}
