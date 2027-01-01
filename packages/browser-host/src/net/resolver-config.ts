import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { AsyncSys } from "../../../protocol/src/sys/index.ts";
import { RESOLVER_ADDRESS } from "./gateway-wire.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const PATH = "/etc/resolv.conf";
/** What the kernel puts there (crates/system-core/src/vfs/seed.rs): nothing listens, and lookups fail at once. */
const OFFLINE = "nameserver 127.0.0.1\n";
const GATEWAY = `nameserver ${RESOLVER_ADDRESS}\n`;

/**
 * Points the guest's C library at the gateway's name server, or away from it when a root that had
 * one starts without. `root` is a process of root's. A file somebody else wrote stays as it is.
 */
export async function configureResolver(root: AsyncSys, gateway: boolean): Promise<void> {
  const wanted = gateway ? GATEWAY : OFFLINE;
  const now = await root.openat(AT.AT_FDCWD, PATH, O.O_RDONLY | O.O_CLOEXEC, 0).then(
    async (fd) => {
      const text = new TextDecoder().decode(await root.read(fd, 4096));
      await root.close(fd);
      return text;
    },
    (error: unknown) => {
      if ((error as { errno?: number }).errno === ERRNO.ENOENT) return "";
      throw error;
    }
  );
  if (now === wanted || ![OFFLINE, GATEWAY, ""].includes(now)) return;
  const fd = await root.openat(AT.AT_FDCWD, PATH, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  await root.write(fd, new TextEncoder().encode(wanted));
  await root.close(fd);
}
