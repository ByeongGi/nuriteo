/**
 * The preview's own files, kept by its service worker in the origin's Cache Storage. A preview
 * origin's signed name expires seconds after it is minted, and its server then answers nothing:
 * whatever the worker needs later (the client in every page it serves, the TLS module after the
 * worker restarts) has to come from here.
 */
const CACHE = "vk-preview-assets";

/** `url` from the cache, or from the network, which then fills the cache; an error response is returned and not kept. */
export async function keptAsset(url: string): Promise<Response> {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(url);
  if (kept !== undefined) return kept;
  const response = await fetch(url);
  if (response.ok) await cache.put(url, response.clone());
  return response;
}
