use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::RefCell;
use std::sync::atomic::{AtomicUsize, Ordering};

use system_storage::{
    Device, DeviceError, Error, FileKind, FileStore, Ino, NewInode, NodeKind, Policy, RenameMode,
    Store, Timespec, crc32c,
};

#[link(wasm_import_module = "storage_device")]
unsafe extern "C" {
    fn list(buf: *mut u8, cap: usize) -> i32;
    fn len(name: *const u8, name_len: usize) -> i64;
    fn read(name: *const u8, name_len: usize, off: i64, buf: *mut u8, buf_len: usize) -> i32;
    fn write(name: *const u8, name_len: usize, off: i64, data: *const u8, data_len: usize) -> i32;
    fn truncate(name: *const u8, name_len: usize, len: i64) -> i32;
    fn flush(name: *const u8, name_len: usize) -> i32;
    fn remove(name: *const u8, name_len: usize) -> i32;
}

/// Counts live heap bytes so a measurement can attribute memory to the index.
struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);

// SAFETY: forwards to the system allocator and only adds bookkeeping.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size(), Ordering::Relaxed);
        // SAFETY: the caller upholds `GlobalAlloc::alloc`'s contract.
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        // SAFETY: `ptr` came from `alloc` with this layout.
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

struct HostDevice;

fn check(code: i32, what: &str, name: &str) -> Result<i32, DeviceError> {
    if code < 0 {
        Err(DeviceError::new(code, format!("{what} {name}")))
    } else {
        Ok(code)
    }
}

fn offset(off: u64) -> Result<i64, DeviceError> {
    i64::try_from(off).map_err(|_| DeviceError::new(-22, "offset out of range"))
}

impl Device for HostDevice {
    fn list(&mut self) -> Result<Vec<String>, DeviceError> {
        let mut buf = vec![0u8; 4096];
        loop {
            // SAFETY: the host writes at most `buf.len()` bytes into `buf`.
            let n = check(unsafe { list(buf.as_mut_ptr(), buf.len()) }, "list", "")?;
            let n = usize::try_from(n).expect("non-negative");
            if n <= buf.len() {
                let text = std::str::from_utf8(&buf[..n])
                    .map_err(|_| DeviceError::new(-22, "file names are not UTF-8"))?;
                return Ok(text
                    .split('\n')
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect());
            }
            buf.resize(n, 0);
        }
    }

    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        let n = unsafe { len(name.as_ptr(), name.len()) };
        match n {
            -1 => Ok(None),
            n if n < 0 => Err(DeviceError::new(
                i32::try_from(n).unwrap_or(-5),
                format!("len {name}"),
            )),
            n => Ok(Some(n.unsigned_abs())),
        }
    }

    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
        // SAFETY: the host writes at most `buf.len()` bytes into `buf`.
        let n = unsafe {
            read(
                name.as_ptr(),
                name.len(),
                offset(off)?,
                buf.as_mut_ptr(),
                buf.len(),
            )
        };
        Ok(usize::try_from(check(n, "read", name)?).expect("non-negative"))
    }

    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` and `data` only during the call.
        let n = unsafe {
            write(
                name.as_ptr(),
                name.len(),
                offset(off)?,
                data.as_ptr(),
                data.len(),
            )
        };
        check(n, "write", name).map(drop)
    }

    fn truncate(&mut self, name: &str, size: u64) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        check(
            unsafe { truncate(name.as_ptr(), name.len(), offset(size)?) },
            "truncate",
            name,
        )
        .map(drop)
    }

    fn flush(&mut self, name: &str) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        check(unsafe { flush(name.as_ptr(), name.len()) }, "flush", name).map(drop)
    }

    fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        check(unsafe { remove(name.as_ptr(), name.len()) }, "remove", name).map(drop)
    }
}

thread_local! {
    static STORE: RefCell<Option<Store<HostDevice>>> = const { RefCell::new(None) };
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Negative codes the exports return; errno values where one fits.
fn code(err: &Error) -> i32 {
    match err {
        Error::NotPermitted => -1,
        Error::NotFound => -2,
        Error::Device(err) if err.code < 0 => err.code,
        Error::Device(_) => -5,
        Error::Exists => -17,
        Error::NotDir => -20,
        Error::IsDir => -21,
        Error::Invalid => -22,
        Error::NameTooLong => -36,
        Error::NotEmpty => -39,
        Error::Corrupt(_) => -1000,
        Error::Version { .. } => -1001,
    }
}

fn set_buffer(bytes: &[u8]) {
    BUFFER.with_borrow_mut(|b| {
        b.clear();
        b.extend_from_slice(bytes);
    });
}

/// Runs `f` on the open store; on error leaves the message in the buffer and returns its code.
fn with_store(f: impl FnOnce(&mut Store<HostDevice>, &[u8]) -> Result<i64, Error>) -> i64 {
    let args = BUFFER.with_borrow_mut(std::mem::take);
    let result = STORE.with_borrow_mut(|store| match store.as_mut() {
        Some(store) => f(store, &args),
        None => Err(Error::Invalid),
    });
    result.unwrap_or_else(|err| {
        set_buffer(err.to_string().as_bytes());
        i64::from(code(&err))
    })
}

fn now(sec: i64) -> Timespec {
    Timespec { sec, nsec: 0 }
}

fn parts(path: &[u8]) -> impl Iterator<Item = &[u8]> {
    path.split(|b| *b == b'/').filter(|p| !p.is_empty())
}

fn walk(store: &Store<HostDevice>, path: &[u8]) -> Result<Ino, Error> {
    parts(path).try_fold(Ino::ROOT, |dir, name| store.lookup(dir, name))
}

fn split_parent(path: &[u8]) -> Result<(&[u8], &[u8]), Error> {
    let trimmed = path.strip_suffix(b"/").unwrap_or(path);
    match trimmed.iter().rposition(|b| *b == b'/') {
        Some(i) => Ok((&trimmed[..i], &trimmed[i + 1..])),
        None if trimmed.is_empty() => Err(Error::Invalid),
        None => Ok((&[], trimmed)),
    }
}

fn mkdirs(store: &mut Store<HostDevice>, path: &[u8], sec: i64) -> Result<Ino, Error> {
    let mut dir = Ino::ROOT;
    for name in parts(path) {
        dir = match store.lookup(dir, name) {
            Ok(ino) => ino,
            Err(Error::NotFound) => {
                store.create(dir, name, node(NodeKind::Directory, 0o755), now(sec))?
            }
            Err(err) => return Err(err),
        };
    }
    Ok(dir)
}

fn node(kind: NodeKind, perm: u32) -> NewInode {
    NewInode {
        kind,
        perm,
        uid: 1000,
        gid: 1000,
    }
}

fn arg_split(args: &[u8], first: i32) -> Result<(&[u8], &[u8]), Error> {
    let first = usize::try_from(first).map_err(|_| Error::Invalid)?;
    if first > args.len() {
        return Err(Error::Invalid);
    }
    Ok(args.split_at(first))
}

/// Grows the argument buffer to `len` bytes and returns its address.
#[unsafe(no_mangle)]
pub extern "C" fn st_buffer(len: usize) -> *mut u8 {
    BUFFER.with_borrow_mut(|b| {
        if len > 0 {
            b.resize(len, 0);
        }
        b.as_mut_ptr()
    })
}

/// The buffer's current length.
#[unsafe(no_mangle)]
pub extern "C" fn st_buffer_len() -> usize {
    BUFFER.with_borrow(Vec::len)
}

/// Heap bytes allocated and not yet freed.
#[unsafe(no_mangle)]
pub extern "C" fn st_heap_bytes() -> f64 {
    LIVE.load(Ordering::Relaxed) as f64
}

/// Opens the store; `pack_cap` of zero keeps the default.
#[unsafe(no_mangle)]
pub extern "C" fn st_open(pack_cap: i64) -> i32 {
    let mut policy = Policy::default();
    if pack_cap > 0 {
        policy.pack_cap = pack_cap.unsigned_abs();
    }
    match Store::open(HostDevice, policy) {
        Ok(store) => {
            STORE.with_borrow_mut(|s| *s = Some(store));
            0
        }
        Err(err) => {
            set_buffer(err.to_string().as_bytes());
            code(&err)
        }
    }
}

/// Drops the store without committing.
#[unsafe(no_mangle)]
pub extern "C" fn st_close() {
    STORE.with_borrow_mut(|s| *s = None);
}

/// Writes a whole entry at a path, creating parent directories. The buffer holds the path
/// (`path_len` bytes) then the content. `kind` 0 is a file (replacing its bytes), 1 a directory,
/// 2 a symlink whose target is the content.
#[unsafe(no_mangle)]
pub extern "C" fn st_put(path_len: i32, kind: i32, sec: i64) -> i64 {
    with_store(|store, args| {
        let (path, data) = arg_split(args, path_len)?;
        let (parent, name) = split_parent(path)?;
        let dir = mkdirs(store, parent, sec)?;
        match kind {
            0 => {
                let ino = match store.lookup(dir, name) {
                    Ok(ino) => {
                        store.truncate(ino, 0, now(sec))?;
                        ino
                    }
                    Err(Error::NotFound) => {
                        store.create(dir, name, node(NodeKind::Regular, 0o644), now(sec))?
                    }
                    Err(err) => return Err(err),
                };
                store.write(ino, 0, data, now(sec))?;
                Ok(0)
            }
            1 => mkdirs(store, path, sec).map(|_| 0),
            2 => store
                .create(
                    dir,
                    name,
                    node(NodeKind::Symlink(data.to_vec()), 0o777),
                    now(sec),
                )
                .map(|_| 0),
            _ => Err(Error::Invalid),
        }
    })
}

/// Reads a file into the buffer and returns its length.
#[unsafe(no_mangle)]
pub extern "C" fn st_get(path_len: i32) -> i64 {
    with_store(|store, args| {
        let (path, _) = arg_split(args, path_len)?;
        let ino = walk(store, path)?;
        let size = store.attr(ino)?.size;
        let mut out = vec![0; usize::try_from(size).map_err(|_| Error::Invalid)?];
        let n = store.read(ino, 0, &mut out)?;
        out.truncate(n);
        BUFFER.with_borrow_mut(|b| *b = out);
        i64::try_from(n).map_err(|_| Error::Invalid)
    })
}

/// Removes a file, symlink, or empty directory.
#[unsafe(no_mangle)]
pub extern "C" fn st_remove(path_len: i32, sec: i64) -> i64 {
    with_store(|store, args| {
        let (path, _) = arg_split(args, path_len)?;
        let (parent, name) = split_parent(path)?;
        let dir = walk(store, parent)?;
        let ino = store.lookup(dir, name)?;
        if store.attr(ino)?.kind == FileKind::Directory {
            store.rmdir(dir, name, now(sec))?;
        } else {
            store.unlink(dir, name, now(sec))?;
        }
        Ok(0)
    })
}

/// Renames; the buffer holds the source (`from_len` bytes) then the target path.
#[unsafe(no_mangle)]
pub extern "C" fn st_rename(from_len: i32, sec: i64) -> i64 {
    with_store(|store, args| {
        let (from, to) = arg_split(args, from_len)?;
        let (fp, fname) = split_parent(from)?;
        let (tp, tname) = split_parent(to)?;
        let fdir = walk(store, fp)?;
        let tdir = mkdirs(store, tp, sec)?;
        store.rename(fdir, fname, tdir, tname, RenameMode::Replace, now(sec))?;
        Ok(0)
    })
}

/// Commits.
#[unsafe(no_mangle)]
pub extern "C" fn st_commit() -> i64 {
    with_store(|store, _| store.commit().map(|()| 0))
}

/// Writes a checkpoint.
#[unsafe(no_mangle)]
pub extern "C" fn st_checkpoint() -> i64 {
    with_store(|store, _| store.checkpoint().map(|()| 0))
}

/// Compacts; returns the packs retired.
#[unsafe(no_mangle)]
pub extern "C" fn st_compact() -> i64 {
    with_store(|store, _| {
        store
            .compact()
            .map(|n| i64::try_from(n).unwrap_or(i64::MAX))
    })
}

/// Runs the commit policy on the caller's clock; returns 1 if it committed.
#[unsafe(no_mangle)]
pub extern "C" fn st_tick(now_ms: i64) -> i64 {
    with_store(|store, _| {
        store
            .tick(now_ms.unsigned_abs())
            .map(|did| i64::from(did.committed))
    })
}

/// Leaves store sizes as JSON in the buffer.
#[unsafe(no_mangle)]
pub extern "C" fn st_stats() -> i64 {
    with_store(|store, _| {
        let s = store.stats();
        let json = format!(
            "{{\"inodes\":{},\"packs\":{},\"packBytes\":{},\"liveBytes\":{},\"journalBytes\":{},\"pendingBytes\":{},\"generation\":{}}}",
            s.inodes,
            s.packs,
            s.pack_bytes,
            s.live_bytes,
            s.journal_bytes,
            s.pending_bytes,
            s.generation
        );
        set_buffer(json.as_bytes());
        Ok(0)
    })
}

/// Walks the whole tree and leaves one line per entry in the buffer: `kind size crc path`, with
/// the CRC-32C of file bytes or symlink text. Returns the entry count.
#[unsafe(no_mangle)]
pub extern "C" fn st_manifest() -> i64 {
    with_store(|store, _| {
        let mut out = String::new();
        let mut stack = vec![(Ino::ROOT, String::new())];
        let mut count = 0;
        let mut buf = Vec::new();
        while let Some((dir, prefix)) = stack.pop() {
            let mut after: Option<Vec<u8>> = None;
            loop {
                let batch = store.read_dir(dir, after.as_deref(), 1024)?;
                let Some(last) = batch.last() else { break };
                after = Some(last.name.clone());
                for entry in batch {
                    let path = format!("{prefix}/{}", String::from_utf8_lossy(&entry.name));
                    let attr = store.attr(entry.ino)?;
                    let (tag, crc) = match entry.kind {
                        FileKind::Directory => {
                            stack.push((entry.ino, path.clone()));
                            ('d', 0)
                        }
                        FileKind::Symlink => ('l', crc32c(&store.readlink(entry.ino)?)),
                        FileKind::Regular => {
                            buf.resize(usize::try_from(attr.size).map_err(|_| Error::Invalid)?, 0);
                            store.read(entry.ino, 0, &mut buf)?;
                            ('f', crc32c(&buf))
                        }
                        _ => ('s', 0),
                    };
                    out.push_str(&format!("{tag} {} {crc:08x} {path}\n", attr.size));
                    count += 1;
                }
            }
        }
        set_buffer(out.as_bytes());
        Ok(count)
    })
}
