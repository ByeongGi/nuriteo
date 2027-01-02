//! The options of an overlay: its layers, and how it stores what Linux has a choice about.
//!
//! What would need another format than the plain one (`metacopy`, `index`, `nfs_export`,
//! `verity`) is refused, and may be asked to be off, which it is.

use std::fmt::Write as _;

use super::{Cx, Follow};
use crate::abi::{DirFd, Errno};
use crate::file::fscontext::Asked;
use crate::vfs::overlay::{Plan, Redirect};
use crate::vfs::{InodeId, MAY_EXEC, MAY_WRITE, MountId, Vnode};

/// The most lower layers, as Linux `OVL_MAX_STACK`.
const MAX_LAYERS: usize = 500;

/// The options as they were asked for.
#[derive(Debug)]
struct Options {
    /// The lower layers, the one on top first.
    lowers: Vec<Vec<u8>>,
    /// Layers whose names do not show, for files whose contents alone are in them. Nothing
    /// looks in them here, but they are to be there.
    data: Vec<Vec<u8>>,
    upper: Option<Vec<u8>>,
    work: Option<Vec<u8>>,
    user_xattr: bool,
    redirect: Option<Redirect>,
    xino: bool,
    volatile: bool,
    shown: String,
}

/// The option `name` with `value` as the mount table shows it: what ends a field there, or an
/// option, goes by its number.
fn show(shown: &mut String, name: &str, value: &[u8]) {
    write!(shown, ",{name}").expect("write to string");
    if value.is_empty() {
        return;
    }
    shown.push('=');
    for part in String::from_utf8_lossy(value).chars() {
        match part {
            ' ' | '\t' | '\n' | '\\' | ',' => {
                write!(shown, "\\{:03o}", u32::from(part)).expect("write to string");
            }
            _ => shown.push(part),
        }
    }
}

/// A name in which a backslash keeps what follows it from ending the name.
fn unescaped(name: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(name.len());
    let mut bytes = name.iter();
    while let Some(byte) = bytes.next() {
        match byte {
            b'\\' => out.extend(bytes.next()),
            _ => out.push(*byte),
        }
    }
    out
}

/// Names of directories, the uppermost first.
type Names = Vec<Vec<u8>>;

/// The layers of `lowerdir`: names with a colon between, and those after two colons together,
/// which are for data.
fn layers(list: &[u8]) -> Result<(Names, Names), Errno> {
    let mut parts = vec![Vec::new()];
    let mut escaped = false;
    for byte in list {
        if *byte == b':' && !escaped {
            parts.push(Vec::new());
            continue;
        }
        escaped = *byte == b'\\' && !escaped;
        parts.last_mut().expect("there is one").push(*byte);
    }
    let (mut lowers, mut data) = (Vec::new(), Vec::new());
    let mut is_data = false;
    for (at, part) in parts.iter().enumerate() {
        if part.is_empty() {
            // Two colons are an empty name between two others.
            if at == 0 || at + 1 == parts.len() || parts[at + 1].is_empty() {
                return Err(Errno::EINVAL);
            }
            is_data = true;
        } else if is_data {
            data.push(unescaped(part));
        } else if data.is_empty() {
            lowers.push(unescaped(part));
        }
    }
    Ok((lowers, data))
}

fn parse(asked: &Asked) -> Result<Options, Errno> {
    let mut found = Options {
        lowers: Vec::new(),
        data: Vec::new(),
        upper: None,
        work: None,
        user_xattr: false,
        redirect: None,
        xino: false,
        volatile: false,
        shown: String::new(),
    };
    let mut others = String::new();
    for (name, value) in &asked.options {
        match (&name[..], &value[..]) {
            (b"lowerdir" | b"lowerdir+" | b"datadir+" | b"upperdir" | b"workdir", b"") => {
                return Err(Errno::EINVAL);
            }
            (b"lowerdir", list) => {
                (found.lowers, found.data) = layers(list)?;
                show(&mut found.shown, "lowerdir", list);
            }
            (b"lowerdir+", name) => {
                found.lowers.push(name.to_vec());
                show(&mut found.shown, "lowerdir+", name);
            }
            (b"datadir+", name) => {
                found.data.push(name.to_vec());
                show(&mut found.shown, "datadir+", name);
            }
            (b"upperdir", name) => found.upper = Some(name.to_vec()),
            (b"workdir", name) => found.work = Some(name.to_vec()),
            (b"redirect_dir", b"on") => found.redirect = Some(Redirect::Make),
            (b"redirect_dir", b"off" | b"follow") => found.redirect = Some(Redirect::Follow),
            (b"redirect_dir", b"nofollow") => found.redirect = Some(Redirect::Refuse),
            // The numbers of inodes have room for those of the layers.
            (b"xino", b"on" | b"auto") => found.xino = true,
            (b"xino", b"off") => found.xino = false,
            (b"userxattr", b"") => found.user_xattr = true,
            (b"volatile", b"") | (b"fsync", b"volatile") => found.volatile = true,
            (b"fsync", b"auto" | b"strict") => found.volatile = false,
            // What is so here already.
            (b"index" | b"nfs_export" | b"metacopy" | b"verity", b"off")
            | (b"default_permissions" | b"override_creds", b"") => {}
            // It is how `statfs` numbers the filesystem, which here has a number of its own.
            (b"uuid", b"null" | b"off" | b"auto" | b"on") => {}
            _ => return Err(Errno::EINVAL),
        }
    }
    if let Some(upper) = &found.upper {
        show(&mut others, "upperdir", upper);
        if let Some(work) = &found.work {
            show(&mut others, "workdir", work);
        }
    }
    match found.redirect {
        Some(Redirect::Make) => others.push_str(",redirect_dir=on"),
        Some(Redirect::Refuse) => others.push_str(",redirect_dir=nofollow"),
        _ if found.user_xattr => others.push_str(",redirect_dir=nofollow"),
        _ => {}
    }
    if found.volatile {
        others.push_str(",volatile");
    }
    if found.user_xattr {
        others.push_str(",userxattr");
    }
    found.shown.push_str(&others);
    Ok(found)
}

/// `EINVAL` for options an overlay does not take.
pub(super) fn check(asked: &Asked) -> Result<(), Errno> {
    parse(asked).map(|_| ())
}

impl Cx<'_> {
    /// A mount of the overlay `asked` describes, which is in no place yet.
    pub(super) fn overlay(&mut self, asked: &Asked) -> Result<MountId, Errno> {
        let options = parse(asked)?;
        let layers = options.lowers.len() + options.data.len();
        if options.lowers.is_empty() || layers > MAX_LAYERS {
            return Err(Errno::EINVAL);
        }
        // A user may set the attribute that says where a directory was, and is not to choose
        // what another sees with it.
        let redirect = match options.redirect {
            Some(Redirect::Make | Redirect::Follow) if options.user_xattr => {
                return Err(Errno::EINVAL);
            }
            _ if options.user_xattr => Redirect::Refuse,
            asked => asked.unwrap_or(Redirect::Follow),
        };
        let upper = match (&options.upper, &options.work) {
            (Some(upper), Some(work)) => {
                let upper = self.layer(&unescaped(upper))?;
                let work = self.layer(&unescaped(work))?;
                // Whether the upper layer may be changed is asked when it is.
                self.may_write_layer(work)?;
                Some((upper, work))
            }
            (Some(_), None) => return Err(Errno::EINVAL),
            // With nothing to write there is nothing to work on.
            (None, _) => None,
        };
        let lowers = options.lowers.iter().map(|name| self.layer(name));
        let lowers = lowers.collect::<Result<Vec<InodeId>, Errno>>()?;
        for name in &options.data {
            self.layer(name)?;
        }
        // One directory alone is not an overlay.
        if upper.is_none() && layers == 1 {
            return Err(Errno::EINVAL);
        }
        let plan = Plan {
            upper,
            lowers,
            user_xattr: options.user_xattr,
            redirect,
            xino: options.xino,
            volatile: options.volatile,
            cred: self.fs_cred(),
            shown: options.shown,
        };
        let now = self.now();
        self.vfs.mount_overlay(plan, now)
    }

    /// The directory a layer is, which is one of a filesystem that stores files.
    fn layer(&self, name: &[u8]) -> Result<InodeId, Errno> {
        let node = self.resolve_at(DirFd::Cwd, name, Follow::Yes)?;
        match node {
            // Linux takes a served one for a lower layer; here its files cannot be waited for
            // in the midst of what an overlay does.
            Vnode::Inode(id) if self.vfs.fuse_of(id.mount).is_some() => Err(Errno::EINVAL),
            Vnode::Inode(id) if self.walker().attr(node).is_dir() => Ok(id),
            _ => Err(Errno::EINVAL),
        }
    }

    /// Whether who mounts may change a layer: it is done on their behalf.
    fn may_write_layer(&self, dir: InodeId) -> Result<(), Errno> {
        if self
            .walker()
            .permits(Vnode::Inode(dir), MAY_WRITE | MAY_EXEC)
        {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }
}
