// tcp_wrap over the kernel's TCP sockets, as libuv's uv_tcp_* drive them on Linux.
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { intOption } from "../../../protocol/src/sys/index.ts";
import type { SockAddr } from "../../../protocol/src/sys/index.ts";

import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import type { StreamContext, StreamRequest } from "./stream-handle.ts";
import { StreamHandle, streamContext, uvResult } from "./stream-handle.ts";
import { AsyncWrap } from "./async-wrap.ts";

const { socket: SO } = SYSCALL_FLAGS;

/** src/tcp_wrap.cc constants. */
export const TCP_CONSTANTS = { SOCKET: 0, SERVER: 1, UV_TCP_IPV6ONLY: 1, UV_TCP_REUSEPORT: 2 } as const;

/** libuv's uv__tcp_keepalive on Linux: probes every second, ten of them. */
const KEEPALIVE_INTERVAL = 1;
const KEEPALIVE_COUNT = 10;

type Family = "inet" | "inet6";

/** An address as uv_ip4_addr/uv_ip6_addr parse it; a `%zone` suffix is dropped. */
function sockAddr(family: Family, address: unknown, port: unknown): SockAddr | undefined {
  if (typeof address !== "string" || typeof port !== "number") return undefined;
  const host = family === "inet6" ? (address.split("%")[0] ?? address) : address;
  return { family, address: host, port };
}

/** Fills `out` the way AddressToJS does. */
function describe(addr: SockAddr, out: Record<string, unknown>): void {
  if (addr.family === "unix") return;
  out["address"] = addr.address;
  out["family"] = addr.family === "inet" ? "IPv4" : "IPv6";
  out["port"] = addr.port;
}

export class TCPConnectWrap extends AsyncWrap {
  oncomplete: unknown = undefined;
  address: unknown = undefined;
  port: unknown = undefined;
  localAddress: unknown = undefined;
  localPort: unknown = undefined;
}

export function tcpBinding(rt: Runtime): BindingObject {
  return { TCP: tcpClass(streamContext(rt)), TCPConnectWrap, constants: { ...TCP_CONSTANTS } };
}

function tcpClass(context: StreamContext): new (type?: number) => StreamHandle {
  const { sys } = context;
  const domainOf = { inet: SO.AF_INET, inet6: SO.AF_INET6 } as const;

  class TCP extends StreamHandle {
    constructor(_type?: number) {
      super(context);
    }

    bind(address: unknown, port: unknown, flags?: number): number {
      return this.#bind("inet", address, port, flags ?? 0);
    }

    bind6(address: unknown, port: unknown, flags?: number): number {
      return this.#bind("inet6", address, port, flags ?? 0);
    }

    connect(request: StreamRequest, address: unknown, port: unknown): number {
      return this.#connect(request, "inet", address, port);
    }

    connect6(request: StreamRequest, address: unknown, port: unknown): number {
      return this.#connect(request, "inet6", address, port);
    }

    getsockname(out: Record<string, unknown>): number {
      return this.#name(out, (fd) => sys.getsockname(fd));
    }

    getpeername(out: Record<string, unknown>): number {
      return this.#name(out, (fd) => sys.getpeername(fd));
    }

    setNoDelay(enable: boolean): number {
      const fd = this.fd;
      if (fd < 0) return 0;
      return uvResult(() => sys.setsockopt(fd, SO.IPPROTO_TCP, SO.TCP_NODELAY, intOption(enable)));
    }

    /** As uv_tcp_keepalive: `delay` is in seconds; a zero delay leaves the kernel's idle time. */
    setKeepAlive(enable: boolean, delay: number): number {
      const fd = this.fd;
      if (fd < 0) return 0;
      return uvResult(() => {
        sys.setsockopt(fd, SO.SOL_SOCKET, SO.SO_KEEPALIVE, intOption(enable));
        if (!enable) return;
        if (delay > 0) sys.setsockopt(fd, SO.IPPROTO_TCP, SO.TCP_KEEPIDLE, intOption(delay));
        sys.setsockopt(fd, SO.IPPROTO_TCP, SO.TCP_KEEPINTVL, intOption(KEEPALIVE_INTERVAL));
        sys.setsockopt(fd, SO.IPPROTO_TCP, SO.TCP_KEEPCNT, intOption(KEEPALIVE_COUNT));
      });
    }

    /** As uv__tcp_listen: a handle never bound gets an IPv4 socket, which listen binds to an ephemeral port. */
    override listen(backlog: number): number {
      const fd = this.socketOf(SO.AF_INET);
      return fd < 0 ? fd : super.listen(backlog);
    }

    setSimultaneousAccepts(): void {}

    /** As uv_tcp_close_reset: a zero linger makes the close an RST. */
    reset(callback?: unknown): number {
      const fd = this.fd;
      if (fd >= 0) {
        const linger = new Uint8Array(8);
        linger[0] = 1;
        const failed = uvResult(() => sys.setsockopt(fd, SO.SOL_SOCKET, SO.SO_LINGER, linger));
        if (failed !== 0) return failed;
      }
      this.close(callback);
      return 0;
    }

    protected override peer(): StreamHandle {
      return new TCP();
    }

    /** As uv__tcp_bind: SO_REUSEADDR always, IPV6_V6ONLY only when asked, EADDRINUSE deferred. */
    #bind(family: Family, address: unknown, port: unknown, flags: number): number {
      const addr = sockAddr(family, address, port);
      if (addr === undefined) return -ERRNO.EINVAL;
      const fd = this.socketOf(domainOf[family]);
      if (fd < 0) return fd;
      const options = uvResult(() => {
        sys.setsockopt(fd, SO.SOL_SOCKET, SO.SO_REUSEADDR, intOption(1));
        if (flags & TCP_CONSTANTS.UV_TCP_REUSEPORT) sys.setsockopt(fd, SO.SOL_SOCKET, SO.SO_REUSEPORT, intOption(1));
        if (family === "inet6")
          sys.setsockopt(fd, SO.IPPROTO_IPV6, SO.IPV6_V6ONLY, intOption((flags & TCP_CONSTANTS.UV_TCP_IPV6ONLY) !== 0));
      });
      if (options !== 0) return options;
      return this.bindTo(fd, addr, true);
    }

    #connect(request: StreamRequest, family: Family, address: unknown, port: unknown): number {
      const addr = sockAddr(family, address, port);
      if (addr === undefined) return -ERRNO.EINVAL;
      const fd = this.socketOf(domainOf[family]);
      if (fd < 0) return fd;
      return this.connectTo(request, fd, addr, false);
    }

    #name(out: Record<string, unknown>, read: (fd: number) => SockAddr): number {
      const fd = this.fd;
      if (fd < 0) return -ERRNO.EBADF;
      let addr: SockAddr | undefined;
      const failed = uvResult(() => (addr = read(fd)));
      if (addr !== undefined) describe(addr, out);
      return failed;
    }
  }

  return TCP;
}
