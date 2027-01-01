//! `add_key`, `request_key` and `keyctl`, with the rules of Linux `security/keys`.
//!
//! No helper makes a key that is asked for: `/sbin/request-key` is run by the kernel on Linux,
//! and here every request with something to call it with ends as it does where there is none.
//! Nobody is ever given the authority to make such a key, either.

use std::rc::Rc;

use super::{Cx, SysResult};
use crate::abi::{AddKeyArgs, Errno, KeyctlArgs, RequestKeyArgs, limits};
use crate::task::caps::cap;
use crate::task::keys::{
    Key, KeyKind, Keys, Limits, MAX_PAYLOAD, NewKey, OfUser, Quota, Rings, Wanted, need,
};
use crate::task::settings::Setting;
use crate::task::userns::IdKind;
use crate::task::{Pid, TaskId};

const KEYCTL_GET_KEYRING_ID: i32 = 0;
const KEYCTL_JOIN_SESSION_KEYRING: i32 = 1;
const KEYCTL_UPDATE: i32 = 2;
const KEYCTL_REVOKE: i32 = 3;
const KEYCTL_CHOWN: i32 = 4;
const KEYCTL_SETPERM: i32 = 5;
const KEYCTL_DESCRIBE: i32 = 6;
const KEYCTL_CLEAR: i32 = 7;
const KEYCTL_LINK: i32 = 8;
const KEYCTL_UNLINK: i32 = 9;
const KEYCTL_SEARCH: i32 = 10;
const KEYCTL_READ: i32 = 11;
const KEYCTL_INSTANTIATE: i32 = 12;
const KEYCTL_NEGATE: i32 = 13;
const KEYCTL_SET_REQKEY_KEYRING: i32 = 14;
const KEYCTL_SET_TIMEOUT: i32 = 15;
const KEYCTL_ASSUME_AUTHORITY: i32 = 16;
const KEYCTL_GET_SECURITY: i32 = 17;
const KEYCTL_SESSION_TO_PARENT: i32 = 18;
const KEYCTL_REJECT: i32 = 19;
const KEYCTL_INSTANTIATE_IOV: i32 = 20;
const KEYCTL_INVALIDATE: i32 = 21;
const KEYCTL_GET_PERSISTENT: i32 = 22;
const KEYCTL_RESTRICT_KEYRING: i32 = 29;
const KEYCTL_MOVE: i32 = 30;
const KEYCTL_CAPABILITIES: i32 = 31;

const KEYCTL_MOVE_EXCL: u32 = 1;

/// What `KEYCTL_CAPABILITIES` says there is: capabilities, persistent keyrings, big keys,
/// invalidation, restricted keyrings and moving, and keyring names and keys apart for each
/// namespace. Not Diffie-Hellman, public keys and notifications.
const CAPABILITIES: [u8; 2] = [0xf3, 0x03];

const KEY_SPEC_THREAD_KEYRING: i32 = -1;
const KEY_SPEC_PROCESS_KEYRING: i32 = -2;
const KEY_SPEC_SESSION_KEYRING: i32 = -3;
const KEY_SPEC_USER_KEYRING: i32 = -4;
const KEY_SPEC_USER_SESSION_KEYRING: i32 = -5;
const KEY_SPEC_REQKEY_AUTH_KEY: i32 = -7;
const KEY_SPEC_REQUESTOR_KEYRING: i32 = -8;

const KEY_REQKEY_DEFL_NO_CHANGE: i32 = -1;
const KEY_REQKEY_DEFL_DEFAULT: i32 = 0;
const KEY_REQKEY_DEFL_THREAD_KEYRING: i32 = 1;
const KEY_REQKEY_DEFL_PROCESS_KEYRING: i32 = 2;
const KEY_REQKEY_DEFL_SESSION_KEYRING: i32 = 3;
const KEY_REQKEY_DEFL_USER_KEYRING: i32 = 4;
const KEY_REQKEY_DEFL_USER_SESSION_KEYRING: i32 = 5;
const KEY_REQKEY_DEFL_REQUESTOR_KEYRING: i32 = 7;

/// The longest name of a type with its NUL, and the longest payload `KEYCTL_UPDATE` takes.
const TYPE_NAME: usize = 32;
const PAGE: usize = 4096;
/// The seconds a request that came to nothing is remembered.
const NEGATIVE_SECONDS: i64 = 60;
const MAX_ERRNO: i64 = 4095;

/// The permissions of the keyrings of a user, and of a persistent one.
const USER_RING: u32 = 0x1f3f_0000;
const PERSISTENT_RING: u32 = 0x1f03_0000;

/// Whether a keyring that is not there is made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Missing {
    Make,
    Refuse,
}

/// Whether the state of a key matters: some calls take one that failed to be made, and a link
/// is removed whatever its key has become.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Usable,
    /// Not ended, but it may be negative.
    Partial,
    Any,
}

/// A key, and whether the caller has it in its keyrings.
type Held = (Rc<Key>, bool);

/// The name of a type, as a call brings it.
fn type_name(name: &[u8]) -> Result<&[u8], Errno> {
    if name.is_empty() || name.len() >= TYPE_NAME {
        Err(Errno::EINVAL)
    } else if name[0] == b'.' {
        // Those of the kernel's own keys.
        Err(Errno::EPERM)
    } else {
        Ok(name)
    }
}

fn serial(raw: i64) -> i32 {
    // The number is an `int`, in the low half of the argument.
    i32::from_le_bytes(raw.to_le_bytes()[..4].try_into().expect("four bytes"))
}

fn id(raw: i64) -> u32 {
    serial(raw).cast_unsigned()
}

/// A kernel's id, with -1 for no change.
fn owner(raw: i64) -> Option<u32> {
    Some(id(raw)).filter(|id| *id != u32::MAX)
}

/// The two strings a call brings as one input, the second of which may not be there.
fn strings(data: &[u8]) -> (&[u8], Option<&[u8]>) {
    let mut parts = data.splitn(2, |byte| *byte == 0);
    (parts.next().unwrap_or_default(), parts.next())
}

impl Cx<'_> {
    fn key_time(&self) -> i64 {
        self.host.monotonic().tv_sec
    }

    fn key_limits(&self) -> Limits {
        Limits::of(&self.tasks.settings)
    }

    /// Lets go of the keys whose time came, before a call looks at any.
    fn sweep_keys(&mut self) {
        let now = self.key_time();
        self.tasks.keys.sweep(now, &self.tasks.settings);
    }

    fn make_key(&mut self, new: NewKey) -> Result<Rc<Key>, Errno> {
        let mut random = [0; 4];
        self.fill_random(&mut random);
        let limits = self.key_limits();
        let ns = self.cred().user_ns;
        let random = u32::from_le_bytes(random);
        self.tasks.keys.make(new, &ns, &limits, random)
    }

    /// The thread keyring, or the process's.
    fn own_ring(
        &mut self,
        name: &[u8],
        missing: Missing,
        slot: fn(&mut Rings) -> &mut Option<Rc<Key>>,
    ) -> Result<Rc<Key>, Errno> {
        if let Some(ring) = slot(&mut self.me_mut().keys) {
            return Ok(Rc::clone(ring));
        }
        if missing == Missing::Refuse {
            return Err(Errno::ENOKEY);
        }
        let cred = self.cred();
        let new = NewKey::ring_of_a_thread(name, &cred, need::VIEW, Quota::Over);
        let ring = self.make_key(new)?;
        *slot(&mut self.me_mut().keys) = Some(Rc::clone(&ring));
        Ok(ring)
    }

    /// The keyring `which` of the real user. Both are made when either is first asked for, and
    /// the one for sessions has the other in it.
    fn user_ring(&mut self, which: OfUser) -> Result<Rc<Key>, Errno> {
        let cred = self.cred();
        let own = self.ring_of(OfUser::Own, cred.ruid)?;
        let keys = &self.tasks.keys;
        let session = match keys.of_user(&cred.user_ns, OfUser::Session, cred.ruid) {
            Some(session) => session,
            None => {
                let session = self.ring_of(OfUser::Session, cred.ruid)?;
                session.link(&own, &self.key_limits())?;
                session
            }
        };
        Ok(match which {
            OfUser::Session => session,
            _ => own,
        })
    }

    fn ring_of(&mut self, which: OfUser, uid: u32) -> Result<Rc<Key>, Errno> {
        let ns = self.cred().user_ns;
        if let Some(ring) = self.tasks.keys.of_user(&ns, which, uid) {
            return Ok(ring);
        }
        let (name, perm, quota) = match which {
            OfUser::Own => ("_uid", USER_RING, Quota::Within),
            OfUser::Session => ("_uid_ses", USER_RING, Quota::Within),
            OfUser::Persistent => ("_persistent", PERSISTENT_RING, Quota::Outside),
        };
        let ring = self.make_key(NewKey {
            kind: KeyKind::Keyring,
            description: format!("{name}.{}", ns.uid(uid)).into_bytes(),
            uid,
            gid: None,
            perm,
            quota,
        })?;
        let keys = &mut self.tasks.keys;
        keys.register(&ns, which, uid, Rc::clone(&ring));
        Ok(ring)
    }

    /// A new session keyring of the caller's own, in the place of the one it has.
    fn new_session(&mut self) -> Result<Rc<Key>, Errno> {
        // The first is made whatever the user has already.
        let quota = match self.me().keys.session {
            Some(_) => Quota::Within,
            None => Quota::Over,
        };
        let cred = self.cred();
        let seen = need::VIEW | need::READ;
        let ring = self.make_key(NewKey::ring_of_a_thread(b"_ses", &cred, seen, quota))?;
        self.me_mut().keys.session = Some(Rc::clone(&ring));
        Ok(ring)
    }

    fn session_ring(&mut self, missing: Missing) -> Result<Rc<Key>, Errno> {
        let session = self.me().keys.session.clone();
        // One with none has its user's, until it has something to put in it.
        let ring = match session {
            Some(ring) => ring,
            None => self.user_ring(OfUser::Session)?,
        };
        let cred = self.cred();
        let users = self
            .tasks
            .keys
            .of_user(&cred.user_ns, OfUser::Session, cred.ruid);
        let is_users = users.is_some_and(|users| users.serial == ring.serial);
        if is_users && missing == Missing::Make {
            return self.new_session();
        }
        self.me_mut().keys.session = Some(Rc::clone(&ring));
        Ok(ring)
    }

    /// Looks through the caller's keyrings: the thread's, the process's, and the session's or
    /// else its user's.
    fn search_own(&self, wanted: Wanted<'_>) -> Result<Rc<Key>, Errno> {
        let cred = self.cred();
        let rings = &self.me().keys;
        let now = self.key_time();
        let session = rings.session.clone().or_else(|| {
            let keys = &self.tasks.keys;
            keys.of_user(&cred.user_ns, OfUser::Session, cred.ruid)
        });
        // That there is no such key, or that there cannot be, says more than that one may not
        // be used.
        let mut none = None;
        let mut why = Errno::EAGAIN;
        for ring in [rings.thread.clone(), rings.process.clone(), session] {
            let Some(ring) = ring else { continue };
            match ring.search(&cred, true, wanted, now) {
                Ok(key) => return Ok(key),
                Err(Errno::EAGAIN) => none = none.or(Some(Errno::EAGAIN)),
                Err(Errno::ENOKEY) => none = Some(Errno::ENOKEY),
                Err(errno) => why = errno,
            }
        }
        Err(none.unwrap_or(why))
    }

    /// The key a call names, Linux `lookup_user_key`: its number or the one of a keyring every
    /// process has, when the caller may do `needed` with it.
    fn key(
        &mut self,
        serial: i32,
        missing: Missing,
        state: State,
        needed: u32,
    ) -> Result<Held, Errno> {
        let (key, possessed) = match serial {
            KEY_SPEC_THREAD_KEYRING => {
                let ring = self.own_ring(b"_tid", missing, |rings| &mut rings.thread)?;
                (ring, true)
            }
            KEY_SPEC_PROCESS_KEYRING => {
                let ring = self.own_ring(b"_pid", missing, |rings| &mut rings.process)?;
                (ring, true)
            }
            KEY_SPEC_SESSION_KEYRING => (self.session_ring(missing)?, true),
            KEY_SPEC_USER_KEYRING => (self.user_ring(OfUser::Own)?, true),
            KEY_SPEC_USER_SESSION_KEYRING => (self.user_ring(OfUser::Session)?, true),
            // Nobody makes a key for another.
            KEY_SPEC_REQKEY_AUTH_KEY | KEY_SPEC_REQUESTOR_KEYRING => return Err(Errno::ENOKEY),
            ..=0 => return Err(Errno::EINVAL),
            _ => {
                let key = self.tasks.keys.get(serial).ok_or(Errno::ENOKEY)?;
                let possessed = self.search_own(Wanted::This(&key)).is_ok();
                (key, possessed)
            }
        };
        if state == State::Any {
            return Ok((key, possessed));
        }
        if state == State::Usable && key.negative.get() {
            return Err(Errno::ENOKEY);
        }
        key.validate(self.key_time())?;
        if !key.allows(&self.cred(), possessed, needed) {
            return Err(Errno::EACCES);
        }
        Ok((key, possessed))
    }

    /// A keyring to put something in, or take something from.
    fn ring_to_change(&mut self, serial: i32) -> Result<Held, Errno> {
        self.key(serial, Missing::Make, State::Usable, need::WRITE)
    }

    /// `ring` as one that takes links.
    fn takes_links(ring: &Key) -> Result<(), Errno> {
        if ring.kind != KeyKind::Keyring {
            Err(Errno::ENOTDIR)
        } else if ring.restricted.get() {
            Err(Errno::EPERM)
        } else {
            Ok(())
        }
    }

    fn link_into(&self, ring: &Key, key: &Rc<Key>) -> Result<(), Errno> {
        Self::takes_links(ring)?;
        ring.link(key, &self.key_limits())
    }

    /// The payload of a call: what `nuriteo_key_data` brought of it, and the rest.
    fn whole_payload(&mut self, rest: &[u8]) -> Vec<u8> {
        let mut payload = std::mem::take(&mut self.me_mut().keys.staged);
        payload.extend_from_slice(rest);
        payload
    }

    /// `nuriteo_key_data`: the beginning of a payload that is too long to come with its call.
    pub(super) fn key_data(&mut self, data: &[u8]) -> SysResult {
        if data.len() > MAX_PAYLOAD {
            return Err(Errno::EINVAL);
        }
        self.me_mut().keys.staged = data.to_vec();
        Ok(0)
    }

    pub(super) fn add_key(&mut self, a: &AddKeyArgs<'_>) -> SysResult {
        self.sweep_keys();
        let payload = self.whole_payload(a.payload);
        let name = type_name(a.r#type.as_bytes())?;
        let description = a.description.map(|text| text.as_bytes());
        let description = description.filter(|text| !text.is_empty());
        if name == KeyKind::Keyring.name().as_bytes()
            && description.is_some_and(|text| text[0] == b'.')
        {
            return Err(Errno::EPERM);
        }
        if payload.len() > MAX_PAYLOAD {
            return Err(Errno::EINVAL);
        }
        let (ring, possessed) = self.ring_to_change(a.ringid)?;
        let kind = KeyKind::named(name).ok_or(Errno::ENODEV)?;
        if ring.kind != KeyKind::Keyring {
            return Err(Errno::ENOTDIR);
        }
        let description = description.ok_or(Errno::EINVAL)?;
        if !kind.takes_payload(payload.len()) {
            return Err(Errno::EINVAL);
        }
        Self::takes_links(&ring)?;
        let limits = self.key_limits();
        let known = ring
            .linked(kind, description)
            .filter(|key| kind.has_update() && !key.revoked.get() && !key.invalidated.get());
        if let Some(key) = known {
            if !key.allows(&self.cred(), possessed, need::WRITE) {
                return Err(Errno::EACCES);
            }
            Self::renew(&key, payload, &limits)?;
            return Ok(i64::from(key.serial));
        }
        let key = self.new_key(kind, description)?;
        key.set_payload(payload, &limits)?;
        ring.link(&key, &limits)?;
        Ok(i64::from(key.serial))
    }

    /// A key of the caller's, with nothing in it yet.
    fn new_key(&mut self, kind: KeyKind, description: &[u8]) -> Result<Rc<Key>, Errno> {
        if description.is_empty() || !kind.takes_name(description) {
            return Err(Errno::EINVAL);
        }
        let cred = self.cred();
        self.make_key(NewKey {
            kind,
            description: description.to_vec(),
            uid: cred.fsuid,
            gid: Some(cred.fsgid),
            perm: kind.permissions(),
            quota: Quota::Within,
        })
    }

    fn renew(key: &Key, payload: Vec<u8>, limits: &Limits) -> Result<(), Errno> {
        key.set_payload(payload, limits)?;
        // Only these begin anew; a big key ends when it would have.
        if matches!(key.kind, KeyKind::User | KeyKind::Logon) {
            key.expiry.set(None);
        }
        Ok(())
    }

    pub(super) fn request_key(&mut self, a: &RequestKeyArgs<'_>) -> SysResult {
        self.sweep_keys();
        let name = type_name(a.r#type.as_bytes())?;
        let description = a.description.as_bytes();
        let dest = match a.dest {
            0 => None,
            dest => Some(self.ring_to_change(dest)?.0),
        };
        let kind = KeyKind::named(name).ok_or(Errno::ENOKEY)?;
        let found = self.search_own(Wanted::Named {
            kind,
            description,
            skip_expired: true,
        });
        match found {
            Ok(key) => {
                if let Some(dest) = dest {
                    if !key.allows(&self.cred(), true, need::LINK) {
                        return Err(Errno::EACCES);
                    }
                    self.link_into(&dest, &key)?;
                }
                return Ok(i64::from(key.serial));
            }
            Err(Errno::EAGAIN) => {}
            Err(errno) => return Err(errno),
        }
        if a.callout.is_none() {
            return Err(Errno::ENOKEY);
        }
        // Nobody can be asked for a keyring.
        if kind == KeyKind::Keyring {
            return Err(Errno::EPERM);
        }
        let dest = match dest {
            Some(dest) => dest,
            None => {
                let ring = self.ring_for_requests()?;
                if !ring.allows(&self.cred(), true, need::WRITE) {
                    return Err(Errno::EACCES);
                }
                ring
            }
        };
        let key = self.new_key(kind, description)?;
        if dest.kind != KeyKind::Keyring {
            return Err(Errno::ENOTDIR);
        }
        dest.link(&key, &self.key_limits())?;
        // As where there is no helper to run: whoever asks again soon is told at once.
        let ends = self.key_time() + NEGATIVE_SECONDS;
        key.negative.set(true);
        key.expiry.set(Some(ends));
        self.tasks.keys.ends(ends, &self.tasks.settings);
        Err(Errno::ENOENT)
    }

    /// Where a requested key goes that was not asked for anywhere: the first there is of the
    /// keyrings from the one the thread chose on.
    fn ring_for_requests(&mut self) -> Result<Rc<Key>, Errno> {
        let rings = &self.me().keys;
        let chosen = match rings.default {
            KEY_REQKEY_DEFL_DEFAULT | KEY_REQKEY_DEFL_REQUESTOR_KEYRING => {
                KEY_REQKEY_DEFL_THREAD_KEYRING
            }
            chosen => chosen,
        };
        let from = |which, ring: &Option<Rc<Key>>| ring.clone().filter(|_| chosen <= which);
        let own = from(KEY_REQKEY_DEFL_THREAD_KEYRING, &rings.thread)
            .or_else(|| from(KEY_REQKEY_DEFL_PROCESS_KEYRING, &rings.process))
            .or_else(|| from(KEY_REQKEY_DEFL_SESSION_KEYRING, &rings.session));
        match own {
            Some(ring) => Ok(ring),
            None if chosen == KEY_REQKEY_DEFL_USER_KEYRING => self.user_ring(OfUser::Own),
            None => self.user_ring(OfUser::Session),
        }
    }

    pub(super) fn keyctl(&mut self, a: &KeyctlArgs<'_>) -> SysResult {
        self.sweep_keys();
        let (first, second, third) = (serial(a.arg2), serial(a.arg3), serial(a.arg4));
        match a.option {
            KEYCTL_GET_KEYRING_ID => {
                let missing = match second {
                    0 => Missing::Refuse,
                    _ => Missing::Make,
                };
                let (key, _) = self.key(first, missing, State::Usable, need::SEARCH)?;
                Ok(i64::from(key.serial))
            }
            KEYCTL_JOIN_SESSION_KEYRING => self.join_session((first != 0).then_some(a.data)),
            KEYCTL_UPDATE => self.update_key(first, a.data),
            KEYCTL_REVOKE => self.revoke_key(first),
            KEYCTL_CHOWN => self.chown_key(first, owner(a.arg3), owner(a.arg4)),
            KEYCTL_SETPERM => self.set_key_perm(first, id(a.arg3)),
            KEYCTL_CLEAR => {
                let (ring, _) = self.ring_to_change(first)?;
                if ring.kind != KeyKind::Keyring {
                    return Err(Errno::ENOTDIR);
                }
                ring.clear(&self.key_limits());
                Ok(0)
            }
            KEYCTL_LINK => {
                let (ring, _) = self.ring_to_change(second)?;
                let (key, _) = self.key(first, Missing::Make, State::Usable, need::LINK)?;
                self.link_into(&ring, &key).map(|()| 0)
            }
            KEYCTL_UNLINK => {
                let (ring, _) = self.ring_to_change(second)?;
                let (key, _) = self.key(first, Missing::Refuse, State::Any, 0)?;
                if ring.kind != KeyKind::Keyring {
                    return Err(Errno::ENOTDIR);
                }
                ring.unlink(&key, &self.key_limits()).map(|()| 0)
            }
            KEYCTL_MOVE => self.move_key(first, second, third, a.data),
            KEYCTL_SEARCH => self.search_ring(first, second, a.data),
            KEYCTL_DESCRIBE | KEYCTL_READ | KEYCTL_GET_SECURITY | KEYCTL_CAPABILITIES => {
                let text = self.told_of_key(a.option, first)?;
                Ok(super::count(text.len()))
            }
            KEYCTL_INSTANTIATE | KEYCTL_INSTANTIATE_IOV if a.data.len() > MAX_PAYLOAD => {
                Err(Errno::EINVAL)
            }
            KEYCTL_REJECT if !(1..MAX_ERRNO).contains(&i64::from(third)) => Err(Errno::EINVAL),
            // These are for who was given the authority to make a key.
            KEYCTL_INSTANTIATE | KEYCTL_INSTANTIATE_IOV | KEYCTL_NEGATE | KEYCTL_REJECT => {
                Err(Errno::EPERM)
            }
            KEYCTL_ASSUME_AUTHORITY => match first {
                0 => Ok(0),
                ..0 => Err(Errno::EINVAL),
                _ => Err(Errno::ENOKEY),
            },
            KEYCTL_SET_REQKEY_KEYRING => self.set_ring_for_requests(first),
            KEYCTL_SET_TIMEOUT => {
                let (key, _) = self.key(first, Missing::Make, State::Partial, need::SETATTR)?;
                self.end_in(&key, i64::from(second.cast_unsigned()));
                Ok(0)
            }
            KEYCTL_SESSION_TO_PARENT => self.session_to_parent(),
            KEYCTL_INVALIDATE => {
                let (key, _) = self.key(first, Missing::Refuse, State::Usable, need::SEARCH)?;
                key.invalidated.set(true);
                let now = self.key_time();
                self.tasks.keys.sweep_now(now, &self.tasks.settings);
                Ok(0)
            }
            KEYCTL_GET_PERSISTENT => self.persistent_ring(owner(a.arg2), second),
            KEYCTL_RESTRICT_KEYRING => self.restrict_ring(first, second, a.data),
            _ => Err(Errno::EOPNOTSUPP),
        }
    }

    /// Lets `key` end in `seconds`, or never for 0.
    fn end_in(&self, key: &Key, seconds: i64) {
        let at = (seconds != 0).then(|| self.key_time() + seconds);
        key.expiry.set(at);
        if let Some(at) = at {
            self.tasks.keys.ends(at, &self.tasks.settings);
        }
    }

    /// `KEYCTL_JOIN_SESSION_KEYRING`: a new one, or the one of this name.
    fn join_session(&mut self, name: Option<&[u8]>) -> SysResult {
        let Some(name) = name else {
            return Ok(i64::from(self.new_session()?.serial));
        };
        if name.is_empty() || name.len() >= limits::PATH_MAX {
            return Err(Errno::EINVAL);
        }
        if name[0] == b'.' {
            return Err(Errno::EPERM);
        }
        let cred = self.cred();
        let ring = if let Some(ring) = self.tasks.keys.joinable(name, &cred) {
            let own = self.me().keys.session.as_ref();
            if own.is_some_and(|own| own.serial == ring.serial) {
                return Ok(0);
            }
            ring
        } else {
            let seen = need::VIEW | need::READ | need::LINK;
            let new = NewKey::ring_of_a_thread(name, &cred, seen, Quota::Within);
            self.make_key(new)?
        };
        let joined = i64::from(ring.serial);
        self.me_mut().keys.session = Some(ring);
        Ok(joined)
    }

    fn update_key(&mut self, serial: i32, payload: &[u8]) -> SysResult {
        if payload.len() > PAGE {
            return Err(Errno::EINVAL);
        }
        let (key, _) = self.key(serial, Missing::Refuse, State::Usable, need::WRITE)?;
        if !key.kind.has_update() {
            return Err(Errno::EOPNOTSUPP);
        }
        if !key.kind.takes_payload(payload.len()) {
            return Err(Errno::EINVAL);
        }
        Self::renew(&key, payload.to_vec(), &self.key_limits())?;
        Ok(0)
    }

    fn revoke_key(&mut self, serial: i32) -> SysResult {
        let found = self.key(serial, Missing::Refuse, State::Usable, need::WRITE);
        let (key, _) = match found {
            Err(Errno::EACCES) => {
                self.key(serial, Missing::Refuse, State::Usable, need::SETATTR)?
            }
            found => found?,
        };
        let now = self.key_time();
        key.revoke(now, &self.key_limits());
        self.tasks.keys.ends(now, &self.tasks.settings);
        Ok(0)
    }

    fn chown_key(&mut self, serial: i32, uid: Option<u32>, gid: Option<u32>) -> SysResult {
        let (uid, gid) = (self.uid_in(uid)?, self.gid_in(gid)?);
        if uid.is_none() && gid.is_none() {
            return Ok(0);
        }
        let (key, _) = self.key(serial, Missing::Make, State::Partial, need::SETATTR)?;
        let cred = self.cred();
        if !cred.can(cap::SYS_ADMIN) {
            let stays = uid.is_none_or(|uid| uid == key.uid.get());
            let joins = gid.is_none_or(|gid| key.gid.get() == Some(gid) || cred.in_group(gid));
            if !stays || !joins {
                return Err(Errno::EACCES);
            }
        }
        if let Some(uid) = uid.filter(|uid| *uid != key.uid.get()) {
            let limits = self.key_limits();
            self.tasks.keys.give(&key, uid, &limits)?;
        }
        if gid.is_some() {
            key.gid.set(gid);
        }
        Ok(0)
    }

    fn set_key_perm(&mut self, serial: i32, perm: u32) -> SysResult {
        if perm & !(need::ALL * 0x0101_0101) != 0 {
            return Err(Errno::EINVAL);
        }
        let (key, _) = self.key(serial, Missing::Make, State::Partial, need::SETATTR)?;
        let cred = self.cred();
        if key.uid.get() != cred.fsuid && !cred.can(cap::SYS_ADMIN) {
            return Err(Errno::EACCES);
        }
        key.perm.set(perm);
        Ok(0)
    }

    /// `KEYCTL_MOVE`: `flags` is the one 32-bit number `data` has.
    fn move_key(&mut self, serial: i32, from: i32, to: i32, data: &[u8]) -> SysResult {
        let flags = data.try_into().map_or(0, u32::from_le_bytes);
        if flags & !KEYCTL_MOVE_EXCL != 0 {
            return Err(Errno::EINVAL);
        }
        let (key, _) = self.key(serial, Missing::Make, State::Usable, need::LINK)?;
        let (from, _) = self.key(from, Missing::Refuse, State::Usable, need::WRITE)?;
        let (to, _) = self.ring_to_change(to)?;
        if from.serial == to.serial {
            return Ok(0);
        }
        if from.kind != KeyKind::Keyring || to.kind != KeyKind::Keyring {
            return Err(Errno::ENOTDIR);
        }
        from.linked(key.kind, &key.description)
            .ok_or(Errno::ENOENT)?;
        if flags & KEYCTL_MOVE_EXCL != 0 && to.linked(key.kind, &key.description).is_some() {
            return Err(Errno::EEXIST);
        }
        self.link_into(&to, &key)?;
        from.unlink(&key, &self.key_limits())?;
        Ok(0)
    }

    /// `KEYCTL_SEARCH`: `data` is the type and the description.
    fn search_ring(&mut self, ring: i32, dest: i32, data: &[u8]) -> SysResult {
        let (name, description) = strings(data);
        let name = type_name(name)?;
        let description = description.ok_or(Errno::EINVAL)?;
        let (ring, possessed) = self.key(ring, Missing::Refuse, State::Usable, need::SEARCH)?;
        let dest = match dest {
            0 => None,
            dest => Some(self.ring_to_change(dest)?.0),
        };
        let kind = KeyKind::named(name).ok_or(Errno::ENOKEY)?;
        if ring.kind != KeyKind::Keyring {
            return Err(Errno::ENOTDIR);
        }
        let wanted = Wanted::Named {
            kind,
            description,
            skip_expired: false,
        };
        let cred = self.cred();
        let found = ring.search(&cred, possessed, wanted, self.key_time());
        let key = found.map_err(|errno| match errno {
            Errno::EAGAIN => Errno::ENOKEY,
            errno => errno,
        })?;
        if let Some(dest) = dest {
            if !key.allows(&cred, possessed, need::LINK) {
                return Err(Errno::EACCES);
            }
            self.link_into(&dest, &key)?;
        }
        Ok(i64::from(key.serial))
    }

    /// `nuriteo_keyctl_get`: what an option of `keyctl` that fills a buffer has to say, as much
    /// as there is room for. The length is that of all of it.
    pub(super) fn keyctl_get(&mut self, option: i32, serial: i32, out: &mut [u8]) -> SysResult {
        self.sweep_keys();
        let text = self.told_of_key(option, serial)?;
        let length = text.len().min(out.len());
        out[..length].copy_from_slice(&text[..length]);
        Ok(super::count(text.len()))
    }

    fn told_of_key(&mut self, option: i32, serial: i32) -> Result<Vec<u8>, Errno> {
        match option {
            KEYCTL_CAPABILITIES => Ok(CAPABILITIES.to_vec()),
            KEYCTL_DESCRIBE => {
                let (key, _) = self.key(serial, Missing::Refuse, State::Partial, need::VIEW)?;
                let gid = key.gid.get().unwrap_or(u32::MAX);
                let mut text = format!(
                    "{};{};{};{:08x};",
                    key.kind.name(),
                    self.uid_out(key.uid.get()),
                    self.gid_out(gid),
                    key.perm.get()
                )
                .into_bytes();
                text.extend_from_slice(&key.description);
                text.push(0);
                Ok(text)
            }
            // No security module labels keys here: an empty string.
            KEYCTL_GET_SECURITY => {
                let found = self.key(serial, Missing::Refuse, State::Partial, need::VIEW);
                found.map(|_| vec![0]).map_err(|errno| match errno {
                    // Linux then looks for the authority to make it, and there is none.
                    Errno::EACCES => Errno::ENOKEY,
                    errno => errno,
                })
            }
            KEYCTL_READ => {
                let (key, possessed) = self.key(serial, Missing::Refuse, State::Usable, 0)?;
                // One that has it may read it even where it may not by the bits for reading.
                if !key.allows(&self.cred(), possessed, need::READ) && !possessed {
                    return Err(Errno::EACCES);
                }
                if !key.kind.has_read() {
                    return Err(Errno::EOPNOTSUPP);
                }
                Ok(key.payload())
            }
            _ => Err(Errno::EOPNOTSUPP),
        }
    }

    fn set_ring_for_requests(&mut self, which: i32) -> SysResult {
        let old = self.me().keys.default;
        match which {
            KEY_REQKEY_DEFL_NO_CHANGE => return Ok(i64::from(old)),
            KEY_REQKEY_DEFL_THREAD_KEYRING => {
                self.own_ring(b"_tid", Missing::Make, |rings| &mut rings.thread)?;
            }
            KEY_REQKEY_DEFL_PROCESS_KEYRING => {
                self.own_ring(b"_pid", Missing::Make, |rings| &mut rings.process)?;
            }
            KEY_REQKEY_DEFL_DEFAULT
            | KEY_REQKEY_DEFL_SESSION_KEYRING..=KEY_REQKEY_DEFL_USER_SESSION_KEYRING
            | KEY_REQKEY_DEFL_REQUESTOR_KEYRING => {}
            _ => return Err(Errno::EINVAL),
        }
        self.me_mut().keys.default = which;
        Ok(i64::from(old))
    }

    /// `KEYCTL_SESSION_TO_PARENT`: the parent gets the session of the caller, when it has one
    /// thread and is the same user throughout.
    fn session_to_parent(&mut self) -> SysResult {
        let (session, _) = self.key(
            KEY_SPEC_SESSION_KEYRING,
            Missing::Refuse,
            State::Usable,
            need::LINK,
        )?;
        let cred = self.cred();
        let parent = self.proc().parent;
        let of_parent = self
            .tasks
            .live(parent)
            .filter(|_| parent != Pid::INIT)
            .ok_or(Errno::EPERM)?;
        let &[task] = &self.tasks.staying(of_parent)[..] else {
            return Err(Errno::EPERM);
        };
        let theirs = &of_parent.cred;
        let same = [theirs.ruid, theirs.uid, theirs.suid] == [cred.uid; 3]
            && [theirs.rgid, theirs.gid, theirs.sgid] == [cred.gid; 3];
        let old = self.ring_of_task(task);
        if old.as_ref().is_some_and(|old| old.serial == session.serial) {
            return Ok(0);
        }
        let owns = |ring: &Rc<Key>| ring.uid.get() == cred.uid;
        if !same || !owns(&session) || !old.as_ref().is_none_or(owns) {
            return Err(Errno::EPERM);
        }
        self.tasks
            .task_mut(task)
            .expect("the thread is there")
            .keys
            .session = Some(session);
        Ok(0)
    }

    fn ring_of_task(&self, task: TaskId) -> Option<Rc<Key>> {
        self.tasks.task(task)?.keys.session.clone()
    }

    /// `KEYCTL_GET_PERSISTENT`: links the keyring of a user that outlives its processes.
    fn persistent_ring(&mut self, uid: Option<u32>, dest: i32) -> SysResult {
        let cred = self.cred();
        let uid = self.uid_in(uid)?.unwrap_or(cred.ruid);
        if uid != cred.ruid && uid != cred.uid && !cred.can_here(cap::SETUID) {
            return Err(Errno::EPERM);
        }
        let (dest, _) = self.ring_to_change(dest)?;
        if dest.kind != KeyKind::Keyring {
            return Err(Errno::ENOTDIR);
        }
        let ring = self.ring_of(OfUser::Persistent, uid)?;
        if !ring.allows(&cred, true, need::LINK) {
            return Err(Errno::EACCES);
        }
        self.link_into(&dest, &ring)?;
        let lasts = self.setting(Setting::KeysPersistent);
        self.end_in(&ring, i64::try_from(lasts).unwrap_or(i64::MAX));
        Ok(i64::from(ring.serial))
    }

    /// `KEYCTL_RESTRICT_KEYRING`: `given` has bit 0 when there is a type and bit 1 when there
    /// is a rule, which are the two strings of `data`. Without either the keyring takes no more
    /// links; no type here has rules.
    fn restrict_ring(&mut self, ring: i32, given: i32, data: &[u8]) -> SysResult {
        let (ring, _) = self.key(ring, Missing::Refuse, State::Usable, need::SETATTR)?;
        let (name, _) = strings(data);
        match given {
            0 => {}
            1 | 2 => return Err(Errno::EINVAL),
            _ => {
                let known = KeyKind::named(type_name(name)?);
                if ring.kind != KeyKind::Keyring {
                    return Err(Errno::ENOTDIR);
                }
                return Err(known.map_or(Errno::ENOKEY, |_| Errno::ENOENT));
            }
        }
        if ring.kind != KeyKind::Keyring {
            return Err(Errno::ENOTDIR);
        }
        if ring.restricted.replace(true) {
            return Err(Errno::EEXIST);
        }
        Ok(0)
    }

    /// The thread keyrings of a process whose filesystem ids changed go with it.
    pub(super) fn own_thread_rings(&self) {
        let cred = self.cred();
        for task in &self.proc().tasks {
            let ring = self
                .tasks
                .task(*task)
                .and_then(|task| task.keys.thread.as_ref());
            if let Some(ring) = ring {
                ring.uid.set(cred.fsuid);
                ring.gid.set(Some(cred.fsgid));
            }
        }
    }

    /// `/proc/keys` (`keys`), or `/proc/key-users`, as the caller has it.
    pub(super) fn list_keys(&mut self, keys: bool) -> Vec<u8> {
        self.sweep_keys();
        let cred = self.cred();
        let now = self.key_time();
        let ns = &cred.user_ns;
        if !keys {
            return self.tasks.keys.users(ns, &self.key_limits());
        }
        let mut text = Vec::new();
        for key in self.tasks.keys.all() {
            if ns.show(IdKind::User, key.charged_to()).is_none() {
                continue;
            }
            let possessed = self.search_own(Wanted::This(&key)).is_ok();
            if key.allows(&cred, possessed, need::VIEW) {
                // The list itself holds it once.
                let held = Rc::strong_count(&key) - 1;
                text.extend(Keys::line(&key, held, ns, now));
            }
        }
        text
    }
}
