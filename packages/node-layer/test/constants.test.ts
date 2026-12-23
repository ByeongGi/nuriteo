// Checks the generated data against its sources: Linux values against the kernel's syscall table,
// and the parsers against host Node of the same version for values that do not depend on the OS.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CRYPTO_BINDING_CONSTANTS } from "../src/bindings/crypto.ts";
import { OPENSSL_CRYPTO_CONSTANTS } from "../src/bindings/process.ts";
import { STREAM_STATE } from "../src/bindings/stream.ts";
import { PROMISE_REJECT_EVENTS, UTIL_CONSTANTS } from "../src/bindings/core.ts";
import { http2Binding } from "../src/bindings/http2.ts";
import {
  CLI_OPTIONS,
  CRYPTO_CONSTANTS,
  HTTP2_CONSTANTS,
  HTTP2_ERROR_NAMES,
  HTTP2_HIDDEN_CONSTANTS,
  ERRNO_CONSTANTS,
  FS_CONSTANTS,
  NODE_VERSIONS,
  PERFORMANCE_MILESTONES,
  SIGNAL_CONSTANTS,
  UV_ERRORS,
  ZLIB_CONSTANTS
} from "../src/generated/node-data.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");

/** The http2 binding's members that need no runtime: it touches node-native.wasm only when a session is made. */
function http2Members(): Record<string, unknown> {
  const runtime = { loop: {}, kernel: { sys: {} }, host: { clock: { now: () => 0 } } } as unknown as Parameters<
    typeof http2Binding
  >[0];
  return http2Binding(runtime, () => {
    throw new Error("the binding asked for node-native.wasm while it was being made");
  });
}
let checks = 0;
const ok = (label: string): void => {
  checks += 1;
  console.log(`  ok ${label}`);
};

execFileSync(process.execPath, [path.join(packageRoot, "scripts/generate-node-data.ts"), "--check"], { stdio: "pipe" });
ok("node-data.ts is what the generator produces from its sources");

const table: unknown = JSON.parse(fs.readFileSync(path.join(packageRoot, "../protocol/syscalls.json"), "utf8"));
const groups = Object(table);
const linux = new Map<string, number>(
  Object.entries(Object(groups["errno"])).map(([name, value]) => [name, Number(value)])
);
for (const group of Object.values(Object(groups["flags"]))) {
  for (const [name, value] of Object.entries(Object(group))) linux.set(name, Number(value));
}
let compared = 0;
for (const [name, value] of Object.entries({ ...ERRNO_CONSTANTS, ...FS_CONSTANTS })) {
  const expected = linux.get(name);
  if (expected === undefined) continue;
  assert.equal(value, expected, `${name} agrees with syscalls.json`);
  compared += 1;
}
for (const [name, code] of UV_ERRORS.map(([name, code]) => [name, code] as const)) {
  const errno = linux.get(name);
  if (errno !== undefined) {
    assert.equal(code, -errno, `UV_${name} is -${name} from syscalls.json`);
    compared += 1;
  }
}
assert.ok(compared > 120, `compared ${compared} constants with the table`);
assert.equal(FS_CONSTANTS["O_CREAT"], 0o100, "O_CREAT is Linux's, not the host's");
assert.equal(SIGNAL_CONSTANTS["SIGCHLD"], 17, "SIGCHLD is Linux's, not the host's");
ok(`${compared} constants agree with packages/protocol/syscalls.json`);

/** Values host Node of the same version reports through internal bindings. */
const hostProbe = `
const { internalBinding } = require('internal/test/binding');
const pick = (name, keys) => Object.fromEntries(keys.map((k) => [k, internalBinding(name)[k]]));
process.stdout.write(JSON.stringify({
  options: internalBinding('options').getCLIOptionsValues(),
  util: internalBinding('util').constants,
  stream: pick('stream_wrap', ['kReadBytesOrError', 'kArrayBufferOffset', 'kBytesWritten', 'kLastWriteWasAsync', 'kLastWriteErr']),
  reject: internalBinding('task_queue').promiseRejectEvents,
  milestones: Object.fromEntries(${JSON.stringify(PERFORMANCE_MILESTONES.map((name) => `NODE_PERFORMANCE_MILESTONE_${name}`))}.map((k) => [k, internalBinding('performance').constants[k]])),
  zlib: require('zlib').constants,
  crypto: Object.fromEntries(Object.entries(internalBinding('crypto')).filter(([, value]) => typeof value === 'number')),
  hashes: require('crypto').getHashes(),
  cryptoConstants: (({ defaultCipherList, ...rest }) => rest)(require('crypto').constants),
  version: process.versions.node,
  http2: (() => {
    const binding = internalBinding('http2');
    const constants = binding.constants;
    return {
      constants: Object.getOwnPropertyNames(constants).map((k) => [k, constants[k], Object.getOwnPropertyDescriptor(constants, k).enumerable]),
      names: binding.nameForErrorCode,
      scalars: Object.fromEntries(Object.entries(binding).filter(([, value]) => typeof value === 'number')),
      arrays: Object.fromEntries(Object.entries(binding).filter(([, value]) => ArrayBuffer.isView(value)).map(([k, v]) => [k, [v.constructor.name, v.length]])),
    };
  })(),
}));
`;
const host = Object(
  JSON.parse(
    execFileSync(process.execPath, ["--expose-internals", "--no-warnings", "-e", hostProbe], { encoding: "utf8" })
  )
);
if (host["version"] !== NODE_VERSIONS.node) {
  console.log(`  skip host cross-checks: host Node is ${String(host["version"])}, the layer is ${NODE_VERSIONS.node}`);
} else {
  assert.deepEqual(host["util"], UTIL_CONSTANTS, "util constants");
  assert.deepEqual(host["stream"], STREAM_STATE, "stream_wrap fields");
  assert.deepEqual(host["reject"], PROMISE_REJECT_EVENTS, "promise reject events");
  assert.deepEqual(
    host["milestones"],
    Object.fromEntries(PERFORMANCE_MILESTONES.map((name, index) => [`NODE_PERFORMANCE_MILESTONE_${name}`, index])),
    "performance milestones"
  );
  assert.deepEqual(host["crypto"], CRYPTO_BINDING_CONSTANTS, "crypto binding constants");
  assert.deepEqual(
    Object.entries(host["cryptoConstants"]),
    Object.entries(OPENSSL_CRYPTO_CONSTANTS),
    "crypto.constants, in order"
  );
  for (const [name, value] of Object.entries(CRYPTO_CONSTANTS))
    assert.equal(OPENSSL_CRYPTO_CONSTANTS[name], value, `${name} agrees with node_constants.cc`);
  ok("hand-written internal enums match host Node");
  assert.deepEqual(JSON.parse(JSON.stringify(ZLIB_CONSTANTS)), host["zlib"], "zlib, brotli, and zstd constants");
  ok(
    `${Object.keys(ZLIB_CONSTANTS).length} zlib constants parsed from node_zlib.cc and the zlib, brotli, and zstd headers match host Node`
  );

  const http2Probe = Object(host["http2"]);
  const http2Constants = { ...HTTP2_HIDDEN_CONSTANTS, ...HTTP2_CONSTANTS };
  const hidden = new Set(Object.keys(HTTP2_HIDDEN_CONSTANTS));
  assert.deepEqual(
    http2Probe["constants"],
    Object.entries(http2Constants).map(([name, value]) => [name, value, !hidden.has(name)]),
    "http2 constants, their order, and which are hidden"
  );
  assert.deepEqual(http2Probe["names"], [...HTTP2_ERROR_NAMES], "http2 nameForErrorCode");
  const http2Binding = http2Members();
  assert.deepEqual(
    http2Probe["scalars"],
    Object.fromEntries(Object.entries(http2Binding).filter(([, value]) => typeof value === "number")),
    "http2 field offsets and bits"
  );
  assert.deepEqual(
    http2Probe["arrays"],
    Object.fromEntries(
      Object.entries(http2Binding)
        .filter(
          (entry): entry is [string, Float64Array | Uint32Array] =>
            entry[1] instanceof Float64Array || entry[1] instanceof Uint32Array
        )
        .map(([name, value]) => [name, [value.constructor.name, value.length]])
    ),
    "http2 state buffers"
  );
  ok(
    `${Object.keys(http2Constants).length} http2 constants parsed from node_http2.h, node_http_common.h, and nghttp2.h, and the binding's buffers, match host Node`
  );

  // The host binary is built with OpenSSL, ICU, the inspector, SQLite, FFI, and Amaro; this layer is not.
  const buildDependent =
    /^--(inspect|debug|cpu-prof|heap-prof|experimental-(network|worker|storage)-inspection|experimental-inspector|openssl|use-(bundled|openssl|system)-ca|tls-|secure-heap|enable-fips|force-fips|icu-data-dir|experimental-sqlite|experimental-webstorage|experimental-ffi|allow-ffi|experimental-quic|strip-types|experimental-transform-types)/;
  const invocationDependent = new Set(["--eval", "[has_eval_string]", "--expose-internals", "--warnings"]);
  const ours = new Map(CLI_OPTIONS.map((option) => [option.name, option]));
  const differences: string[] = [];
  for (const [name, value] of Object.entries(Object(host["options"]))) {
    // `--no-` forms are derived from the booleans; bracketed names are internal state.
    if (
      name.startsWith("--no-") ||
      (name.startsWith("--no") && name.endsWith("]")) ||
      !name.startsWith("-") ||
      buildDependent.test(name) ||
      invocationDependent.has(name)
    )
      continue;
    const option = ours.get(name);
    const expected = name === "--abort-on-uncaught-exception" ? false : option?.value;
    if (option === undefined || JSON.stringify(expected) !== JSON.stringify(value))
      differences.push(`${name}: host ${JSON.stringify(value)}, generated ${JSON.stringify(expected)}`);
  }
  assert.deepEqual(differences, [], "every option default the build does not change matches host Node");
  ok(`${ours.size} CLI option defaults parsed from node_options.{h,cc} match host Node`);
}
console.log(`constants: ${checks} checks passed`);
