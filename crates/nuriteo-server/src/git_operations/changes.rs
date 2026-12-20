//! File-level comparison of two Project trees.
//!
//! The list view only carries paths, statuses and sizes; text content is read
//! one file at a time and bounded so a single response stays small enough for
//! the browser BFF and the Monaco diff editor.

use std::collections::BTreeMap;

use super::embedded::{GitTreeFile, GitTreeSnapshot};

/// Largest side shown inline in a diff. Bigger files are listed but their
/// content is not sent.
pub const MAX_INLINE_FILE_BYTES: usize = 256 * 1024;

/// A NUL byte in this prefix marks a file as binary, like Git's heuristic.
const BINARY_SNIFF_BYTES: usize = 8_000;

/// At most this many paths can be reverted in one request.
pub const MAX_REVERT_PATHS: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileChangeStatus {
    Added,
    Modified,
    Deleted,
}

impl FileChangeStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Modified => "modified",
            Self::Deleted => "deleted",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileChange {
    pub path: String,
    pub status: FileChangeStatus,
    pub base_bytes: Option<u64>,
    pub current_bytes: Option<u64>,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileSide {
    Absent,
    Text(String),
    Binary,
    TooLarge,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileDiff {
    pub path: String,
    pub status: FileChangeStatus,
    pub base: FileSide,
    pub current: FileSide,
}

fn index(tree: &GitTreeSnapshot) -> BTreeMap<&str, &GitTreeFile> {
    tree.files()
        .iter()
        .map(|file| (file.path(), file))
        .collect()
}

fn is_binary(content: &[u8]) -> bool {
    content[..content.len().min(BINARY_SNIFF_BYTES)].contains(&0)
        || std::str::from_utf8(content).is_err()
}

fn same_file(left: &GitTreeFile, right: &GitTreeFile) -> bool {
    left.executable() == right.executable() && left.content() == right.content()
}

/// Lists every path whose content or executable bit differs, sorted by path.
#[must_use]
pub fn diff_trees(base: &GitTreeSnapshot, current: &GitTreeSnapshot) -> Vec<FileChange> {
    let base_files = index(base);
    let current_files = index(current);
    let mut paths: Vec<&str> = base_files
        .keys()
        .chain(current_files.keys())
        .copied()
        .collect();
    paths.sort_unstable();
    paths.dedup();
    paths
        .into_iter()
        .filter_map(|path| {
            let before = base_files.get(path).copied();
            let after = current_files.get(path).copied();
            let status = match (before, after) {
                (None, Some(_)) => FileChangeStatus::Added,
                (Some(_), None) => FileChangeStatus::Deleted,
                (Some(left), Some(right)) if !same_file(left, right) => FileChangeStatus::Modified,
                _ => return None,
            };
            Some(FileChange {
                path: path.to_owned(),
                status,
                base_bytes: before.map(|file| file.content().len() as u64),
                current_bytes: after.map(|file| file.content().len() as u64),
                binary: before.is_some_and(|file| is_binary(file.content()))
                    || after.is_some_and(|file| is_binary(file.content())),
            })
        })
        .collect()
}

fn side(file: Option<&GitTreeFile>) -> FileSide {
    match file {
        None => FileSide::Absent,
        Some(file) if is_binary(file.content()) => FileSide::Binary,
        Some(file) if file.content().len() > MAX_INLINE_FILE_BYTES => FileSide::TooLarge,
        Some(file) => {
            String::from_utf8(file.content().to_vec()).map_or(FileSide::Binary, FileSide::Text)
        }
    }
}

/// Returns both sides of one changed path, or `None` when it is unchanged
/// (or absent from both trees).
#[must_use]
pub fn file_diff(
    base: &GitTreeSnapshot,
    current: &GitTreeSnapshot,
    path: &str,
) -> Option<FileDiff> {
    let before = base.files().iter().find(|file| file.path() == path);
    let after = current.files().iter().find(|file| file.path() == path);
    let status = match (before, after) {
        (None, Some(_)) => FileChangeStatus::Added,
        (Some(_), None) => FileChangeStatus::Deleted,
        (Some(left), Some(right)) if !same_file(left, right) => FileChangeStatus::Modified,
        _ => return None,
    };
    Some(FileDiff {
        path: path.to_owned(),
        status,
        base: side(before),
        current: side(after),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevertError {
    /// A requested path is not changed relative to the base.
    UnchangedPath,
    InvalidRequest,
    TreeLimit,
}

/// Restores each path to its base version: changed files get the base
/// content back, added files are removed, deleted files reappear.
pub fn revert_paths(
    base: &GitTreeSnapshot,
    current: &GitTreeSnapshot,
    paths: &[String],
) -> Result<GitTreeSnapshot, RevertError> {
    if paths.is_empty() || paths.len() > MAX_REVERT_PATHS {
        return Err(RevertError::InvalidRequest);
    }
    let base_files = index(base);
    let mut files: BTreeMap<String, GitTreeFile> = current
        .files()
        .iter()
        .map(|file| (file.path().to_owned(), file.clone()))
        .collect();
    for path in paths {
        let before = base_files.get(path.as_str()).copied();
        let changed = match (before, files.get(path)) {
            (None, None) => false,
            (Some(left), Some(right)) => !same_file(left, right),
            _ => true,
        };
        if !changed {
            return Err(RevertError::UnchangedPath);
        }
        match before {
            Some(file) => {
                files.insert(path.clone(), file.clone());
            }
            None => {
                files.remove(path);
            }
        }
    }
    GitTreeSnapshot::new(files.into_values().collect()).map_err(|_| RevertError::TreeLimit)
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;

    use super::*;

    fn tree(files: &[(&str, &[u8])]) -> GitTreeSnapshot {
        GitTreeSnapshot::new(
            files
                .iter()
                .map(|(path, content)| {
                    GitTreeFile::new(*path, false, Bytes::copy_from_slice(content)).unwrap()
                })
                .collect(),
        )
        .unwrap()
    }

    #[test]
    fn lists_added_modified_and_deleted_paths_in_order() {
        let base = tree(&[("a.txt", b"same"), ("b.txt", b"old"), ("c.txt", b"gone")]);
        let current = tree(&[("a.txt", b"same"), ("b.txt", b"new!"), ("d.bin", b"\0\x01")]);
        let changes = diff_trees(&base, &current);
        let summary: Vec<_> = changes
            .iter()
            .map(|change| (change.path.as_str(), change.status, change.binary))
            .collect();
        assert_eq!(
            summary,
            [
                ("b.txt", FileChangeStatus::Modified, false),
                ("c.txt", FileChangeStatus::Deleted, false),
                ("d.bin", FileChangeStatus::Added, true),
            ]
        );
        assert_eq!(changes[0].base_bytes, Some(3));
        assert_eq!(changes[0].current_bytes, Some(4));
        assert_eq!(changes[1].current_bytes, None);
    }

    #[test]
    fn executable_bit_alone_is_a_modification() {
        let base = tree(&[("run.sh", b"echo")]);
        let current = GitTreeSnapshot::new(vec![
            GitTreeFile::new("run.sh", true, Bytes::from_static(b"echo")).unwrap(),
        ])
        .unwrap();
        assert_eq!(
            diff_trees(&base, &current)[0].status,
            FileChangeStatus::Modified
        );
    }

    #[test]
    fn file_diff_bounds_text_and_marks_binary_and_large_sides() {
        let large = vec![b'x'; MAX_INLINE_FILE_BYTES + 1];
        let base = tree(&[
            ("big.txt", b"small"),
            ("img.png", b"\x89PNG\0"),
            ("t.txt", b"a\n"),
        ]);
        let current = tree(&[
            ("big.txt", &large),
            ("img.png", b"\x89PNG\0\0"),
            ("t.txt", b"b\n"),
        ]);
        let text = file_diff(&base, &current, "t.txt").unwrap();
        assert_eq!(text.base, FileSide::Text("a\n".to_owned()));
        assert_eq!(text.current, FileSide::Text("b\n".to_owned()));
        let big = file_diff(&base, &current, "big.txt").unwrap();
        assert_eq!(big.base, FileSide::Text("small".to_owned()));
        assert_eq!(big.current, FileSide::TooLarge);
        let image = file_diff(&base, &current, "img.png").unwrap();
        assert_eq!(
            (image.base, image.current),
            (FileSide::Binary, FileSide::Binary)
        );
        assert!(file_diff(&base, &base, "t.txt").is_none());
        assert!(file_diff(&base, &current, "missing").is_none());
        let added = file_diff(&tree(&[]), &current, "t.txt").unwrap();
        assert_eq!(added.base, FileSide::Absent);
    }

    #[test]
    fn revert_restores_modified_deleted_and_removes_added_paths() {
        let base = tree(&[("keep.txt", b"k"), ("mod.txt", b"old"), ("del.txt", b"d")]);
        let current = tree(&[("keep.txt", b"k"), ("mod.txt", b"new"), ("add.txt", b"a")]);
        let reverted = revert_paths(
            &base,
            &current,
            &[
                "mod.txt".to_owned(),
                "del.txt".to_owned(),
                "add.txt".to_owned(),
            ],
        )
        .unwrap();
        assert!(diff_trees(&base, &reverted).is_empty());
        let partial = revert_paths(&base, &current, &["mod.txt".to_owned()]).unwrap();
        let remaining: Vec<_> = diff_trees(&base, &partial)
            .into_iter()
            .map(|change| change.path)
            .collect();
        assert_eq!(remaining, ["add.txt", "del.txt"]);
    }

    #[test]
    fn revert_rejects_unchanged_or_empty_requests() {
        let base = tree(&[("a.txt", b"a")]);
        assert_eq!(
            revert_paths(&base, &base, &["a.txt".to_owned()]).unwrap_err(),
            RevertError::UnchangedPath
        );
        assert_eq!(
            revert_paths(&base, &base, &[]).unwrap_err(),
            RevertError::InvalidRequest
        );
        assert_eq!(
            revert_paths(&base, &base, &["nope".to_owned()]).unwrap_err(),
            RevertError::UnchangedPath
        );
    }
}
