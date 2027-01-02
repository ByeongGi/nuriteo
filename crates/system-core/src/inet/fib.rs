//! The routes of a network namespace and the rules that say which table of them is asked, as
//! Linux's `fib_rules` and `fib_lookup`.
//!
//! The table `local` is not kept: what is in it follows from the addresses of the interfaces.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::abi::Errno;

pub(crate) const TABLE_DEFAULT: u32 = 253;
pub(crate) const TABLE_MAIN: u32 = 254;
pub(crate) const TABLE_LOCAL: u32 = 255;

/// `RTPROT_KERNEL` and `RTPROT_BOOT`: who made a route.
pub(crate) const PROTO_KERNEL: u8 = 2;
pub(crate) const PROTO_BOOT: u8 = 3;

/// `RT_SCOPE_*`: how far away what a route leads to is.
pub(crate) const SCOPE_UNIVERSE: u8 = 0;
pub(crate) const SCOPE_LINK: u8 = 253;
pub(crate) const SCOPE_HOST: u8 = 254;

/// `RTN_*`: what becomes of a packet a route is for.
pub(crate) const UNICAST: u8 = 1;
pub(crate) const LOCAL: u8 = 2;
pub(crate) const BROADCAST: u8 = 3;
pub(crate) const MULTICAST: u8 = 5;
pub(crate) const BLACKHOLE: u8 = 6;
pub(crate) const UNREACHABLE: u8 = 7;
pub(crate) const PROHIBIT: u8 = 8;
pub(crate) const THROW: u8 = 9;

/// `FR_ACT_*`: what a rule does.
pub(crate) const TO_TABLE: u8 = 1;

/// The routes and rules a namespace may have; Linux has no limit, but each costs memory.
const ROUTES_MAX: usize = 65_536;
const RULES_MAX: usize = 4096;

/// A network: an address and how much of it counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Prefix {
    pub(crate) ip: IpAddr,
    pub(crate) length: u8,
}

impl Prefix {
    /// The network `ip` is in, with the bits that do not count cleared.
    pub(crate) fn of(ip: IpAddr, length: u8) -> Self {
        let ip = match ip {
            IpAddr::V4(ip) => {
                let kept = u128::from(u32::from(ip)) & ones(length, 32);
                IpAddr::V4(Ipv4Addr::from(u32::try_from(kept).expect("32 bits")))
            }
            IpAddr::V6(ip) => IpAddr::V6(Ipv6Addr::from(u128::from(ip) & ones(length, 128))),
        };
        Self { ip, length }
    }

    pub(crate) fn all(v4: bool) -> Self {
        Self {
            ip: any(v4),
            length: 0,
        }
    }

    pub(crate) fn has(&self, ip: IpAddr) -> bool {
        self.ip.is_ipv4() == ip.is_ipv4() && Self::of(ip, self.length).ip == self.ip
    }
}

/// A mask of `width` bits whose first `length` are set.
fn ones(length: u8, width: u32) -> u128 {
    let free = width.saturating_sub(u32::from(length));
    let all = if width == 128 {
        u128::MAX
    } else {
        (1 << width) - 1
    };
    all & u128::MAX.checked_shl(free).unwrap_or(0)
}

pub(crate) fn any(v4: bool) -> IpAddr {
    if v4 {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    } else {
        IpAddr::V6(Ipv6Addr::UNSPECIFIED)
    }
}

/// One way a route leads: out of an interface, to a gateway or to who is meant itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Hop {
    pub(crate) device: u32,
    pub(crate) via: Option<IpAddr>,
    /// `RTNH_F_ONLINK`: the gateway is there though no route says so.
    pub(crate) onlink: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Route {
    pub(crate) table: u32,
    pub(crate) to: Prefix,
    pub(crate) kind: u8,
    pub(crate) protocol: u8,
    pub(crate) scope: u8,
    pub(crate) metric: u32,
    /// None for a route that leads nowhere, as `blackhole`.
    pub(crate) hop: Option<Hop>,
    /// The address what is sent comes from, where the sender chose none.
    pub(crate) source: Option<IpAddr>,
    pub(crate) mtu: Option<u32>,
}

impl Route {
    /// To who is on the link of an interface itself.
    pub(crate) fn direct(to: IpAddr, device: u32) -> Self {
        Self {
            table: TABLE_MAIN,
            to: Prefix::all(to.is_ipv4()),
            kind: UNICAST,
            protocol: PROTO_KERNEL,
            scope: SCOPE_LINK,
            metric: 0,
            hop: Some(Hop {
                device,
                via: None,
                onlink: true,
            }),
            source: None,
            mtu: None,
        }
    }

    /// Whether the two are one route, of which there can be only one.
    fn same(&self, other: &Self) -> bool {
        (self.table, self.to, self.metric) == (other.table, other.to, other.metric)
    }
}

/// What a packet is asked a way for.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Flow<'a> {
    pub(crate) to: IpAddr,
    pub(crate) from: Option<IpAddr>,
    pub(crate) mark: u32,
    /// The interface it came in by; none for what is sent from here.
    pub(crate) input: Option<&'a str>,
    /// The interface it has to leave by, and its name.
    pub(crate) output: Option<(u32, &'a str)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rule {
    pub(crate) v4: bool,
    pub(crate) priority: u32,
    /// `FR_ACT_*`.
    pub(crate) action: u8,
    pub(crate) table: u32,
    pub(crate) to: Prefix,
    pub(crate) from: Prefix,
    pub(crate) input: Option<String>,
    pub(crate) output: Option<String>,
    /// The mark and the bits of it that count.
    pub(crate) mark: (u32, u32),
    /// A route no more exact than this does not count.
    pub(crate) suppress: Option<u32>,
    pub(crate) invert: bool,
    pub(crate) protocol: u8,
}

impl Rule {
    pub(crate) fn new(v4: bool, priority: u32, table: u32) -> Self {
        Self {
            v4,
            priority,
            action: TO_TABLE,
            table,
            to: Prefix::all(v4),
            from: Prefix::all(v4),
            input: None,
            output: None,
            mark: (0, 0),
            suppress: None,
            invert: false,
            protocol: PROTO_KERNEL,
        }
    }

    fn matches(&self, flow: &Flow<'_>) -> bool {
        // What is sent from here came in by the loopback, to the rules.
        let input = flow.input.unwrap_or("lo");
        let fits = self.to.has(flow.to)
            && (self.from.length == 0 || flow.from.is_some_and(|from| self.from.has(from)))
            && self.input.as_deref().is_none_or(|name| name == input)
            && (self.output.as_deref())
                .is_none_or(|name| flow.output.is_some_and(|(_, output)| output == name))
            && flow.mark & self.mark.1 == self.mark.0;
        self.v4 == flow.to.is_ipv4() && fits != self.invert
    }
}

#[derive(Debug)]
pub(crate) struct Fib {
    pub(crate) routes: Vec<Route>,
    pub(crate) rules: Vec<Rule>,
}

impl Default for Fib {
    fn default() -> Self {
        let rules = [
            (0, TABLE_LOCAL),
            (32_766, TABLE_MAIN),
            (32_767, TABLE_DEFAULT),
        ];
        let both = [(true, &rules[..]), (false, &rules[..2])];
        Self {
            routes: Vec::new(),
            rules: both
                .into_iter()
                .flat_map(|(v4, rules)| {
                    let rule =
                        move |(priority, table): &(u32, u32)| Rule::new(v4, *priority, *table);
                    rules.iter().map(rule)
                })
                .collect(),
        }
    }
}

impl Fib {
    /// Finds the way for `flow`. `local` finds what the table `local` has for an address.
    ///
    /// # Errors
    /// `ENETUNREACH` with none, and what a route that refuses says.
    pub(crate) fn lookup(
        &self,
        flow: &Flow<'_>,
        local: impl Fn(IpAddr) -> Option<Route>,
    ) -> Result<Route, Errno> {
        for rule in self.rules.iter().filter(|rule| rule.matches(flow)) {
            match rule.action {
                TO_TABLE => {}
                BLACKHOLE => return Err(Errno::EINVAL),
                UNREACHABLE => return Err(Errno::ENETUNREACH),
                PROHIBIT => return Err(Errno::EACCES),
                _ => continue,
            }
            let found = if rule.table == TABLE_LOCAL {
                local(flow.to)
            } else {
                self.best(rule.table, flow).cloned()
            };
            let Some(found) = found else { continue };
            if (rule.suppress).is_some_and(|least| u32::from(found.to.length) <= least) {
                continue;
            }
            return match found.kind {
                BLACKHOLE => Err(Errno::EINVAL),
                UNREACHABLE => Err(Errno::EHOSTUNREACH),
                PROHIBIT => Err(Errno::EACCES),
                THROW => continue,
                _ => Ok(found),
            };
        }
        Err(Errno::ENETUNREACH)
    }

    /// The most exact route of a table, and of those the one with the lowest metric.
    fn best(&self, table: u32, flow: &Flow<'_>) -> Option<&Route> {
        let leads = |route: &&Route| {
            route.table == table
                && route.to.has(flow.to)
                && flow
                    .output
                    .is_none_or(|(index, _)| route.hop.is_some_and(|hop| hop.device == index))
        };
        let order = |route: &&Route| (route.to.length, std::cmp::Reverse(route.metric));
        // The first of those that are equal.
        self.routes.iter().rev().filter(leads).max_by_key(order)
    }

    /// Adds a route, or with `replace` puts it in the place of the one there is.
    ///
    /// # Errors
    /// `EEXIST` with one there already, `ENOENT` when only a replacement is `allowed`, and
    /// `ENOSPC` with too many.
    pub(crate) fn add(
        &mut self,
        route: Route,
        create: bool,
        replace: bool,
        append: bool,
    ) -> Result<(), Errno> {
        let there = self.routes.iter().position(|known| known.same(&route));
        match there {
            Some(at) if replace => self.routes[at] = route,
            Some(_) if !append || self.routes.contains(&route) => return Err(Errno::EEXIST),
            None if !create => return Err(Errno::ENOENT),
            _ if self.routes.len() >= ROUTES_MAX => return Err(Errno::ENOSPC),
            _ => self.routes.push(route),
        }
        Ok(())
    }

    /// Takes away the first route `wanted` says it is.
    ///
    /// # Errors
    /// `ESRCH` with none.
    pub(crate) fn remove(&mut self, wanted: impl Fn(&Route) -> bool) -> Result<Route, Errno> {
        let at = self.routes.iter().position(wanted).ok_or(Errno::ESRCH)?;
        Ok(self.routes.remove(at))
    }

    /// Adds a rule after those of its priority; with none it goes before all but the first.
    pub(crate) fn add_rule(
        &mut self,
        mut rule: Rule,
        priority: Option<u32>,
        exclusive: bool,
    ) -> Result<(), Errno> {
        if self.rules.len() >= RULES_MAX {
            return Err(Errno::ENOSPC);
        }
        rule.priority = priority.unwrap_or_else(|| {
            let mut of_family = self.rules.iter().filter(|known| known.v4 == rule.v4);
            of_family.next();
            of_family
                .next()
                .map_or(0, |second| second.priority.saturating_sub(1))
        });
        if exclusive && self.rules.contains(&rule) {
            return Err(Errno::EEXIST);
        }
        let at = self
            .rules
            .iter()
            .position(|known| (!known.v4, known.priority) > (!rule.v4, rule.priority));
        self.rules.insert(at.unwrap_or(self.rules.len()), rule);
        Ok(())
    }

    /// Takes away what leads out of an interface that is gone, or down.
    pub(crate) fn forget(&mut self, device: u32) {
        (self.routes).retain(|route| route.hop.is_none_or(|hop| hop.device != device));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().expect("an address")
    }

    fn route(to: &str, length: u8, device: u32, metric: u32) -> Route {
        Route {
            table: TABLE_MAIN,
            to: Prefix::of(ip(to), length),
            kind: UNICAST,
            protocol: PROTO_BOOT,
            scope: SCOPE_LINK,
            metric,
            hop: Some(Hop {
                device,
                via: None,
                onlink: false,
            }),
            source: None,
            mtu: None,
        }
    }

    fn flow(to: &str) -> Flow<'static> {
        Flow {
            to: ip(to),
            from: None,
            mark: 0,
            input: None,
            output: None,
        }
    }

    fn device(fib: &Fib, flow: &Flow<'_>) -> Result<u32, Errno> {
        let found = fib.lookup(flow, |_| None)?;
        Ok(found.hop.expect("a way").device)
    }

    #[test]
    fn the_most_exact_route_with_the_lowest_metric_is_taken() {
        let mut fib = Fib::default();
        for made in [
            route("0.0.0.0", 0, 2, 0),
            route("10.0.0.0", 8, 3, 100),
            route("10.0.0.0", 8, 4, 50),
            route("10.1.2.3", 24, 5, 900),
            route("fd00::", 8, 6, 0),
        ] {
            fib.add(made, true, false, false).expect("it is new");
        }
        assert_eq!(device(&fib, &flow("10.9.0.1")), Ok(4));
        assert_eq!(device(&fib, &flow("10.1.2.200")), Ok(5));
        assert_eq!(device(&fib, &flow("1.1.1.1")), Ok(2));
        assert_eq!(device(&fib, &flow("fd12::1")), Ok(6));
        assert_eq!(device(&fib, &flow("2001::1")), Err(Errno::ENETUNREACH));
        let again = route("10.0.0.0", 8, 9, 50);
        assert_eq!(
            fib.add(again.clone(), true, false, false),
            Err(Errno::EEXIST)
        );
        fib.add(again, false, true, false).expect("it is there");
        assert_eq!(device(&fib, &flow("10.9.0.1")), Ok(9));
        fib.forget(9);
        assert_eq!(device(&fib, &flow("10.9.0.1")), Ok(3));
    }

    #[test]
    fn a_rule_says_which_table_is_asked() {
        let mut fib = Fib::default();
        fib.add(route("0.0.0.0", 0, 2, 0), true, false, false)
            .expect("it is new");
        let other = Route {
            table: 100,
            ..route("0.0.0.0", 0, 7, 0)
        };
        fib.add(other, true, false, false).expect("it is new");
        let mut rule = Rule::new(true, 0, 100);
        rule.mark = (1, 0xff);
        fib.add_rule(rule, None, true).expect("it is new");
        assert_eq!(fib.rules[1].priority, 32_765);
        assert_eq!(device(&fib, &flow("1.1.1.1")), Ok(2));
        let marked = Flow {
            mark: 0x101,
            ..flow("1.1.1.1")
        };
        assert_eq!(device(&fib, &marked), Ok(7));
    }
}
