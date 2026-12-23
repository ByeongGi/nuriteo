import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { controlSpace, inotifyEvents, readIntOption } from "../../protocol/src/sys/index.ts";
import type { SockAddr, Sys } from "../../protocol/src/sys/index.ts";
import type { Program } from "../src/index.ts";
import { BIN, readAll, writeAll } from "./programs.ts";

const { socket: SO, epoll: EP, open: O, at: AT, inotify: IN } = SYSCALL_FLAGS;
const EAGAIN = 11;
const CHUNK = 65_536;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function report(sys: Sys, value: unknown): void {
  writeAll(sys, 1, `${JSON.stringify(value)}\n`);
}

function errnoOf(error: unknown): number {
  if (error instanceof SyscallError) return error.errno;
  throw error;
}

function domainOf(addr: SockAddr): number {
  return addr.family === "inet6" ? SO.AF_INET6 : SO.AF_INET;
}

function ip(address: string, port: number): SockAddr {
  return address.includes(":") ? { family: "inet6", address, port } : { family: "inet", address, port };
}

/** Byte `at` of the stream the client sends: a period that no power of two divides. */
function patternAt(at: number): number {
  return at % 251;
}

/** `tcp-echo ADDRESS`: listens on ADDRESS (port 0), reports the port, and echoes one connection until EOF. */
const tcpEcho: Program = ({ sys, argv }) => {
  const local = ip(argv[1] ?? "127.0.0.1", 0);
  const listener = sys.socket(domainOf(local), SO.SOCK_STREAM | SO.SOCK_CLOEXEC, 0);
  sys.bind(listener, local);
  sys.listen(listener, 8);
  report(sys, { listening: sys.getsockname(listener) });
  const { fd, addr } = sys.accept4(listener, SO.SOCK_CLOEXEC);
  let echoed = 0;
  for (let chunk = sys.read(fd, CHUNK); chunk.byteLength > 0; chunk = sys.read(fd, CHUNK)) {
    writeAll(sys, fd, chunk);
    echoed += chunk.byteLength;
  }
  sys.close(fd);
  report(sys, { echoed, peer: addr });
  return 0;
};

/**
 * `tcp-client ADDRESS PORT BYTES`: a non-blocking connect finished through epoll and `SO_ERROR`,
 * then BYTES of a known pattern sent while the echo comes back, both driven by epoll so neither
 * side's full buffer deadlocks the other. Reports what it saw.
 */
const tcpClient: Program = ({ sys, argv }) => {
  const peer = ip(argv[1] ?? "127.0.0.1", Number(argv[2]));
  const total = Number(argv[3] ?? "0");
  const fd = sys.socket(domainOf(peer), SO.SOCK_STREAM | SO.SOCK_NONBLOCK | SO.SOCK_CLOEXEC, 0);
  let connectErrno = 0;
  try {
    sys.connect(fd, peer);
  } catch (error) {
    connectErrno = errnoOf(error);
  }
  const epoll = sys.epoll_create1(EP.EPOLL_CLOEXEC);
  sys.epoll_ctl(epoll, EP.EPOLL_CTL_ADD, fd, { events: EP.EPOLLOUT, data: 0n });
  const writable = sys.epoll_pwait(epoll, 1, 10_000, null).length === 1;
  const soError = readIntOption(sys.getsockopt(fd, SO.SOL_SOCKET, SO.SO_ERROR, 4));
  if (soError !== 0 || !writable) {
    report(sys, { connectErrno, writable, soError });
    return 0;
  }
  sys.epoll_ctl(epoll, EP.EPOLL_CTL_MOD, fd, { events: EP.EPOLLIN | EP.EPOLLOUT, data: 0n });
  let sent = 0;
  let received = 0;
  let stalls = 0;
  let intact = true;
  let shut = false;
  let eof = false;
  const chunk = new Uint8Array(CHUNK);
  while (!eof) {
    const [event] = sys.epoll_pwait(epoll, 1, 10_000, null);
    if (event === undefined) break;
    if (sent < total) {
      // Writing first, and reading only when a write cannot go on, fills both sides' buffers.
      if ((event.events & EP.EPOLLOUT) === 0) stalls += 1;
      else {
        const length = Math.min(CHUNK, total - sent);
        for (let at = 0; at < length; at += 1) chunk[at] = patternAt(sent + at);
        try {
          const wrote = sys.write(fd, chunk.subarray(0, length));
          sent += wrote;
          if (wrote === length) continue;
          stalls += 1;
        } catch (error) {
          if (errnoOf(error) !== EAGAIN) throw error;
          stalls += 1;
        }
      }
    }
    if ((event.events & (EP.EPOLLIN | EP.EPOLLHUP)) !== 0) {
      try {
        const data = sys.read(fd, CHUNK);
        if (data.byteLength === 0) eof = true;
        for (const [at, byte] of data.entries()) intact &&= byte === patternAt(received + at);
        received += data.byteLength;
      } catch (error) {
        if (errnoOf(error) !== EAGAIN) throw error;
      }
    }
    if (sent === total && !shut) {
      sys.shutdown(fd, SO.SHUT_WR);
      sys.epoll_ctl(epoll, EP.EPOLL_CTL_MOD, fd, { events: EP.EPOLLIN, data: 0n });
      shut = true;
    }
  }
  sys.close(fd);
  report(sys, { connectErrno, writable, soError, sent, received, intact, stalls, eof });
  return 0;
};

/** `udp-echo`: binds 127.0.0.1, reports the port, and sends each datagram back reversed until one says `quit`. */
const udpEcho: Program = ({ sys }) => {
  const fd = sys.socket(SO.AF_INET, SO.SOCK_DGRAM | SO.SOCK_CLOEXEC, 0);
  sys.bind(fd, { family: "inet", address: "127.0.0.1", port: 0 });
  report(sys, { listening: sys.getsockname(fd) });
  for (;;) {
    const { buf, src_addr } = sys.recvfrom(fd, CHUNK, 0);
    if (decoder.decode(buf) === "quit") return 0;
    sys.sendto(fd, buf.slice().reverse(), 0, src_addr);
  }
};

/** `udp-client PORT`: one short and one 60000-byte datagram to the echo, each answered reversed and whole. */
const udpClient: Program = ({ sys, argv }) => {
  const server: SockAddr = { family: "inet", address: "127.0.0.1", port: Number(argv[1]) };
  const fd = sys.socket(SO.AF_INET, SO.SOCK_DGRAM | SO.SOCK_CLOEXEC, 0);
  sys.sendto(fd, encoder.encode("hello udp"), 0, server);
  const short = sys.recvfrom(fd, CHUNK, 0);
  const big = Uint8Array.from({ length: 60_000 }, (_value, at) => patternAt(at));
  sys.sendto(fd, big, 0, server);
  const back = sys.recvfrom(fd, CHUNK, 0);
  const whole =
    back.buf.byteLength === big.byteLength && back.buf.every((byte, at) => byte === big[big.byteLength - 1 - at]);
  sys.sendto(fd, encoder.encode("quit"), 0, server);
  report(sys, { reply: decoder.decode(short.buf), from: short.src_addr, bigLength: back.buf.byteLength, whole });
  return 0;
};

/**
 * `unix-parent`: a socketpair whose other end goes to a spawned `unix-child` as fd 3, then the read
 * end of a pipe passed over it with `SCM_RIGHTS`; the child reads the pipe and answers.
 */
const unixParent: Program = ({ sys }) => {
  const [mine, theirs] = sys.socketpair(SO.AF_UNIX, SO.SOCK_STREAM | SO.SOCK_CLOEXEC, 0);
  const [pipeRead, pipeWrite] = sys.pipe2(O.O_CLOEXEC);
  writeAll(sys, pipeWrite, "carried by SCM_RIGHTS");
  sys.close(pipeWrite);
  const child = sys.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/unix-child`, {
    argv: ["unix-child"],
    actions: [{ kind: "dup2", from: theirs, to: 3 }]
  });
  sys.close(theirs);
  const sent = sys.sendmsg(mine, { iov: [encoder.encode("!")], control: [{ type: "rights", fds: [pipeRead] }] }, 0);
  sys.close(pipeRead);
  const answer = readAll(sys, mine);
  const reaped = sys.wait4(child, 0);
  report(sys, { sent, answer, status: reaped.wstatus });
  return 0;
};

const unixChild: Program = ({ sys }) => {
  const message = sys.recvmsg(3, { lengths: [16], name: false, control: controlSpace(4) }, 0);
  const rights = message.control.find((entry) => entry.type === "rights");
  const fd = rights?.type === "rights" ? rights.fds[0] : undefined;
  const text = fd === undefined ? "" : readAll(sys, fd);
  writeAll(sys, 3, JSON.stringify({ text, fd, data: decoder.decode(message.iov[0]), flags: message.flags }));
  return 0;
};

/**
 * `greeter PORT`: listens on the wildcard address, answers one line with a greeting that names the
 * peer, and reports once the client ended its stream.
 */
const greeter: Program = ({ sys, argv }) => {
  const listener = sys.socket(SO.AF_INET, SO.SOCK_STREAM | SO.SOCK_CLOEXEC, 0);
  sys.setsockopt(listener, SO.SOL_SOCKET, SO.SO_REUSEADDR, new Uint8Array([1, 0, 0, 0]));
  sys.bind(listener, { family: "inet", address: "0.0.0.0", port: Number(argv[1] ?? "0") });
  sys.listen(listener, 4);
  report(sys, { listening: sys.getsockname(listener) });
  const { fd, addr } = sys.accept4(listener, SO.SOCK_CLOEXEC);
  let line = "";
  while (!line.endsWith("\n")) line += decoder.decode(sys.read(fd, 256));
  writeAll(sys, fd, `hello ${line.trim()}, from ${JSON.stringify(sys.getpeername(fd))}\n`);
  const rest = readAll(sys, fd);
  sys.close(fd);
  sys.close(listener);
  report(sys, { served: line.trim(), peer: addr, rest });
  return 0;
};

/** `inotify-watch DIR COUNT`: reports COUNT inotify events on DIR's entries. */
const inotifyWatch: Program = ({ sys, argv }) => {
  const fd = sys.inotify_init1(IN.IN_CLOEXEC);
  const mask = IN.IN_CREATE | IN.IN_MODIFY | IN.IN_CLOSE_WRITE | IN.IN_MOVED_FROM | IN.IN_MOVED_TO | IN.IN_DELETE;
  const wd = sys.inotify_add_watch(fd, argv[1] ?? "/tmp", mask);
  report(sys, { watching: wd });
  const events = [];
  while (events.length < Number(argv[2])) events.push(...inotifyEvents(sys.read(fd, 4096)));
  report(sys, { events });
  return 0;
};

/** Built-ins by the path the kernel resolves them to. */
export const NET_PROGRAMS: ReadonlyMap<string, Program> = new Map(
  Object.entries({
    "tcp-echo": tcpEcho,
    "tcp-client": tcpClient,
    "udp-echo": udpEcho,
    "udp-client": udpClient,
    "unix-parent": unixParent,
    "unix-child": unixChild,
    greeter,
    "inotify-watch": inotifyWatch
  }).map(([name, program]) => [`${BIN}/${name}`, program])
);
