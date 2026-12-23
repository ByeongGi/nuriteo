import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { toError } from "../../src/resolver/errors.ts";
import { Resolver } from "../../src/resolver/resolver.ts";
import { EsmRuntime, RequireEsmNotLoadedError, translateLinkError } from "../../src/runtime/runtime.ts";
import { moduleUrl } from "../../src/urls.ts";
import { hostFs } from "../host-fs.ts";
import { check } from "../report.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vk-runtime-")));
for (const [file, text] of Object.entries({
  "node_modules/lightningcss/package.json": JSON.stringify({ name: "lightningcss", version: "1.30.1" }),
  "node_modules/lightningcss/lightningcss.linux-x64-gnu.node": "",
  "node_modules/odd-native/package.json": JSON.stringify({ name: "odd-native", version: "2.0.0" }),
  "node_modules/odd-native/build/odd.node": ""
})) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}
const runtime = new EsmRuntime({
  fs: hostFs,
  resolver: new Resolver(),
  commonJs: { requireFile: () => assert.fail("not used"), builtin: () => assert.fail("not used") },
  origin: "http://127.0.0.1"
});

{
  const substituted = runtime.nativeAddonError(
    path.join(root, "node_modules/lightningcss/lightningcss.linux-x64-gnu.node")
  );
  assert.equal(Reflect.get(substituted, "code"), "ERR_DLOPEN_FAILED");
  assert.match(
    substituted.message,
    /\(package lightningcss@1\.30\.1\): native addons cannot run in the browser kernel\. "lightningcss" should have been replaced by "lightningcss-wasm"/
  );
  const unlisted = runtime.nativeAddonError(path.join(root, "node_modules/odd-native/build/odd.node"));
  assert.match(unlisted.message, /\(package odd-native@2\.0\.0\).*"odd-native" has no entry in the substitution table/);
  check("native addons: ERR_DLOPEN_FAILED naming the package, and whether the table covers it");
}

{
  const hooks = runtime.hooks();
  const file = path.join(root, "esm.mjs");
  assert.throws(
    () => runtime.requireModule(file, path.join(root, "user.cjs")),
    (error) =>
      error instanceof RequireEsmNotLoadedError &&
      error.code === "ERR_VK_REQUIRE_ESM_NOT_LOADED" &&
      error.message.includes("user.cjs")
  );
  const namespace = Object.freeze(Object.assign(Object.create(null), { default: "d", id: 1 }));
  hooks.register(file, namespace);
  const required = runtime.requireModule(file, undefined);
  assert.notEqual(required, namespace);
  assert.deepEqual(Object.keys(required as object), ["__esModule", "default", "id"]);
  assert.equal(Object.prototype.toString.call(required), "[object Module]");
  assert.equal(runtime.requireModule(file, undefined), required, "one interop object per module");
  const plain = Object.freeze(Object.assign(Object.create(null), { id: 2 }));
  hooks.register(path.join(root, "plain.mjs"), plain);
  assert.equal(
    runtime.requireModule(path.join(root, "plain.mjs"), undefined),
    plain,
    "no default export: the namespace itself"
  );
  check("require(esm): not-yet-imported throws ERR_VK_REQUIRE_ESM_NOT_LOADED; evaluated modules return Node's shapes");
}

{
  const failure = {
    code: "ERR_MODULE_NOT_FOUND",
    message: "Cannot find module '/a/it's.js' imported from /a/b.js",
    errorClass: "Error"
  } as const;
  const linkError = new SyntaxError(
    `The requested module '${moduleUrl({ kind: "unresolved", failure })}' does not provide an export named '__vk_unresolved'`
  );
  const translated = translateLinkError(linkError);
  assert.deepEqual(
    [Reflect.get(Object(translated), "code"), Reflect.get(Object(translated), "message")],
    [failure.code, failure.message]
  );
  const other = new SyntaxError("The requested module './x.js' does not provide an export named 'y'");
  assert.equal(translateLinkError(other), other);
  assert.equal(toError(failure).constructor, Error);
  check(
    "link errors: the browser's SyntaxError for an error module becomes the Node error it carries, quotes included"
  );
}

fs.rmSync(root, { recursive: true });
