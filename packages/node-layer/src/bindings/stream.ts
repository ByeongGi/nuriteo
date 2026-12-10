// stream_wrap, pipe_wrap, and tty_wrap: kernel pipes and Unix-domain sockets as the shared stream
// handle in stream-handle.ts, whose readiness comes from the loop's parked epoll_pwait.
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";

import type { BindingObject } from "../registry.ts";
import { notImplemented } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import type { StreamRequest } from "./stream-handle.ts";
import { STREAM_STATE, StreamHandle, streamContext, uvResult } from "./stream-handle.ts";

const { at: AT, socket: SO } = SYSCALL_FLAGS;

export { STREAM_STATE };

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

    /** As uv_pipe_bind2: ENOENT becomes EACCES. */
    bind(name: string): number {
      const fd = this.socketOf(SO.AF_UNIX);
      if (fd < 0) return fd;
      const failed = this.bindTo(fd, { family: "unix", path: name }, false);
      if (failed !== 0) return failed === -ERRNO.ENOENT ? -ERRNO.EACCES : failed;
      this.#bound = name;
      return 0;
    }

    /** As uv_pipe_connect2: every error reaches the request's callback. */
    connect(request: StreamRequest, name: string): number {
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

    protected override peer(): StreamHandle {
      return new Pipe();
    }

    protected override closed(): void {
      const path = this.#bound;
      this.#bound = undefined;
      if (path !== undefined) uvResult(() => sys.unlinkat(AT.AT_FDCWD, path, 0));
    }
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
    tty_wrap: {
      isTTY: () => false,
      TTY: class TTY {
        constructor() {
          notImplemented("tty_wrap", "TTY", "the kernel has no pty yet")();
        }
      }
    }
  };
}
