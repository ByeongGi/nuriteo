import { isRequest, NET_GRANT } from "./protocol.ts";

/**
 * The app's half of the preview: answers each preview document's request for a kernel net
 * control port. Only frames on an origin `isPreviewOrigin` accepts get one; a port reaches
 * every guest listener in the kernel, so this check is what keeps other origins out.
 * Returns the function that stops answering.
 */
export function servePreviewFrames(
  mint: () => Promise<MessagePort>,
  isPreviewOrigin: (origin: string) => boolean,
  target: Pick<Window, "addEventListener" | "removeEventListener"> = window
): () => void {
  const listener = (event: MessageEvent): void => {
    const reply = event.ports[0];
    if (!isRequest(event.data) || reply === undefined || !isPreviewOrigin(event.origin)) return;
    mint().then(
      (port) => reply.postMessage({ kind: NET_GRANT }, [port]),
      () => reply.close()
    );
  };
  target.addEventListener("message", listener);
  return () => target.removeEventListener("message", listener);
}
