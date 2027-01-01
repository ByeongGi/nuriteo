//! What the gateway lets a guest reach. `packages/browser-host/src/net/gateway-policy.ts` has the
//! same policy for a kernel in Node; both are held to `tests/fixtures/network-gateway/policy.json`.
//!
//! A rule is `target:ports`, for TCP and UDP both unless it ends in `/tcp` or `/udp`. The target is
//! `public` (every address on the internet, by any name), a host name, `*.` and a domain (names
//! below it), or an address or CIDR block, IPv6 in brackets. The ports are one, a range
//! `8000-8010`, or `*`. Only an address or a block opens what is not public: a name that resolves
//! to a private address stays closed.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::ops::RangeInclusive;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Target {
    Public,
    Host(String),
    /// The names that end with this, which begins with a dot.
    Domain(String),
    Block(Block),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Block {
    network: IpAddr,
    length: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Protocol {
    Tcp,
    Udp,
}

impl Protocol {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Tcp => "tcp",
            Self::Udp => "udp",
        }
    }
}

/// Shorter blocks than these take in the internet and the private ranges at once.
const SHORTEST_V4: u8 = 8;
const SHORTEST_V6: u8 = 7;

impl Block {
    const fn v4(network: [u8; 4], length: u8) -> Self {
        let [a, b, c, d] = network;
        Self {
            network: IpAddr::V4(Ipv4Addr::new(a, b, c, d)),
            length,
        }
    }

    const fn v6(first: u16, second: u16, length: u8) -> Self {
        Self {
            network: IpAddr::V6(Ipv6Addr::new(first, second, 0, 0, 0, 0, 0, 0)),
            length,
        }
    }

    fn parse(text: &str) -> Option<Self> {
        let (address, length) = match text.split_once('/') {
            Some((address, length)) => (address, Some(length)),
            None => (text, None),
        };
        let network: IpAddr = address.parse().ok()?;
        let bits = if network.is_ipv4() { 32 } else { 128 };
        let length = match length {
            None => bits,
            Some(length) if length.bytes().all(|byte| byte.is_ascii_digit()) => {
                length.parse().ok().filter(|length| *length <= bits)?
            }
            Some(_) => return None,
        };
        Some(Self { network, length })
    }

    fn contains(&self, ip: IpAddr) -> bool {
        match (self.network, ip) {
            (IpAddr::V4(network), IpAddr::V4(ip)) => {
                let mask = u32::MAX
                    .checked_shl(32 - u32::from(self.length))
                    .unwrap_or(0);
                (network.to_bits() ^ ip.to_bits()) & mask == 0
            }
            (IpAddr::V6(network), IpAddr::V6(ip)) => {
                let mask = u128::MAX
                    .checked_shl(128 - u32::from(self.length))
                    .unwrap_or(0);
                (network.to_bits() ^ ip.to_bits()) & mask == 0
            }
            _ => false,
        }
    }

    /// Whether `other` lies inside this block and is smaller than it.
    fn surrounds(&self, other: &Self) -> bool {
        self.length < other.length && self.contains(other.network)
    }

    fn is_one_address(&self) -> bool {
        self.length == if self.network.is_ipv4() { 32 } else { 128 }
    }
}

impl fmt::Display for Block {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}/{}", self.network, self.length)
    }
}

/// IPv4 that is not on the internet: IANA's special-purpose registry, multicast, and Azure's host
/// address.
const SPECIAL_V4: [Block; 15] = [
    Block::v4([0, 0, 0, 0], 8),
    Block::v4([10, 0, 0, 0], 8),
    Block::v4([100, 64, 0, 0], 10),
    Block::v4([127, 0, 0, 0], 8),
    Block::v4([168, 63, 129, 16], 32),
    Block::v4([169, 254, 0, 0], 16),
    Block::v4([172, 16, 0, 0], 12),
    Block::v4([192, 0, 0, 0], 24),
    Block::v4([192, 0, 2, 0], 24),
    Block::v4([192, 88, 99, 0], 24),
    Block::v4([192, 168, 0, 0], 16),
    Block::v4([198, 18, 0, 0], 15),
    Block::v4([198, 51, 100, 0], 24),
    Block::v4([203, 0, 113, 0], 24),
    Block::v4([224, 0, 0, 0], 3),
];
const GLOBAL_V6: Block = Block::v6(0x2000, 0, 3);
/// The parts of [`GLOBAL_V6`] that are not global unicast, or that carry an IPv4 address.
const SPECIAL_V6: [Block; 4] = [
    Block::v6(0x2001, 0, 23),
    Block::v6(0x2001, 0xdb8, 32),
    Block::v6(0x2002, 0, 16),
    Block::v6(0x3fff, 0, 20),
];
/// What has a meaning of its own outside [`GLOBAL_V6`]: this host, IPv4 inside IPv6, discard,
/// private, link-local, site-local and multicast.
const SPECIAL_V6_ELSEWHERE: [Block; 7] = [
    Block::v6(0, 0, 128),
    Block::v6(0x64, 0xff9b, 96),
    Block::v6(0x100, 0, 64),
    Block::v6(0xfc00, 0, 7),
    Block::v6(0xfe80, 0, 10),
    Block::v6(0xfec0, 0, 10),
    Block::v6(0xff00, 0, 8),
];
/// Addresses at which clouds give a machine its credentials, by the special range they are in.
const METADATA: [IpAddr; 3] = [
    IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
    IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)),
    IpAddr::V6(Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254)),
];

/// A special range that `block` opens by being wider than it. Such a block reads as part of the
/// internet and opens cloud metadata or a private network besides.
fn swallowed(block: &Block) -> Option<Block> {
    SPECIAL_V4
        .iter()
        .chain(&SPECIAL_V6)
        .chain(&SPECIAL_V6_ELSEWHERE)
        .find(|special| block.surrounds(special))
        .copied()
}

pub(crate) fn is_public_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        ip @ IpAddr::V4(_) => !SPECIAL_V4.iter().any(|block| block.contains(ip)),
        ip @ IpAddr::V6(_) => {
            GLOBAL_V6.contains(ip) && !SPECIAL_V6.iter().any(|block| block.contains(ip))
        }
    }
}

/// A host name as rules and lookups compare it: lower case, no dot at the end.
pub(crate) fn host_name(text: &str) -> Option<String> {
    let name = text.strip_suffix('.').unwrap_or(text).to_ascii_lowercase();
    let label = |label: &str| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    };
    // A resolver reads `2130706433`, `127.1` and `0x7f.1` as addresses and not as names.
    let last = name.rsplit('.').next().unwrap_or_default();
    let number = last.bytes().all(|byte| byte.is_ascii_digit())
        || last
            .strip_prefix("0x")
            .is_some_and(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()));
    (name.len() <= 253 && name.split('.').all(label) && !number).then_some(name)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Rule {
    /// As the operator wrote it, for the log.
    text: String,
    target: Target,
    ports: RangeInclusive<u16>,
    /// Both without one.
    protocol: Option<Protocol>,
}

impl Rule {
    fn parse(text: &str) -> Option<Self> {
        let (target, ports) = text.rsplit_once(':')?;
        let (ports, protocol) = match ports.split_once('/') {
            None => (ports, None),
            Some((ports, "tcp")) => (ports, Some(Protocol::Tcp)),
            Some((ports, "udp")) => (ports, Some(Protocol::Udp)),
            Some(_) => return None,
        };
        Some(Self {
            text: text.to_owned(),
            target: parse_target(target)?,
            ports: parse_ports(ports)?,
            protocol,
        })
    }

    fn covers(&self, protocol: Protocol, port: u16) -> bool {
        self.protocol.is_none_or(|only| only == protocol) && self.ports.contains(&port)
    }

    /// Whether the rule names this one address and nothing around it.
    fn is_exactly(&self, ip: IpAddr) -> bool {
        matches!(&self.target, Target::Block(block) if block.is_one_address() && block.contains(ip))
    }

    /// Whether some port of some protocol falls under both rules.
    fn overlaps(&self, other: &Self) -> bool {
        self.ports.start() <= other.ports.end()
            && other.ports.start() <= self.ports.end()
            && (self.protocol.is_none()
                || other.protocol.is_none()
                || self.protocol == other.protocol)
    }

    fn in_block(&self, ip: IpAddr) -> bool {
        matches!(&self.target, Target::Block(block) if block.contains(ip))
    }

    fn names(&self, name: &str) -> bool {
        match &self.target {
            Target::Host(host) => host == name,
            Target::Domain(suffix) => name.ends_with(suffix),
            Target::Public | Target::Block(_) => false,
        }
    }

    fn every_port(&self) -> bool {
        self.ports == (1..=u16::MAX) && self.protocol.is_none()
    }
}

fn parse_target(text: &str) -> Option<Target> {
    if text == "public" {
        return Some(Target::Public);
    }
    let bracketed = text
        .strip_prefix('[')
        .and_then(|text| text.strip_suffix(']'));
    if let Some(block) = Block::parse(bracketed.unwrap_or(text)) {
        let shortest = match block.network {
            IpAddr::V4(_) if bracketed.is_none() => SHORTEST_V4,
            IpAddr::V6(ip) if bracketed.is_some() && ip.to_ipv4_mapped().is_none() => SHORTEST_V6,
            _ => return None,
        };
        return (block.length >= shortest).then_some(Target::Block(block));
    }
    // Digits and dots that are no address are a mistyped one, not a name.
    if bracketed.is_some()
        || text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'.' | b'/'))
    {
        return None;
    }
    let (name, wildcard) = match text.strip_prefix("*.") {
        Some(name) => (name, true),
        None => (text, false),
    };
    if host_name(name)? != name {
        return None;
    }
    Some(if wildcard {
        Target::Domain(format!(".{name}"))
    } else {
        Target::Host(name.to_owned())
    })
}

fn parse_ports(text: &str) -> Option<RangeInclusive<u16>> {
    if text == "*" {
        return Some(1..=u16::MAX);
    }
    let port = |text: &str| {
        text.bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| text.parse::<u16>().ok())
            .flatten()
            .filter(|port| *port > 0)
    };
    let (first, last) = text.split_once('-').unwrap_or((text, text));
    let ports = port(first)?..=port(last)?;
    (!ports.is_empty()).then_some(ports)
}

/// Why a destination is closed, for the log; the guest sees `EACCES` for each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    Denied,
    OwnAddress,
    NotPublic,
    NotAllowed,
}

impl Refusal {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Denied => "denied",
            Self::OwnAddress => "own-address",
            Self::NotPublic => "not-public",
            Self::NotAllowed => "not-allowed",
        }
    }
}

/// What an operator allows and denies. A denial wins; what no rule names is closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    allow: Vec<Rule>,
    deny: Vec<Rule>,
}

/// A rule the gateway does not take.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidRule {
    pub rule: String,
    /// The special range an allowed block is wider than; without one the rule does not parse.
    pub swallows: Option<String>,
}

impl fmt::Display for InvalidRule {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.swallows {
            None => write!(
                formatter,
                "network rule {:?} is not target:ports, such as public:443, *.example.com:80, \
                 192.168.1.0/24:5432/tcp or [fd00::/8]:22",
                self.rule
            ),
            Some(special) => write!(
                formatter,
                "network rule {:?} also opens {special}, which is not part of the internet; \
                 allow public, or name a block that holds no special range or lies inside one",
                self.rule
            ),
        }
    }
}

impl std::error::Error for InvalidRule {}

impl Policy {
    /// # Errors
    ///
    /// Names the first rule that does not parse, or that allows more than it seems to.
    pub fn parse<'a>(
        allow: impl IntoIterator<Item = &'a str>,
        deny: impl IntoIterator<Item = &'a str>,
    ) -> Result<Self, InvalidRule> {
        let invalid = |text: &str, swallows| InvalidRule {
            rule: text.to_owned(),
            swallows,
        };
        let rule = |text: &str| Rule::parse(text).ok_or_else(|| invalid(text, None));
        let allowed = |text: &str| {
            let rule = rule(text)?;
            match &rule.target {
                Target::Block(block) if let Some(special) = swallowed(block) => {
                    Err(invalid(text, Some(special.to_string())))
                }
                _ => Ok(rule),
            }
        };
        Ok(Self {
            allow: allow.into_iter().map(allowed).collect::<Result<_, _>>()?,
            deny: deny.into_iter().map(rule).collect::<Result<_, _>>()?,
        })
    }

    /// The rules in force as the operator wrote them: what is allowed, and what is denied.
    pub(crate) fn rules(&self) -> (Vec<&str>, Vec<&str>) {
        fn texts(rules: &[Rule]) -> Vec<&str> {
            rules.iter().map(|rule| rule.text.as_str()).collect()
        }
        (texts(&self.allow), texts(&self.deny))
    }

    /// What an operator may not expect of rules that are valid.
    pub(crate) fn warnings(&self) -> Vec<String> {
        let mut warnings = Vec::new();
        for denied in &self.deny {
            if !matches!(denied.target, Target::Host(_) | Target::Domain(_)) {
                continue;
            }
            let wider = self.allow.iter().find(|allowed| {
                matches!(allowed.target, Target::Public | Target::Block(_))
                    && allowed.overlaps(denied)
            });
            if let Some(allowed) = wider {
                warnings.push(format!(
                    "{:?} denies a name and not its addresses: {:?} still opens them to a \
                     connection by address; deny the address block to close them",
                    denied.text, allowed.text
                ));
            }
        }
        for allowed in &self.allow {
            let metadata = METADATA
                .into_iter()
                .find(|ip| allowed.in_block(*ip) && !allowed.is_exactly(*ip));
            if let Some(ip) = metadata {
                warnings.push(format!(
                    "{:?} opens {ip}, where some clouds serve a machine's credentials; deny it \
                     unless it is meant",
                    allowed.text
                ));
            }
        }
        warnings
    }

    /// Whether a denial names `name`, on any port.
    pub(crate) fn denies_name(&self, name: &str) -> bool {
        self.deny.iter().any(|rule| rule.names(name))
    }

    /// Whether `name` is looked up at all: a lookup already tells the name's own server something,
    /// so names no rule could open are not asked for. A denial counts here when it is for every
    /// port. A name of one label is below the server's own search domains, where a guest has nothing
    /// to ask, so `public` does not open it; a rule has to name it.
    pub(crate) fn may_resolve(&self, name: &str) -> bool {
        let denied = self
            .deny
            .iter()
            .any(|rule| rule.every_port() && rule.names(name));
        !denied
            && self.allow.iter().any(|rule| {
                (rule.target == Target::Public && name.contains('.')) || rule.names(name)
            })
    }

    /// Whether an address a lookup gave could be connected to on some port; the guest hears of no
    /// other.
    pub(crate) fn may_reveal(&self, ip: IpAddr) -> bool {
        let ip = ip.to_canonical();
        let public = is_public_ip(ip);
        let denied = self.deny.iter().any(|rule| {
            rule.every_port() && (rule.in_block(ip) || (public && rule.target == Target::Public))
        });
        !denied && (public || self.allow.iter().any(|rule| rule.in_block(ip)))
    }

    /// Whether the guest may reach `to`, asked with the address itself right before the gateway
    /// connects to it. `known` are the names whose lookups in this session gave the address, and
    /// `own` says it belongs to this server: then only a rule for that one address opens it.
    pub(crate) fn check(
        &self,
        protocol: Protocol,
        to: SocketAddr,
        known: &[String],
        own: bool,
    ) -> Result<(), Refusal> {
        let (ip, port) = (to.ip().to_canonical(), to.port());
        let public = is_public_ip(ip);
        let applies = |rule: &Rule| {
            rule.covers(protocol, port)
                && (rule.in_block(ip)
                    || (public && rule.target == Target::Public)
                    || known.iter().any(|name| rule.names(name)))
        };
        if self.deny.iter().any(applies) {
            return Err(Refusal::Denied);
        }
        let allowed = |names_it: &dyn Fn(&Rule) -> bool| {
            self.allow
                .iter()
                .any(|rule| rule.covers(protocol, port) && names_it(rule))
        };
        if own && !allowed(&|rule| rule.is_exactly(ip)) {
            return Err(Refusal::OwnAddress);
        }
        if allowed(&|rule| rule.in_block(ip)) {
            return Ok(());
        }
        if !public {
            return Err(Refusal::NotPublic);
        }
        if self.allow.iter().any(applies) {
            Ok(())
        } else {
            Err(Refusal::NotAllowed)
        }
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    #[derive(Deserialize)]
    struct Fixture {
        rules: Rules,
        public: Public,
        connect: Vec<Connect>,
        resolve: Vec<Resolve>,
        reveal: Vec<Reveal>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Rules {
        valid: Vec<String>,
        invalid: Vec<String>,
        /// Blocks that hold a special range: fine to deny, and not to allow.
        too_wide: Vec<String>,
    }
    #[derive(Deserialize)]
    struct Public {
        yes: Vec<IpAddr>,
        no: Vec<IpAddr>,
    }
    #[derive(Deserialize)]
    struct Connect {
        what: String,
        allow: Vec<String>,
        #[serde(default)]
        deny: Vec<String>,
        address: IpAddr,
        port: u16,
        #[serde(default)]
        udp: bool,
        #[serde(default)]
        names: Vec<String>,
        #[serde(default)]
        own: bool,
        refusal: Option<String>,
    }
    #[derive(Deserialize)]
    struct Resolve {
        allow: Vec<String>,
        #[serde(default)]
        deny: Vec<String>,
        name: String,
        asks: bool,
    }
    #[derive(Deserialize)]
    struct Reveal {
        allow: Vec<String>,
        #[serde(default)]
        deny: Vec<String>,
        address: IpAddr,
        shown: bool,
    }

    fn policy(allow: &[String], deny: &[String]) -> Policy {
        Policy::parse(
            allow.iter().map(String::as_str),
            deny.iter().map(String::as_str),
        )
        .unwrap()
    }

    #[test]
    fn decides_as_the_shared_cases_say() {
        let fixture: Fixture = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/network-gateway/policy.json"
        ))
        .unwrap();
        for rule in &fixture.rules.valid {
            assert!(Rule::parse(rule).is_some(), "{rule:?} must parse");
        }
        for rule in &fixture.rules.invalid {
            assert!(Rule::parse(rule).is_none(), "{rule:?} must not parse");
        }
        for rule in &fixture.rules.too_wide {
            let error = Policy::parse([rule.as_str()], []).expect_err(rule);
            assert!(error.swallows.is_some(), "{rule:?} opens a special range");
            Policy::parse([], [rule.as_str()]).unwrap();
        }
        for ip in fixture.public.yes {
            assert!(is_public_ip(ip), "{ip} is public");
        }
        for ip in fixture.public.no {
            assert!(!is_public_ip(ip), "{ip} is not public");
        }
        for case in fixture.connect {
            let protocol = if case.udp {
                Protocol::Udp
            } else {
                Protocol::Tcp
            };
            let decided = policy(&case.allow, &case.deny).check(
                protocol,
                SocketAddr::new(case.address, case.port),
                &case.names,
                case.own,
            );
            assert_eq!(
                decided.err().map(Refusal::as_str),
                case.refusal.as_deref(),
                "{}",
                case.what
            );
        }
        for case in fixture.resolve {
            let policy = policy(&case.allow, &case.deny);
            let asks = host_name(&case.name).is_some_and(|name| policy.may_resolve(&name));
            assert_eq!(asks, case.asks, "{} under {:?}", case.name, case.allow);
        }
        for case in fixture.reveal {
            let shown = policy(&case.allow, &case.deny).may_reveal(case.address);
            assert_eq!(shown, case.shown, "{} under {:?}", case.address, case.allow);
        }
    }

    #[test]
    fn says_which_rule_is_wrong_and_why() {
        let error = Policy::parse(["public:443", "0.0.0.0/0:*"], []).unwrap_err();
        assert!(
            error
                .to_string()
                .contains(r#""0.0.0.0/0:*" is not target:ports"#)
        );
        let error = Policy::parse(["public:443", "169.0.0.0/8:80"], []).unwrap_err();
        assert!(
            error
                .to_string()
                .contains(r#""169.0.0.0/8:80" also opens 169.254.0.0/16"#)
        );
    }

    #[test]
    fn warns_of_what_valid_rules_still_open() {
        let warnings = |allow: &[&str], deny: &[&str]| {
            Policy::parse(allow.iter().copied(), deny.iter().copied())
                .unwrap()
                .warnings()
        };
        let named = warnings(&["public:443"], &["evil.example:*"]);
        assert_eq!(named.len(), 1);
        assert!(named[0].contains("evil.example:*") && named[0].contains("public:443"));
        assert!(warnings(&["public:443"], &["evil.example:25"]).is_empty());
        assert!(warnings(&["public:443/tcp"], &["evil.example:443/udp"]).is_empty());
        assert!(warnings(&["*.example.com:443"], &["evil.example.com:*"]).is_empty());
        assert!(warnings(&["public:443"], &["203.0.114.7:*"]).is_empty());
        let metadata = warnings(&["[fd00::/8]:80", "169.254.169.254:80"], &[]);
        assert_eq!(metadata.len(), 1, "one that is named is meant");
        assert!(metadata[0].contains("fd00:ec2::254"));
    }
}
