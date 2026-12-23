/**
 * A rewrite the embedder applies to every ES module's source before the browser compiles it: the
 * node layer puts its `await` rewrite here (node-layer/src/async-context.ts), since source the
 * browser links natively passes through no other compile step. One hook covers the three ways ES
 * source reaches the engine: a module the helper serves, source evaluated as a module
 * (`--input-type=module`, a worker's eval), and a `data:` URL module. Returns null to keep the source.
 */
export type SourceRewrite = (source: string, filename: string) => string | null | Promise<string | null>;

const DATA_JS = /^data:(?:text|application)\/javascript(;[^,]*)?,/i;

/**
 * A `data:` JavaScript module URL with its source rewritten, or the URL unchanged (not JavaScript,
 * nothing to rewrite, malformed). The same URL always yields the same rewritten URL, so it stays one
 * module instance per source as Node's is; the instance's own `import.meta.url` is the rewritten one.
 */
export async function rewriteDataModule(url: string, rewrite: SourceRewrite | undefined): Promise<string> {
  if (rewrite === undefined) return url;
  const match = DATA_JS.exec(url);
  if (match === null) return url;
  const base64 = /;base64$/i.test(match[1] ?? "");
  const payload = url.slice(match[0].length);
  let source: string;
  try {
    source = base64
      ? new TextDecoder().decode(Uint8Array.from(atob(payload), (char) => char.charCodeAt(0)))
      : decodeURIComponent(payload);
  } catch {
    return url;
  }
  const rewritten = await rewrite(source, url);
  return rewritten === null ? url : `data:text/javascript;charset=utf-8,${encodeURIComponent(rewritten)}`;
}
