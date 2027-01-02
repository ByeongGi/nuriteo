//! The checksums ext4 keeps of its metadata: CRC-32C of everything (`metadata_csum`), or
//! CRC-16 of the group descriptors alone (`uninit_bg`).

use crate::codec::crc32c_append;

/// CRC-32C continued from `seed` as ext4 does it: nothing is inverted at the start or the end.
pub(super) fn crc32(seed: u32, data: &[u8]) -> u32 {
    !crc32c_append(!seed, data)
}

/// The CRC-16 of the polynomial 0x8005, continued from `seed`.
pub(super) fn crc16(seed: u16, data: &[u8]) -> u16 {
    data.iter().fold(seed, |crc, byte| {
        (0..8).fold(crc ^ u16::from(*byte), |crc, _| {
            (crc >> 1) ^ if crc & 1 == 1 { 0xa001 } else { 0 }
        })
    })
}

/// The two halves of a checksum that is kept in two places.
pub(super) fn halves(sum: u32) -> (u16, u16) {
    let bytes = sum.to_le_bytes();
    (
        u16::from_le_bytes([bytes[0], bytes[1]]),
        u16::from_le_bytes([bytes[2], bytes[3]]),
    )
}

#[cfg(test)]
mod tests {
    use super::{crc16, crc32};

    #[test]
    fn the_checksums_are_the_known_ones() {
        assert_eq!(!crc32(!0, b"123456789"), 0xe306_9283);
        assert_eq!(crc16(0, b"123456789"), 0xbb3d);
    }
}
