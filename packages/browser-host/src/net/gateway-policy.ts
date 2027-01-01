/**
 * What the network gateway lets a guest reach (docs/design/network.md). Core has the same policy in
 * Rust (crates/nuriteo-server/src/network_gateway/policy.rs); both are held to the cases in
 * tests/fixtures/network-gateway/policy.json.
 *
 * A rule is `target:ports`. The target is `public` (every address on the internet, by any name), a
 * host name, `*.` and a domain (names below it), or an address or CIDR block, IPv6 in brackets. The
 * ports are one, a range `8000-8010`, or `*`. Only an address or a block opens what is not public:
 * a name that resolves to a private address stays closed.
 */
import { canonicalIp, inPrefix, parseIp } from "./ip.ts";
import type { Ip } from "./ip.ts";

type Target =
  | { readonly kind: "public" }
  | { readonly kind: "host"; readonly name: string }
  | { readonly kind: "domain"; readonly suffix: string }
  | { readonly kind: "block"; readonly network: Ip; readonly length: number };

type Rule = { readonly target: Target; readonly first: number; readonly last: number };

export type GatewayRules = { readonly allow: readonly string[]; readonly deny?: readonly string[] };

export type GatewayPolicy = { readonly allow: readonly Rule[]; readonly deny: readonly Rule[] };

/** Why a destination is closed, for the log; the guest sees `EACCES` for each. */
export type Refusal = "denied" | "own-address" | "not-public" | "not-allowed";

/** Shorter blocks than these take in the internet and the private ranges at once: `public` says that better. */
const SHORTEST_V4 = 8;
const SHORTEST_V6 = 7;

const blocks = (list: readonly string[]): readonly { readonly network: Ip; readonly length: number }[] =>
  list.map((text) => {
    const block = parseBlock(text);
    if (block === undefined) throw new TypeError(`${text} is not a CIDR block`);
    return block;
  });

/** IPv4 that is not on the internet: IANA's special-purpose registry, multicast, and Azure's host address. */
const SPECIAL_V4 = blocks([
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "168.63.129.16/32",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3"
]);
/** Only 2000::/3 is global unicast; these are the parts of it that are not, or that carry an IPv4 address. */
const GLOBAL_V6 = blocks(["2000::/3"]);
const SPECIAL_V6 = blocks(["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]);

export function isPublicIp(address: Ip): boolean {
  const ip = canonicalIp(address);
  const within = ({ network, length }: { readonly network: Ip; readonly length: number }): boolean =>
    inPrefix(ip, network, length);
  return ip.byteLength === 4 ? !SPECIAL_V4.some(within) : GLOBAL_V6.some(within) && !SPECIAL_V6.some(within);
}

function parseBlock(text: string): { readonly network: Ip; readonly length: number } | undefined {
  const [address, length, more] = text.split("/");
  const ip = address === undefined ? undefined : parseIp(address);
  if (ip === undefined || more !== undefined) return undefined;
  const bits = ip.byteLength * 8;
  if (length === undefined) return { network: ip, length: bits };
  if (!/^\d{1,3}$/u.test(length) || Number(length) > bits) return undefined;
  return { network: ip, length: Number(length) };
}

/** A host name as rules and lookups compare it: lower case, no dot at the end; `undefined` when it is none. */
export function hostName(text: string): string | undefined {
  const name = text.toLowerCase().replace(/\.$/u, "");
  const valid =
    name.length > 0 &&
    name.length <= 253 &&
    name.split(".").every((label) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/u.test(label));
  return valid ? name : undefined;
}

function parseTarget(text: string): Target | undefined {
  if (text === "public") return { kind: "public" };
  const bracketed = /^\[(.*)\]$/u.exec(text)?.[1];
  const block = parseBlock(bracketed ?? text);
  if (block !== undefined) {
    const v6 = block.network.byteLength === 16;
    if (v6 !== (bracketed !== undefined)) return undefined;
    if (v6 && canonicalIp(block.network).byteLength === 4) return undefined;
    return block.length < (v6 ? SHORTEST_V6 : SHORTEST_V4) ? undefined : { kind: "block", ...block };
  }
  // Digits and dots that are no address are a mistyped one, not a name.
  if (bracketed !== undefined || /^[\d./]+$/u.test(text)) return undefined;
  const wildcard = text.startsWith("*.");
  const name = hostName(wildcard ? text.slice(2) : text);
  if (name === undefined || name !== (wildcard ? text.slice(2) : text)) return undefined;
  return wildcard ? { kind: "domain", suffix: `.${name}` } : { kind: "host", name };
}

function parsePorts(text: string): { readonly first: number; readonly last: number } | undefined {
  if (text === "*") return { first: 1, last: 65_535 };
  const range = /^(\d{1,5})(?:-(\d{1,5}))?$/u.exec(text);
  if (range === null) return undefined;
  const first = Number(range[1]);
  const last = Number(range[2] ?? range[1]);
  return first >= 1 && first <= last && last <= 65_535 ? { first, last } : undefined;
}

function parseRule(text: string): Rule {
  const colon = text.lastIndexOf(":");
  const target = parseTarget(text.slice(0, Math.max(colon, 0)));
  const ports = parsePorts(text.slice(colon + 1));
  if (target === undefined || ports === undefined)
    throw new TypeError(
      `network rule ${JSON.stringify(text)} is not target:ports, such as public:443, *.example.com:80, 192.168.1.0/24:5432 or [fd00::/8]:22`
    );
  return { target, ...ports };
}

/** @throws a `TypeError` naming the rule that does not parse. */
export function parseGatewayPolicy(rules: GatewayRules): GatewayPolicy {
  return { allow: rules.allow.map(parseRule), deny: (rules.deny ?? []).map(parseRule) };
}

const covers = (rule: Rule, port: number): boolean => port >= rule.first && port <= rule.last;

const inBlock = ({ target }: Rule, ip: Ip): boolean =>
  target.kind === "block" && inPrefix(ip, target.network, target.length);

const names = ({ target }: Rule, name: string): boolean =>
  target.kind === "host" ? target.name === name : target.kind === "domain" && name.endsWith(target.suffix);

const everyPort = (rule: Rule): boolean => rule.first === 1 && rule.last === 65_535;

/**
 * Whether the gateway looks `name` up at all: a lookup already tells the name's own server
 * something, so names no rule could open are not asked for. A denial counts here when it is for
 * every port.
 */
export function mayResolve(policy: GatewayPolicy, name: string): boolean {
  if (policy.deny.some((rule) => everyPort(rule) && names(rule, name))) return false;
  return policy.allow.some((rule) => rule.target.kind === "public" || names(rule, name));
}

/** Whether an address a lookup gave could be connected to on some port; the guest hears of no other. */
export function mayReveal(policy: GatewayPolicy, address: Ip): boolean {
  const ip = canonicalIp(address);
  if (
    policy.deny.some((rule) => everyPort(rule) && (rule.target.kind === "public" ? isPublicIp(ip) : inBlock(rule, ip)))
  )
    return false;
  return isPublicIp(ip) || policy.allow.some((rule) => inBlock(rule, ip));
}

/**
 * Whether the guest may reach `address` at `port`, asked with the address itself right before the
 * gateway connects to it. `known` are the names whose lookups in this session gave the address, and
 * `own` says it belongs to the gateway's machine.
 */
export function refuses(
  policy: GatewayPolicy,
  address: Ip,
  port: number,
  known: Iterable<string>,
  own: boolean
): Refusal | undefined {
  const ip = canonicalIp(address);
  const open = isPublicIp(ip);
  const found = [...known];
  const applies = (rule: Rule): boolean =>
    covers(rule, port) &&
    (inBlock(rule, ip) || (rule.target.kind === "public" && open) || found.some((name) => names(rule, name)));
  if (policy.deny.some(applies)) return "denied";
  if (policy.allow.some((rule) => covers(rule, port) && inBlock(rule, ip))) return undefined;
  if (own) return "own-address";
  if (!open) return "not-public";
  return policy.allow.some(applies) ? undefined : "not-allowed";
}
