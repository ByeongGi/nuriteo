//! Inode identity and device numbers. Inodes themselves live in each mount's [`FileStore`].
//!
//! [`FileStore`]: system_storage::FileStore

use system_storage::Ino;

use super::MountId;

/// Identifies an inode: the mount whose store holds it and the store's number for it. `st_ino`
/// is the store's number, so it survives a reboot of a persistent store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct InodeId {
    pub(crate) mount: MountId,
    pub(crate) ino: Ino,
}

impl InodeId {
    /// Names no inode; stands in where a test needs an id.
    #[cfg(test)]
    pub(crate) const UNSET: Self = Self {
        mount: MountId(0),
        ino: Ino(0),
    };

    pub(crate) fn as_u64(self) -> u64 {
        self.ino.0
    }
}

/// A device number split into Linux major and minor parts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct DevNumber {
    pub(crate) major: u32,
    pub(crate) minor: u32,
}

impl DevNumber {
    /// Device number 0:0, carried by every node that is not a device.
    pub(crate) const NONE: Self = Self { major: 0, minor: 0 };

    /// Encodes the number as `st_dev` and `st_rdev` carry it (Linux `new_encode_dev`).
    pub(crate) fn encode(self) -> u64 {
        u64::from(self.minor & 0xff)
            | (u64::from(self.major) << 8)
            | (u64::from(self.minor & !0xff) << 12)
    }

    /// The inverse of [`DevNumber::encode`] (Linux `new_decode_dev`).
    pub(crate) fn decode(dev: u64) -> Self {
        let low = u32::try_from(dev & 0xffff_ffff).expect("masked to 32 bits");
        Self {
            major: (low & 0xfff00) >> 8,
            minor: (low & 0xff) | ((low >> 12) & 0xfff00),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::DevNumber;

    #[test]
    fn device_numbers_round_trip_through_their_encoding() {
        for (major, minor) in [
            (0, 0),
            (1, 3),
            (5, 2),
            (136, 0),
            (136, 300),
            (4095, 1_048_575),
        ] {
            let number = DevNumber { major, minor };
            assert_eq!(DevNumber::decode(number.encode()), number);
        }
    }
}
