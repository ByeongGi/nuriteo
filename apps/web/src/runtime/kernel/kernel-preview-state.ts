/**
 * What the Studio's preview pane shows with the virtual kernel: which guest port, and whether its
 * server is up. Port events from the kernel drive it; a preview origin is minted once per port and
 * reused for the page's lifetime, since its service worker stays registered.
 */
export type KernelPreviewPane =
  /** No server listens, and none was shown. */
  | { readonly status: "waiting" }
  /** A server listens on `port`; its preview origin is being minted. */
  | { readonly status: "connecting"; readonly port: number }
  | { readonly status: "showing"; readonly port: number; readonly url: string }
  /** The shown server stopped listening; a dev server restarting comes back within the grace period. */
  | { readonly status: "restarting"; readonly port: number; readonly url: string }
  /** The shown server stayed down: the pane is cleared until a server listens again. */
  | { readonly status: "stopped"; readonly port: number }
  | { readonly status: "failed"; readonly port: number };

export type KernelPreviewState = {
  readonly pane: KernelPreviewPane;
  /** Listening guest TCP ports, ascending. */
  readonly ports: readonly number[];
  /** Preview URLs minted so far, by port. */
  readonly urls: ReadonlyMap<number, string>;
};

export type KernelPreviewInput =
  | { readonly kind: "ports"; readonly ports: readonly number[] }
  | { readonly kind: "minted"; readonly port: number; readonly url: string }
  | { readonly kind: "mint-failed"; readonly port: number }
  | { readonly kind: "grace-over"; readonly port: number }
  | { readonly kind: "reset" };

/** How long a server may be gone before the pane counts it stopped (Vite closes and reopens its port on restart). */
export const RESTART_GRACE_MS = 1_500;

export const INITIAL_KERNEL_PREVIEW: KernelPreviewState = { pane: { status: "waiting" }, ports: [], urls: new Map() };

function show(port: number, urls: ReadonlyMap<number, string>): KernelPreviewPane {
  const url = urls.get(port);
  return url === undefined ? { status: "connecting", port } : { status: "showing", port, url };
}

/** The pane for `ports` when the current one has nothing to show: the lowest listening port, or waiting. */
function settle(
  ports: readonly number[],
  urls: ReadonlyMap<number, string>,
  otherwise: KernelPreviewPane
): KernelPreviewPane {
  const port = ports[0];
  return port === undefined ? otherwise : show(port, urls);
}

export function nextKernelPreview(state: KernelPreviewState, input: KernelPreviewInput): KernelPreviewState {
  const { pane, urls } = state;
  switch (input.kind) {
    case "reset":
      return INITIAL_KERNEL_PREVIEW;
    case "ports": {
      const { ports } = input;
      const listening = "port" in pane && ports.includes(pane.port);
      switch (pane.status) {
        case "waiting":
          return { ...state, ports, pane: settle(ports, urls, pane) };
        case "connecting":
          return { ...state, ports, pane: listening ? pane : settle(ports, urls, { status: "waiting" }) };
        case "showing":
          return { ...state, ports, pane: listening ? pane : { status: "restarting", port: pane.port, url: pane.url } };
        case "restarting":
          return { ...state, ports, pane: listening ? { status: "showing", port: pane.port, url: pane.url } : pane };
        case "stopped":
        case "failed":
          return { ...state, ports, pane: listening ? show(pane.port, urls) : settle(ports, urls, pane) };
        default: {
          const exhaustive: never = pane;
          throw new Error(`unhandled pane ${JSON.stringify(exhaustive)}`);
        }
      }
    }
    case "minted": {
      const next = new Map(urls).set(input.port, input.url);
      const shown =
        pane.status === "connecting" && pane.port === input.port
          ? { status: "showing" as const, port: input.port, url: input.url }
          : pane;
      return { ...state, urls: next, pane: shown };
    }
    case "mint-failed":
      return pane.status === "connecting" && pane.port === input.port
        ? { ...state, pane: { status: "failed", port: input.port } }
        : state;
    case "grace-over":
      return pane.status === "restarting" && pane.port === input.port
        ? { ...state, pane: settle(state.ports, urls, { status: "stopped", port: pane.port }) }
        : state;
    default: {
      const exhaustive: never = input;
      throw new Error(`unhandled input ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** The URL the pane's iframe loads, if any: kept through a restart so the page returns in place. */
export function paneUrl(pane: KernelPreviewPane): string | undefined {
  return pane.status === "showing" || pane.status === "restarting" ? pane.url : undefined;
}
