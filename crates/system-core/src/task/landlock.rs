//! Landlock: the rules a thread put on its own use of the file hierarchy, and may never lift.
//!
//! A ruleset names the accesses it handles and, for some files and directories, the accesses
//! allowed on them and beneath them. A thread that restricts itself with a ruleset adds it as a
//! layer of its domain; what the thread starts has the same domain. An access a layer handles is
//! allowed by that layer when a rule on the file or on a directory above it allows it, and it is
//! allowed when every layer allows it.

use std::rc::Rc;

use crate::vfs::Vnode;

/// `LANDLOCK_ACCESS_FS_*`.
pub(crate) mod access {
    pub(crate) const EXECUTE: u64 = 1 << 0;
    pub(crate) const WRITE_FILE: u64 = 1 << 1;
    pub(crate) const READ_FILE: u64 = 1 << 2;
    pub(crate) const READ_DIR: u64 = 1 << 3;
    pub(crate) const REMOVE_DIR: u64 = 1 << 4;
    pub(crate) const REMOVE_FILE: u64 = 1 << 5;
    pub(crate) const MAKE_CHAR: u64 = 1 << 6;
    pub(crate) const MAKE_DIR: u64 = 1 << 7;
    pub(crate) const MAKE_REG: u64 = 1 << 8;
    pub(crate) const MAKE_SOCK: u64 = 1 << 9;
    pub(crate) const MAKE_FIFO: u64 = 1 << 10;
    pub(crate) const MAKE_BLOCK: u64 = 1 << 11;
    pub(crate) const MAKE_SYM: u64 = 1 << 12;
    pub(crate) const REFER: u64 = 1 << 13;
    pub(crate) const TRUNCATE: u64 = 1 << 14;
    /// Every access of the version this kernel speaks.
    pub(crate) const ALL: u64 = (1 << 15) - 1;
    /// The accesses a rule on a file that is not a directory may allow.
    pub(crate) const FILE: u64 = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE;
}

/// The Landlock ABI spoken: file accesses with `REFER` (2) and `TRUNCATE` (3); no network
/// rules (4), device `ioctl` right (5) or scopes (6).
pub(crate) const ABI: i64 = 3;
/// `LANDLOCK_MAX_NUM_LAYERS`.
pub(crate) const MAX_LAYERS: usize = 16;

/// What `landlock_create_ruleset` makes and `landlock_add_rule` fills.
#[derive(Debug, Clone)]
pub(crate) struct Ruleset {
    handled: u64,
    rules: Vec<(Vnode, u64)>,
}

impl Ruleset {
    pub(crate) fn new(handled: u64) -> Self {
        Self {
            handled,
            rules: Vec::new(),
        }
    }

    /// The accesses asked for at creation.
    pub(crate) fn asked(&self) -> u64 {
        self.handled
    }

    /// The accesses this ruleset denies where no rule allows them. Reparenting is denied by a
    /// ruleset that does not handle it too, and such a ruleset can have no rule allowing it.
    fn handled(&self) -> u64 {
        self.handled | access::REFER
    }

    /// Allows `allowed` on `node` and beneath it, with what earlier rules on it allowed.
    pub(crate) fn allow(&mut self, node: Vnode, allowed: u64) {
        match self.rules.iter_mut().find(|(at, _)| *at == node) {
            Some((_, had)) => *had |= allowed,
            None => self.rules.push((node, allowed)),
        }
    }

    /// The accesses the rules on the nodes of `chain` allow.
    fn allowed(&self, chain: &[Vnode]) -> u64 {
        self.rules
            .iter()
            .filter(|(at, _)| chain.contains(at))
            .fold(0, |sum, (_, allowed)| sum | allowed)
    }
}

/// The layers a thread restricted itself with, oldest first; empty for a thread that never did.
#[derive(Debug, Clone, Default)]
pub(crate) struct Domain(Vec<Rc<Ruleset>>);

impl Domain {
    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether who has this domain may look into who has `other`: one that has every layer of
    /// this, and is so restricted at least as much.
    pub(crate) fn reaches(&self, other: &Self) -> bool {
        (self.0.last()).is_none_or(|last| {
            (other.0.get(self.0.len() - 1)).is_some_and(|theirs| Rc::ptr_eq(last, theirs))
        })
    }

    /// This domain under one more layer; `None` past [`MAX_LAYERS`].
    pub(crate) fn under(&self, layer: Ruleset) -> Option<Self> {
        if self.0.len() >= MAX_LAYERS {
            return None;
        }
        let mut layers = self.0.clone();
        layers.push(Rc::new(layer));
        Some(Self(layers))
    }

    /// The accesses of `want` some layer denies on a file whose own node and the directories
    /// above it are `chain`.
    pub(crate) fn denied(&self, chain: &[Vnode], want: u64) -> u64 {
        self.0.iter().fold(0, |denied, layer| {
            denied | (want & layer.handled() & !layer.allowed(chain))
        })
    }

    /// Whether a file of `kinds` accesses would gain an access by going from under `from` to
    /// under `to`: a layer allows there what it did not allow here.
    pub(crate) fn gains(&self, from: &[Vnode], to: &[Vnode], kinds: u64) -> bool {
        self.0
            .iter()
            .any(|layer| layer.allowed(to) & !layer.allowed(from) & layer.handled() & kinds != 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vfs::{AnonNode, Vnode};

    fn node(n: u64) -> Vnode {
        Vnode::Anon(AnonNode::Pipe(n))
    }

    #[test]
    fn a_layer_denies_what_it_handles_and_no_rule_above_allows() {
        let mut rules = Ruleset::new(access::READ_FILE | access::WRITE_FILE);
        rules.allow(node(2), access::READ_FILE);
        let domain = Domain::default().under(rules).expect("one layer");
        let all = access::READ_FILE | access::WRITE_FILE | access::EXECUTE;
        assert_eq!(
            domain.denied(&[node(3), node(2), node(1)], all),
            access::WRITE_FILE
        );
        assert_eq!(
            domain.denied(&[node(4), node(1)], all),
            access::READ_FILE | access::WRITE_FILE
        );
    }

    #[test]
    fn every_layer_must_allow_and_a_layer_is_never_lifted() {
        let mut first = Ruleset::new(access::READ_FILE);
        first.allow(node(1), access::READ_FILE);
        let mut second = Ruleset::new(access::READ_FILE);
        second.allow(node(2), access::READ_FILE);
        let domain = Domain::default()
            .under(first)
            .and_then(|domain| domain.under(second))
            .expect("two layers");
        assert_eq!(domain.denied(&[node(2), node(1)], access::READ_FILE), 0);
        assert_eq!(
            domain.denied(&[node(1)], access::READ_FILE),
            access::READ_FILE
        );
        let mut deep = Domain::default();
        for _ in 0..MAX_LAYERS {
            deep = deep.under(Ruleset::new(access::EXECUTE)).expect("a layer");
        }
        assert!(deep.under(Ruleset::new(access::EXECUTE)).is_none());
    }

    #[test]
    fn a_domain_reaches_what_is_under_it() {
        let under = |domain: &Domain| {
            let layer = Ruleset::new(access::EXECUTE);
            domain.under(layer).expect("a layer")
        };
        let free = Domain::default();
        let (one, other) = (under(&free), under(&free));
        let deep = under(&one);
        assert!(free.reaches(&free) && free.reaches(&deep));
        assert!(one.reaches(&one) && one.reaches(&deep));
        assert!(!one.reaches(&free) && !one.reaches(&other) && !deep.reaches(&one));
    }

    #[test]
    fn reparenting_is_denied_unless_allowed_and_must_not_gain_access() {
        let mut rules = Ruleset::new(access::READ_FILE | access::REFER);
        rules.allow(node(1), access::REFER);
        rules.allow(node(2), access::READ_FILE);
        let domain = Domain::default().under(rules).expect("one layer");
        assert_eq!(domain.denied(&[node(1)], access::REFER), 0);
        assert!(domain.gains(&[node(1)], &[node(2), node(1)], access::FILE));
        assert!(!domain.gains(&[node(2), node(1)], &[node(1)], access::FILE));
        let silent = Domain::default()
            .under(Ruleset::new(access::READ_FILE))
            .expect("one layer");
        assert_eq!(silent.denied(&[node(1)], access::REFER), access::REFER);
    }
}
