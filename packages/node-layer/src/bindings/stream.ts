// stream_wrap, pipe_wrap, and tty_wrap over kernel pipes and terminals: non-blocking descriptors
// whose readiness comes from the loop's parked epoll_pwait.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { Termios, Winsize } from "../../../protocol/src/sys/index.ts";

import { isCallable } from "../builtins.ts";
import { UV_ERRORS } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import { BindingNotImplementedError } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { bytesOf, encodeString, encodingNamed } from "./buffer.ts";
import { negativeErrno } from "./process.ts";

const { at: AT, epoll: EPOLL, fcntl: F, open: O, termios: T } = SYSCALL_FLAGS;
const PTS = "/dev/pts/";
const READ_SIZE = 65536;
const EAGAIN = 11;
const UV_EOF = -4095;

/** src/stream_base.h `StreamBaseStateFields`. */
export const STREAM_STATE = { kReadBytesOrError: 0, kArrayBufferOffset: 1, kBytesWritten: 2, kLastWriteWasAsync: 3 } as const;

/** Requests Node's stream code creates and the handle completes. */
type StreamRequest = { oncomplete?: unknown; handle?: unknown; error?: unknown };

class WriteWrap {
  oncomplete: unknown = undefined;
  handle: unknown = undefined;
  error: unknown = undefined;
}

class ShutdownWrap {
  oncomplete: unknown = undefined;
  handle: unknown = undefined;
  error: unknown = undefined;
}

type PendingWrite = { bytes: Uint8Array; readonly request: StreamRequest };

export function streamBindings(rt: Runtime): { stream_wrap: BindingObject; pipe_wrap: BindingObject; tty_wrap: BindingObject } {
  const { sys } = rt.kernel;
  const { loop } = rt;
  const streamBaseState = new Int32Array(5);

  const complete = (request: StreamRequest, handle: object, status: number): void => {
    loop.post(() =>
      loop.callback(() => {
        const oncomplete = request.oncomplete;
        if (isCallable(oncomplete)) Reflect.apply(oncomplete, request, [status, handle, undefined]);
      })
    );
  };

  /** A libuv stream over one descriptor: reading, a write queue, and shutdown after the queue drains. */
  class Pipe {
    readonly isStreamBase = true;
    reading = false;
    onread: unknown = undefined;
    bytesRead = 0;
    bytesWritten = 0;
    #fd = -1;
    #refed = true;
    #closed = false;
    #writes: PendingWrite[] = [];
    #shutdown: StreamRequest | undefined;

    constructor(_type?: number) {}

    get fd(): number {
      return this.#fd;
    }

    get writeQueueSize(): number {
      return this.#writes.reduce((sum, write) => sum + write.bytes.byteLength, 0);
    }

    open(fd: number): number {
      this.#fd = fd;
      return this.setBlocking(false);
    }

    setBlocking(blocking: boolean): number {
      try {
        const flags = sys.fcntl(this.#fd, F.F_GETFL, 0);
        sys.fcntl(this.#fd, F.F_SETFL, blocking ? flags & ~O.O_NONBLOCK : flags | O.O_NONBLOCK);
        return 0;
      } catch (error) {
        if (error instanceof SyscallError) return -error.errno;
        throw error;
      }
    }

    readStart(): number {
      this.reading = true;
      this.#update();
      return 0;
    }

    readStop(): number {
      this.reading = false;
      this.#update();
      return 0;
    }

    useUserBuffer(): void {}

    writeBuffer(request: StreamRequest, data: ArrayBufferView): number {
      return this.#write(request, bytesOf(data));
    }

    writev(request: StreamRequest, chunks: readonly unknown[], allBuffers: boolean): number {
      const parts: Uint8Array[] = [];
      if (allBuffers) {
        for (const chunk of chunks) if (ArrayBuffer.isView(chunk)) parts.push(bytesOf(chunk));
      } else {
        for (let i = 0; i < chunks.length; i += 2) {
          const chunk = chunks[i];
          if (ArrayBuffer.isView(chunk)) parts.push(bytesOf(chunk));
          else parts.push(encodeString(String(chunk), encodingNamed(String(chunks[i + 1]))));
        }
      }
      const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
      let at = 0;
      for (const part of parts) {
        joined.set(part, at);
        at += part.byteLength;
      }
      return this.#write(request, joined);
    }

    /** On an IPC channel lib passes a handle to send with the message; that needs SCM_RIGHTS, which this layer does not send yet. */
    writeUtf8String(request: StreamRequest, value: string, sendHandle?: unknown): number {
      if (sendHandle !== undefined && sendHandle !== null) {
        throw new BindingNotImplementedError("pipe_wrap", "writeUtf8String with a handle", "sending a handle over IPC needs SCM_RIGHTS in the layer; the kernel has it");
      }
      return this.#write(request, encodeString(value, "utf8"));
    }

    writeLatin1String(request: StreamRequest, value: string): number {
      return this.#write(request, encodeString(value, "latin1"));
    }

    writeAsciiString(request: StreamRequest, value: string): number {
      return this.#write(request, encodeString(value, "ascii"));
    }

    writeUcs2String(request: StreamRequest, value: string): number {
      return this.#write(request, encodeString(value, "utf16le"));
    }

    shutdown(request: StreamRequest): number {
      this.#shutdown = request;
      if (this.#writes.length === 0) this.#finishShutdown();
      return 0;
    }

    close(callback?: unknown): void {
      if (this.#closed) return;
      this.#closed = true;
      this.reading = false;
      this.#writes = [];
      this.#update();
      // libuv never closes descriptors 0 to 2 (uv__stream_close).
      if (this.#fd > 2) {
        try {
          sys.close(this.#fd);
        } catch (error) {
          if (!(error instanceof SyscallError)) throw error;
        }
      }
      if (isCallable(callback)) loop.post(() => loop.callback(() => callback.call(this)));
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

    fchmod(): number {
      return 0;
    }

    #write(request: StreamRequest, bytes: Uint8Array): number {
      streamBaseState[STREAM_STATE.kBytesWritten] = bytes.byteLength;
      if (this.#writes.length === 0) {
        const written = this.#tryWrite(bytes);
        if (written < 0) return written;
        if (written === bytes.byteLength) {
          streamBaseState[STREAM_STATE.kLastWriteWasAsync] = 0;
          return 0;
        }
        this.#writes.push({ bytes: bytes.subarray(written), request });
      } else {
        this.#writes.push({ bytes, request });
      }
      streamBaseState[STREAM_STATE.kLastWriteWasAsync] = 1;
      this.#update();
      return 0;
    }

    /** Writes until done or EAGAIN; returns bytes written or a negative uv error. */
    #tryWrite(bytes: Uint8Array): number {
      let done = 0;
      while (done < bytes.byteLength) {
        try {
          done += sys.write(this.#fd, bytes.subarray(done));
        } catch (error) {
          if (!(error instanceof SyscallError)) throw error;
          if (error.errno === EAGAIN) break;
          return -error.errno;
        }
      }
      this.bytesWritten += done;
      return done;
    }

    #flush(): void {
      while (this.#writes.length > 0) {
        const head = this.#writes[0];
        if (head === undefined) break;
        const written = this.#tryWrite(head.bytes);
        if (written < 0) {
          this.#writes.shift();
          complete(head.request, this, written);
          continue;
        }
        if (written < head.bytes.byteLength) {
          head.bytes = head.bytes.subarray(written);
          break;
        }
        this.#writes.shift();
        complete(head.request, this, 0);
      }
      if (this.#writes.length === 0 && this.#shutdown !== undefined) this.#finishShutdown();
      this.#update();
    }

    #finishShutdown(): void {
      const request = this.#shutdown;
      this.#shutdown = undefined;
      if (request !== undefined) complete(request, this, 0);
    }

    #read(): void {
      let chunk: Uint8Array;
      try {
        chunk = sys.read(this.#fd, READ_SIZE);
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
        if (error.errno === EAGAIN) return;
        this.#deliver(-error.errno, undefined);
        return;
      }
      if (chunk.byteLength === 0) {
        this.reading = false;
        this.#update();
        this.#deliver(UV_EOF, undefined);
        return;
      }
      this.bytesRead += chunk.byteLength;
      const buffer = new ArrayBuffer(chunk.byteLength);
      new Uint8Array(buffer).set(chunk);
      this.#deliver(chunk.byteLength, buffer);
    }

    #deliver(nread: number, buffer: ArrayBuffer | undefined): void {
      loop.callback(() => {
        streamBaseState[STREAM_STATE.kReadBytesOrError] = nread;
        streamBaseState[STREAM_STATE.kArrayBufferOffset] = 0;
        const onread = this.onread;
        if (isCallable(onread)) Reflect.apply(onread, this, [buffer]);
      });
    }

    /** Recomputes epoll interest and whether this handle keeps the loop alive. */
    #update(): void {
      if (this.#fd < 0) return;
      const events = (this.reading ? EPOLL.EPOLLIN : 0) | (this.#writes.length > 0 ? EPOLL.EPOLLOUT : 0);
      if (events === 0 || this.#closed) loop.unwatch(this.#fd);
      else {
        loop.watch(this.#fd, events, (ready) => {
          if (this.#closed) return;
          if (ready & (EPOLL.EPOLLOUT | EPOLL.EPOLLERR) && this.#writes.length > 0) this.#flush();
          if (ready & (EPOLL.EPOLLIN | EPOLL.EPOLLHUP | EPOLL.EPOLLERR) && this.reading) this.#read();
        });
      }
      if (events !== 0 && this.#refed && !this.#closed) loop.ref(this);
      else loop.unref(this);
    }
  }

  const isTerminal = (fd: number): boolean => {
    try {
      sys.ioctl(fd, "TCGETS");
      return true;
    } catch (error) {
      if (error instanceof SyscallError) return false;
      throw error;
    }
  };

  /** The termios uv_tty_set_mode saved before the first mode change; restored as the process exits. */
  let saved: { readonly fd: number; readonly termios: Uint8Array } | undefined;
  rt.onExit(() => {
    const original = saved;
    if (original !== undefined) negativeErrno(() => sys.ioctl(original.fd, "TCSETSW", original.termios));
  });

  /** uv_tty_t: a stream over a terminal, with its window size and line discipline mode. */
  class TTY extends Pipe {
    constructor(fd: number, context: Record<string, unknown>) {
      super();
      if (!isTerminal(fd)) {
        const [code, errno, message] = UV_ERRORS.find(([, uv]) => uv === -ERRNO.ENOTTY) ?? ["ENOTTY", -ERRNO.ENOTTY, "inappropriate ioctl for device"];
        Object.assign(context, { errno, code, message, syscall: "uv_tty_init" });
        return;
      }
      reopen(fd);
      this.open(fd);
    }

    getWindowSize(size: number[]): number {
      return negativeErrno(() => {
        const window = Winsize.decode(sys.ioctl(this.fd, "TIOCGWINSZ"));
        size[0] = window.ws_col;
        size[1] = window.ws_row;
      });
    }

    /** uv_tty_set_mode: raw is cfmakeraw's flags with VMIN 1, VTIME 0; normal restores the saved termios. */
    setRawMode(raw: boolean): number {
      return negativeErrno(() => {
        const current = sys.ioctl(this.fd, "TCGETS");
        saved ??= { fd: this.fd, termios: current.slice() };
        if (!raw) {
          sys.ioctl(this.fd, "TCSETSW", saved.termios);
          return;
        }
        const termios = Termios.decode(current);
        const cc = termios.c_cc.slice();
        cc[T.VMIN] = 1;
        cc[T.VTIME] = 0;
        sys.ioctl(
          this.fd,
          "TCSETSW",
          Termios.encode({
            ...termios,
            c_iflag: termios.c_iflag & ~(T.BRKINT | T.ICRNL | T.INPCK | T.ISTRIP | T.IXON),
            c_oflag: termios.c_oflag | T.ONLCR,
            c_cflag: termios.c_cflag | T.CS8,
            c_lflag: termios.c_lflag & ~(T.ECHO | T.ICANON | T.IEXTEN | T.ISIG),
            c_cc: cc
          })
        );
      });
    }
  }

  /**
   * As uv_tty_init: a pty slave is opened again so this handle's O_NONBLOCK does not reach other
   * processes sharing the description; the new description takes the original descriptor number.
   */
  function reopen(fd: number): void {
    let path: string;
    try {
      path = new TextDecoder().decode(sys.readlinkat(AT.AT_FDCWD, `/proc/self/fd/${fd}`, 4096));
    } catch (error) {
      if (error instanceof SyscallError) return;
      throw error;
    }
    if (!path.startsWith(PTS)) return;
    const flags = sys.fcntl(fd, F.F_GETFL, 0) & O.O_ACCMODE;
    let fresh: number;
    try {
      fresh = sys.openat(AT.AT_FDCWD, path, flags | O.O_NOCTTY | O.O_CLOEXEC, 0);
    } catch (error) {
      if (error instanceof SyscallError) return;
      throw error;
    }
    sys.dup3(fresh, fd, 0);
    sys.close(fresh);
  }

  return {
    stream_wrap: {
      ...STREAM_STATE,
      streamBaseState,
      WriteWrap,
      ShutdownWrap,
      LibuvStreamWrap: Pipe
    },
    pipe_wrap: {
      Pipe,
      PipeConnectWrap: class PipeConnectWrap {},
      constants: { SOCKET: 0, SERVER: 1, IPC: 2, UV_READABLE: 1, UV_WRITABLE: 2 }
    },
    tty_wrap: { isTTY: (fd: number) => isTerminal(fd), TTY }
  };
}
