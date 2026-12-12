// The areas of Node's test/parallel the layer samples, and what a test needs that the layer lacks.
export const AREAS = [
  { area: "fs", pattern: /^test-fs-/, cap: 110 },
  { area: "path", pattern: /^test-path/, cap: 40 },
  { area: "events", pattern: /^test-event/, cap: 40 },
  { area: "util", pattern: /^test-util/, cap: 40 },
  { area: "buffer", pattern: /^test-buffer/, cap: 50 },
  { area: "stream", pattern: /^test-stream/, cap: 80 },
  { area: "timers", pattern: /^test-timers/, cap: 40 },
  { area: "string_decoder", pattern: /^test-string-decoder/, cap: 40 },
  { area: "url", pattern: /^test-(url|whatwg-url)/, cap: 40 },
  { area: "os", pattern: /^test-os/, cap: 40 },
  { area: "child_process", pattern: /^test-child-process-/, cap: 120 },
  { area: "signals", pattern: /^test-(signal-|process-kill-|process-remove-all-signal|sigint-)/, cap: 20 },
  { area: "tty", pattern: /^test-(tty|ttywrap)-/, cap: 20 },
  { area: "zlib", pattern: /^test-zlib/, cap: 100 },
  { area: "crypto", pattern: /^test-crypto-/, cap: 130 },
  { area: "worker", pattern: /^test-(worker|broadcastchannel|message-?(channel|port))/, cap: 120 },
  { area: "net", pattern: /^test-net-/, cap: 80 },
  { area: "http", pattern: /^test-http-/, cap: 100 },
  { area: "http2", pattern: /^test-http2-/, cap: 300 },
  { area: "dgram", pattern: /^test-dgram-/, cap: 40 },
  { area: "dns", pattern: /^test-dns/, cap: 20 },
  { area: "async_local_storage", pattern: /^test-(async-local-storage|internal-async-context-frame)/, cap: 20 },
  { area: "async_hooks", pattern: /^test-async-hooks-/, cap: 40 },
  { area: "vm", pattern: /^test-vm-/, cap: 100 },
  { area: "webcrypto", pattern: /^test-webcrypto-/, cap: 50 },
  { area: "tls", pattern: /^test-tls-/, cap: 80 },
  { area: "https", pattern: /^test-https-/, cap: 40 }
] as const;
export type Area = (typeof AREAS)[number]["area"];

const mod = (names: string): RegExp => new RegExp(`require\\(['"](node:)?(${names})['"]\\)`);

/**
 * Source features the layer does not provide yet; a test matching one is skipped before it runs.
 * A rule naming `except` does not apply to tests of those areas, which exercise the part that exists;
 * one naming `only` applies to those areas alone.
 */
const PREFILTER: readonly { readonly reason: string; readonly pattern: RegExp; readonly except?: readonly Area[]; readonly only?: readonly Area[] }[] = [
  { reason: "needs CLI flags or env (// Flags: / // Env: header)", pattern: /^\/\/ (Flags|Env):/m },
  { reason: "needs TLS or HTTPS", pattern: /require\(['"](node:)?(https|tls)['"]\)|common\/tls/, except: ["tls", "https"] },
  // TLS between two guest endpoints needs a TLS stack in tls_wrap; the layer's tls_wrap only bridges a client to the browser.
  { reason: "needs TLS (a secure HTTP/2 server or client)", pattern: /createSecureServer|secureConnect|fixtures\.readKey\(/, only: ["http2"] },
  { reason: "needs HTTP/2", pattern: /require\(['"](node:)?http2['"]\)|common\/http2/, except: ["http2"] },
  { reason: "needs sockets/net/http/dns", pattern: /require\(['"](node:)?(net|http|dgram|dns)['"]\)|common\/(net|dns|udp)/, except: ["net", "http", "http2", "dgram", "dns", "async_local_storage", "async_hooks", "tls", "https"] },
  { reason: "needs crypto", pattern: /require\(['"](node:)?crypto['"]\)|common\/crypto|\bcrypto\.\w|globalThis\.crypto|webcrypto/, except: ["crypto", "zlib", "webcrypto", "http2", "tls", "https"] },
  { reason: "needs worker_threads", pattern: /new Worker\(/, except: ["worker"] },
  { reason: "needs internals", pattern: /require\(['"]internal\/|internalBinding\(/ },
  { reason: "needs ESM", pattern: /\bimport\(|\.mjs['"`]/ },
  { reason: "needs inspector", pattern: mod("inspector") },
  { reason: "needs vm contexts", pattern: mod("vm"), except: ["vm", "async_local_storage", "async_hooks"] },
  // A worker cannot stop its own synchronous loop; a guest spinning in one outlives the per-test timeout.
  { reason: "needs a running script interrupted (vm timeout or breakOnSigint)", pattern: /breakOnSigint: true|['"`]while ?\((true|1)\) ?\{\s*\}['"`]/ },
  { reason: "needs process.binding", pattern: /process\.binding\(/ },
  { reason: "needs cluster", pattern: mod("cluster") },
  { reason: "needs fixtures outside the slice", pattern: /fixtures\.(path|readSync|fileURL|readKey)\(\s*[^'"\s)]|fixturesDir/ }
];

export function prefilter(source: string, area: Area | undefined): string | undefined {
  return PREFILTER.find(
    (rule) => !(area !== undefined && rule.except?.includes(area)) && (rule.only === undefined || (area !== undefined && rule.only.includes(area))) && rule.pattern.test(source)
  )?.reason;
}

/** `name` is a test's path under test/: `parallel/` is left off; another directory (`async-hooks/`) stays. */
export function areaOf(name: string): Area | undefined {
  const base = name.slice(name.lastIndexOf("/") + 1);
  return AREAS.find((entry) => entry.pattern.test(base))?.area;
}
