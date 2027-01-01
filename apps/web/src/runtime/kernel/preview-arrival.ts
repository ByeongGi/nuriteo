/** The window property where the prelude leaves the path it reported, for the preview client (preview-client-main.ts). */
export const ARRIVAL_PATH = "__nuriteoPreviewArrival";

/**
 * Tells the Studio's pane at `app` which address a guest page has, as the page starts. The preview
 * client is a module, which runs only once the page is parsed: on a page that loads slowly or is
 * streamed, a back button or a link used before then found the pane's history without the page.
 *
 * So early, the page may yet redirect itself. The browser then marks the next page's navigation
 * `replace`, and it takes this one's place. A browser that cannot tell gets no early report.
 */
export function arrivalPrelude(app: string): string {
  return `
(() => {
  const activation = window.navigation && window.navigation.activation;
  if (window.parent === window || !activation) return;
  const path = location.pathname + location.search + location.hash;
  Object.defineProperty(window, ${JSON.stringify(ARRIVAL_PATH)}, { value: path });
  const replace = activation.navigationType === "replace";
  window.parent.postMessage({ type: "nuriteo-preview:location", version: 1, path, replace, waiting: false }, ${JSON.stringify(app)});
})();
`;
}
