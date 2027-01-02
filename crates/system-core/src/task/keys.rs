//! The keys there are and who holds them: what `add_key`, `request_key` and `keyctl` work on.
//!
//! A key is held by the keyrings that link to it and by the threads whose own keyrings it is,
//! and is gone with the last of them. Keyrings never link in a circle, so counting is enough.
//! What a caller may do with a key is decided in `syscall/keys.rs`; here is what a key is, what
//! it is charged for, how a keyring is searched, and when a key that ended is let go.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use super::control::Sys;
use super::settings::{Setting, Settings};
use super::userns::{IdKind, OVERFLOW, UserNs, UserNsRef};
use super::{Cred, TaskId};
use crate::abi::Errno;
use crate::wait::WaitKey;

/// What a caller needs of a key, by the bits Linux has for each kind of holder.
pub(crate) mod need {
    pub(crate) const VIEW: u32 = 0x01;
    pub(crate) const READ: u32 = 0x02;
    pub(crate) const WRITE: u32 = 0x04;
    pub(crate) const SEARCH: u32 = 0x08;
    pub(crate) const LINK: u32 = 0x10;
    pub(crate) const SETATTR: u32 = 0x20;
    pub(crate) const ALL: u32 = 0x3f;
}

/// The bits of who possesses the key and of its owner.
const POSSESSOR: u32 = 24;
const OWNER: u32 = 16;
const GROUP: u32 = 8;

/// `KEYRING_SEARCH_MAX_DEPTH`: how many keyrings below the first one a search goes.
const MAX_DEPTH: usize = 6;

/// The bytes a link costs the owner of the keyring, and a `big_key` whatever its payload.
const LINK_BYTES: usize = 4;
const BIG_KEY_BYTES: usize = 16;

/// A `big_key` of more than this is in a file on Linux, which `/proc/keys` says.
const IN_A_FILE: usize = 784;

/// `1 MiB - 1`: the longest payload `add_key` takes.
pub(crate) const MAX_PAYLOAD: usize = (1 << 20) - 1;

/// The seconds a request that came to nothing is remembered.
pub(crate) const NEGATIVE_SECONDS: i64 = 60;

/// The types of keys there are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KeyKind {
    User,
    /// As `User`, but never read back.
    Logon,
    Keyring,
    BigKey,
    /// The authority to make a key that was asked for, which only the kernel gives.
    Authority,
}

impl KeyKind {
    pub(crate) fn named(name: &[u8]) -> Option<Self> {
        [Self::User, Self::Logon, Self::Keyring, Self::BigKey]
            .into_iter()
            .find(|kind| kind.name().as_bytes() == name)
    }

    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Logon => "logon",
            Self::Keyring => "keyring",
            Self::BigKey => "big_key",
            Self::Authority => ".request_key_auth",
        }
    }

    pub(crate) const fn has_read(self) -> bool {
        !matches!(self, Self::Logon)
    }

    pub(crate) const fn has_update(self) -> bool {
        !matches!(self, Self::Keyring | Self::Authority)
    }

    /// The permissions of a new key that names none: all there is to do with it for who
    /// possesses it, and only to see it for its owner.
    pub(crate) const fn permissions(self) -> u32 {
        let mut possessor = need::VIEW | need::SEARCH | need::LINK | need::SETATTR | need::WRITE;
        if self.has_read() {
            possessor |= need::READ;
        }
        possessor << POSSESSOR | need::VIEW << OWNER
    }

    /// Whether a key of this type may be called `description`.
    pub(crate) fn takes_name(self, description: &[u8]) -> bool {
        // A logon key is named `service:what`.
        self != Self::Logon
            || description
                .iter()
                .position(|byte| *byte == b':')
                .is_some_and(|at| at > 0)
    }

    pub(crate) fn takes_payload(self, length: usize) -> bool {
        match self {
            Self::User | Self::Logon => (1..=32_767).contains(&length),
            Self::Keyring => length == 0,
            Self::Authority => true,
            Self::BigKey => (1..=MAX_PAYLOAD).contains(&length),
        }
    }

    /// What its owner is charged for a payload.
    const fn charge(self, length: usize) -> usize {
        match self {
            Self::BigKey => BIG_KEY_BYTES,
            _ => length,
        }
    }
}

/// What the keys of one user come to.
#[derive(Debug)]
pub(crate) struct Account {
    pub(crate) uid: u32,
    /// Every key charged to it, and those within the quota with their bytes.
    keys: Cell<usize>,
    counted: Cell<usize>,
    bytes: Cell<usize>,
}

/// How a new key is charged to its owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Quota {
    /// `EDQUOT` when it is past the limit.
    Within,
    /// Counted, but made whatever the limit is: a keyring no thread can do without.
    Over,
    /// Not counted.
    Outside,
}

/// What a key has become.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    /// A helper is to make it: who wants it waits.
    Pending,
    Made,
    /// It stands for a request that came to nothing, and is found as this error.
    Refused(Errno),
}

/// What the authority to make a key is over, and for whom.
#[derive(Debug)]
pub(crate) struct Authority {
    pub(crate) target: Rc<Key>,
    /// The keyring the key was asked into.
    pub(crate) dest: Rc<Key>,
    /// Who asked, as whom the helper may look for other keys, and its thread's number.
    pub(crate) cred: Cred,
    pub(crate) rings: Rings,
    pub(crate) pid: u32,
}

/// One key, or keyring.
#[derive(Debug)]
pub(crate) struct Key {
    pub(crate) serial: i32,
    pub(crate) kind: KeyKind,
    pub(crate) description: Vec<u8>,
    pub(crate) uid: Cell<u32>,
    /// `None` for a keyring of a user, which is of no group.
    pub(crate) gid: Cell<Option<u32>>,
    pub(crate) perm: Cell<u32>,
    account: RefCell<Rc<Account>>,
    /// The bytes its owner is charged; `None` when it is outside the quota.
    charged: Cell<Option<usize>>,
    /// The second of the monotonic clock it ends at.
    pub(crate) expiry: Cell<Option<i64>>,
    pub(crate) revoked: Cell<bool>,
    pub(crate) invalidated: Cell<bool>,
    pub(crate) state: Cell<State>,
    /// The helper started to make it runs.
    pub(crate) helper: Cell<bool>,
    /// What a key of [`KeyKind::Authority`] is over, until that is done.
    pub(crate) authority: RefCell<Option<Rc<Authority>>>,
    /// A keyring that takes no more links.
    pub(crate) restricted: Cell<bool>,
    payload: RefCell<Vec<u8>>,
    links: RefCell<Vec<Rc<Key>>>,
    /// The user namespace whose processes may join a keyring by its name, and which of those
    /// of one name is the first.
    ns: u64,
    order: u64,
    /// The index it is in, which it leaves when it is gone.
    index: Rc<Index>,
}

type Index = RefCell<BTreeMap<i32, Weak<Key>>>;

impl Drop for Key {
    fn drop(&mut self) {
        self.index.borrow_mut().remove(&self.serial);
        let account = self.account.get_mut();
        account.keys.set(account.keys.get() - 1);
        if let Some(bytes) = self.charged.get() {
            account.counted.set(account.counted.get() - 1);
            account.bytes.set(account.bytes.get() - bytes);
        }
        // Keyrings may be in one another as deep as there are keys: one after another, and not
        // each within the end of the one above.
        let mut ending = std::mem::take(self.links.get_mut());
        while let Some(key) = ending.pop() {
            if Rc::strong_count(&key) == 1 {
                ending.append(&mut key.links.borrow_mut());
            }
        }
    }
}

/// What the helper started to make a key has.
#[derive(Debug, Clone)]
pub(crate) struct Helps {
    pub(crate) authority: Rc<Key>,
    pub(crate) target: Rc<Key>,
}

/// What to look for.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Wanted<'a> {
    /// A key that can be used, by its type and name. One that expired is an error, or passed
    /// over.
    Named {
        kind: KeyKind,
        description: &'a [u8],
        skip_expired: bool,
    },
    /// This very key, whatever its state: whether the caller possesses it.
    This(&'a Key),
}

impl Key {
    /// Whether it may be used.
    ///
    /// # Errors
    ///
    /// How it ended.
    pub(crate) fn validate(&self, now: i64) -> Result<(), Errno> {
        if self.invalidated.get() {
            Err(Errno::ENOKEY)
        } else if self.revoked.get() {
            Err(Errno::EKEYREVOKED)
        } else if self.has_expired(now) {
            Err(Errno::EKEYEXPIRED)
        } else {
            Ok(())
        }
    }

    fn has_expired(&self, now: i64) -> bool {
        self.expiry.get().is_some_and(|at| at <= now)
    }

    /// Whether `cred` may do `needed` with it; `possessed` when it is in its keyrings.
    pub(crate) fn allows(&self, cred: &Cred, possessed: bool, needed: u32) -> bool {
        let perm = self.perm.get();
        let in_group = |gid| gid == cred.fsgid || cred.groups.as_slice().contains(&gid);
        let mut bits = if self.uid.get() == cred.fsuid {
            perm >> OWNER
        } else if perm >> GROUP & need::ALL != 0 && self.gid.get().is_some_and(in_group) {
            perm >> GROUP
        } else {
            perm
        };
        if possessed {
            bits |= perm >> POSSESSOR;
        }
        bits & needed == needed
    }

    pub(crate) fn payload(&self) -> Vec<u8> {
        match self.kind {
            KeyKind::Keyring => self
                .links
                .borrow()
                .iter()
                .flat_map(|key| key.serial.to_le_bytes())
                .collect(),
            _ => self.payload.borrow().clone(),
        }
    }

    /// The user it is charged to.
    pub(crate) fn charged_to(&self) -> u32 {
        self.account.borrow().uid
    }

    /// Charges for `bytes` of content where there were `old`.
    fn recharge(&self, old: usize, new: usize, limits: &Limits) -> Result<(), Errno> {
        let Some(charged) = self.charged.get() else {
            return Ok(());
        };
        let account = self.account.borrow();
        let others = account.bytes.get() - old;
        if new > old && others + new > limits.bytes(account.uid) {
            return Err(Errno::EDQUOT);
        }
        account.bytes.set(others + new);
        self.charged.set(Some(charged - old + new));
        Ok(())
    }

    /// Gives it a new payload, with which it stands for a real key again.
    ///
    /// # Errors
    ///
    /// `EDQUOT` when its owner has no room for it.
    pub(crate) fn set_payload(&self, payload: Vec<u8>, limits: &Limits) -> Result<(), Errno> {
        let old = self.kind.charge(self.payload.borrow().len());
        // The bytes of a big key are charged for when it is made, a negative one's too.
        let new = self.kind.charge(payload.len());
        self.recharge(old, new, limits)?;
        *self.payload.borrow_mut() = payload;
        self.state.set(State::Made);
        Ok(())
    }

    /// Makes it stand for a request that came to nothing, until `ends`.
    pub(crate) fn refuse(&self, errno: Errno, ends: i64) {
        self.state.set(State::Refused(errno));
        self.expiry.set(Some(ends));
    }

    /// Puts an end to it: who has it from now on is told so, and what it held is gone.
    pub(crate) fn revoke(&self, now: i64, limits: &Limits) {
        self.revoked.set(true);
        if !self.has_expired(now) {
            self.expiry.set(Some(now));
        }
        match self.kind {
            KeyKind::Keyring => self.clear(limits),
            KeyKind::BigKey => {}
            KeyKind::Authority => drop(self.authority.take()),
            KeyKind::User | KeyKind::Logon => {
                self.set_payload(Vec::new(), limits)
                    .expect("less is within every limit");
            }
        }
    }

    pub(crate) fn clear(&self, limits: &Limits) {
        let gone = std::mem::take(&mut *self.links.borrow_mut());
        self.recharge(gone.len() * LINK_BYTES, 0, limits)
            .expect("less is within every limit");
    }

    /// What it links to under the name of `key`.
    pub(crate) fn linked(&self, kind: KeyKind, description: &[u8]) -> Option<Rc<Self>> {
        let links = self.links.borrow();
        let found = links.iter().find(|key| key.is_named(kind, description));
        found.cloned()
    }

    fn is_named(&self, kind: KeyKind, description: &[u8]) -> bool {
        self.kind == kind && self.description == description
    }

    /// Links to `key`, in the place of another of its type and name.
    ///
    /// # Errors
    ///
    /// `EDEADLK` for a keyring this one is in, `ELOOP` for one with too many below it, and
    /// `EDQUOT` when the owner of this one has no room for a link.
    pub(crate) fn link(&self, key: &Rc<Self>, limits: &Limits) -> Result<(), Errno> {
        self.may_hold(key)?;
        self.put(key, limits)
    }

    /// Whether a link to `key` would close no circle.
    pub(crate) fn may_hold(&self, key: &Self) -> Result<(), Errno> {
        if key.kind != KeyKind::Keyring {
            return Ok(());
        }
        if key.serial == self.serial {
            return Err(Errno::EDEADLK);
        }
        // How deep each was seen: keyrings that share what is below them are not gone through
        // once for every way there is to it.
        let mut seen = BTreeMap::new();
        let mut below: Vec<_> = key.rings().into_iter().map(|ring| (ring, 1)).collect();
        while let Some((ring, depth)) = below.pop() {
            if ring.serial == self.serial {
                return Err(Errno::EDEADLK);
            }
            if depth > MAX_DEPTH {
                return Err(Errno::ELOOP);
            }
            if seen.get(&ring.serial).is_some_and(|known| *known >= depth) {
                continue;
            }
            seen.insert(ring.serial, depth);
            below.extend(ring.rings().into_iter().map(|ring| (ring, depth + 1)));
        }
        Ok(())
    }

    fn rings(&self) -> Vec<Rc<Self>> {
        let links = self.links.borrow();
        let rings = links.iter().filter(|key| key.kind == KeyKind::Keyring);
        rings.cloned().collect()
    }

    fn put(&self, key: &Rc<Self>, limits: &Limits) -> Result<(), Errno> {
        let count = self.links.borrow().len();
        let at = self.position(key.kind, &key.description);
        let replaced = match at {
            Some(at) => Some(std::mem::replace(
                &mut self.links.borrow_mut()[at],
                Rc::clone(key),
            )),
            None => {
                self.recharge(count * LINK_BYTES, (count + 1) * LINK_BYTES, limits)?;
                self.links.borrow_mut().push(Rc::clone(key));
                None
            }
        };
        drop(replaced);
        Ok(())
    }

    fn position(&self, kind: KeyKind, description: &[u8]) -> Option<usize> {
        let links = self.links.borrow();
        links.iter().position(|key| key.is_named(kind, description))
    }

    /// Lets go of what it links to under the name of `key`.
    ///
    /// # Errors
    ///
    /// `ENOENT` when that is nothing.
    pub(crate) fn unlink(&self, key: &Self, limits: &Limits) -> Result<(), Errno> {
        let at = self
            .position(key.kind, &key.description)
            .ok_or(Errno::ENOENT)?;
        let gone = self.links.borrow_mut().remove(at);
        let count = self.links.borrow().len();
        self.recharge((count + 1) * LINK_BYTES, count * LINK_BYTES, limits)
            .expect("less is within every limit");
        drop(gone);
        Ok(())
    }

    /// Lets go of every key `ended` is true of.
    fn sweep(&self, ended: &dyn Fn(&Self) -> bool, limits: &Limits) {
        if !self.links.borrow().iter().any(|key| ended(key)) {
            return;
        }
        let links = std::mem::take(&mut *self.links.borrow_mut());
        let old = links.len() * LINK_BYTES;
        let (gone, kept): (Vec<_>, Vec<_>) = links.into_iter().partition(|key| ended(key));
        self.recharge(old, kept.len() * LINK_BYTES, limits)
            .expect("less is within every limit");
        *self.links.borrow_mut() = kept;
        drop(gone);
    }

    /// Looks for a key in this keyring and those below it, each of which the caller must be
    /// allowed to search, as it must the key. `possessed` is whether the caller has this one.
    ///
    /// # Errors
    ///
    /// `EACCES` when this keyring may not be searched, `EAGAIN` when there is nothing, and
    /// else why what there is will not do.
    pub(crate) fn search(
        self: &Rc<Self>,
        cred: &Cred,
        possessed: bool,
        wanted: Wanted<'_>,
        now: i64,
    ) -> Result<Rc<Self>, Errno> {
        if !self.allows(cred, possessed, need::SEARCH) {
            return Err(Errno::EACCES);
        }
        let search = Search {
            cred,
            possessed,
            wanted,
            now,
        };
        let mut why = Errno::EAGAIN;
        // The keyring searched may be what is looked for.
        if let Some(found) = search.judge(self, &mut why) {
            return Ok(found);
        }
        let mut seen = BTreeMap::new();
        let mut below = vec![(Rc::clone(self), 0)];
        while let Some((ring, depth)) = below.pop() {
            if ring.revoked.get() || ring.invalidated.get() {
                continue;
            }
            // Nor is a keyring searched again from no nearer.
            if seen.get(&ring.serial).is_some_and(|known| *known <= depth) {
                continue;
            }
            seen.insert(ring.serial, depth);
            let found = match wanted {
                Wanted::Named {
                    kind, description, ..
                } => ring.linked(kind, description),
                Wanted::This(key) => ring
                    .linked(key.kind, &key.description)
                    .filter(|found| found.serial == key.serial),
            };
            if let Some(found) = found.and_then(|found| search.judge(&found, &mut why)) {
                return Ok(found);
            }
            if depth == MAX_DEPTH {
                continue;
            }
            // The first of them is looked through first.
            let rings = ring.rings().into_iter().rev();
            below.extend(
                rings
                    .filter(|ring| ring.allows(cred, possessed, need::SEARCH))
                    .map(|ring| (ring, depth + 1)),
            );
        }
        Err(why)
    }
}

struct Search<'a> {
    cred: &'a Cred,
    possessed: bool,
    wanted: Wanted<'a>,
    now: i64,
}

impl Search<'_> {
    /// `key` when it is what is looked for; why it will not do goes in `why`.
    fn judge(&self, key: &Rc<Key>, why: &mut Errno) -> Option<Rc<Key>> {
        let (fits, state) = match self.wanted {
            Wanted::This(wanted) => (wanted.serial == key.serial, Ok(())),
            Wanted::Named {
                kind,
                description,
                skip_expired,
            } => {
                let state = match key.validate(self.now) {
                    Err(Errno::EKEYEXPIRED) if skip_expired => return None,
                    state => state,
                };
                (key.is_named(kind, description), state)
            }
        };
        if !fits {
            return None;
        }
        let allowed = key.allows(self.cred, self.possessed, need::SEARCH);
        let refused = match (self.wanted, key.state.get()) {
            (Wanted::Named { .. }, State::Refused(errno)) => Some(errno),
            _ => None,
        };
        match state {
            Err(errno) => *why = errno,
            Ok(()) if !allowed => *why = Errno::EACCES,
            Ok(()) => match refused {
                Some(errno) => *why = errno,
                None => return Some(Rc::clone(key)),
            },
        }
        None
    }
}

/// How much a user may have, from the settings under `/proc/sys/kernel/keys`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    /// Keys and bytes, of root and of any other user.
    root: (usize, usize),
    other: (usize, usize),
}

impl Limits {
    pub(crate) fn of(settings: &Settings) -> Self {
        let get = |setting| usize::try_from(settings.get(setting)).unwrap_or(usize::MAX);
        Self {
            root: (get(Setting::KeysRootMax), get(Setting::KeysRootBytes)),
            other: (get(Setting::KeysMax), get(Setting::KeysBytes)),
        }
    }

    const fn keys(&self, uid: u32) -> usize {
        if uid == 0 { self.root.0 } else { self.other.0 }
    }

    const fn bytes(&self, uid: u32) -> usize {
        if uid == 0 { self.root.1 } else { self.other.1 }
    }
}

/// The keyrings a user has in each user namespace, whichever process asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum OfUser {
    /// `_uid.<uid>`.
    Own,
    /// `_uid_ses.<uid>`: the session of a process that has none.
    Session,
    /// `_persistent.<uid>`: outlives every process of the user, for a while.
    Persistent,
}

#[derive(Debug)]
struct Register {
    /// The user namespace, and whether it is still there; `None` for the one from boot.
    ns: u64,
    alive: Option<Weak<UserNs>>,
    rings: BTreeMap<(OfUser, u32), Rc<Key>>,
}

/// What a new key is made with.
#[derive(Debug)]
pub(crate) struct NewKey {
    pub(crate) kind: KeyKind,
    pub(crate) description: Vec<u8>,
    pub(crate) uid: u32,
    pub(crate) gid: Option<u32>,
    pub(crate) perm: u32,
    pub(crate) quota: Quota,
}

/// Every key there is.
#[derive(Debug, Default)]
pub(crate) struct Keys {
    index: Rc<Index>,
    accounts: BTreeMap<u32, Weak<Account>>,
    registers: Vec<Register>,
    made: u64,
    /// The second the next key is let go of after it ended.
    next_sweep: Cell<Option<i64>>,
}

impl Keys {
    /// A new key in the user namespace `ns`, which nothing holds yet. Its number is the first
    /// that is free from `random` on.
    ///
    /// # Errors
    ///
    /// `EDQUOT` when its owner has no room for it.
    pub(crate) fn make(
        &mut self,
        new: NewKey,
        ns: &UserNsRef,
        limits: &Limits,
        random: u32,
    ) -> Result<Rc<Key>, Errno> {
        let account = self.account(new.uid);
        // The name with its NUL, and what a big key costs whatever is in it.
        let bytes = new.description.len() + 1 + new.kind.charge(0);
        if new.quota == Quota::Within
            && (account.counted.get() + 1 > limits.keys(new.uid)
                || account.bytes.get() + bytes > limits.bytes(new.uid))
        {
            return Err(Errno::EDQUOT);
        }
        account.keys.set(account.keys.get() + 1);
        let charged = (new.quota != Quota::Outside).then_some(bytes);
        if charged.is_some() {
            account.counted.set(account.counted.get() + 1);
            account.bytes.set(account.bytes.get() + bytes);
        }
        // 1 and 2 are never given on Linux either.
        let mut serial = (random >> 1).cast_signed().max(3);
        while self.index.borrow().contains_key(&serial) {
            serial = serial.checked_add(1).unwrap_or(3);
        }
        self.made += 1;
        let key = Rc::new(Key {
            serial,
            kind: new.kind,
            description: new.description,
            uid: Cell::new(new.uid),
            gid: Cell::new(new.gid),
            perm: Cell::new(new.perm),
            account: RefCell::new(account),
            charged: Cell::new(charged),
            expiry: Cell::new(None),
            revoked: Cell::new(false),
            invalidated: Cell::new(false),
            state: Cell::new(State::Made),
            helper: Cell::new(false),
            authority: RefCell::default(),
            restricted: Cell::new(false),
            payload: RefCell::default(),
            links: RefCell::default(),
            ns: ns.ino(),
            order: self.made,
            index: Rc::clone(&self.index),
        });
        self.index.borrow_mut().insert(serial, Rc::downgrade(&key));
        Ok(key)
    }

    fn account(&mut self, uid: u32) -> Rc<Account> {
        if let Some(account) = self.accounts.get(&uid).and_then(Weak::upgrade) {
            return account;
        }
        let account = Rc::new(Account {
            uid,
            keys: Cell::new(0),
            counted: Cell::new(0),
            bytes: Cell::new(0),
        });
        self.accounts.retain(|_, known| known.strong_count() > 0);
        self.accounts.insert(uid, Rc::downgrade(&account));
        account
    }

    /// Gives `key` to the user `uid`, who is charged for it from now on.
    ///
    /// # Errors
    ///
    /// `EDQUOT` when that user has no room for it.
    pub(crate) fn give(&mut self, key: &Key, uid: u32, limits: &Limits) -> Result<(), Errno> {
        let new = self.account(uid);
        let old = Rc::clone(&key.account.borrow());
        if let Some(bytes) = key.charged.get() {
            if new.counted.get() + 1 > limits.keys(uid)
                || new.bytes.get() + bytes > limits.bytes(uid)
            {
                return Err(Errno::EDQUOT);
            }
            new.counted.set(new.counted.get() + 1);
            new.bytes.set(new.bytes.get() + bytes);
            old.counted.set(old.counted.get() - 1);
            old.bytes.set(old.bytes.get() - bytes);
        }
        new.keys.set(new.keys.get() + 1);
        old.keys.set(old.keys.get() - 1);
        *key.account.borrow_mut() = new;
        key.uid.set(uid);
        Ok(())
    }

    pub(crate) fn get(&self, serial: i32) -> Option<Rc<Key>> {
        self.index.borrow().get(&serial).and_then(Weak::upgrade)
    }

    /// Every key, by its number.
    pub(crate) fn all(&self) -> Vec<Rc<Key>> {
        let index = self.index.borrow();
        index.values().filter_map(Weak::upgrade).collect()
    }

    /// The keyring a process in `cred`'s user namespace joins by `name`: the first made there
    /// that it may search without having it.
    pub(crate) fn joinable(&self, name: &[u8], cred: &Cred) -> Option<Rc<Key>> {
        let ns = cred.user_ns.ino();
        let fits = |key: &Rc<Key>| {
            key.is_named(KeyKind::Keyring, name)
                && key.ns == ns
                && !key.revoked.get()
                && !key.invalidated.get()
                && cred.user_ns.show(IdKind::User, key.charged_to()).is_some()
                && key.allows(cred, false, need::SEARCH)
        };
        let all = self.all().into_iter().filter(fits);
        all.min_by_key(|key| key.order)
    }

    /// The keyring `which` of `uid` in the namespace `ns`, when it was asked for before.
    pub(crate) fn of_user(&self, ns: &UserNsRef, which: OfUser, uid: u32) -> Option<Rc<Key>> {
        let register = self.registers.iter().find(|known| known.ns == ns.ino())?;
        register.rings.get(&(which, uid)).cloned()
    }

    pub(crate) fn register(&mut self, ns: &UserNsRef, which: OfUser, uid: u32, ring: Rc<Key>) {
        let at = self.registers.iter().position(|known| known.ns == ns.ino());
        let at = at.unwrap_or_else(|| {
            self.registers.push(Register {
                ns: ns.ino(),
                alive: (!ns.is_boot()).then(|| ns.downgrade()),
                rings: BTreeMap::new(),
            });
            self.registers.len() - 1
        });
        self.registers[at].rings.insert((which, uid), ring);
    }

    /// Notes that a key ends at `at`, or that one was ended for good.
    pub(crate) fn ends(&self, at: i64, settings: &Settings) {
        let at = at.saturating_add(gc_delay(settings));
        let next = self.next_sweep.get().map_or(at, |next| next.min(at));
        self.next_sweep.set(Some(next));
    }

    /// Lets go of the keys that were invalidated, and of those that expired or were revoked
    /// `gc_delay` ago, and of the keyrings of user namespaces that are gone.
    pub(crate) fn sweep(&mut self, now: i64, settings: &Settings) {
        let gone = |register: &Register| {
            let alive = register.alive.as_ref();
            alive.is_some_and(|ns| ns.strong_count() == 0)
        };
        if self.registers.iter().any(gone) {
            self.registers.retain(|register| !gone(register));
        }
        if self.next_sweep.get().is_none_or(|next| next > now) {
            return;
        }
        let limit = now - gc_delay(settings);
        let ended =
            |key: &Key| key.invalidated.get() || key.expiry.get().is_some_and(|at| at <= limit);
        let limits = Limits::of(settings);
        for key in self.all() {
            key.sweep(&ended, &limits);
        }
        for register in &mut self.registers {
            register.rings.retain(|_, ring| !ended(ring));
        }
        let left = self
            .all()
            .iter()
            .filter(|key| !ended(key))
            .filter_map(|key| key.expiry.get())
            .min();
        self.next_sweep
            .set(left.map(|at| at.saturating_add(gc_delay(settings))));
    }

    /// Lets go of an invalidated key now.
    pub(crate) fn sweep_now(&mut self, now: i64, settings: &Settings) {
        self.next_sweep.set(Some(now));
        self.sweep(now, settings);
    }

    /// `/proc/key-users`, as a reader in `ns` has it.
    pub(crate) fn users(&self, ns: &UserNsRef, limits: &Limits) -> Vec<u8> {
        let accounts = self.accounts.values().filter_map(Weak::upgrade);
        accounts
            .filter(|account| account.keys.get() > 0)
            .filter_map(|account| {
                let keys = account.keys.get();
                // Root's account is there from boot, which holds it once more.
                let held = keys + usize::from(account.uid == 0);
                Some(format!(
                    "{:5}: {held:5} {keys}/{keys} {}/{} {}/{}\n",
                    ns.show(IdKind::User, account.uid)?,
                    account.counted.get(),
                    limits.keys(account.uid),
                    account.bytes.get(),
                    limits.bytes(account.uid),
                ))
            })
            .flat_map(String::into_bytes)
            .collect()
    }

    /// The line `/proc/keys` has of `key` for a reader in `ns`; `held` is how many hold it
    /// besides the one who asks.
    pub(crate) fn line(key: &Key, held: usize, ns: &UserNsRef, now: i64) -> Vec<u8> {
        let flag = |on: bool, name: char| if on { name } else { '-' };
        let left = match key.expiry.get() {
            None => "perm".to_owned(),
            Some(at) if at <= now => "expd".to_owned(),
            Some(at) => match at - now {
                left @ ..60 => format!("{left}s"),
                left @ ..3600 => format!("{}m", left / 60),
                left @ ..86_400 => format!("{}h", left / 3600),
                left @ ..604_800 => format!("{}d", left / 86_400),
                left => format!("{}w", left / 604_800),
            },
        };
        let mut line = format!(
            "{:08x} {}{}-{}{}{}{} {held:5} {left:>4} {:08x} {:5} {:5} {:<9.9} ",
            key.serial,
            flag(key.state.get() != State::Pending, 'I'),
            flag(key.revoked.get(), 'R'),
            flag(key.charged.get().is_some(), 'Q'),
            flag(key.state.get() == State::Pending, 'U'),
            flag(matches!(key.state.get(), State::Refused(_)), 'N'),
            flag(key.invalidated.get(), 'i'),
            key.perm.get(),
            ns.uid(key.uid.get()),
            key.gid.get().map_or(OVERFLOW, |gid| ns.gid(gid)),
            key.kind.name(),
        )
        .into_bytes();
        if key.kind == KeyKind::Authority {
            line.extend_from_slice(b"key:");
        }
        line.extend_from_slice(&key.description);
        let length = key.payload.borrow().len();
        let content = match key.kind {
            _ if key.state.get() != State::Made => String::new(),
            KeyKind::Authority => key
                .authority
                .borrow()
                .as_ref()
                .map_or_else(String::new, |over| format!(" pid:{} ci:{length}", over.pid)),
            KeyKind::Keyring => match key.links.borrow().len() {
                0 => ": empty".to_owned(),
                links => format!(": {links}"),
            },
            KeyKind::BigKey if length > IN_A_FILE => format!(": {length} [file]"),
            KeyKind::BigKey => format!(": {length} [buff]"),
            KeyKind::User | KeyKind::Logon => format!(": {length}"),
        };
        line.extend_from_slice(content.as_bytes());
        line.push(b'\n');
        line
    }
}

/// How long after its end a key is let go.
fn gc_delay(settings: &Settings) -> i64 {
    i64::try_from(settings.get(Setting::KeysGcDelay)).unwrap_or(i64::MAX)
}

impl NewKey {
    /// A keyring of a thread itself, of its real user: made whatever the user has already.
    pub(crate) fn ring_of_a_thread(name: &[u8], cred: &Cred, seen: u32, quota: Quota) -> Self {
        Self {
            kind: KeyKind::Keyring,
            description: name.to_vec(),
            uid: cred.ruid,
            gid: Some(cred.rgid),
            perm: need::ALL << POSSESSOR | seen << OWNER,
            quota,
        }
    }
}

impl Sys<'_> {
    /// The helper that was to make a key ended: a key it did not make is refused for a while,
    /// and its authority is over.
    pub(crate) fn key_helped(&mut self, helps: &Helps) {
        let Helps { authority, target } = helps;
        let now = self.host.monotonic().tv_sec;
        authority.revoke(now, &Limits::of(&self.tasks.settings));
        self.tasks.keys.ends(now, &self.tasks.settings);
        target.helper.set(false);
        if target.state.get() == State::Pending {
            let ends = now + NEGATIVE_SECONDS;
            target.refuse(Errno::ENOKEY, ends);
            self.tasks.keys.ends(ends, &self.tasks.settings);
        }
        self.waits.fire(WaitKey::Key(target.serial));
    }

    /// The keyrings of a thread that `maker` starts: one of its own when its maker has one,
    /// and the others with it.
    pub(crate) fn thread_rings(&mut self, maker: TaskId) -> Rings {
        let Some(task) = self.tasks.task(maker) else {
            return Rings::default();
        };
        let mut rings = Rings {
            process: task.keys.process.clone(),
            ..task.keys.inherited()
        };
        let cred = self.tasks.get(task.pid).map(|process| process.cred.clone());
        if let Some(cred) = cred.filter(|_| task.keys.thread.is_some()) {
            let mut random = [0; 4];
            self.host.random(&mut random);
            let new = NewKey::ring_of_a_thread(b"_tid", &cred, need::VIEW, Quota::Over);
            let limits = Limits::of(&self.tasks.settings);
            let keys = &mut self.tasks.keys;
            let made = keys.make(new, &cred.user_ns, &limits, u32::from_le_bytes(random));
            rings.thread = Some(made.expect("it is made whatever the limit is"));
        }
        rings
    }
}

/// The keyrings of a thread.
#[derive(Debug, Clone, Default)]
pub(crate) struct Rings {
    pub(crate) thread: Option<Rc<Key>>,
    pub(crate) process: Option<Rc<Key>>,
    pub(crate) session: Option<Rc<Key>>,
    /// Where `request_key` puts what it makes, as `KEYCTL_SET_REQKEY_KEYRING` names it.
    pub(crate) default: i32,
    /// The authority to make a key it goes by, as `KEYCTL_ASSUME_AUTHORITY` chose it.
    pub(crate) assumed: Option<Rc<Key>>,
    /// The beginning of a payload the next call brings the rest of.
    pub(crate) staged: Vec<u8>,
}

impl Rings {
    /// Those of a process it starts, and of the program it becomes.
    pub(crate) fn inherited(&self) -> Self {
        Self {
            session: self.session.clone(),
            default: self.default,
            assumed: self.assumed.clone(),
            ..Self::default()
        }
    }
}
