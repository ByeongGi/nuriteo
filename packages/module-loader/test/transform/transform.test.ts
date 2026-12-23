import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ModuleHost } from "../../src/helper/module-host.ts";
import { Resolver } from "../../src/resolver/resolver.ts";
import { initLexers } from "../../src/transform/lexers.ts";
import { readWasmInterface } from "../../src/transform/wasm.ts";
import { moduleUrl, parseModuleUrl } from "../../src/urls.ts";
import { hostFiles } from "../host-files.ts";
import { check } from "../report.ts";
import { measureDrift } from "./drift.ts";

await initLexers();
const decoder = new TextDecoder();
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vk-transform-")));
const files: Record<string, string> = {
  "package.json": JSON.stringify({ type: "module" }),
  "main.js": [
    "#!/usr/bin/env node",
    'import { a } from "./a.js";',
    'import data from "./d.json" with { type: "json" };',
    'import fs from "fs";',
    'import cjs, { named } from "./c.cjs";',
    'export * from "./a.js";',
    'const later = await import("./a.js");',
    "const computed = import(`./${'a'}.js`);",
    "console.log(import.meta.url, import.meta.dirname, import . meta);",
    'import missing from "./missing.js";',
    'import bad from "./d.json";',
    'import src from "./a.js" with { type: "json" };',
    "export const value = a;"
  ].join("\n"),
  "a.js": "export const a = 1;\n",
  "d.json": '{"x":1}',
  "c.cjs": 'const named = 1;\nmodule.exports = { named, ...require("./r.cjs") };\n',
  "r.cjs": "exports.reexported = 2;\nexports.default = 3;\n",
  "plain.js": "module.exports = 1;\n",
  "prelink/package.json": "{}",
  "prelink/esm.mjs": "export const e = 1;\n",
  "prelink/lazy.mjs": "export const l = 1;\n",
  "prelink/via.cjs": 'module.exports = () => require("./lazy.mjs");\n',
  "prelink/user.cjs":
    'const e = require("./esm.mjs");\nconst via = require("./via.cjs");\ntry { require("./absent.mjs"); } catch {}\nmodule.exports = { e, via, json: require("./x.json"), computed: (n) => require(n) };\n',
  "prelink/x.json": "{}",
  "prelink/bundled.mjs":
    'import { createRequire } from "node:module";\nconst __require = createRequire(import.meta.url);\nexport const user = __require("./user.cjs");\n',
  "detected/package.json": "{}",
  "detected/esm.js": "export default 1;\n",
  "detected/cjs.js": "module.exports = 1;\n",
  "x.node": "",
  "x.txt": ""
};
for (const [file, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

const host = new ModuleHost({ files: hostFiles, resolver: new Resolver() });
async function serve(file: string, search = ""): Promise<string> {
  const url = new URL(moduleUrl({ kind: "module", path: path.join(root, file), search }), "http://x");
  const response = await host.load({ pathname: url.pathname, search: url.search });
  assert.equal(response.status, 200);
  return decoder.decode(response.body);
}

{
  const original = files["main.js"] ?? "";
  const entered = await serve("main.js", "?t=2");
  assert.ok(
    entered.startsWith("__vk_rt.enter();"),
    "the body starts in the async context of the import() evaluating it"
  );
  const served = entered.slice("__vk_rt.enter();".length);
  const lines = served.split("\n");
  const drift = measureDrift(original, served);
  assert.equal(drift.lineShift, 0, "no line added before the original's last line");
  assert.equal(drift.widthChangedOtherLines, 0, "only static import lines change width");
  assert.equal(lines[0], "///usr/bin/env node", "shebang becomes a comment of the same width");
  assert.equal(
    lines[1],
    `import { a } from "${moduleUrl({ kind: "module", path: path.join(root, "a.js"), search: "" })}";`
  );
  assert.match(lines[2] ?? "", /^import data from "\/__vfs\/.*\/d\.json"\s+;$/, "the JSON attribute is blanked");
  assert.equal(lines[3], 'import fs from "/__node/fs.js";');
  assert.equal(lines[6], 'const later = await __vkd_("./a.js");', "import( becomes the call-time hook");
  assert.equal(
    lines[8],
    "console.log(__vk_meta().url, __vk_meta().dirname, __vk_meta()  );",
    "import.meta becomes a same-width call"
  );
  for (const [line, code] of [
    [9, "ERR_MODULE_NOT_FOUND"],
    [10, "ERR_IMPORT_ATTRIBUTE_MISSING"],
    [11, "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE"]
  ] as const) {
    const url = new URL(/"([^"]+)"/.exec(lines[line] ?? "")?.[1] ?? "", "http://x");
    const target = parseModuleUrl(url.pathname, url.search);
    assert.equal(
      target?.kind === "unresolved" ? target.failure.code : undefined,
      code,
      `line ${line + 1} links to an error module`
    );
  }
  assert.match(
    lines[13] ?? "",
    /^;function __vkd_\(s,o\)\{.*\}function __vk_meta\(\)\{.*\}import"\/__vk_prelink\/linked\.js";import\*as __vk_self from"\/__vfs\/.*\/main\.js\?t=2";__vk_rt\.register\(/,
    "the linked marker, then a self import that keeps the query"
  );
  assert.equal(lines[14], `//# sourceURL=file://${root}/main.js`);
  check(
    `ESM transform: line count kept, width changed only by the line-1 prefix and on ${drift.widthChangedLines} static import lines (max shift ${drift.maxColumnShift}), shebang, hooks, JSON and error targets`
  );
}

{
  assert.match(
    await serve("c.cjs"),
    /commonJsNamespace\(".*\/c\.cjs",\["named","reexported"\]\)/,
    "re-exported names are followed; default is not a name"
  );
  assert.match(
    await serve("plain.js"),
    /__vk_rt\.register/,
    "a .js file in a type: module scope is ESM whatever it contains"
  );
  assert.match(await serve("detected/esm.js"), /__vk_rt\.register/, "a typeless .js with module syntax is ESM");
  assert.match(await serve("detected/cjs.js"), /commonJsNamespace/, "a typeless .js without module syntax is CommonJS");
  assert.equal(
    await serve("d.json"),
    `export default __vk_rt.requireJson(${JSON.stringify(path.join(root, "d.json"))});\n`
  );
  assert.match(await serve("x.node"), /ERR_UNKNOWN_FILE_EXTENSION/);
  assert.match(await serve("x.txt"), /ERR_UNKNOWN_FILE_EXTENSION/);
  const builtin = await host.load({ pathname: "/__node/fs.js", search: "" });
  assert.match(decoder.decode(builtin.body), /builtinNamespace\("fs",\["Dir","Dirent",/);
  const unknown = await host.load({ pathname: "/__node/nope.js", search: "" });
  assert.match(decoder.decode(unknown.body), /ERR_UNKNOWN_BUILTIN_MODULE/);
  check(
    "facades: CommonJS names with re-exports, format by type and by detection, JSON, builtins, unknown extensions and builtins"
  );
}

{
  const prelinkOf = (code: string): readonly string[] => {
    const url = /import"(\/__vk_prelink\/m\.js\?[^"]+)"/.exec(code)?.[1];
    if (url === undefined) return [];
    const target = parseModuleUrl(...(url.split(/(?=\?)/) as [string, string]));
    return target?.kind === "prelink" ? target.urls.map((entry) => entry.slice(entry.lastIndexOf("/") + 1)) : [];
  };
  assert.deepEqual(
    prelinkOf(await serve("prelink/user.cjs")),
    ["esm.mjs", "lazy.mjs"],
    "literal requires, through CommonJS files; missing and computed ones are skipped"
  );
  assert.deepEqual(
    prelinkOf(await serve("prelink/bundled.mjs")),
    ["esm.mjs", "lazy.mjs"],
    "a createRequire alias in an ES module counts"
  );
  assert.deepEqual(prelinkOf(await serve("prelink/esm.mjs")), [], "no require, no prelink");
  const prelink = await host.load({
    pathname: "/__vk_prelink/m.js",
    search: `?u=${encodeURIComponent(JSON.stringify(["/__vfs/x.mjs"]))}`
  });
  assert.equal(
    decoder.decode(prelink.body),
    'await __vk_rt.loading(Promise.allSettled(["/__vfs/x.mjs"].map((u)=>import(u))));\n',
    "failures are ignored, as an unreached require would be"
  );
  check("prelink: ES modules a served module reaches through literal requires load before it runs");
}

{
  const before = host.timings.cacheHits;
  await serve("a.js");
  await serve("a.js");
  assert.equal(host.timings.cacheHits, before + 1, "an unchanged file is served from the cache");
  fs.writeFileSync(path.join(root, "a.js"), "export const a = 2;\n// edited\n");
  assert.match(await serve("a.js"), /\/\/ edited/, "an edit is seen without an invalidation call");
  check("cache: keyed by file identity; an edit is served fresh");
}

{
  const shape = readWasmInterface(
    new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 13, 1, 3, 101, 110, 118, 5, 104, 101, 108, 108, 111, 0, 0, 7,
      7, 1, 3, 97, 110, 115, 0, 0
    ])
  );
  assert.deepEqual(shape, { importModules: ["env"], exports: ["ans"] });
  check("wasm: import module and export names read from the binary");
}

fs.rmSync(root, { recursive: true });
