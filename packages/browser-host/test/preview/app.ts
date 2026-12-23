/** The app side of the preview on the Chrome test page: answers preview frames' port requests and opens previews. */
import { servePreviewFrames } from "../../src/preview/host.ts";

const PREVIEW = /^http:\/\/p\d+\.preview\.localhost:\d+$/;
servePreviewFrames(
  () => window.vk.netPort(),
  (origin) => PREVIEW.test(origin)
);

const preview = {
  url(port: number, path = "/"): string {
    return `http://p${port}.preview.localhost:${location.port}${path}`;
  },
  open(port: number, path = "/"): void {
    document.getElementById(`preview-${port}`)?.remove();
    const frame = document.createElement("iframe");
    frame.id = `preview-${port}`;
    frame.allow = "cross-origin-isolated";
    frame.style.cssText = "width:800px;height:600px;border:1px solid #ccc";
    frame.src = preview.url(port, path);
    document.body.append(frame);
  },
  close(port: number): void {
    document.getElementById(`preview-${port}`)?.remove();
  }
};

declare global {
  interface Window {
    preview: typeof preview;
  }
}

Reflect.set(globalThis, "preview", preview);
