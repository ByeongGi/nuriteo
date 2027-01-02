//! The records a directory is read as.

use super::proto;
use crate::abi::Errno;

/// One record: `struct fuse_dirent`, after a `struct fuse_entry_out` in what `READDIRPLUS`
/// answers.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Listed<'a> {
    pub(crate) entry: Option<&'a [u8]>,
    pub(crate) ino: u64,
    /// Where the next begins.
    pub(crate) next: u64,
    /// `DT_*`.
    pub(crate) kind: u32,
    pub(crate) name: &'a [u8],
}

impl Listed<'_> {
    pub(crate) fn is_dot(&self) -> bool {
        matches!(self.name, b"." | b"..")
    }
}

/// Reads the records of an answer. One that is cut off at the end is not there.
///
/// # Errors
/// `EIO` for a name no file can have.
pub(crate) fn entries(bytes: &[u8], plus: bool) -> Result<Vec<Listed<'_>>, Errno> {
    /// `FUSE_NAME_OFFSET`.
    const HEAD: usize = 24;
    /// `FUSE_NAME_MAX`.
    const LONGEST: usize = 1024;
    let before = if plus { proto::ENTRY } else { 0 };
    let mut listed = Vec::new();
    let mut rest = bytes;
    while rest.len() >= before + HEAD {
        let (entry, dirent) = rest.split_at(before);
        let length = proto::int(dirent, 16) as usize;
        if length == 0 || length > LONGEST {
            return Err(Errno::EIO);
        }
        let Some(name) = dirent.get(HEAD..HEAD + length) else {
            break;
        };
        if name.iter().any(|byte| matches!(byte, b'/' | 0)) {
            return Err(Errno::EIO);
        }
        listed.push(Listed {
            entry: plus.then_some(entry),
            ino: proto::long(dirent, 0),
            next: proto::long(dirent, 8),
            kind: proto::int(dirent, 20),
            name,
        });
        let size = (before + HEAD + length).next_multiple_of(8);
        rest = rest.get(size..).unwrap_or_default();
    }
    Ok(listed)
}
