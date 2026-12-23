/** Messages from the page to the helper worker (helper/helper-worker.ts); the worker parses what it receives. */
import type { ChannelEndpoint } from "../../../protocol/src/kernel-channel/index.ts";
import type { FsChange } from "../resolver/resolver.ts";

/** Posted by the helper worker once it listens; a message posted before that is lost. */
export const HELPER_WAITING = "vk-module-helper-waiting";

export type HelperCommand =
  | { readonly kind: "init"; readonly endpoint: ChannelEndpoint }
  /** With the port to answer load requests on in `ports[0]`. */
  | { readonly kind: "port" }
  | { readonly kind: "invalidate"; readonly change: FsChange }
  /** With the port to reply on in `ports[0]`. */
  | { readonly kind: "stats" };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : null;
}

export function parseHelperCommand(value: unknown): HelperCommand | null {
  const data = record(value);
  switch (data?.["kind"]) {
    case "init": {
      const endpoint = record(data["endpoint"]);
      const channel = endpoint?.["channel"];
      const doorbell = endpoint?.["doorbell"];
      return channel instanceof SharedArrayBuffer && doorbell instanceof SharedArrayBuffer
        ? { kind: "init", endpoint: { channel, doorbell } }
        : null;
    }
    case "port":
    case "stats":
      return { kind: data["kind"] };
    case "invalidate": {
      const change = record(data["change"]);
      const kind = change?.["kind"];
      const path = change?.["path"];
      return (kind === "content" || kind === "entries") && typeof path === "string"
        ? { kind: "invalidate", change: { kind, path } }
        : null;
    }
    default:
      return null;
  }
}
