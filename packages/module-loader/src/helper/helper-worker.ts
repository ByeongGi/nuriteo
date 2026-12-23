/**
 * The module helper in a worker of its own: one per page, shared by every guest process. The
 * page hands it a kernel channel once, then one port per service worker connection
 * (helper/service.ts). Keeping it off the page keeps transforms off the editor's thread, and
 * off the kernel worker keeps them from delaying other processes' system calls.
 */
import { AsyncClient, attachChannel } from "../../../protocol/src/kernel-channel/index.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import { moduleAwaitRewrite } from "../../../node-layer/src/module-awaits.ts";
import { asyncKernelFs } from "../kernel-fs.ts";
import { Resolver } from "../resolver/resolver.ts";
import { servePort } from "./bridge.ts";
import { ModuleHost } from "./module-host.ts";
import { parseHelperCommand, HELPER_WAITING } from "./service-protocol.ts";

let host: ModuleHost | undefined;

addEventListener("message", (event: MessageEvent<unknown>) => {
  const command = parseHelperCommand(event.data);
  if (command === null) return;
  switch (command.kind) {
    case "init":
      // The guests it serves are Node processes, whose ES modules carry the node layer's await rewrite.
      host ??= new ModuleHost({
        files: asyncKernelFs(asyncSys(new AsyncClient(attachChannel(command.endpoint)))),
        resolver: new Resolver(),
        rewriteSource: moduleAwaitRewrite(globalThis.indexedDB)
      });
      return;
    case "port": {
      const port = event.ports[0];
      if (host !== undefined && port !== undefined) servePort(host, port);
      return;
    }
    case "invalidate":
      host?.invalidate(command.change);
      return;
    case "stats": {
      const reply = event.ports[0];
      reply?.postMessage(
        host === undefined
          ? null
          : {
              ...host.timings,
              served: Object.fromEntries(host.served),
              cacheEntries: host.cacheEntries,
              cacheBytes: host.cacheBytes
            }
      );
      return;
    }
  }
});
postMessage({ kind: HELPER_WAITING });
