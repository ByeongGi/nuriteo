import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { issueSignedPreviewBinding } from "../../src/lib/preview/signed-binding.ts";
import { virtualKernelSetup } from "../../src/runtime/kernel/runtime-config.ts";
import {
  KERNEL_RUNTIME_MANIFEST,
  kernelRuntimeHeaders,
  PROCESS_WORKER_CSP
} from "../../src/runtime/kernel/kernel-runtime-assets.ts";
import {
  isPackageCacheHost,
  PACKAGE_CACHE_LABEL,
  PACKAGE_CACHE_PATH,
  packageCacheHeaders,
  packageCacheOrigin
} from "../../src/runtime/kernel/package-cache-origin.ts";
import {
  chooseRuntimeSigningKey,
  parseRuntimeHost,
  resolveRuntimeOriginConfiguration,
  RUNTIME_FRAME_PATH,
  RUNTIME_ISOLATION_HEADERS,
  RUNTIME_ORIGIN_PROBLEMS,
  runtimeFrameHeaders,
  runtimeHostLabel,
  verifyRuntimeHostLabel
} from "../../src/runtime/kernel/runtime-origin.ts";

const RUNTIME_KEY = "dGVzdC1vbmx5LXJ1bnRpbWUtb3JpZ2luLWxhYmVsLWs";
const PREVIEW_KEY = "dGVzdC1vbmx5LWtleS1mb3ItdGhlLWtlcm5lbC10ZXM";
const USER = "0199ee6c-c777-7000-8000-00000000c001";
const PROJECT = "0199ee6c-c777-7000-8000-00000000c002";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let buffer = 0;
  let out = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const char of text) {
    buffer = ((buffer << 5) | ALPHABET.indexOf(char)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

async function mac(key: string, ...parts: (string | Uint8Array)[]): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey(
    "raw",
    Buffer.from(key, "base64url"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      imported,
      Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part)))
    )
  );
}

/** A runtime-shaped label whose 10-byte MAC over `id` is `tag`. */
function label(id: Uint8Array, tag: Uint8Array): string {
  return `k-${base32(Buffer.concat([id, tag.subarray(0, 10)]))}`;
}

{
  const genuine = await runtimeHostLabel(RUNTIME_KEY, USER, PROJECT);
  const id = unbase32(genuine.slice(2)).subarray(0, 16);
  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, genuine), true);
  assert.equal(
    await verifyRuntimeHostLabel(
      RUNTIME_KEY,
      label(id, await mac(RUNTIME_KEY, "nuriteo/kernel-runtime-host/v1\0", id))
    ),
    true,
    "the test builds labels the way the product does"
  );

  assert.equal(
    await verifyRuntimeHostLabel(RUNTIME_KEY, await runtimeHostLabel(PREVIEW_KEY, USER, PROJECT)),
    false,
    "a label signed with the preview key is refused"
  );
  assert.equal(
    await verifyRuntimeHostLabel(
      RUNTIME_KEY,
      label(id, await mac(PREVIEW_KEY, "nuriteo/kernel-runtime-host/v1\0", id))
    ),
    false,
    "the preview key under the runtime purpose is refused"
  );
  assert.equal(
    await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, "nuriteo/kernel-runtime/v1\0", id))),
    false,
    "the right key under the id-derivation purpose is refused"
  );
  assert.equal(
    await verifyRuntimeHostLabel(
      RUNTIME_KEY,
      label(id, await mac(RUNTIME_KEY, "nuriteo/kernel-runtime-host/v2\0", id))
    ),
    false,
    "the right key under another version of the purpose is refused"
  );
  assert.equal(
    await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, id))),
    false,
    "the right key without a purpose is refused"
  );
  // A preview binding signs (16 bytes ‖ 2-byte port) and keeps 12 bytes: the same key in that shape does not make a runtime label.
  for (const port of [0, 3000]) {
    const port16 = new Uint8Array([port >> 8, port & 0xff]);
    assert.equal(
      await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, id, port16))),
      false,
      "a preview-binding-shaped MAC under the runtime key is refused"
    );
  }
  const binding = await issueSignedPreviewBinding(PREVIEW_KEY, 3000);
  const bindingBytes = unbase32(binding.runtimeId);
  assert.equal(
    await verifyRuntimeHostLabel(PREVIEW_KEY, label(bindingBytes.subarray(0, 16), bindingBytes.subarray(16))),
    false,
    "a real preview binding recast as a runtime label is refused"
  );
  console.log("  ok runtime labels verify only under the runtime key and the runtime-host purpose");
}

{
  assert.deepEqual(chooseRuntimeSigningKey(RUNTIME_KEY, PREVIEW_KEY, false), {
    status: "ok",
    key: RUNTIME_KEY,
    source: "runtime"
  });
  assert.deepEqual(chooseRuntimeSigningKey(RUNTIME_KEY, PREVIEW_KEY, true), {
    status: "ok",
    key: RUNTIME_KEY,
    source: "runtime"
  });
  assert.equal(
    chooseRuntimeSigningKey(null, PREVIEW_KEY, false).status,
    "invalid",
    "in production an unset runtime key is refused, never replaced by the preview key"
  );
  assert.deepEqual(
    chooseRuntimeSigningKey(null, PREVIEW_KEY, true),
    { status: "ok", key: PREVIEW_KEY, source: "preview-in-development" },
    "local development keeps working on the preview key"
  );
  assert.deepEqual(chooseRuntimeSigningKey(null, undefined, true), { status: "missing" });
  assert.equal(
    chooseRuntimeSigningKey(undefined, PREVIEW_KEY, true).status,
    "invalid",
    "a set but unreadable key file is refused even in development"
  );
  assert.equal(chooseRuntimeSigningKey("short", PREVIEW_KEY, false).status, "invalid");
  assert.equal(
    chooseRuntimeSigningKey(PREVIEW_KEY, PREVIEW_KEY, false).status,
    "invalid",
    "the preview key cannot be reused as the runtime key"
  );
  assert.equal(chooseRuntimeSigningKey(PREVIEW_KEY, PREVIEW_KEY, true).status, "invalid");
  console.log("  ok the runtime key is required outside development and is never the preview key");
}

{
  const APP = "https://studio.example.com/";
  const shape = (runtime: string | undefined, extra: Record<string, string> = {}) =>
    resolveRuntimeOriginConfiguration({
      NURITEO_EXTERNAL_URL: APP,
      NURITEO_RUNTIME_WILDCARD_READY: "true",
      ...(runtime === undefined ? {} : { NURITEO_RUNTIME_BASE_DOMAIN: runtime }),
      ...extra
    });
  const problem = (configuration: ReturnType<typeof shape>) =>
    configuration.status === "refused" ? configuration.problem : configuration.status;

  assert.deepEqual(
    shape(undefined),
    { status: "not-configured", development: false },
    "production without a runtime domain is not development"
  );
  assert.equal(problem(shape("studio.example.com")), "same-site", "the application host itself");
  assert.equal(problem(shape("k.studio.example.com")), "same-site", "a subdomain of the application host");
  assert.equal(problem(shape("example.com")), "same-site", "the application's parent domain");
  assert.equal(
    problem(shape("runtime.example.com")),
    "same-site",
    "a sibling under the application's registrable domain"
  );
  assert.equal(problem(shape("deep.runtime.example.com")), "same-site");
  assert.equal(problem(shape("com")), "same-site", "a public suffix above the application");
  assert.equal(
    problem(
      resolveRuntimeOriginConfiguration({
        NURITEO_EXTERNAL_URL: "https://studio.example.co.uk/",
        NURITEO_RUNTIME_BASE_DOMAIN: "run.example.co.uk",
        NURITEO_RUNTIME_WILDCARD_READY: "true"
      })
    ),
    "same-site",
    "the same registrable domain under a two-label suffix"
  );
  assert.equal(
    problem(
      resolveRuntimeOriginConfiguration({
        NURITEO_EXTERNAL_URL: "https://studio.example.co.uk/",
        NURITEO_RUNTIME_BASE_DOMAIN: "run.other.co.uk",
        NURITEO_RUNTIME_WILDCARD_READY: "true"
      })
    ),
    "same-site",
    "known false positive: separate sites under a two-label suffix are refused too"
  );
  assert.equal(problem(shape("sandbox")), "single-label");
  assert.equal(problem(shape("bad_domain.net")), "invalid");
  assert.equal(
    problem(
      resolveRuntimeOriginConfiguration({
        NURITEO_RUNTIME_BASE_DOMAIN: "example-run.net",
        NURITEO_RUNTIME_WILDCARD_READY: "true"
      })
    ),
    "invalid",
    "no application URL"
  );
  assert.equal(problem(shape("example-run.net", { NURITEO_RUNTIME_WILDCARD_READY: "false" })), "wildcard-not-ready");
  assert.equal(
    problem(
      resolveRuntimeOriginConfiguration({
        NURITEO_EXTERNAL_URL: "http://studio.example.com/",
        NURITEO_RUNTIME_BASE_DOMAIN: "example-run.net",
        NURITEO_RUNTIME_WILDCARD_READY: "true"
      })
    ),
    "wildcard-not-ready",
    "production needs https"
  );
  assert.equal(
    problem(shape("example-run.net", { NURITEO_PREVIEW_BASE_DOMAIN: "example-run.net" })),
    "overlaps-preview"
  );
  assert.equal(
    problem(shape("example-run.net", { NURITEO_PREVIEW_BASE_DOMAIN: "preview.example-run.net" })),
    "overlaps-preview",
    "a preview domain under the runtime domain would be swallowed by it"
  );
  assert.equal(
    problem(shape("run.example-sandbox.net", { NURITEO_PREVIEW_BASE_DOMAIN: "example-sandbox.net" })),
    "overlaps-preview"
  );
  assert.equal(
    problem(shape("example-run.net", { NURITEO_PREVIEW_BASE_DOMAIN: "preview.example.com" })),
    "preview-same-site",
    "kernel previews run guest pages, so they need another site too"
  );

  assert.deepEqual(
    shape("example-run.net"),
    {
      status: "enabled",
      applicationOrigin: "https://studio.example.com",
      baseDomain: "example-run.net",
      protocol: "https:",
      publicPort: "",
      development: false
    },
    "a registrable domain of its own"
  );
  assert.equal(
    problem(shape("run.example-sandbox.net", { NURITEO_PREVIEW_BASE_DOMAIN: "preview.example-sandbox.net" })),
    "enabled",
    "runtime and preview as siblings under one separate domain"
  );
  assert.equal(problem(shape("example-run.net", { NURITEO_PREVIEW_BASE_DOMAIN: "example-preview.net" })), "enabled");

  const local = (app: string, runtime: string | undefined, preview = "preview.localhost") =>
    resolveRuntimeOriginConfiguration({
      NURITEO_EXTERNAL_URL: app,
      NURITEO_PREVIEW_BASE_DOMAIN: preview,
      ...(runtime === undefined ? {} : { NURITEO_RUNTIME_BASE_DOMAIN: runtime })
    });
  assert.equal(
    local("http://localhost:3000/", "runtime.localhost").status,
    "enabled",
    "the test and development shape"
  );
  assert.equal(local("http://127.0.0.1:3000/", "runtime.localhost").status, "enabled");
  assert.equal(local("http://app.localhost:3000/", "runtime.localhost").status, "enabled");
  assert.deepEqual(
    local("http://localhost:3000/", undefined),
    { status: "not-configured", development: true },
    "development without a runtime domain runs without a kernel, as before"
  );
  assert.equal(
    problem(local("http://localhost:3000/", "runtimelocalhost")),
    "single-label",
    "only `.localhost` names get the development exemption"
  );
  assert.equal(problem(local("http://localhost:3000/", "runtime.localhost", "runtime.localhost")), "overlaps-preview");
  console.log(
    "  ok the runtime domain is refused when it equals, contains, sits under, or shares the last two labels of the app host"
  );
}

{
  const frame = runtimeFrameHeaders("https://studio.example.com");
  assert.deepEqual(
    frame,
    {
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self'; frame-ancestors https://studio.example.com; base-uri 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer"
    },
    "the frame document's headers as the design states them"
  );
  assert.deepEqual(
    RUNTIME_ISOLATION_HEADERS,
    { "Cross-Origin-Resource-Policy": "cross-origin" },
    "every runtime response may be embedded by the cross-origin-isolated app; COEP and COOP come from next.config.ts"
  );
  assert.deepEqual(kernelRuntimeHeaders(KERNEL_RUNTIME_MANIFEST), { "Cache-Control": "no-store" });
  const revision = "a".repeat(64);
  assert.deepEqual(kernelRuntimeHeaders(`/kernel-runtime/${revision}/process-worker.js`), {
    "Cache-Control": "public, max-age=31536000, immutable",
    "Content-Security-Policy": PROCESS_WORKER_CSP
  });
  assert.equal(
    PROCESS_WORKER_CSP,
    "default-src 'none'; script-src 'self' data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'"
  );
  assert.deepEqual(kernelRuntimeHeaders(`/kernel-runtime/${revision}/module-sw.js`), { "Cache-Control": "no-cache" });
  assert.deepEqual(kernelRuntimeHeaders(`/kernel-runtime/${revision}/kernel.wasm`), {
    "Cache-Control": "public, max-age=31536000, immutable"
  });
  assert.equal(kernelRuntimeHeaders("/"), undefined, "a runtime host serves nothing outside /kernel-runtime/");
  assert.equal(kernelRuntimeHeaders(`/kernel-runtime/${revision}/../secret`), undefined);
  console.log("  ok runtime responses carry the headers the design names");
}

{
  // The shared package cache's origin (design 9.4): beside every project's runtime origin, never one of them.
  assert.equal(packageCacheOrigin("https://k-abc.runtime.example.net"), "https://pkg-cache.runtime.example.net");
  assert.equal(packageCacheOrigin("http://k-abc.runtime.localhost:3100"), "http://pkg-cache.runtime.localhost:3100");
  assert.equal(
    parseRuntimeHost(`${PACKAGE_CACHE_LABEL}.runtime.example.net`, "runtime.example.net"),
    null,
    "the cache's host is no project's runtime host"
  );
  assert.ok(isPackageCacheHost("PKG-CACHE.runtime.example.net.", "runtime.example.net"));
  assert.ok(!isPackageCacheHost("pkg-cache.other.example.net", "runtime.example.net"));
  assert.ok(!isPackageCacheHost("x.pkg-cache.runtime.example.net", "runtime.example.net"));
  assert.deepEqual(
    packageCacheHeaders(PACKAGE_CACHE_PATH, "https://studio.example.com"),
    {
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'self'; connect-src https://registry.npmjs.org; frame-ancestors https://studio.example.com; base-uri 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer"
    },
    "only the app frames the cache, which runs its own script and reaches the registry alone"
  );
  const revision = "b".repeat(64);
  assert.deepEqual(packageCacheHeaders(`/kernel-runtime/${revision}/package-cache.js`, "https://studio.example.com"), {
    "Cache-Control": "public, max-age=31536000, immutable"
  });
  for (const other of [
    "/",
    RUNTIME_FRAME_PATH,
    KERNEL_RUNTIME_MANIFEST,
    `/kernel-runtime/${revision}/kernel-frame.js`,
    `/kernel-runtime/${revision}/process-worker.js`,
    `/kernel-runtime/${revision}/package-cacheXjs`
  ]) {
    assert.equal(
      packageCacheHeaders(other, "https://studio.example.com"),
      undefined,
      `the cache's host does not serve ${other}`
    );
  }
  console.log("  ok the package cache's host serves its document and script only, framed by the app alone");
}

{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-origin-config-"));
  const runtimeFile = path.join(directory, "runtime-key");
  const previewFile = path.join(directory, "preview-key");
  fs.writeFileSync(runtimeFile, `${RUNTIME_KEY}\n`);
  fs.writeFileSync(previewFile, `${PREVIEW_KEY}\n`);
  const names = [
    "NURITEO_EXTERNAL_URL",
    "NURITEO_RUNTIME_BASE_DOMAIN",
    "NURITEO_RUNTIME_WILDCARD_READY",
    "NURITEO_RUNTIME_SIGNING_KEY_FILE",
    "NURITEO_PREVIEW_SIGNING_KEY_FILE",
    "NURITEO_PREVIEW_BASE_DOMAIN"
  ] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const withEnvironment = (values: Partial<Record<(typeof names)[number], string>>) => {
    for (const name of names) {
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    return virtualKernelSetup();
  };
  try {
    const production = {
      NURITEO_EXTERNAL_URL: "https://studio.example.com/",
      NURITEO_RUNTIME_BASE_DOMAIN: "example-run.net",
      NURITEO_RUNTIME_WILDCARD_READY: "true",
      NURITEO_PREVIEW_SIGNING_KEY_FILE: previewFile
    };
    const ready = withEnvironment({ ...production, NURITEO_RUNTIME_SIGNING_KEY_FILE: runtimeFile });
    assert.equal(ready.status === "ready" && ready.signingKey, RUNTIME_KEY, "production reads the runtime key file");
    assert.equal(
      withEnvironment(production).status,
      "misconfigured",
      "production without the runtime key file is refused"
    );
    assert.equal(
      withEnvironment({ ...production, NURITEO_RUNTIME_SIGNING_KEY_FILE: previewFile }).status,
      "misconfigured",
      "the preview key file named as the runtime key is refused"
    );
    assert.equal(
      withEnvironment({ ...production, NURITEO_RUNTIME_SIGNING_KEY_FILE: path.join(directory, "missing") }).status,
      "misconfigured"
    );
    assert.deepEqual(
      withEnvironment({
        ...production,
        NURITEO_RUNTIME_SIGNING_KEY_FILE: runtimeFile,
        NURITEO_RUNTIME_BASE_DOMAIN: "runtime.example.com"
      }),
      { status: "misconfigured", problem: RUNTIME_ORIGIN_PROBLEMS["same-site"], baseDomain: "runtime.example.com" }
    );
    assert.equal(
      withEnvironment({ ...production, NURITEO_RUNTIME_SIGNING_KEY_FILE: runtimeFile, NURITEO_RUNTIME_BASE_DOMAIN: "" })
        .status,
      "misconfigured",
      "production without a runtime domain is refused"
    );
    assert.equal(
      withEnvironment({ NURITEO_EXTERNAL_URL: "http://localhost:3000/", NURITEO_PREVIEW_SIGNING_KEY_FILE: previewFile })
        .status,
      "unavailable",
      "development without a runtime domain has no kernel, as before"
    );
    const development = withEnvironment({
      NURITEO_EXTERNAL_URL: "http://localhost:3000/",
      NURITEO_RUNTIME_BASE_DOMAIN: "runtime.localhost",
      NURITEO_PREVIEW_SIGNING_KEY_FILE: previewFile
    });
    assert.equal(
      development.status === "ready" && development.signingKey,
      PREVIEW_KEY,
      "development without a runtime key file uses the preview key"
    );
    console.log("  ok the server reads NURITEO_RUNTIME_SIGNING_KEY_FILE and falls back only in loopback development");
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
