//! `/sys/block`: what there is to read of the loop devices, which `lsblk` and `losetup` list
//! them by.

use super::loopdev::{LO_FLAGS_AUTOCLEAR, LO_FLAGS_PARTSCAN, LOOP_MAJOR, LOOPS};
use super::{FileType, Vnode, Walker};

/// The directory of a device, and what is in it: the directories by [`DIRS`].
const ENTRIES: [&str; 36] = [
    "",
    "alignment_offset",
    "capability",
    "dev",
    "discard_alignment",
    "diskseq",
    "ext_range",
    "hidden",
    "holders",
    "loop",
    "loop/autoclear",
    "loop/backing_file",
    "loop/dio",
    "loop/offset",
    "loop/partscan",
    "loop/sizelimit",
    "queue",
    "queue/discard_granularity",
    "queue/discard_max_bytes",
    "queue/discard_zeroes_data",
    "queue/hw_sector_size",
    "queue/logical_block_size",
    "queue/minimum_io_size",
    "queue/nr_requests",
    "queue/optimal_io_size",
    "queue/physical_block_size",
    "queue/read_ahead_kb",
    "queue/rotational",
    "queue/zoned",
    "range",
    "removable",
    "ro",
    "size",
    "slaves",
    "stat",
    "uevent",
];
const DIRS: [&str; 5] = ["", "holders", "loop", "queue", "slaves"];

/// An entry of the directory of a device, by its place in [`ENTRIES`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct BlockFile(u8);

impl BlockFile {
    /// The directory of the device.
    pub(crate) const DIR: Self = Self(0);

    fn path(self) -> &'static str {
        ENTRIES[usize::from(self.0)]
    }

    /// The directory it is in and its name there.
    fn split(self) -> (&'static str, &'static str) {
        self.path().rsplit_once('/').unwrap_or(("", self.path()))
    }

    pub(super) fn name(self) -> &'static str {
        self.split().1
    }

    pub(super) fn ordinal(self) -> u64 {
        u64::from(self.0)
    }

    pub(super) fn kind(self) -> FileType {
        if DIRS.contains(&self.path()) {
            FileType::Directory
        } else {
            FileType::Regular
        }
    }

    fn all() -> impl Iterator<Item = Self> {
        (0..).map(Self).take(ENTRIES.len())
    }

    /// The directory above it; itself for that of the device.
    pub(super) fn parent(self) -> Self {
        let dir = self.split().0;
        Self::all()
            .find(|entry| entry.path() == dir)
            .expect("every directory is listed")
    }

    fn children(self) -> impl Iterator<Item = Self> {
        let dir = self.path();
        Self::all().filter(move |entry| entry.0 != 0 && entry.split().0 == dir)
    }
}

/// The name of the loop device `number`.
pub(super) fn disk_name(number: u32) -> String {
    format!("loop{number}")
}

/// The loop device of a name in `/sys/block`.
pub(super) fn disk_named(name: &[u8]) -> Option<u32> {
    (0..LOOPS).find(|number| disk_name(*number).as_bytes() == name)
}

/// The name of it in `/sys/dev/block`, which is a link to its directory.
pub(super) fn disk_number(number: u32) -> String {
    format!("{LOOP_MAJOR}:{number}")
}

pub(super) fn disk_numbered(name: &[u8]) -> Option<u32> {
    (0..LOOPS).find(|number| disk_number(*number).as_bytes() == name)
}

impl Walker<'_> {
    /// What is in a directory of the loop device `number`: one with no file has no `loop`.
    pub(super) fn block_list(&self, number: u32, dir: BlockFile) -> Vec<BlockFile> {
        let has_file = self.vfs.loop_device(number).is_some();
        dir.children()
            .filter(|entry| has_file || entry.path() != "loop")
            .collect()
    }

    /// The text of a file of the loop device `number`.
    pub(super) fn block_content(&self, number: u32, file: BlockFile) -> Vec<u8> {
        let device = self.vfs.loop_device(number);
        let size = self.vfs.loop_span(number).map_or(0, |(_, _, size)| size);
        let flag = |flag: u32| device.is_some_and(|device| device.flags & flag != 0);
        let sector = device.map_or(512, |device| device.sector).to_string();
        let text = match file.path() {
            "dev" => disk_number(number),
            "diskseq" => (number + 1).to_string(),
            "ext_range" => "256".to_owned(),
            "range" => "1".to_owned(),
            "loop/autoclear" => u32::from(flag(LO_FLAGS_AUTOCLEAR)).to_string(),
            "loop/backing_file" => {
                let path = device.map(|device| self.shown_path(Vnode::Inode(device.file)));
                let mut path = path.unwrap_or_default();
                path.push(b'\n');
                return path;
            }
            "loop/partscan" => u32::from(flag(LO_FLAGS_PARTSCAN)).to_string(),
            "loop/offset" => device.map_or(0, |device| device.offset).to_string(),
            "loop/sizelimit" => device.map_or(0, |device| device.limit).to_string(),
            "queue/discard_granularity" => "4096".to_owned(),
            "queue/discard_max_bytes" => "4294966784".to_owned(),
            "queue/hw_sector_size"
            | "queue/logical_block_size"
            | "queue/minimum_io_size"
            | "queue/physical_block_size" => sector,
            "queue/nr_requests" => "128".to_owned(),
            "queue/read_ahead_kb" => (self.vfs.read_ahead(number) / 2).to_string(),
            "queue/zoned" => "none".to_owned(),
            "ro" => u32::from(device.is_some() && !self.vfs.loop_is_written(number)).to_string(),
            "size" => (size / 512).to_string(),
            // What was written, and the time of it, which is not measured: a millisecond each.
            "stat" => {
                let used = self.vfs.loop_use[number as usize];
                let (writes, written) = (used.writes, used.written);
                format!("0 0 0 0 {writes} 0 {written} {writes} 0 {writes} {writes} 0 0 0 0 0 0")
            }
            "uevent" => format!(
                "MAJOR={LOOP_MAJOR}\nMINOR={number}\nDEVNAME={name}\nDEVTYPE=disk\nDISKSEQ={}",
                number + 1,
                name = disk_name(number)
            ),
            // What there is none of, or is not so.
            _ => "0".to_owned(),
        };
        (text + "\n").into_bytes()
    }
}
