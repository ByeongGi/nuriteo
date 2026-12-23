// cares_wrap without a network. getaddrinfo and getnameinfo answer as glibc does from the kernel's
// /etc/hosts on a host whose one interface is `lo`, and a name glibc would send to DNS fails as it
// does when no server answers. c-ares queries fail as they do offline. Every answer here was taken
// from Linux Node 24.17.0 in a container
// (test/net/udp-dns.test.ts compares them against Linux Node 26.15.1) with no network and the kernel's /etc files.
//
// When the host relays outbound connections (`bridge`), getaddrinfo gives such a name a synthetic
// address instead: the relay routes by the TLS server name or the Host header, never by address,
// so the address only has to be one no real host has. Reverse lookups of it name the host again.
import { isCallable } from "../builtins.ts";
import { UV_ERRORS } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { codedError } from "./errors.ts";
import { readText } from "./process.ts";
import { AsyncWrap, asResource } from "./async-wrap.ts";

const UV = new Map(UV_ERRORS.map(([name, code]) => [name, code]));
const uv = (name: string): number => UV.get(name) ?? -38;

const AI = { V4MAPPED: 0x8, ALL: 0x10, ADDRCONFIG: 0x20 } as const;
const DNS_ORDER = { VERBATIM: 0, IPV4_FIRST: 1, IPV6_FIRST: 2 } as const;
/** Node's own code for setServers while queries are pending (src/cares_wrap.h). */
const DNS_ESETSRVPENDING = -1000;

/** ares_strerror, indexed by ARES_* code. */
const ARES_MESSAGES = [
  "Successful completion",
  "DNS server returned answer with no data",
  "DNS server claims query was misformatted",
  "DNS server returned general failure",
  "Domain name not found",
  "DNS server does not implement requested operation",
  "DNS server refused query",
  "Misformatted DNS query",
  "Misformatted domain name",
  "Unsupported address family",
  "Misformatted DNS reply",
  "Could not contact DNS servers",
  "Timeout while contacting DNS servers",
  "End of file",
  "Error reading file",
  "Out of memory",
  "Channel is being destroyed",
  "Misformatted string",
  "Illegal flags specified",
  "Given hostname is not numeric",
  "Illegal hints flags specified",
  "c-ares library initialization not yet performed",
  "Error loading iphlpapi.dll",
  "Could not find GetNetworkParams function",
  "DNS query cancelled",
  "Invalid service name or number",
  "No DNS servers were configured"
];

/** The ChannelWrap query methods (QUERY_TYPES in src/cares_wrap.h); getHostByAddr is separate. */
const QUERIES = [
  "queryAny",
  "queryA",
  "queryAaaa",
  "queryCaa",
  "queryCname",
  "queryMx",
  "queryNaptr",
  "queryNs",
  "queryPtr",
  "querySrv",
  "querySoa",
  "queryTlsa",
  "queryTxt"
] as const;

/**
 * The code a query reports: ECONNREFUSED is c-ares's answer when no server can be reached.
 * ARES_ENOSERVER has no name in Node's ToErrorCodeString, so it reaches JS as UNKNOWN_ARES_ERROR.
 */
const QUERY_FAILURE = { unreachable: "ECONNREFUSED", noServers: "UNKNOWN_ARES_ERROR" } as const;

/** RFC 7686: c-ares refuses `.onion` names with ENOTFOUND before asking a server. */
const isOnion = (name: string): boolean => /(^|\.)onion\.?$/i.test(name);

type Address = { readonly text: string; readonly family: 4 | 6 };

/** `offline` answers as a host with only loopback; `bridge` as one whose outbound traffic the host relays. */
export type NetworkMode = "offline" | "bridge";

/** RFC 2544's benchmarking range 198.18.0.0/15 and a unique-local /64: no public host has these. */
const SYNTHETIC_V6_PREFIX = "fd6e:7572:6974:6f00";
const SYNTHETIC_NAMES = 4096;

/** FNV-1a over the lower-cased name: the same name gets the same address in every process. */
function fnv1a(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (const byte of new TextEncoder().encode(text.toLowerCase())) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash;
}

function syntheticAddresses(name: string): { readonly v4: Address; readonly v6: Address } {
  const low = fnv1a(name, 0x811c9dc5);
  const high = fnv1a(name, 0x1b873593);
  const v4 = `198.${18 + ((low >>> 16) & 1)}.${(low >>> 8) & 0xff}.${low & 0xff}`;
  const words = [high >>> 16, high & 0xffff, low >>> 16, low & 0xffff].map((word) => word.toString(16));
  return {
    v4: { text: v4, family: 4 },
    v6: { text: ntop6(pton6(`${SYNTHETIC_V6_PREFIX}:${words.join(":")}`) ?? new Uint8Array(16)), family: 6 }
  };
}
type HostLine = { readonly address: Address; readonly names: readonly string[] };
type Lookup = { readonly status: 0; readonly addresses: readonly Address[] } | { readonly status: number };

const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const DOTTED_QUAD = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);

/** inet_pton(AF_INET): four decimal octets, no leading zeros. */
function pton4(text: string): Uint8Array | undefined {
  return DOTTED_QUAD.test(text) ? Uint8Array.from(text.split("."), Number) : undefined;
}

/** uv_inet_pton(AF_INET6): a `%zone` suffix is ignored. */
function pton6(text: string): Uint8Array | undefined {
  const bare = text.split("%", 1)[0] ?? "";
  const halves = bare.split("::");
  if (halves.length > 2) return undefined;
  const words = (half: string | undefined): number[] | undefined => {
    if (half === undefined || half === "") return [];
    const out: number[] = [];
    const parts = half.split(":");
    for (const [at, part] of parts.entries()) {
      const quad = at === parts.length - 1 ? pton4(part) : undefined;
      if (quad !== undefined) out.push(((quad[0] ?? 0) << 8) | (quad[1] ?? 0), ((quad[2] ?? 0) << 8) | (quad[3] ?? 0));
      else if (/^[0-9a-f]{1,4}$/i.test(part)) out.push(Number.parseInt(part, 16));
      else return undefined;
    }
    return out;
  };
  const head = words(halves[0]);
  const tail = words(halves[1]);
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = [...head, ...Array<number>(missing).fill(0), ...tail];
  return Uint8Array.from(all.flatMap((word) => [word >> 8, word & 0xff]));
}

/** libuv's inet_ntop6: the longest run of two or more zero words collapses; v4-mapped and v4-compatible forms keep a dotted quad. */
function ntop6(bytes: Uint8Array): string {
  const words = Array.from({ length: 8 }, (_value, at) => ((bytes[at * 2] ?? 0) << 8) | (bytes[at * 2 + 1] ?? 0));
  let best = { at: -1, length: 0 };
  for (let at = 0; at < 8;) {
    let end = at;
    while (end < 8 && words[end] === 0) end += 1;
    if (end - at > best.length) best = { at, length: end - at };
    at = end === at ? at + 1 : end;
  }
  if (best.length < 2) best = { at: -1, length: 0 };
  const quad = bytes.subarray(12, 16).join(".");
  if (best.at === 0 && best.length === 6) return `::${quad}`;
  if (best.at === 0 && best.length === 5 && words[5] === 0xffff) return `::ffff:${quad}`;
  const hex = words.map((word) => word.toString(16));
  if (best.at < 0) return hex.join(":");
  return `${hex.slice(0, best.at).join(":")}::${hex.slice(best.at + best.length).join(":")}`;
}

/** inet_pton then inet_ntop, IPv4 first, as CanonicalizeIP tries them. */
function parseIP(text: string): Address | undefined {
  const v4 = pton4(text);
  if (v4 !== undefined) return { text: v4.join("."), family: 4 };
  const v6 = pton6(text);
  return v6 === undefined ? undefined : { text: ntop6(v6), family: 6 };
}

/** inet_aton, which glibc's getaddrinfo applies to names: `127.1`, `0x7f000001`, and octal parts. */
function inetAton(text: string): string | undefined {
  const parts = text.split(".");
  if (parts.length > 4) return undefined;
  const values = parts.map((part) =>
    /^0x[0-9a-f]+$/i.test(part)
      ? Number.parseInt(part.slice(2), 16)
      : /^0[0-7]*$/.test(part)
        ? Number.parseInt(part, 8)
        : /^[1-9]\d*$/.test(part)
          ? Number(part)
          : Number.NaN
  );
  const last = values.pop();
  if (last === undefined || Number.isNaN(last) || values.some((value) => Number.isNaN(value) || value > 255))
    return undefined;
  if (last >= 2 ** (8 * (4 - values.length))) return undefined;
  let word = last;
  values.forEach((value, at) => (word += value * 2 ** (8 * (3 - at))));
  return [24, 16, 8, 0].map((shift) => Math.floor(word / 2 ** shift) % 256).join(".");
}

/** res_hnok: a name glibc would send to DNS. Anything else fails without asking (EAI_NONAME). */
function sendableName(name: string): boolean {
  const labels = (name.endsWith(".") ? name.slice(0, -1) : name).split(".");
  return labels.every((label) => /^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/.test(label));
}

function parseHosts(text: string): HostLine[] {
  return text.split("\n").flatMap((line) => {
    const [first, ...names] = (line.split("#")[0] ?? "").trim().split(/\s+/);
    const address = first === undefined ? undefined : parseIP(first);
    return address === undefined || names.length === 0 ? [] : [{ address, names }];
  });
}

const LOOPBACK_V4: Address = { text: "127.0.0.1", family: 4 };
const mapped = (address: Address): Address => ({ text: `::ffff:${address.text}`, family: 6 });

/** glibc's default RFC 3484 precedence; with only `lo` up every destination is reachable and this decides the order. */
function precedence(address: Address): number {
  if (address.family === 4 || address.text.startsWith("::ffff:")) return 10;
  if (address.text === "::1") return 50;
  if (/^2002:/i.test(address.text)) return 30;
  return 40;
}

function ordered(addresses: readonly Address[], order: number): Address[] {
  const v4 = addresses.filter((a) => a.family === 4);
  const v6 = addresses.filter((a) => a.family === 6);
  if (order === DNS_ORDER.IPV4_FIRST) return [...v4, ...v6];
  if (order === DNS_ORDER.IPV6_FIRST) return [...v6, ...v4];
  return [...addresses];
}

export function caresBinding(rt: Runtime, network: NetworkMode = "offline"): BindingObject {
  const { loop } = rt;
  /** Synthetic address to name, most recent last, for reverse lookups; bounded. */
  const synthesized = new Map<string, string>();
  const remember = (address: Address, name: string): void => {
    synthesized.delete(address.text);
    synthesized.set(address.text, name);
    if (synthesized.size > SYNTHETIC_NAMES) synthesized.delete(synthesized.keys().next().value ?? "");
  };
  /** A name sent to DNS, answered for the relay; AI_ADDRCONFIG passes, since the relay is an outbound route for both families. */
  const bridged = (hostname: string, family: number, hints: number): Lookup => {
    const { v4, v6 } = syntheticAddresses(hostname);
    remember(v4, hostname);
    remember(v6, hostname);
    if (family === 4) return { status: 0, addresses: [v4] };
    if (family === 6) return { status: 0, addresses: hints & AI.V4MAPPED && hints & AI.ALL ? [v6, mapped(v4)] : [v6] };
    return { status: 0, addresses: [v4, v6] };
  };
  const hosts = (): HostLine[] => parseHosts(readText(rt, "/etc/hosts") ?? "");
  /** ada::idna::to_ascii, which GetAddrInfo applies first; a name it rejects becomes empty. */
  const toAscii = (name: string): string => {
    if (/^[\x00-\x7f]*$/.test(name)) return name;
    try {
      return new rt.host.URL(`ws://${name}`).hostname;
    } catch {
      return "";
    }
  };
  let fastBuffer: (new (buffer: ArrayBufferLike, offset: number, length: number) => Uint8Array) | undefined;

  const complete = (request: object, args: readonly unknown[]): void => {
    loop.post(() =>
      loop.callback(asResource(request), () => {
        const oncomplete: unknown = Reflect.get(request, "oncomplete");
        if (isCallable(oncomplete)) Reflect.apply(oncomplete, request, [...args]);
      })
    );
  };

  /** glibc's files backend: AF_INET reads `::1` lines as 127.0.0.1; AF_INET6 maps IPv4 lines only under AI_V4MAPPED. */
  function fromHosts(name: string, family: number, hints: number): Address[] {
    const wanted = name.toLowerCase();
    const found = hosts()
      .filter((line) => line.names.some((alias) => alias.toLowerCase() === wanted))
      .map((line) => line.address);
    if (family === 4) return found.flatMap((a) => (a.family === 4 ? [a] : a.text === "::1" ? [LOOPBACK_V4] : []));
    if (family === 6) {
      const v6 = found.filter((a) => a.family === 6);
      if (!(hints & AI.V4MAPPED) || (v6.length > 0 && !(hints & AI.ALL))) return v6;
      return [...v6, ...found.filter((a) => a.family === 4).map(mapped)];
    }
    return found.sort((a, b) => precedence(b) - precedence(a));
  }

  function resolve(hostname: string, family: number, hints: number): Lookup {
    // AI_ADDRCONFIG does not count loopback, and loopback is all there is: a named family finds nothing.
    if (hints & AI.ADDRCONFIG && family !== 0 && network === "offline") return { status: uv("EAI_NONAME") };
    const v4 = inetAton(hostname);
    if (v4 !== undefined) {
      if (family !== 6) return { status: 0, addresses: [{ text: v4, family: 4 }] };
      return hints & AI.V4MAPPED
        ? { status: 0, addresses: [mapped({ text: v4, family: 4 })] }
        : { status: uv("EAI_ADDRFAMILY") };
    }
    const v6 = pton6(hostname);
    if (v6 !== undefined) {
      const zone = hostname.includes("%") ? hostname.slice(hostname.indexOf("%")) : "";
      return family === 4
        ? { status: uv("EAI_ADDRFAMILY") }
        : { status: 0, addresses: [{ text: ntop6(v6) + zone, family: 6 }] };
    }
    const found = fromHosts(hostname, family, hints);
    if (found.length > 0) return { status: 0, addresses: found };
    if (!sendableName(hostname)) return { status: uv("EAI_NONAME") };
    return network === "bridge" && hostname.includes(".")
      ? bridged(hostname.replace(/\.$/, "").toLowerCase(), family, hints)
      : { status: uv("EAI_AGAIN") };
  }

  class GetAddrInfoReqWrap extends AsyncWrap {
    oncomplete: unknown = undefined;
  }
  class GetNameInfoReqWrap extends AsyncWrap {
    oncomplete: unknown = undefined;
  }
  class QueryReqWrap extends AsyncWrap {
    oncomplete: unknown = undefined;
  }

  /** A c-ares channel whose servers never answer. Reverse lookups still read the hosts file first, as c-ares does. */
  class ChannelWrap {
    #servers: [string, number][];
    readonly #pending = new Set<object>();

    constructor(_timeout: number, _tries: number, _maxTimeout: number) {
      this.#servers = (readText(rt, "/etc/resolv.conf") ?? "").split("\n").flatMap((line): [string, number][] => {
        const [key, value] = line.trim().split(/\s+/);
        const address = key === "nameserver" && value !== undefined ? parseIP(value) : undefined;
        return address === undefined ? [] : [[address.text, 53]];
      });
      // c-ares falls back to a server on loopback when resolv.conf names none.
      if (this.#servers.length === 0) this.#servers = [["127.0.0.1", 53]];
    }

    getServers(): [string, number][] {
      return this.#servers.map(([address, port]) => [address, port]);
    }

    setServers(servers: readonly (readonly [number, string, number])[]): number {
      if (this.#pending.size > 0) return DNS_ESETSRVPENDING;
      this.#servers = servers.map(([, address, port]) => [address, port]);
      return 0;
    }

    /** SetLocalAddress: one address, or one of each family. The channel never sends, so nothing is kept. */
    setLocalAddress(first: string, second?: string): void {
      const familyOf = (ip: string): 4 | 6 => {
        const family = pton4(ip) !== undefined ? 4 : pton6(ip) !== undefined ? 6 : undefined;
        if (family === undefined) throw codedError(TypeError, "ERR_INVALID_ARG_VALUE", "Invalid IP address.");
        return family;
      };
      const family = familyOf(first);
      if (second !== undefined && familyOf(second) === family)
        throw codedError(TypeError, "ERR_INVALID_ARG_VALUE", `Cannot specify two IPv${family} addresses.`);
    }

    cancel(): void {
      for (const request of this.#pending) this.#finish(request, ["ECANCELLED"]);
    }

    /** c-ares answers from the hosts file, merging lines that share a name, else an address; a miss ends as ENOTFOUND once the servers fail. */
    getHostByAddr(request: object, address: string): number {
      const ip = parseIP(address);
      const entries: { ips: string[]; names: string[] }[] = [];
      for (const line of hosts()) {
        const lower = new Set(line.names.map((name) => name.toLowerCase()));
        const entry =
          entries.find((e) => e.names.some((name) => lower.has(name.toLowerCase()))) ??
          entries.find((e) => e.ips.includes(line.address.text));
        if (entry === undefined) {
          entries.push({ ips: [line.address.text], names: [...line.names] });
          continue;
        }
        if (!entry.ips.includes(line.address.text)) entry.ips.push(line.address.text);
        for (const name of line.names)
          if (!entry.names.some((known) => known.toLowerCase() === name.toLowerCase())) entry.names.push(name);
      }
      const entry = ip === undefined ? undefined : entries.find((e) => e.ips.includes(ip.text));
      const name = ip === undefined ? undefined : synthesized.get(ip.text);
      this.#start(
        request,
        entry !== undefined ? [0, entry.names.slice(1)] : name !== undefined ? [0, [name]] : ["ENOTFOUND"]
      );
      return 0;
    }

    #queryFailure(): string {
      return this.#servers.length === 0 ? QUERY_FAILURE.noServers : QUERY_FAILURE.unreachable;
    }

    #start(request: object, args: readonly unknown[]): void {
      this.#pending.add(request);
      loop.post(() => {
        if (this.#pending.has(request)) this.#finish(request, args);
      });
    }

    #finish(request: object, args: readonly unknown[]): void {
      this.#pending.delete(request);
      loop.callback(asResource(request), () => {
        const oncomplete: unknown = Reflect.get(request, "oncomplete");
        if (isCallable(oncomplete)) Reflect.apply(oncomplete, request, [...args]);
      });
    }

    static {
      for (const name of QUERIES) {
        Object.defineProperty(ChannelWrap.prototype, name, {
          value(this: ChannelWrap, request: object, query: string): number {
            this.#start(request, [isOnion(query) ? "ENOTFOUND" : this.#queryFailure()]);
            return 0;
          },
          writable: true,
          configurable: true
        });
      }
    }
  }

  return {
    AF_INET: 2,
    AF_INET6: 10,
    AF_UNSPEC: 0,
    AI_ADDRCONFIG: AI.ADDRCONFIG,
    AI_ALL: AI.ALL,
    AI_V4MAPPED: AI.V4MAPPED,
    DNS_ORDER_VERBATIM: DNS_ORDER.VERBATIM,
    DNS_ORDER_IPV4_FIRST: DNS_ORDER.IPV4_FIRST,
    DNS_ORDER_IPV6_FIRST: DNS_ORDER.IPV6_FIRST,
    GetAddrInfoReqWrap,
    GetNameInfoReqWrap,
    QueryReqWrap,
    ChannelWrap,
    getaddrinfo(request: object, hostname: string, family: number, hints: number, order: number): number {
      const result = resolve(toAscii(hostname), family, hints);
      complete(
        request,
        "addresses" in result ? [0, ordered(result.addresses, order).map((a) => a.text)] : [result.status, null]
      );
      return 0;
    },
    /** getnameinfo with NI_NAMEREQD: the first hosts line holding the address, else the resolver's EAI_AGAIN. The kernel has no /etc/services, so the service stays numeric. */
    getnameinfo(request: object, address: string, port: number): number {
      const ip = parseIP(address);
      const line = ip === undefined ? undefined : hosts().find((entry) => entry.address.text === ip.text);
      const name = line?.names[0] ?? (ip === undefined ? undefined : synthesized.get(ip.text));
      complete(request, name === undefined ? [uv("EAI_AGAIN"), null, null] : [0, name, String(port)]);
      return 0;
    },
    canonicalizeIP: (ip: string): string | undefined => parseIP(ip)?.text,
    convertIpv6StringToBuffer(ip: string): Uint8Array {
      const bytes = pton6(ip);
      if (bytes === undefined) throw new Error("Invalid IPv6 address");
      fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as typeof fastBuffer;
      if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
      return new fastBuffer(bytes.buffer, 0, bytes.byteLength);
    },
    strerror: (code: number): string =>
      code === DNS_ESETSRVPENDING ? "There are pending queries." : (ARES_MESSAGES[code] ?? "unknown")
  };
}
