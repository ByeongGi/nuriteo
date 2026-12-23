// udp_wrap over the kernel's UDP sockets, which reach loopback only. Multicast options the kernel
// lacks are answered here with what Linux gives on a host whose one interface is `lo`.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { encodeSockaddr, intOption, readIntOption } from "../../../protocol/src/sys/socket.ts";
import type { SockAddr } from "../../../protocol/src/sys/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";

import { isCallable } from "../builtins.ts";
import { UV_ERRORS } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { bytesOf } from "./buffer.ts";
import { AsyncWrap, asResource } from "./async-wrap.ts";

const { epoll: EPOLL, socket: SO } = SYSCALL_FLAGS;
/** libuv reads at most this many datagrams per readiness report (uv__udp_recvmsg). */
const READS_PER_WAKE = 32;
const RECV_SIZE = 64 * 1024;
const UV = Object.fromEntries(UV_ERRORS.map(([name, code]) => [name, code]));
const uv = (name: string): number => UV[name] ?? -38;
const EAGAIN = 11;
const MAX_TTL = 255;

/** uv_udp_flags (include/uv.h). */
const FLAG = { IPV6ONLY: 1, REUSEADDR: 4, LINUX_RECVERR: 32, REUSEPORT: 64 } as const;

type Family = "inet" | "inet6";
type IpAddr = Exclude<SockAddr, { readonly family: "unix" }>;

/** The request Node's dgram creates per send; `oncomplete(status, bytes)` runs only when it asked for a callback. */
class SendWrap extends AsyncWrap {
  oncomplete: unknown = undefined;
}

type PendingSend = {
  readonly name: SockAddr | null;
  readonly iov: readonly Uint8Array[];
  readonly size: number;
  readonly request: object;
  readonly wantsCallback: boolean;
};

/** The address `bind` last asked for, kept so `disconnect` can rebuild the socket as Linux leaves it. */
type BoundRequest = { readonly addr: IpAddr; readonly flags: number };

/** Parses an address the way uv_ip4_addr and uv_ip6_addr do, or returns undefined (UV_EINVAL). A zone is if_nametoindex's: `lo` is 1, anything else 0. */
function parseAddress(family: Family, text: string, port: number): IpAddr | undefined {
  const [address = "", zone] = family === "inet6" ? text.split("%", 2) : [text];
  const scopeId = zone === "lo" ? 1 : 0;
  const addr: IpAddr = family === "inet" ? { family, address, port } : { family, address, port, scopeId };
  try {
    encodeSockaddr(addr);
    return addr;
  } catch {
    return undefined;
  }
}

/** `Uint32Value`, as DoBind and DoConnect read their numbers: `bind(callback)` hands dgram's callback in as the port, which reads as 0. */
const toUint32 = (value: unknown): number => Number(value) >>> 0;
/** sockaddr_for_family keeps the low 16 bits of the port. */
const toPort = (value: unknown): number => toUint32(value) & 0xffff;

/** AddressToJS (src/tcp_wrap.cc): what rinfo, getsockname, and getpeername report. */
function addressToJS(addr: SockAddr, into: Record<string, unknown> = {}): Record<string, unknown> {
  if (addr.family === "unix") return into;
  into["address"] = addr.address;
  into["family"] = addr.family === "inet" ? "IPv4" : "IPv6";
  into["port"] = addr.port;
  return into;
}

function isLoopback(addr: IpAddr): boolean {
  return addr.family === "inet"
    ? addr.address.startsWith("127.")
    : addr.address === "::1" || addr.address.startsWith("::ffff:127.");
}

const isMulticast = (addr: IpAddr): boolean =>
  addr.family === "inet" ? Number(addr.address.split(".")[0]) >> 4 === 14 : addr.address.toLowerCase().startsWith("ff");

/** Runs a syscall and returns 0, or the negative uv errno it failed with. */
function status(call: () => unknown): number {
  try {
    call();
    return 0;
  } catch (error) {
    if (error instanceof SyscallError) return -error.errno;
    throw error;
  }
}

export function udpBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  const { loop } = rt;
  /** Node's test-only `--test-udp-no-try-send`: every send queues, as UDPWrap::Send skips uv_udp_try_send. */
  const trySend = rt.config.options.get("--test-udp-no-try-send") !== true;
  let fastBuffer: (new (buffer: ArrayBufferLike, offset: number, length: number) => Uint8Array) | undefined;
  const toBuffer = (bytes: Uint8Array): Uint8Array => {
    fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as typeof fastBuffer;
    if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
    const owned = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(owned).set(bytes);
    return new fastBuffer(owned, 0, owned.byteLength);
  };
  const messageOf = (code: number): string =>
    UV_ERRORS.find(([, value]) => value === code)?.[2] ?? `Unknown system error ${code}`;
  const nameOf = (code: number): string =>
    UV_ERRORS.find(([, value]) => value === code)?.[0] ?? `Unknown system error ${code}`;

  /** A uv_udp_t: the socket appears on the first bind, connect, send, or recvStart, as libuv defers it. */
  class UDP extends AsyncWrap {
    onmessage: unknown = undefined;
    #fd = -1;
    #family: Family = "inet";
    #bound: BoundRequest | undefined;
    #connected = false;
    #reading = false;
    #refed = true;
    #closed = false;
    #queue: PendingSend[] = [];
    #memberships = new Set<string>();
    #watched = 0;
    readonly #ready = (ready: number): void => {
      if (ready & (EPOLL.EPOLLOUT | EPOLL.EPOLLERR) && this.#queue.length > 0) this.#flush();
      if (ready & (EPOLL.EPOLLIN | EPOLL.EPOLLERR) && this.#reading) this.#receive();
    };

    get fd(): number {
      return this.#fd < 0 ? uv("EBADF") : this.#fd;
    }

    open(fd: number): number {
      if (this.#fd >= 0) return uv("EBUSY");
      let addr: SockAddr;
      try {
        addr = sys.getsockname(fd);
      } catch (error) {
        if (error instanceof SyscallError) return -error.errno;
        throw error;
      }
      this.#fd = fd;
      this.#family = addr.family === "inet6" ? "inet6" : "inet";
      return status(() => this.#nonblocking());
    }

    bind(address: string, port: unknown, flags: unknown): number {
      return this.#bind("inet", address, toPort(port), toUint32(flags));
    }

    bind6(address: string, port: unknown, flags: unknown): number {
      return this.#bind("inet6", address, toPort(port), toUint32(flags));
    }

    connect(address: string, port: unknown): number {
      return this.#connect("inet", address, toPort(port));
    }

    connect6(address: string, port: unknown): number {
      return this.#connect("inet6", address, toPort(port));
    }

    disconnect(): number {
      if (!this.#connected) return uv("ENOTCONN");
      const result = this.#reopen();
      if (result === 0) this.#connected = false;
      return result;
    }

    send(request: object, list: readonly ArrayBufferView[], count: number, ...rest: unknown[]): number {
      return this.#send("inet", request, list, count, rest);
    }

    send6(request: object, list: readonly ArrayBufferView[], count: number, ...rest: unknown[]): number {
      return this.#send("inet6", request, list, count, rest);
    }

    recvStart(): number {
      if (this.#closed) return uv("EBADF");
      const bound = this.#ensureSocket("inet", 0);
      if (bound !== 0) return bound;
      this.#reading = true;
      this.#update();
      return 0;
    }

    recvStop(): number {
      if (this.#closed) return uv("EBADF");
      this.#reading = false;
      this.#update();
      return 0;
    }

    getsockname(out: Record<string, unknown>): number {
      return this.#name(out, (fd) => sys.getsockname(fd));
    }

    getpeername(out: Record<string, unknown>): number {
      return this.#name(out, (fd) => sys.getpeername(fd));
    }

    setBroadcast(on: number): number {
      return this.#withFd((fd) => sys.setsockopt(fd, SO.SOL_SOCKET, SO.SO_BROADCAST, intOption(on)));
    }

    /**
     * IPv4 goes to the kernel's IP_TTL. The kernel has no IPV6_UNICAST_HOPS, and nothing leaves
     * loopback for a hop limit to matter, so IPv6 takes the value as Linux would and drops it.
     */
    setTTL(ttl: number): number {
      if (ttl < 1 || ttl > MAX_TTL) return uv("EINVAL");
      if (this.#family === "inet6") return this.#withFd(() => undefined);
      return this.#withFd((fd) => sys.setsockopt(fd, SO.IPPROTO_IP, SO.IP_TTL, intOption(ttl)));
    }

    /** The kernel has no multicast options; Linux accepts these on `lo` and they change nothing there. */
    setMulticastTTL(ttl: number): number {
      if (ttl < 0 || ttl > MAX_TTL) return uv("EINVAL");
      return this.#withFd(() => undefined);
    }

    setMulticastLoopback(on: number): number {
      if (on < 0 || on > MAX_TTL) return uv("EINVAL");
      return this.#withFd(() => undefined);
    }

    /** Linux takes `lo`'s address or the wildcard; any other IPv4 address is not local. */
    setMulticastInterface(iface: string): number {
      const v4 = parseAddress("inet", iface, 0);
      if (v4 === undefined && parseAddress("inet6", iface, 0) === undefined) return uv("EINVAL");
      if (this.#fd < 0) return uv("EBADF");
      return v4 !== undefined && v4.address !== "0.0.0.0" && !isLoopback(v4) ? uv("EADDRNOTAVAIL") : 0;
    }

    addMembership(group: string, iface: unknown): number {
      return this.#membership(group, iface, true);
    }

    dropMembership(group: string, iface: unknown): number {
      return this.#membership(group, iface, false);
    }

    addSourceSpecificMembership(_source: string, group: string, iface: unknown): number {
      return this.#membership(group, iface, true);
    }

    dropSourceSpecificMembership(_source: string, group: string, iface: unknown): number {
      return this.#membership(group, iface, false);
    }

    /** uv_recv_buffer_size / uv_send_buffer_size: 0 reads the size, anything else sets it. */
    bufferSize(size: number, isRecv: boolean, ctx: Record<string, unknown>): number | undefined {
      const syscall = isRecv ? "uv_recv_buffer_size" : "uv_send_buffer_size";
      const option = isRecv ? SO.SO_RCVBUF : SO.SO_SNDBUF;
      let err = size > 0x7fffffff ? uv("EINVAL") : this.#fd < 0 ? uv("EBADF") : 0;
      let value = size;
      if (err === 0) {
        err = status(() => {
          if (size === 0) value = readIntOption(sys.getsockopt(this.#fd, SO.SOL_SOCKET, option, 4));
          else sys.setsockopt(this.#fd, SO.SOL_SOCKET, option, intOption(size));
        });
      }
      if (err === 0) return value;
      Object.assign(ctx, { errno: err, code: nameOf(err), message: messageOf(err), syscall });
      return undefined;
    }

    getSendQueueSize(): number {
      return this.#queue.reduce((sum, send) => sum + send.size, 0);
    }

    getSendQueueCount(): number {
      return this.#queue.length;
    }

    ref(): void {
      this.#refed = true;
      this.#update();
    }

    unref(): void {
      this.#refed = false;
      this.#update();
    }

    hasRef(): boolean {
      return this.#refed;
    }

    getAsyncId(): number {
      return -1;
    }

    close(callback?: unknown): void {
      if (this.#closed) return;
      this.#closed = true;
      this.#reading = false;
      for (const send of this.#queue.splice(0)) this.#complete(send, uv("ECANCELED"));
      this.#update();
      if (this.#fd >= 0) status(() => sys.close(this.#fd));
      if (isCallable(callback)) loop.post(() => loop.callback(this, () => callback.call(this)));
    }

    #nonblocking(): void {
      const F = SYSCALL_FLAGS.fcntl;
      const flags = sys.fcntl(this.#fd, F.F_GETFL, 0);
      sys.fcntl(this.#fd, F.F_SETFL, flags | SYSCALL_FLAGS.open.O_NONBLOCK);
    }

    /** uv__udp_maybe_deferred_bind: a socket bound to the wildcard of `family` if there is none yet. */
    #ensureSocket(family: Family, flags: number): number {
      if (this.#fd >= 0) return 0;
      return this.#bind(family, family === "inet" ? "0.0.0.0" : "::", 0, flags);
    }

    #bind(family: Family, address: string, port: number, flags: number): number {
      if (this.#closed) return uv("EBADF");
      if ((flags & ~(FLAG.IPV6ONLY | FLAG.REUSEADDR | FLAG.REUSEPORT | FLAG.LINUX_RECVERR)) !== 0) return uv("EINVAL");
      if (flags & FLAG.IPV6ONLY && family !== "inet6") return uv("EINVAL");
      const addr = parseAddress(family, address, port);
      if (addr === undefined) return uv("EINVAL");
      if (this.#fd < 0) {
        const created = status(() => {
          this.#fd = sys.socket(
            family === "inet" ? SO.AF_INET : SO.AF_INET6,
            SO.SOCK_DGRAM | SO.SOCK_NONBLOCK | SO.SOCK_CLOEXEC,
            0
          );
        });
        if (created !== 0) return created;
        this.#family = family;
      }
      const err = status(() => {
        if (flags & FLAG.REUSEADDR) sys.setsockopt(this.#fd, SO.SOL_SOCKET, SO.SO_REUSEADDR, intOption(1));
        if (flags & FLAG.REUSEPORT) sys.setsockopt(this.#fd, SO.SOL_SOCKET, SO.SO_REUSEPORT, intOption(1));
        if (family === "inet6")
          sys.setsockopt(this.#fd, SO.IPPROTO_IPV6, SO.IPV6_V6ONLY, intOption((flags & FLAG.IPV6ONLY) !== 0));
        sys.bind(this.#fd, addr);
      });
      // A socket of one family bound to the other's address: Linux says EAFNOSUPPORT, libuv EINVAL.
      if (err === uv("EAFNOSUPPORT")) return uv("EINVAL");
      if (err === 0) this.#bound = { addr, flags };
      return err;
    }

    #connect(family: Family, address: string, port: number): number {
      if (this.#connected) return uv("EISCONN");
      const addr = parseAddress(family, address, port);
      if (addr === undefined) return uv("EINVAL");
      const bound = this.#ensureSocket(family, 0);
      if (bound !== 0) return bound;
      const err = status(() => sys.connect(this.#fd, addr));
      if (err === 0) this.#connected = true;
      return err;
    }

    /**
     * Linux disconnects with connect(AF_UNSPEC), which the protocol's SockAddr cannot carry. A
     * fresh socket takes the old one's descriptor instead, bound again only where Linux keeps the
     * binding: a bind that named an address or a port. Datagrams queued on the old socket are lost.
     */
    #reopen(): number {
      const old = this.#fd;
      const wasReading = this.#reading;
      this.#reading = false;
      this.#update();
      const bound = this.#bound;
      const keep = bound !== undefined && (bound.addr.port !== 0 || !/^(0\.0\.0\.0|::)$/.test(bound.addr.address));
      const err = status(() => {
        const fresh = sys.socket(
          this.#family === "inet" ? SO.AF_INET : SO.AF_INET6,
          SO.SOCK_DGRAM | SO.SOCK_NONBLOCK | SO.SOCK_CLOEXEC,
          0
        );
        sys.dup3(fresh, old, SYSCALL_FLAGS.open.O_CLOEXEC);
        sys.close(fresh);
        if (keep && bound !== undefined) {
          if (bound.flags & FLAG.REUSEADDR) sys.setsockopt(old, SO.SOL_SOCKET, SO.SO_REUSEADDR, intOption(1));
          if (bound.flags & FLAG.REUSEPORT) sys.setsockopt(old, SO.SOL_SOCKET, SO.SO_REUSEPORT, intOption(1));
          if (this.#family === "inet6")
            sys.setsockopt(old, SO.IPPROTO_IPV6, SO.IPV6_V6ONLY, intOption((bound.flags & FLAG.IPV6ONLY) !== 0));
          sys.bind(old, bound.addr);
        }
      });
      if (!keep) this.#bound = undefined;
      this.#reading = wasReading;
      this.#update();
      return err;
    }

    #send(
      family: Family,
      request: object,
      list: readonly ArrayBufferView[],
      count: number,
      rest: readonly unknown[]
    ): number {
      if (this.#closed) return uv("EBADF");
      const iov = list.slice(0, count).map((chunk) => bytesOf(chunk));
      const size = iov.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      let name: SockAddr | null = null;
      let wantsCallback: boolean;
      if (rest.length === 3) {
        const [port, address, callback] = rest;
        const addr = parseAddress(family, String(address), Number(port));
        if (addr === undefined) return uv("EINVAL");
        name = addr;
        wantsCallback = callback === true;
        const bound = this.#ensureSocket(family, 0);
        if (bound !== 0) return bound;
      } else {
        wantsCallback = rest[0] === true;
        if (this.#fd < 0) return uv("EDESTADDRREQ");
      }
      const send: PendingSend = { name, iov, size, request, wantsCallback };
      if (trySend && this.#queue.length === 0) {
        const err = this.#trySend(send);
        if (err === 0) return size + 1;
        if (err !== -EAGAIN) return err;
      }
      this.#queue.push(send);
      this.#update();
      return 0;
    }

    #trySend(send: PendingSend): number {
      return status(() => sys.sendmsg(this.#fd, { name: send.name, iov: send.iov }, SO.MSG_NOSIGNAL));
    }

    #flush(): void {
      for (let head = this.#queue[0]; head !== undefined; head = this.#queue[0]) {
        const err = this.#trySend(head);
        if (err === -EAGAIN) break;
        this.#queue.shift();
        this.#complete(head, err);
      }
      this.#update();
    }

    #complete(send: PendingSend, err: number): void {
      if (!send.wantsCallback) return;
      loop.post(() =>
        loop.callback(asResource(send.request), () => {
          const oncomplete: unknown = Reflect.get(send.request, "oncomplete");
          if (isCallable(oncomplete)) Reflect.apply(oncomplete, send.request, [err, send.size]);
        })
      );
    }

    #receive(): void {
      for (let n = 0; n < READS_PER_WAKE && this.#reading && !this.#closed; n += 1) {
        let datagram: { buf: Uint8Array; src_addr: SockAddr | null };
        try {
          datagram = sys.recvfrom(this.#fd, RECV_SIZE, 0);
        } catch (error) {
          if (!(error instanceof SyscallError)) throw error;
          if (error.errno !== EAGAIN) this.#deliver([-error.errno, this, undefined, undefined]);
          return;
        }
        const { buf, src_addr } = datagram;
        if (src_addr === null) continue;
        this.#deliver([buf.byteLength, this, toBuffer(buf), addressToJS(src_addr)]);
      }
    }

    #deliver(args: unknown[]): void {
      loop.callback(this, () => {
        const onmessage = this.onmessage;
        if (isCallable(onmessage)) Reflect.apply(onmessage, this, args);
      });
    }

    #name(out: Record<string, unknown>, read: (fd: number) => SockAddr): number {
      if (this.#fd < 0) return uv("EBADF");
      return status(() => addressToJS(read(this.#fd), out));
    }

    #withFd(apply: (fd: number) => void): number {
      if (this.#fd < 0) return uv("EBADF");
      return status(() => apply(this.#fd));
    }

    /**
     * uv_udp_set_membership on a host whose only interface is `lo`: the wildcard interface has no
     * multicast route (ENODEV), `lo` joins, and leaving a group not joined is EADDRNOTAVAIL.
     */
    #membership(group: string, iface: unknown, join: boolean): number {
      const family: Family | undefined =
        parseAddress("inet", group, 0) !== undefined
          ? "inet"
          : parseAddress("inet6", group, 0) !== undefined
            ? "inet6"
            : undefined;
      if (family === undefined) return uv("EINVAL");
      const bound = this.#ensureSocket(family, FLAG.REUSEADDR);
      if (bound !== 0) return bound;
      const groupAddr = parseAddress(family, group, 0);
      if (groupAddr === undefined || !isMulticast(groupAddr)) return uv("EINVAL");
      const ifaceText = typeof iface === "string" ? iface : undefined;
      if (ifaceText === undefined) return uv("ENODEV");
      const ifaceAddr = parseAddress(family, ifaceText, 0);
      if (ifaceAddr === undefined) return uv("EINVAL");
      const onLo = ifaceAddr.family === "inet" ? isLoopback(ifaceAddr) : ifaceAddr.scopeId === 1;
      if (!onLo) return uv("ENODEV");
      const key = `${group}%${ifaceText}`;
      if (join) {
        if (this.#memberships.has(key)) return uv("EADDRINUSE");
        this.#memberships.add(key);
        return 0;
      }
      return this.#memberships.delete(key) ? 0 : uv("EADDRNOTAVAIL");
    }

    /**
     * Epoll interest and whether the handle keeps the loop alive. Queued sends are requests, which
     * keep it alive through an unref'd handle, as uv__has_active_reqs does.
     */
    #update(): void {
      const open = this.#fd >= 0 && !this.#closed;
      const events = open ? (this.#reading ? EPOLL.EPOLLIN : 0) | (this.#queue.length > 0 ? EPOLL.EPOLLOUT : 0) : 0;
      if (events !== this.#watched) {
        if (events === 0) loop.unwatch(this.#fd);
        else loop.watch(this.#fd, events, this.#ready);
        this.#watched = events;
      }
      const alive = (this.#refed && this.#reading && open) || this.#queue.length > 0;
      if (alive !== loop.hasRef(this)) {
        if (alive) loop.ref(this);
        else loop.unref(this);
      }
    }
  }

  return {
    UDP,
    SendWrap,
    constants: { UV_UDP_IPV6ONLY: FLAG.IPV6ONLY, UV_UDP_REUSEADDR: FLAG.REUSEADDR, UV_UDP_REUSEPORT: FLAG.REUSEPORT }
  };
}
