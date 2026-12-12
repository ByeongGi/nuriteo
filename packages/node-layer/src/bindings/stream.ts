// stream_wrap, pipe_wrap, and tty_wrap: kernel pipes, Unix-domain sockets, and terminals as the
// shared stream handle in stream-handle.ts, whose readiness comes from the loop's parked epoll_pwait.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { Termios, Winsize } from "../../../protocol/src/sys/index.ts";

import { UV_ERRORS } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import { BindingNotImplementedError } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { negativeErrno } from "./process.ts";
import type { StreamRequest } from "./stream-handle.ts";
import { STREAM_STATE, StreamHandle, streamContext, uvResult } from "./stream-handle.ts";
import { AsyncWrap } from "./async-wrap.ts";

const { at: AT, fcntl: F, open: O, socket: SO, termios: T } = SYSCALL_FLAGS;
const PTS = "/dev/pts/";
/** `sizeof(sockaddr_un.sun_path)`, which holds the name and its NUL. */
const SUN_PATH = 108;
const utf8 = new TextEncoder();

function fitsSunPath(name: string): boolean {
  return utf8.encode(name).byteLength < SUN_PATH;
}

export { STREAM_STATE };

class WriteWrap extends AsyncWrap {
  oncomplete: unknown = undefined;
  handle: unknown = undefined;
  error: unknown = undefined;
}

class ShutdownWrap extends AsyncWrap {
  oncomplete: unknown = undefined;
  handle: unknown = undefined;
  error: unknown = undefined;
}

export function streamBindings(rt: Runtime): { stream_wrap: BindingObject; pipe_wrap: BindingObject; tty_wrap: BindingObject } {
  const context = streamContext(rt);
  const { sys, state: streamBaseState } = context;

  /** uv_pipe_t: a kernel pipe adopted with `open`, or a Unix-domain socket bound, listening, or connected by path. */
  class Pipe extends StreamHandle {
    /** The bound path, which uv__pipe_close unlinks. */
    #bound: string | undefined;

    constructor(_type?: number) {
      super(context);
    }

    /** As uv_pipe_bind2 with UV_PIPE_NO_TRUNCATE: a name sun_path cannot hold is EINVAL; ENOENT becomes EACCES. */
    bind(name: string): number {
      if (!fitsSunPath(name)) return -ERRNO.EINVAL;
      const fd = this.socketOf(SO.AF_UNIX);
      if (fd < 0) return fd;
      const failed = this.bindTo(fd, { family: "unix", path: name }, false);
      if (failed !== 0) return failed === -ERRNO.ENOENT ? -ERRNO.EACCES : failed;
      this.#bound = name;
      return 0;
    }

    /** As uv_pipe_connect2: every error reaches the request's callback. */
    connect(request: StreamRequest, name: string): number {
      if (!fitsSunPath(name)) return -ERRNO.EINVAL;
      const fd = this.socketOf(SO.AF_UNIX);
      if (fd < 0) return fd;
      return this.connectTo(request, fd, { family: "unix", path: name }, true);
    }

    /** As uv_pipe_chmod: the bound path's mode, for `readableAll` and `writableAll`. */
    override fchmod(mode?: number): number {
      const path = this.#bound;
      if (path === undefined) return -ERRNO.EBADF;
      const bits = ((mode ?? 0) & 1 ? 0o444 : 0) | ((mode ?? 0) & 2 ? 0o222 : 0);
      return uvResult(() => sys.fchmodat(AT.AT_FDCWD, path, bits));
    }

    setPendingInstances(): void {}

    /** On an IPC channel lib passes a handle to send with the message; that needs SCM_RIGHTS, which this layer does not send yet. */
    override writeUtf8String(request: StreamRequest, value: string, sendHandle?: unknown): number {
      if (sendHandle !== undefined && sendHandle !== null) {
        throw new BindingNotImplementedError("pipe_wrap", "writeUtf8String with a handle", "sending a handle over IPC needs SCM_RIGHTS in the layer; the kernel has it");
      }
      return super.writeUtf8String(request, value);
    }

    protected override peer(): StreamHandle {
      return new Pipe();
    }

    protected override closed(): void {
      const path = this.#bound;
      this.#bound = undefined;
      if (path !== undefined) uvResult(() => sys.unlinkat(AT.AT_FDCWD, path, 0));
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
      PipeConnectWrap: class PipeConnectWrap extends AsyncWrap {},
      constants: { SOCKET: 0, SERVER: 1, IPC: 2, UV_READABLE: 1, UV_WRITABLE: 2 }
    },
    tty_wrap: { isTTY: (fd: number) => isTerminal(fd), TTY }
  };
}
