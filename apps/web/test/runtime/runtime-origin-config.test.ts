import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { issueSignedPreviewBinding } from "../../src/lib/preview/signed-binding.ts";
import { virtualKernelSetup } from "../../src/runtime/kernel/runtime-config.ts";
import { chooseRuntimeSigningKey, runtimeHostLabel, verifyRuntimeHostLabel } from "../../src/runtime/kernel/runtime-origin.ts";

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
  const imported = await crypto.subtle.importKey("raw", Buffer.from(key, "base64url"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part)))));
}

/** A runtime-shaped label whose 10-byte MAC over `id` is `tag`. */
function label(id: Uint8Array, tag: Uint8Array): string {
  return `k-${base32(Buffer.concat([id, tag.subarray(0, 10)]))}`;
}

{
  const genuine = await runtimeHostLabel(RUNTIME_KEY, USER, PROJECT);
  const id = unbase32(genuine.slice(2)).subarray(0, 16);
  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, genuine), true);
  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, "nuriteo/kernel-runtime-host/v1\0", id))), true, "the test builds labels the way the product does");

  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, await runtimeHostLabel(PREVIEW_KEY, USER, PROJECT)), false, "a label signed with the preview key is refused");
  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(PREVIEW_KEY, "nuriteo/kernel-runtime-host/v1\0", id))), false, "the preview key under the runtime purpose is refused");
  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, "nuriteo/kernel-runtime/v1\0", id))), false, "the right key under the id-derivation purpose is refused");
  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, "nuriteo/kernel-runtime-host/v2\0", id))), false, "the right key under another version of the purpose is refused");
  assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, id))), false, "the right key without a purpose is refused");
  // A preview binding signs (16 bytes ‖ 2-byte port) and keeps 12 bytes: the same key in that shape does not make a runtime label.
  for (const port of [0, 3000]) {
    const port16 = new Uint8Array([port >> 8, port & 0xff]);
    assert.equal(await verifyRuntimeHostLabel(RUNTIME_KEY, label(id, await mac(RUNTIME_KEY, id, port16))), false, "a preview-binding-shaped MAC under the runtime key is refused");
  }
  const binding = await issueSignedPreviewBinding(PREVIEW_KEY, 3000);
  const bindingBytes = unbase32(binding.runtimeId);
  assert.equal(await verifyRuntimeHostLabel(PREVIEW_KEY, label(bindingBytes.subarray(0, 16), bindingBytes.subarray(16))), false, "a real preview binding recast as a runtime label is refused");
  console.log("  ok runtime labels verify only under the runtime key and the runtime-host purpose");
}

{
  assert.deepEqual(chooseRuntimeSigningKey(RUNTIME_KEY, PREVIEW_KEY, false), { status: "ok", key: RUNTIME_KEY, source: "runtime" });
  assert.deepEqual(chooseRuntimeSigningKey(RUNTIME_KEY, PREVIEW_KEY, true), { status: "ok", key: RUNTIME_KEY, source: "runtime" });
  assert.equal(chooseRuntimeSigningKey(null, PREVIEW_KEY, false).status, "invalid", "in production an unset runtime key is refused, never replaced by the preview key");
  assert.deepEqual(chooseRuntimeSigningKey(null, PREVIEW_KEY, true), { status: "ok", key: PREVIEW_KEY, source: "preview-in-development" }, "local development keeps working on the preview key");
  assert.deepEqual(chooseRuntimeSigningKey(null, undefined, true), { status: "missing" });
  assert.equal(chooseRuntimeSigningKey(undefined, PREVIEW_KEY, true).status, "invalid", "a set but unreadable key file is refused even in development");
  assert.equal(chooseRuntimeSigningKey("short", PREVIEW_KEY, false).status, "invalid");
  assert.equal(chooseRuntimeSigningKey(PREVIEW_KEY, PREVIEW_KEY, false).status, "invalid", "the preview key cannot be reused as the runtime key");
  assert.equal(chooseRuntimeSigningKey(PREVIEW_KEY, PREVIEW_KEY, true).status, "invalid");
  console.log("  ok the runtime key is required outside development and is never the preview key");
}

{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-origin-config-"));
  const runtimeFile = path.join(directory, "runtime-key");
  const previewFile = path.join(directory, "preview-key");
  fs.writeFileSync(runtimeFile, `${RUNTIME_KEY}\n`);
  fs.writeFileSync(previewFile, `${PREVIEW_KEY}\n`);
  const names = ["NURITEO_EXTERNAL_URL", "NURITEO_RUNTIME_BASE_DOMAIN", "NURITEO_RUNTIME_WILDCARD_READY", "NURITEO_RUNTIME_SIGNING_KEY_FILE", "NURITEO_PREVIEW_SIGNING_KEY_FILE", "NURITEO_PREVIEW_BASE_DOMAIN"] as const;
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
    const production = { NURITEO_EXTERNAL_URL: "https://studio.example.com/", NURITEO_RUNTIME_BASE_DOMAIN: "example-run.net", NURITEO_RUNTIME_WILDCARD_READY: "true", NURITEO_PREVIEW_SIGNING_KEY_FILE: previewFile };
    const ready = withEnvironment({ ...production, NURITEO_RUNTIME_SIGNING_KEY_FILE: runtimeFile });
    assert.equal(ready.status === "ready" && ready.signingKey, RUNTIME_KEY, "production reads the runtime key file");
    assert.notEqual(withEnvironment(production).status, "ready", "production without the runtime key file has no kernel");
    assert.notEqual(withEnvironment({ ...production, NURITEO_RUNTIME_SIGNING_KEY_FILE: previewFile }).status, "ready", "the preview key file named as the runtime key is refused");
    assert.notEqual(withEnvironment({ ...production, NURITEO_RUNTIME_SIGNING_KEY_FILE: path.join(directory, "missing") }).status, "ready");
    const development = withEnvironment({ NURITEO_EXTERNAL_URL: "http://localhost:3000/", NURITEO_RUNTIME_BASE_DOMAIN: "runtime.localhost", NURITEO_PREVIEW_SIGNING_KEY_FILE: previewFile });
    assert.equal(development.status === "ready" && development.signingKey, PREVIEW_KEY, "development without a runtime key file uses the preview key");
    console.log("  ok the server reads NURITEO_RUNTIME_SIGNING_KEY_FILE and falls back only in loopback development");
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
