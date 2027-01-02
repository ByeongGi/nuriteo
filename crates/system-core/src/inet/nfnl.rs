//! The messages of `NETLINK_NETFILTER` by which `nft`, and container tools with it, read and
//! change the tables of nftables. A change is a batch of messages, of which all are done or
//! none: each is done to a copy of the tables, which takes their place at the end.
//!
//! Of the families there are `ip`, `ip6` and `inet`; the others may have tables, but no chain
//! at a hook. Sets whose elements expire, named objects and flow tables are refused as by a
//! kernel without them. The rules of `iptables-nft` have its modules in them ([`super::xt`]).
//!
//! What a program can have the kernel keep here and go through is bounded: the things of each
//! kind, the room of all, and the steps of a packet through chains that call chains.

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use super::ctnl::{self, CONNTRACK};
use super::nft::{
    self, BRIDGE, Base, CATCH_ALL, Chain, Data, Element, Hook, INET, INTERVAL_END, IPV4, IPV6,
    Kind, Part, Place, Rule, Ruleset, SET_ANONYMOUS, SET_INTERVAL, SET_MAP, Set, Table, number,
    text,
};
use super::xt;
use crate::abi::{Errno, Timespec};
use crate::socket::netif::NetNs;
use crate::socket::netlink::{
    Answers, Asked, HEADER, NLM_F_ACK, NLM_F_APPEND, NLM_F_CREATE, NLM_F_DUMP, NLM_F_EXCL,
    NLM_F_MULTI, NLM_F_REPLACE, NLM_F_REQUEST, NLMSG_ERROR, NLMSG_MIN_TYPE, VALUE_MAX, attribute,
    attributes, message, refusal, value_of,
};

/// A change asks to be told of what was made.
const NLM_F_ECHO: u16 = 0x8;
/// The messages around the changes of a batch.
const BATCH_BEGIN: u16 = 0x10;
const BATCH_END: u16 = 0x11;
/// In the first of them: the generation of the tables it was made for.
const BATCH_GENID: u16 = 1;
/// `NFNL_SUBSYS_NFTABLES`, the upper half of the type of a message.
const NFTABLES: u16 = 10 << 8;
/// `NFNL_SUBSYS_NFT_COMPAT`, which has one request: `NFNL_MSG_COMPAT_GET`.
const COMPAT: u16 = 11 << 8;
/// Bytes of `struct nfgenmsg`.
const NFGENMSG: usize = 4;
/// `NFT_DATA_VERDICT`: the type of the data of a map to verdicts.
const DATA_VERDICT: u32 = 0xffff_ff00;
/// The tables, and the chains, rules, sets and elements of each there may be. Linux has no
/// limit but memory.
const TABLES_MAX: usize = 1024;
const NAMED_MAX: usize = 16_384;
const THINGS_MAX: usize = 65_536;
/// And the room all of them may take.
const WEIGHT_MAX: usize = 32 << 20;
/// The expressions a packet can meet at the chains of one hook: past that every packet would
/// have the machine stand still.
const COST_MAX: usize = nft::STEPS_MAX / 4;
/// What the changes of one batch may look through, in names and expressions: most look for
/// what they name one by one.
const WORK_MAX: usize = 100_000_000;
/// The connections the requests of one datagram may go through: it has room for thousands that
/// each look at all. This is a full table some dozens of times.
const WALKED_MAX: usize = 4_000_000;
/// `NFT_RULE_MAXEXPRS`, and `NFT_USERDATA_MAXLEN` with the byte of its length.
const EXPRESSIONS_MAX: usize = 128;
const USERDATA_MAX: usize = 256;
/// The parts of a key made of several, `NFT_REG32_COUNT`, and the bytes of all of them.
const FIELDS_MAX: usize = 16;
const KEY_MAX: usize = 64;

const NEWTABLE: u16 = 0;
const GETTABLE: u16 = 1;
const DELTABLE: u16 = 2;
const NEWCHAIN: u16 = 3;
const GETCHAIN: u16 = 4;
const DELCHAIN: u16 = 5;
const NEWRULE: u16 = 6;
const GETRULE: u16 = 7;
const DELRULE: u16 = 8;
const NEWSET: u16 = 9;
const GETSET: u16 = 10;
const DELSET: u16 = 11;
const NEWSETELEM: u16 = 12;
const GETSETELEM: u16 = 13;
const DELSETELEM: u16 = 14;
const NEWGEN: u16 = 15;
const GETGEN: u16 = 16;
const GETOBJ: u16 = 19;
const GETFLOWTABLE: u16 = 23;
const DESTROYTABLE: u16 = 26;
const DESTROYCHAIN: u16 = 27;
const DESTROYRULE: u16 = 28;
const DESTROYSET: u16 = 29;
const DESTROYSETELEM: u16 = 30;

type Found<'a> = Vec<(u16, &'a [u8])>;

fn string(out: &mut Vec<u8>, kind: u16, value: &str) {
    attribute(out, kind, &[value.as_bytes(), &[0]].concat());
}

fn word(out: &mut Vec<u8>, kind: u16, value: u32) {
    attribute(out, kind, &value.to_be_bytes());
}

fn wide(out: &mut Vec<u8>, kind: u16, value: u64) {
    attribute(out, kind, &value.to_be_bytes());
}

/// What who made a thing keeps with it.
fn userdata(value: Option<&[u8]>) -> Result<Option<Vec<u8>>, Errno> {
    match value {
        Some(data) if data.len() > USERDATA_MAX => Err(Errno::ERANGE),
        value => Ok(value.map(<[u8]>::to_vec)),
    }
}

/// A size, which is not 0 and no more than `most`. It is compared as it was given: as a
/// `usize` of 32 bits the sum of two can be small again.
fn bounded(value: &[u8], most: usize) -> Result<usize, Errno> {
    let size = usize::try_from(number(value)?).map_err(|_| Errno::EINVAL)?;
    if (1..=most).contains(&size) {
        Ok(size)
    } else {
        Err(Errno::EINVAL)
    }
}

fn wide_of(value: &[u8]) -> Result<u64, Errno> {
    let bytes = value.get(..8).ok_or(Errno::EINVAL)?;
    Ok(u64::from_be_bytes(bytes.try_into().expect("eight")))
}

// ---- What is told --------------------------------------------------------------------------

/// What every answer begins with.
struct Teller {
    generation: u32,
    flags: u16,
    asked: Asked,
}

impl Teller {
    fn tell(&self, kind: u16, family: u8, body: &[u8]) -> Vec<u8> {
        let [.., a, b] = self.generation.to_be_bytes();
        let whole = [&[family, 0, a, b][..], body].concat();
        message(NFTABLES | kind, self.flags, self.asked, &whole)
    }

    fn table(&self, table: &Table) -> Vec<u8> {
        let mut body = Vec::new();
        string(&mut body, 1, &table.name);
        word(&mut body, 2, table.flags);
        let used = table.chains.len() + table.sets.len();
        word(&mut body, 3, u32::try_from(used).unwrap_or(u32::MAX));
        wide(&mut body, 4, table.handle);
        if let Some(data) = &table.userdata {
            attribute(&mut body, 6, data);
        }
        self.tell(NEWTABLE, table.family, &body)
    }

    fn chain(&self, table: &Table, chain: &Chain) -> Vec<u8> {
        let mut body = Vec::new();
        string(&mut body, 1, &table.name);
        wide(&mut body, 2, chain.handle);
        string(&mut body, 3, &chain.name);
        if let Some(base) = &chain.base {
            let mut hook = Vec::new();
            word(&mut hook, 1, base.hook.raw());
            word(&mut hook, 2, base.priority.cast_unsigned());
            attribute(&mut body, 4, &hook);
            word(&mut body, 5, u32::from(base.accepts));
            string(&mut body, 7, base.kind.name());
        }
        if chain.flags != 0 {
            word(&mut body, 10, chain.flags);
        }
        word(
            &mut body,
            6,
            u32::try_from(chain.rules.len()).unwrap_or(u32::MAX),
        );
        if let Some(data) = &chain.userdata {
            attribute(&mut body, 12, data);
        }
        self.tell(NEWCHAIN, table.family, &body)
    }

    fn rule(&self, table: &Table, chain: &Chain, at: usize) -> Vec<u8> {
        let rule = &chain.rules[at];
        let mut body = Vec::new();
        string(&mut body, 1, &table.name);
        string(&mut body, 2, &chain.name);
        wide(&mut body, 3, rule.handle);
        if let Some(before) = at.checked_sub(1) {
            wide(&mut body, 6, chain.rules[before].handle);
        }
        let mut all = Vec::new();
        for expression in &rule.expressions {
            let mut one = Vec::new();
            string(&mut one, 1, &expression.name);
            match expression.counted() {
                Some((packets, bytes)) => {
                    let mut counted = Vec::new();
                    wide(&mut counted, 1, bytes);
                    wide(&mut counted, 2, packets);
                    attribute(&mut one, 2, &counted);
                }
                None => attribute(&mut one, 2, &expression.raw),
            }
            attribute(&mut all, 1, &one);
        }
        attribute(&mut body, 4, &all);
        if let Some(data) = &rule.userdata {
            attribute(&mut body, 7, data);
        }
        self.tell(NEWRULE, table.family, &body)
    }

    fn set(&self, table: &Table, set: &Set) -> Vec<u8> {
        let mut body = Vec::new();
        string(&mut body, 1, &table.name);
        string(&mut body, 2, &set.name);
        wide(&mut body, 16, set.handle);
        for (kind, value) in &set.raw {
            attribute(&mut body, *kind, value);
        }
        self.tell(NEWSET, table.family, &body)
    }

    /// The elements of a set, as many in a message as one can have: none takes a kilobyte.
    fn elements(&self, table: &Table, set: &Set) -> Vec<Vec<u8>> {
        let mut all = Vec::new();
        let mut elements = set.elements.iter().peekable();
        while elements.peek().is_some() {
            let mut list = Vec::new();
            for (place, element) in elements.by_ref().take(64) {
                let mut one = Vec::new();
                if place.part != Part::Others {
                    attribute(&mut one, 1, &nft::told(&Data::Value(place.key.clone())));
                }
                if let Some(end) = &place.end {
                    attribute(&mut one, 10, &nft::told(&Data::Value(end.clone())));
                }
                if let Some(data) = &element.data {
                    attribute(&mut one, 2, &nft::told(data));
                }
                if place.part != Part::Key {
                    word(&mut one, 3, place.part.flags());
                }
                if let Some(data) = &element.userdata {
                    attribute(&mut one, 6, data);
                }
                attribute(&mut list, 1, &one);
            }
            let mut body = Vec::new();
            string(&mut body, 1, &table.name);
            string(&mut body, 2, &set.name);
            attribute(&mut body, 3, &list);
            all.push(self.tell(NEWSETELEM, table.family, &body));
        }
        all
    }
}

/// What a request to read asks for: all of a kind, or the one it names.
fn read(
    rules: &Ruleset,
    kind: u16,
    family: u8,
    found: &Found<'_>,
    teller: &Teller,
    dump: bool,
) -> Result<Vec<Vec<u8>>, Errno> {
    if matches!(kind, GETGEN) {
        let mut body = Vec::new();
        word(&mut body, 1, rules.generation);
        word(&mut body, 2, 0);
        string(&mut body, 3, "nft");
        return Ok(vec![teller.tell(NEWGEN, 0, &body)]);
    }
    let name = |at| value_of(found, at).map(text).transpose();
    let table_name = name(1)?;
    let tables = rules.tables.iter().filter(|table| {
        (family == 0 || table.family == family)
            && table_name.as_ref().is_none_or(|name| *name == table.name)
    });
    let tables: Vec<&Table> = tables.collect();
    if !dump && tables.is_empty() {
        return Err(Errno::ENOENT);
    }
    let mut all = Vec::new();
    for table in tables {
        match kind {
            GETTABLE => all.push(teller.table(table)),
            GETCHAIN => {
                let wanted = name(3)?;
                let chains = table.chains.iter();
                let chains = chains.filter(|one| wanted.as_ref().is_none_or(|w| *w == one.name));
                all.extend(chains.map(|chain| teller.chain(table, chain)));
            }
            GETRULE => {
                let wanted = name(2)?;
                let handle = value_of(found, 3).map(wide_of).transpose()?;
                let chains = table.chains.iter();
                let chains = chains.filter(|one| wanted.as_ref().is_none_or(|w| *w == one.name));
                for chain in chains {
                    let rules = chain.rules.iter().enumerate();
                    let rules =
                        rules.filter(|(_, rule)| handle.is_none_or(|one| one == rule.handle));
                    all.extend(rules.map(|(at, _)| teller.rule(table, chain, at)));
                }
            }
            GETSET => {
                let wanted = name(2)?;
                let sets = table.sets.iter();
                let sets = sets.filter(|one| wanted.as_ref().is_none_or(|w| *w == one.name));
                all.extend(sets.map(|set| teller.set(table, set)));
            }
            GETSETELEM => {
                let set = table.set(&name(2)?.ok_or(Errno::EINVAL)?);
                let set = set.ok_or(Errno::ENOENT)?;
                all.extend(teller.elements(table, set));
            }
            GETOBJ | GETFLOWTABLE => {}
            _ => return Err(Errno::EINVAL),
        }
    }
    if all.is_empty() && !dump {
        return Err(Errno::ENOENT);
    }
    Ok(all)
}

// ---- What is changed -----------------------------------------------------------------------

/// What a batch does: the tables as they are to be, and the numbers it gives to what it makes.
struct Batch {
    rules: Ruleset,
    sets: BTreeMap<u32, String>,
    chains: BTreeMap<u32, String>,
    /// What was looked through so far.
    work: usize,
}

/// The first name of this pattern that is free: `__set%d` names one that has none.
fn free_name<'a>(
    pattern: &str,
    taken: impl Iterator<Item = &'a String>,
    work: &mut usize,
) -> Result<String, Errno> {
    if !pattern.contains("%d") {
        return Ok(pattern.to_owned());
    }
    let taken: BTreeSet<&String> = taken.collect();
    *work += 32 * taken.len();
    let mut names = (0..=taken.len()).map(|at| pattern.replacen("%d", &at.to_string(), 1));
    let free = names.find(|name| !taken.contains(name));
    free.ok_or(Errno::ENFILE)
}

impl Batch {
    fn table(&mut self, family: u8, found: &Found<'_>) -> Result<&mut Table, Errno> {
        let name = text(value_of(found, 1).ok_or(Errno::EINVAL)?)?;
        let mut tables = self.rules.tables.iter_mut();
        tables
            .find(|table| table.family == family && table.name == name)
            .ok_or(Errno::ENOENT)
    }

    /// Does one change. What was made, where it is asked to be told, is told by `teller`.
    fn change(
        &mut self,
        kind: u16,
        flags: u16,
        family: u8,
        found: &Found<'_>,
        teller: &Teller,
    ) -> Result<Vec<Vec<u8>>, Errno> {
        let gone = |result: Result<(), Errno>| match result {
            // To destroy what is not there is well.
            Err(Errno::ENOENT) => Ok(Vec::new()),
            result => result.map(|()| Vec::new()),
        };
        self.work += self.steps(kind, family, found);
        if self.work > WORK_MAX {
            return Err(Errno::ENOMEM);
        }
        match kind {
            NEWTABLE => self.new_table(flags, family, found, teller),
            NEWCHAIN => self.new_chain(flags, family, found, teller),
            NEWRULE => self.new_rule(flags, family, found, teller),
            NEWSET => self.new_set(flags, family, found, teller),
            NEWSETELEM => self.new_elements(flags, family, found).map(|()| Vec::new()),
            DELTABLE => self.del_table(family, found).map(|()| Vec::new()),
            DELCHAIN => self.del_chain(family, found).map(|()| Vec::new()),
            DELRULE => self.del_rule(family, found).map(|()| Vec::new()),
            DELSET => self.del_set(family, found).map(|()| Vec::new()),
            DELSETELEM => self.del_elements(family, found).map(|()| Vec::new()),
            DESTROYTABLE => gone(self.del_table(family, found)),
            DESTROYCHAIN => gone(self.del_chain(family, found)),
            DESTROYRULE => gone(self.del_rule(family, found)),
            DESTROYSET => gone(self.del_set(family, found)),
            DESTROYSETELEM => gone(self.del_elements(family, found)),
            _ => Err(Errno::EOPNOTSUPP),
        }
    }

    /// What a change looks through at most: the names of its table, and to take away a thing
    /// others may name all of its rules.
    fn steps(&self, kind: u16, family: u8, found: &Found<'_>) -> usize {
        let tables = self.rules.tables.len();
        let name = value_of(found, 1).and_then(|name| text(name).ok());
        let named = |table: &&Table| table.family == family && Some(&table.name) == name.as_ref();
        let Some(table) = self.rules.tables.iter().find(named) else {
            return tables;
        };
        let names = tables + table.chains.len() + table.sets.len();
        // A rule names as many chains and sets as it has expressions.
        let given = match kind {
            NEWRULE => value_of(found, 4).map_or(0, |all| attributes(all).len()),
            NEWSETELEM => value_of(found, 3).map_or(0, |all| attributes(all).len()),
            _ => 0,
        };
        let all = match kind {
            NEWCHAIN | DELCHAIN | DESTROYCHAIN | DELSET | DESTROYSET => {
                let rules = table.chains.iter().flat_map(|chain| &chain.rules);
                let elements = table.sets.iter().map(|set| set.elements.len());
                // To see how many there are is less than to look at each.
                rules.map(|rule| rule.expressions.len()).sum::<usize>() + elements.sum::<usize>()
            }
            _ => 0,
        };
        names * (1 + given) + all
    }

    fn new_table(
        &mut self,
        flags: u16,
        family: u8,
        found: &Found<'_>,
        teller: &Teller,
    ) -> Result<Vec<Vec<u8>>, Errno> {
        if ![INET, IPV4, IPV6, nft::ARP, nft::NETDEV, BRIDGE].contains(&family) {
            return Err(Errno::EOPNOTSUPP);
        }
        let wanted = value_of(found, 2).map(number).transpose()?;
        // Dormant is all a table may be; one that goes with its owner is not here.
        if wanted.unwrap_or(0) & !1 != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        match self.table(family, found) {
            Ok(_) if flags & NLM_F_EXCL != 0 => return Err(Errno::EEXIST),
            Ok(_) if flags & NLM_F_REPLACE != 0 => return Err(Errno::EOPNOTSUPP),
            Ok(table) => {
                table.flags = wanted.unwrap_or(table.flags);
                return Ok(vec![teller.table(table)]);
            }
            Err(Errno::ENOENT) => {}
            Err(errno) => return Err(errno),
        }
        if self.rules.tables.len() >= TABLES_MAX {
            return Err(Errno::ENOSPC);
        }
        self.rules.last += 1;
        let name = text(value_of(found, 1).ok_or(Errno::EINVAL)?)?;
        let mut made = Table::new(family, name, self.rules.last);
        made.flags = wanted.unwrap_or(0);
        made.userdata = userdata(value_of(found, 6))?;
        let told = teller.table(&made);
        self.rules.tables.push(made);
        Ok(vec![told])
    }

    fn del_table(&mut self, family: u8, found: &Found<'_>) -> Result<(), Errno> {
        let handle = value_of(found, 4).map(wide_of).transpose()?;
        let name = value_of(found, 1).map(text).transpose()?;
        if name.is_none() && handle.is_none() {
            // All of them, or those of a family.
            let all = |table: &Table| family == 0 || table.family == family;
            self.rules.tables.retain(|table| !all(table));
            return Ok(());
        }
        let at = self.rules.tables.iter().position(|table| {
            table.family == family
                && match handle {
                    Some(handle) => table.handle == handle,
                    None => Some(&table.name) == name.as_ref(),
                }
        });
        self.rules.tables.remove(at.ok_or(Errno::ENOENT)?);
        Ok(())
    }

    fn base(family: u8, hook: &[u8], found: &Found<'_>) -> Result<Base, Errno> {
        let hook = attributes(hook);
        let raw = number(value_of(&hook, 1).ok_or(Errno::ENOENT)?)?;
        let priority = number(value_of(&hook, 2).ok_or(Errno::ENOENT)?)?.cast_signed();
        if ![INET, IPV4, IPV6].contains(&family) {
            return Err(Errno::EOPNOTSUPP);
        }
        let hook = Hook::of(raw).ok_or(Errno::EOPNOTSUPP)?;
        let kind = match value_of(found, 7).map(text).transpose()? {
            None => Kind::Filter,
            Some(name) => Kind::of(&name).ok_or(Errno::ENOENT)?,
        };
        let accepts = policy(found)?.unwrap_or(true);
        let fits = match kind {
            Kind::Filter => true,
            // Connections are followed from -200 on.
            Kind::Nat => hook.side().is_some() && priority > -200 && accepts,
            Kind::Route => hook == Hook::Output,
        };
        if !fits {
            return Err(Errno::EOPNOTSUPP);
        }
        Ok(Base {
            kind,
            hook,
            priority,
            accepts,
        })
    }

    fn new_chain(
        &mut self,
        flags: u16,
        family: u8,
        found: &Found<'_>,
        teller: &Teller,
    ) -> Result<Vec<Vec<u8>>, Errno> {
        let handle = value_of(found, 2).map(wide_of).transpose()?;
        let name = value_of(found, 3).map(text).transpose()?;
        let id = value_of(found, 11).map(number).transpose()?;
        let wanted = value_of(found, 10).map(number).transpose()?.unwrap_or(0);
        // To be run by hardware is not to be had.
        if wanted & 2 != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        let base = value_of(found, 4).map(|hook| Self::base(family, hook, found));
        let base = base.transpose()?;
        let accepts = policy(found)?;
        let kept = userdata(value_of(found, 12))?;
        let mut work = 0;
        let table = self.table(family, found)?;
        let at = table.chains.iter().position(|chain| match (handle, &name) {
            (Some(handle), _) => chain.handle == handle,
            (None, Some(name)) => chain.name == *name,
            (None, None) => false,
        });
        if let Some(at) = at {
            if flags & NLM_F_EXCL != 0 {
                return Err(Errno::EEXIST);
            }
            if flags & NLM_F_REPLACE != 0 {
                return Err(Errno::EOPNOTSUPP);
            }
            if let (Some(_), Some(name)) = (handle, &name) {
                // It is given another name.
                let taken = table.chains.iter().any(|chain| chain.name == *name);
                if taken && table.chains[at].name != *name {
                    return Err(Errno::EEXIST);
                }
                let was = std::mem::replace(&mut table.chains[at].name, name.clone());
                if was != *name && table.chains[at].base.is_none() {
                    let called = table.chains.iter().flat_map(|chain| &chain.rules);
                    let mut called = called.flat_map(|rule| &rule.expressions);
                    if called.any(|one| one.chain() == Some(was.as_str())) {
                        return Err(Errno::EBUSY);
                    }
                }
            }
            let chain = &mut table.chains[at];
            match (&mut chain.base, base) {
                (Some(known), asked) => {
                    if let Some(asked) = asked {
                        let same = (asked.kind, asked.hook, asked.priority)
                            == (known.kind, known.hook, known.priority);
                        if !same {
                            return Err(Errno::EEXIST);
                        }
                    }
                    known.accepts = accepts.unwrap_or(known.accepts);
                }
                (None, Some(_)) => return Err(Errno::EEXIST),
                (None, None) if accepts.is_some() => return Err(Errno::EOPNOTSUPP),
                (None, None) => {}
            }
            let chain = &table.chains[at];
            return Ok(vec![teller.chain(table, chain)]);
        }
        if handle.is_some() {
            return Err(Errno::ENOENT);
        }
        if base.is_none() && accepts.is_some() {
            return Err(Errno::EOPNOTSUPP);
        }
        if table.chains.len() >= NAMED_MAX {
            return Err(Errno::EMFILE);
        }
        let name = match name {
            Some(name) => name,
            // The one a rule has for itself.
            None if id.is_some() => {
                let taken = table.chains.iter().map(|chain| &chain.name);
                free_name("__chain%d", taken, &mut work)?
            }
            None => return Err(Errno::EINVAL),
        };
        let handle = table.number();
        table.chains.push(Chain {
            name: name.clone(),
            handle,
            base,
            flags: wanted,
            userdata: kept,
            rules: Vec::new(),
        });
        let told = table.chains.last().map(|made| teller.chain(table, made));
        self.work += work;
        if let Some(id) = id {
            self.chains.insert(id, name);
        }
        Ok(told.into_iter().collect())
    }

    /// The place of a chain in its table: by its number, its name or that in the batch.
    fn chain_at(
        &self,
        family: u8,
        found: &Found<'_>,
        (by_name, by_id): (u16, u16),
    ) -> Result<(usize, usize), Errno> {
        let table = text(value_of(found, 1).ok_or(Errno::EINVAL)?)?;
        let tables = &self.rules.tables;
        let at = tables
            .iter()
            .position(|known| known.family == family && known.name == table);
        let at = at.ok_or(Errno::ENOENT)?;
        let name = match (value_of(found, by_name), value_of(found, by_id)) {
            (Some(name), _) => text(name)?,
            (None, Some(id)) => self.chains.get(&number(id)?).ok_or(Errno::ENOENT)?.clone(),
            (None, None) => return Err(Errno::EINVAL),
        };
        let mut chains = tables[at].chains.iter();
        let chain = chains.position(|chain| chain.name == name);
        Ok((at, chain.ok_or(Errno::ENOENT)?))
    }

    fn del_chain(&mut self, family: u8, found: &Found<'_>) -> Result<(), Errno> {
        let handle = value_of(found, 2).map(wide_of).transpose()?;
        let (table, chain) = if let Some(handle) = handle {
            let table = text(value_of(found, 1).ok_or(Errno::EINVAL)?)?;
            let mut tables = self.rules.tables.iter();
            let at = tables.position(|known| known.family == family && known.name == table);
            let at = at.ok_or(Errno::ENOENT)?;
            let mut chains = self.rules.tables[at].chains.iter();
            let chain = chains.position(|chain| chain.handle == handle);
            (at, chain.ok_or(Errno::ENOENT)?)
        } else {
            self.chain_at(family, found, (3, 11))?
        };
        let table = &mut self.rules.tables[table];
        let name = table.chains[chain].name.clone();
        let others = table
            .chains
            .iter()
            .enumerate()
            .filter(|(at, _)| *at != chain);
        let rules = others.flat_map(|(_, chain)| &chain.rules);
        let called = rules
            .flat_map(|rule| &rule.expressions)
            .any(|one| one.chain() == Some(name.as_str()));
        let elements = table.sets.iter().flat_map(|set| &set.elements);
        let named = elements
            .filter_map(|(_, element)| element.data.as_ref())
            .any(|data| matches!(data, Data::Verdict(one) if one.chain() == Some(name.as_str())));
        if called || named {
            return Err(Errno::EBUSY);
        }
        table.chains.remove(chain);
        Ok(())
    }

    fn new_rule(
        &mut self,
        flags: u16,
        family: u8,
        found: &Found<'_>,
        teller: &Teller,
    ) -> Result<Vec<Vec<u8>>, Errno> {
        let (at, chain) = self.chain_at(family, found, (2, 11))?;
        // The chains a rule jumps to, and the sets it looks in, may be made by this batch.
        let chains = |id: u32| self.chains.get(&id).cloned();
        let sets = |id: u32| self.sets.get(&id).cloned();
        let raw = attributes(value_of(found, 4).unwrap_or(&[]));
        if raw.len() > EXPRESSIONS_MAX {
            return Err(Errno::EINVAL);
        }
        let mut expressions = Vec::new();
        // What it takes to tell of them all, which goes into one attribute.
        let mut size = 0;
        for (_, one) in raw {
            let one = nft::expression(one, family, &chains, &sets)?;
            size += one.raw.len() + one.name.len() + 64;
            let table = &self.rules.tables[at];
            if let Some(name) = one.set() {
                let set = table.set(name).ok_or(Errno::ENOENT)?;
                if !one.reaches(set) {
                    return Err(Errno::ERANGE);
                }
            }
            if let Some(name) = one.chain() {
                let to = table.chain(name).ok_or(Errno::ENOENT)?;
                if to.base.is_some() {
                    return Err(Errno::EOPNOTSUPP);
                }
            }
            expressions.push(one);
        }
        if size > VALUE_MAX {
            return Err(Errno::EMSGSIZE);
        }
        // The protocol a rule with modules of iptables is for is in an expression of it too.
        let handle = value_of(found, 3).map(wide_of).transpose()?;
        let near = value_of(found, 6).map(wide_of).transpose()?;
        let table = &mut self.rules.tables[at];
        let fresh = table.number();
        let rules = &mut table.chains[chain].rules;
        let place = |handle: u64| {
            let at = rules.iter().position(|rule| rule.handle == handle);
            at.ok_or(Errno::ENOENT)
        };
        let appends = flags & NLM_F_APPEND != 0;
        let (to, replaces) = match (handle, near) {
            (Some(handle), _) => {
                let to = place(handle)?;
                if flags & NLM_F_EXCL != 0 {
                    return Err(Errno::EEXIST);
                }
                if flags & NLM_F_REPLACE == 0 {
                    return Err(Errno::EOPNOTSUPP);
                }
                (to, true)
            }
            (None, _) if flags & NLM_F_CREATE == 0 => return Err(Errno::EINVAL),
            (None, Some(near)) => (place(near)? + usize::from(appends), false),
            (None, None) if appends => (rules.len(), false),
            (None, None) => (0, false),
        };
        if rules.len() >= THINGS_MAX {
            return Err(Errno::ENFILE);
        }
        let made = Rule {
            handle: fresh,
            expressions,
            userdata: userdata(value_of(found, 7))?,
        };
        if replaces {
            rules[to] = made;
        } else {
            rules.insert(to, made);
        }
        let table = &self.rules.tables[at];
        Ok(vec![teller.rule(table, &table.chains[chain], to)])
    }

    fn del_rule(&mut self, family: u8, found: &Found<'_>) -> Result<(), Errno> {
        if value_of(found, 2).is_none() && value_of(found, 11).is_none() {
            // Those of every chain.
            for chain in &mut self.table(family, found)?.chains {
                chain.rules.clear();
            }
            return Ok(());
        }
        let (table, chain) = self.chain_at(family, found, (2, 11))?;
        let rules = &mut self.rules.tables[table].chains[chain].rules;
        let Some(handle) = value_of(found, 3).map(wide_of).transpose()? else {
            rules.clear();
            return Ok(());
        };
        let at = rules.iter().position(|rule| rule.handle == handle);
        rules.remove(at.ok_or(Errno::ENOENT)?);
        Ok(())
    }

    fn new_set(
        &mut self,
        flags: u16,
        family: u8,
        found: &Found<'_>,
        teller: &Teller,
    ) -> Result<Vec<Vec<u8>>, Errno> {
        let given = |kind| value_of(found, kind).ok_or(Errno::EINVAL);
        let name = text(given(2)?)?;
        let wanted = value_of(found, 3).map(number).transpose()?.unwrap_or(0);
        let key_len = bounded(given(5)?, KEY_MAX)?;
        let id = value_of(found, 10).map(number).transpose()?;
        // Constant and made of parts are of no consequence here; to expire, to be added to by
        // rules and to name objects are.
        if wanted & !(SET_ANONYMOUS | 2 | SET_INTERVAL | SET_MAP | 0x80) != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        if [11, 12, 15, 17, 18]
            .iter()
            .any(|kind| value_of(found, *kind).is_some())
        {
            return Err(Errno::EOPNOTSUPP);
        }
        let mut data_len = 0;
        if wanted & SET_MAP != 0 && number(given(6)?)? != DATA_VERDICT {
            data_len = bounded(given(7)?, KEY_MAX)?;
        }
        if value_of(found, 13).is_some_and(|data| data.len() > USERDATA_MAX) {
            return Err(Errno::ERANGE);
        }
        let parts = value_of(found, 9).map(attributes).unwrap_or_default();
        let parts = value_of(&parts, 2).map(attributes).unwrap_or_default();
        let mut fields = Vec::new();
        for (_, part) in parts {
            let length = attributes(part);
            let length = bounded(value_of(&length, 1).ok_or(Errno::EINVAL)?, KEY_MAX)?;
            if fields.len() >= FIELDS_MAX {
                return Err(Errno::EINVAL);
            }
            fields.push(length);
        }
        let whole: usize = fields.iter().map(|size| size.next_multiple_of(4)).sum();
        if !fields.is_empty() && whole != key_len {
            return Err(Errno::EINVAL);
        }
        let table = self.table(family, found)?;
        if let Some(there) = table.set(&name) {
            if flags & NLM_F_EXCL != 0 || there.key_len != key_len || there.flags != wanted {
                return Err(Errno::EEXIST);
            }
            return Ok(vec![teller.set(table, there)]);
        }
        if flags & NLM_F_CREATE == 0 {
            return Err(Errno::ENOENT);
        }
        if table.sets.len() >= NAMED_MAX {
            return Err(Errno::ENFILE);
        }
        let mut work = 0;
        let name = free_name(&name, table.sets.iter().map(|set| &set.name), &mut work)?;
        // What a set is told to be made of: its flags, its key, its data, its parts, its policy
        // and what who made it keeps with it.
        let told = |(kind, _): &&(u16, &[u8])| (3..=9).contains(kind) || *kind == 13;
        let made = Set {
            name: name.clone(),
            handle: table.number(),
            flags: wanted,
            key_len,
            data_len,
            raw: (found.iter().filter(told))
                .map(|(kind, value)| (*kind, value.to_vec()))
                .collect(),
            fields,
            elements: BTreeMap::new(),
            ranges: 0,
        };
        let told = teller.set(table, &made);
        table.sets.push(made);
        self.work += work;
        if let Some(id) = id {
            self.sets.insert(id, name);
        }
        Ok(vec![told])
    }

    /// The set a message names, by its name or the number the batch gave it.
    fn set(&mut self, family: u8, found: &Found<'_>, by_id: u16) -> Result<&mut Set, Errno> {
        let by_number = match value_of(found, by_id) {
            Some(id) => self.sets.get(&number(id)?).cloned(),
            None => None,
        };
        let name = value_of(found, 2).map(text).transpose()?;
        let table = self.table(family, found)?;
        let known = |name: &Option<String>| {
            (name.as_ref()).and_then(|name| table.sets.iter().position(|set| set.name == *name))
        };
        let at = known(&name).or_else(|| known(&by_number));
        Ok(&mut table.sets[at.ok_or(Errno::ENOENT)?])
    }

    fn del_set(&mut self, family: u8, found: &Found<'_>) -> Result<(), Errno> {
        let handle = value_of(found, 16).map(wide_of).transpose()?;
        let name = match handle {
            Some(handle) => {
                let table = self.table(family, found)?;
                let set = table.sets.iter().find(|set| set.handle == handle);
                set.ok_or(Errno::ENOENT)?.name.clone()
            }
            None => self.set(family, found, 10)?.name.clone(),
        };
        let table = self.table(family, found)?;
        let rules = table.chains.iter().flat_map(|chain| &chain.rules);
        let mut used = rules.flat_map(|rule| &rule.expressions);
        if used.any(|one| one.set() == Some(name.as_str())) {
            return Err(Errno::EBUSY);
        }
        table.sets.retain(|set| set.name != name);
        Ok(())
    }

    /// The elements a message has, as the set it names keeps them.
    fn elements(&mut self, family: u8, found: &Found<'_>) -> Result<Vec<(Place, Element)>, Errno> {
        let ids = self.chains.clone();
        let chains = |id: u32| ids.get(&id).cloned();
        let set = self.set(family, found, 4)?;
        let (key_len, map) = (set.key_len, set.flags & SET_MAP != 0);
        let data_len = set.data_len;
        let mut all = Vec::new();
        for (_, raw) in attributes(value_of(found, 3).ok_or(Errno::EINVAL)?) {
            let one = attributes(raw);
            let flags = value_of(&one, 3).map(number).transpose()?.unwrap_or(0);
            // An element with a time, an expression or an object is of a set that is not here.
            if flags & !(INTERVAL_END | CATCH_ALL) != 0
                || [4, 7, 9, 11]
                    .iter()
                    .any(|kind| value_of(&one, *kind).is_some())
            {
                return Err(Errno::EOPNOTSUPP);
            }
            let value = |kind| -> Result<Option<Vec<u8>>, Errno> {
                let Some(raw) = value_of(&one, kind) else {
                    return Ok(None);
                };
                match nft::data(raw, &chains)? {
                    Data::Value(value) if value.len() == key_len => Ok(Some(value)),
                    _ => Err(Errno::EINVAL),
                }
            };
            let part = Part::of(flags)?;
            let key = match value(1)? {
                Some(key) if part != Part::Others => key,
                None if part == Part::Others => Vec::new(),
                _ => return Err(Errno::EINVAL),
            };
            let end = value(10)?;
            if end.is_some() && part != Part::Key {
                return Err(Errno::EINVAL);
            }
            let data = value_of(&one, 2)
                .map(|raw| nft::data(raw, &chains))
                .transpose()?;
            let fits = match &data {
                None => true,
                Some(Data::Value(value)) => map && data_len == value.len(),
                Some(Data::Verdict(_)) => map && data_len == 0,
            };
            if !fits {
                return Err(Errno::EINVAL);
            }
            let userdata = userdata(value_of(&one, 6))?;
            all.push((Place { key, part, end }, Element { data, userdata }));
        }
        Ok(all)
    }

    fn new_elements(&mut self, flags: u16, family: u8, found: &Found<'_>) -> Result<(), Errno> {
        let made = self.elements(family, found)?;
        let table = self.table(family, found)?;
        for (_, one) in &made {
            if let Some(Data::Verdict(verdict)) = &one.data
                && let Some(name) = verdict.chain()
            {
                let to = table.chain(name).ok_or(Errno::ENOENT)?;
                if to.base.is_some() {
                    return Err(Errno::EOPNOTSUPP);
                }
            }
        }
        let set = self.set(family, found, 4)?;
        for (place, one) in made {
            let needs_data = set.flags & SET_MAP != 0 && place.part != Part::End;
            if needs_data && one.data.is_none() {
                return Err(Errno::EINVAL);
            }
            if let Some(there) = set.elements.get(&place) {
                if flags & NLM_F_EXCL != 0 || there.data != one.data {
                    return Err(Errno::EEXIST);
                }
                continue;
            }
            if set.elements.len() >= THINGS_MAX {
                return Err(Errno::ENFILE);
            }
            set.ranges += usize::from(place.end.is_some());
            set.elements.insert(place, one);
        }
        Ok(())
    }

    fn del_elements(&mut self, family: u8, found: &Found<'_>) -> Result<(), Errno> {
        if value_of(found, 3).is_none() {
            let set = self.set(family, found, 4)?;
            set.elements.clear();
            set.ranges = 0;
            return Ok(());
        }
        let gone = self.elements(family, found)?;
        let set = self.set(family, found, 4)?;
        for (place, _) in gone {
            set.elements.remove(&place).ok_or(Errno::ENOENT)?;
            set.ranges -= usize::from(place.end.is_some());
        }
        Ok(())
    }

    /// Ends the batch: what a rule that is gone had for itself goes too, and no chain may
    /// lead back to itself.
    fn end(mut self) -> Result<Ruleset, Errno> {
        let mut at_hooks = [0_usize; 5];
        for table in &mut self.rules.tables {
            loop {
                let rules = table.chains.iter().flat_map(|chain| &chain.rules);
                let used: BTreeSet<String> = rules
                    .flat_map(|rule| &rule.expressions)
                    .filter_map(|one| one.set().or(one.chain()).map(str::to_owned))
                    .collect();
                let before = (table.sets.len(), table.chains.len());
                (table.sets)
                    .retain(|set| set.flags & SET_ANONYMOUS == 0 || used.contains(&set.name));
                // `NFT_CHAIN_BINDING`.
                (table.chains).retain(|chain| chain.flags & 4 == 0 || used.contains(&chain.name));
                if before == (table.sets.len(), table.chains.len()) {
                    break;
                }
            }
            let mut ways = Ways::of(table);
            for (at, chain) in table.chains.iter().enumerate() {
                let reach = ways.reach(at, 0)?;
                let Some(base) = &chain.base else { continue };
                if !ways.fits(at, base) {
                    return Err(Errno::EOPNOTSUPP);
                }
                let cost = &mut at_hooks[base.hook as usize];
                *cost += reach.cost;
                if *cost > COST_MAX {
                    return Err(Errno::EMLINK);
                }
            }
        }
        if weight(&self.rules) > WEIGHT_MAX {
            return Err(Errno::ENOMEM);
        }
        self.rules.settle();
        self.rules.generation = self.rules.generation.wrapping_add(1).max(1);
        Ok(self.rules)
    }
}

/// How far chains lead from one: how many of them one after the other, and how much is looked
/// at on the longest way.
#[derive(Debug, Clone, Copy, Default)]
struct Reach {
    depth: usize,
    cost: usize,
}

/// The ways through the chains of a table. Every chain and every set is looked at once: a few
/// chains that each go on to the next twice have more ways than could be gone.
struct Ways<'a> {
    table: &'a Table,
    places: BTreeMap<&'a str, usize>,
    sets: BTreeMap<&'a str, &'a Set>,
    /// Of every chain: on the way now, and how far it leads once that is known.
    open: Vec<bool>,
    known: Vec<Option<Reach>>,
    through: BTreeMap<&'a str, Reach>,
}

impl<'a> Ways<'a> {
    fn of(table: &'a Table) -> Self {
        let chains = table.chains.iter().enumerate();
        Self {
            table,
            places: chains.map(|(at, one)| (one.name.as_str(), at)).collect(),
            sets: (table.sets.iter())
                .map(|set| (set.name.as_str(), set))
                .collect(),
            open: vec![false; table.chains.len()],
            known: vec![None; table.chains.len()],
            through: BTreeMap::new(),
        }
    }

    /// The chains a set leads to, each once.
    fn targets(set: &'a Set) -> BTreeSet<&'a str> {
        let data = set.elements.values().filter_map(|one| one.data.as_ref());
        data.filter_map(|data| match data {
            Data::Verdict(verdict) => verdict.chain(),
            Data::Value(_) => None,
        })
        .collect()
    }

    /// How far the chain at `at` leads, `level` chains into a way.
    ///
    /// # Errors
    /// `ELOOP` for one that leads back to itself, and `EMLINK` for a way that is too long.
    fn reach(&mut self, at: usize, level: usize) -> Result<Reach, Errno> {
        if self.open[at] {
            return Err(Errno::ELOOP);
        }
        if let Some(known) = self.known[at] {
            return Ok(known);
        }
        if level > nft::DEPTH {
            return Err(Errno::EMLINK);
        }
        self.open[at] = true;
        let mut all = Reach { depth: 0, cost: 1 };
        let table = self.table;
        for one in table.chains[at]
            .rules
            .iter()
            .flat_map(|rule| &rule.expressions)
        {
            let mut next = Reach::default();
            if let Some(name) = one.chain() {
                next = self.step(name, level)?;
            }
            if let Some(name) = one.set() {
                next = match self.through.get(name) {
                    Some(known) => *known,
                    None => self.search(name, level)?,
                };
            }
            all.depth = all.depth.max(next.depth);
            all.cost = all.cost.saturating_add(next.cost + 1);
            if all.depth > nft::DEPTH || all.cost > COST_MAX {
                return Err(Errno::EMLINK);
            }
        }
        self.open[at] = false;
        self.known[at] = Some(all);
        Ok(all)
    }

    fn step(&mut self, name: &str, level: usize) -> Result<Reach, Errno> {
        let Some(&at) = self.places.get(name) else {
            return Ok(Reach::default());
        };
        let found = self.reach(at, level + 1)?;
        Ok(Reach {
            depth: found.depth + 1,
            cost: found.cost,
        })
    }

    /// What it takes to look in a set, and go where the worst of its elements leads.
    fn search(&mut self, name: &str, level: usize) -> Result<Reach, Errno> {
        let Some((&name, &set)) = self.sets.get_key_value(name) else {
            return Ok(Reach::default());
        };
        let mut worst = Reach::default();
        for target in Self::targets(set) {
            let found = self.step(target, level)?;
            worst.depth = worst.depth.max(found.depth);
            worst.cost = worst.cost.max(found.cost);
        }
        worst.cost += set.steps();
        self.through.insert(name, worst);
        Ok(worst)
    }

    /// Whether what a chain at a hook does, and those it goes on to, can be done there:
    /// addresses are changed by chains of NAT alone, and refusals are not theirs.
    fn fits(&self, from: usize, base: &Base) -> bool {
        let (mut chains, mut sets) = (BTreeSet::from([from]), BTreeSet::new());
        let mut next = vec![from];
        while let Some(at) = next.pop() {
            let rules = self.table.chains[at].rules.iter();
            for one in rules.flat_map(|rule| &rule.expressions) {
                if !one.fits(base) {
                    return false;
                }
                let set = one.set().filter(|name| sets.insert(*name));
                let set = set.and_then(|name| self.sets.get(name));
                let targets = set.map(|set| Self::targets(set)).unwrap_or_default();
                for name in targets.into_iter().chain(one.chain()) {
                    let found = self.places.get(name).copied();
                    next.extend(found.filter(|at| chains.insert(*at)));
                }
            }
        }
        true
    }
}

/// The room the tables take, about.
fn weight(rules: &Ruleset) -> usize {
    /// What a thing takes besides what it was given.
    const EACH: usize = 128;
    let data = |data: &Option<Vec<u8>>| data.as_ref().map_or(0, Vec::len);
    let of_rule = |rule: &Rule| {
        let all = rule.expressions.iter().map(|one| EACH + one.raw.len());
        EACH + data(&rule.userdata) + all.sum::<usize>()
    };
    let of_set = |set: &Set| {
        let all = set.elements.iter();
        let all = all.map(|(place, one)| {
            EACH + 2 * place.key.len() + data(&place.end) + data(&one.userdata)
        });
        let raw = set.raw.iter().map(|(_, value)| value.len());
        EACH + all.sum::<usize>() + raw.sum::<usize>()
    };
    let tables = rules.tables.iter().map(|table| {
        let chains = table.chains.iter();
        let chains = chains.map(|chain| {
            let rules = chain.rules.iter().map(of_rule);
            EACH + data(&chain.userdata) + rules.sum::<usize>()
        });
        EACH + data(&table.userdata)
            + chains.sum::<usize>()
            + table.sets.iter().map(of_set).sum::<usize>()
    });
    tables.sum()
}

fn policy(found: &Found<'_>) -> Result<Option<bool>, Errno> {
    match value_of(found, 5).map(number).transpose()? {
        None => Ok(None),
        Some(0) => Ok(Some(false)),
        Some(1) => Ok(Some(true)),
        Some(_) => Err(Errno::EINVAL),
    }
}

/// What the kernel answers to one datagram of a `NETLINK_NETFILTER` socket of `ns`, as the
/// datagrams the socket then reads. `able` is whether the sender may have anything to do with
/// it, `port` the socket's own address.
pub(crate) fn answer(ns: &NetNs, mut sent: &[u8], port: u32, able: bool, now: Timespec) -> Answers {
    let mut answers = Answers::default();
    let mut batch: Option<Batch> = None;
    let mut failed = false;
    let mut walked = 0;
    while sent.len() >= HEADER && answers.room() {
        let field = |at: usize| u32::from_le_bytes(sent[at..at + 4].try_into().expect("four"));
        let length = field(0) as usize;
        if length < HEADER || length > sent.len() {
            break;
        }
        let half = |at: usize| u16::from_le_bytes([sent[at], sent[at + 1]]);
        let (kind, flags) = (half(4), half(6));
        let asked = Asked {
            seq: field(8),
            port,
        };
        let request = &sent[..length];
        sent = &sent[length.next_multiple_of(4).min(sent.len())..];
        if flags & NLM_F_REQUEST == 0 || kind < NLMSG_MIN_TYPE {
            continue;
        }
        if !able {
            // All of it is refused at once.
            answers.push(refusal(Errno::EPERM, request, asked));
            break;
        }
        let body = &request[HEADER..];
        let dump = flags & NLM_F_DUMP != 0 && (is_read(kind) || ctnl::is_dump(kind));
        let result = match body.get(..NFGENMSG) {
            None => Err(Errno::EINVAL),
            Some(header) => {
                let family = header[0];
                let found = attributes(&body[NFGENMSG..]);
                let current = Rc::clone(&ns.rules.borrow());
                let teller = |flags| Teller {
                    generation: current.generation,
                    flags,
                    asked,
                };
                match kind {
                    BATCH_BEGIN => {
                        let made_for = value_of(&found, BATCH_GENID).map(number).transpose();
                        batch = Some(Batch {
                            rules: Ruleset::clone(&current),
                            sets: BTreeMap::new(),
                            chains: BTreeMap::new(),
                            work: 0,
                        });
                        match made_for {
                            Ok(Some(generation))
                                if generation != 0 && generation != current.generation =>
                            {
                                failed = true;
                                Err(Errno::ERESTART)
                            }
                            other => other.map(drop),
                        }
                    }
                    BATCH_END => match batch.take() {
                        Some(done) if !failed => done.end().and_then(|rules| {
                            // Of every namespace's together there is an end too.
                            if !ns.rules_share.borrow_mut().fit(weight(&rules)) {
                                return Err(Errno::ENOMEM);
                            }
                            *ns.rules.borrow_mut() = Rc::new(rules);
                            Ok(())
                        }),
                        _ => Ok(()),
                    },
                    COMPAT => compat(family, &found, asked).map(|told| answers.push(told)),
                    _ if kind & 0xff00 == CONNTRACK => {
                        // Of who ends all of them, the family is asked only since this version.
                        let family = if dump || header[1] != 0 { family } else { 0 };
                        let multi = if dump { NLM_F_MULTI } else { 0 };
                        if ctnl::walks(kind, dump, &found) {
                            walked += ns.tracks.count();
                        }
                        let all = if walked > WALKED_MAX {
                            Err(Errno::ENOMEM)
                        } else {
                            let request = (kind, dump, multi);
                            ctnl::answer(&ns.tracks, request, family, &found, asked, now)
                        };
                        all.map(|all| answers.tell(all, dump.then_some(asked)))
                    }
                    _ if kind & 0xff00 != NFTABLES => Err(Errno::EINVAL),
                    _ if is_read(kind) => {
                        let multi = if dump { NLM_F_MULTI } else { 0 };
                        let all = read(&current, kind & 0xff, family, &found, &teller(multi), dump);
                        all.map(|all| answers.tell(all, dump.then_some(asked)))
                    }
                    _ => match &mut batch {
                        // A change is part of a batch.
                        None => Err(Errno::EINVAL),
                        Some(batch) => {
                            let done = batch.change(kind & 0xff, flags, family, &found, &teller(0));
                            failed |= done.is_err();
                            done.map(|told| {
                                if flags & NLM_F_ECHO != 0 {
                                    answers.extend(told);
                                }
                            })
                        }
                    },
                }
            }
        };
        match result {
            Err(errno) => answers.push(refusal(errno, request, asked)),
            // The end of all there is says enough.
            Ok(()) if flags & NLM_F_ACK != 0 && !dump => {
                let body = [&0_i32.to_le_bytes()[..], &request[..HEADER]].concat();
                answers.push(message(NLMSG_ERROR, 0, asked, &body));
            }
            Ok(()) => {}
        }
        // What is after a batch is not looked at, as on Linux: of more than one each would
        // have a copy of all tables made.
        if kind == BATCH_END {
            break;
        }
    }
    answers
}

/// Which revision there is of a module of iptables.
fn compat(family: u8, found: &Found<'_>, asked: Asked) -> Result<Vec<u8>, Errno> {
    let name = text(value_of(found, 1).ok_or(Errno::EINVAL)?)?;
    let revision = number(value_of(found, 2).ok_or(Errno::EINVAL)?)?;
    let target = number(value_of(found, 3).ok_or(Errno::EINVAL)?)?;
    let newest = xt::newest(family, &name, revision, target != 0)?;
    let mut body = vec![family, 0, 0, 0];
    string(&mut body, 1, &name);
    word(&mut body, 2, newest);
    word(&mut body, 3, target);
    Ok(message(COMPAT, 0, asked, &body))
}

fn is_read(kind: u16) -> bool {
    let reads = [
        GETTABLE,
        GETCHAIN,
        GETRULE,
        GETSET,
        GETSETELEM,
        GETGEN,
        GETOBJ,
        GETFLOWTABLE,
    ];
    kind & 0xff00 == NFTABLES && reads.contains(&(kind & 0xff))
}
