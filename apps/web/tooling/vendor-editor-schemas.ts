// Downloads the editor's JSON schemas (src/projects/_utils/project-editor-schemas.ts) into
// src/projects/_utils/editor-schemas/, so the Studio validates config files without the network.
// Each schema's `$id` becomes the URI the registry names; a `$ref` to another vendored schema is
// rewritten to that schema's URI and any other outside `$ref` is dropped (the property then
// accepts anything), because nothing would ever load it. Run it by hand to update them:
//
//   node --experimental-strip-types tooling/vendor-editor-schemas.ts
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EDITOR_SCHEMAS } from "../src/projects/_utils/project-editor-schemas.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = path.join(webRoot, "src/projects/_utils/editor-schemas");
fs.mkdirSync(outputRoot, { recursive: true });

const vendoredUris = new Map(EDITOR_SCHEMAS.map((schema) => [schema.uri, schema.uri]));
// SchemaStore schemas name each other by file name relative to either host.
for (const schema of EDITOR_SCHEMAS) {
  for (const alias of [
    schema.source,
    schema.uri,
    schema.uri.replace("://json.", "://www."),
    schema.uri.replace("://www.", "://json.")
  ])
    vendoredUris.set(alias, schema.uri);
}

for (const schema of EDITOR_SCHEMAS) {
  const response = await fetch(schema.source);
  if (!response.ok) throw new Error(`${schema.source}: HTTP ${response.status}`);
  const document = (await response.json()) as Record<string, unknown>;
  document.$id = schema.uri;
  const dropped = new Set<string>();
  rewriteReferences(document, schema.source, dropped);
  fs.writeFileSync(path.join(outputRoot, `${schema.id}.schema.json`), `${JSON.stringify(document)}\n`);
  console.log(`${schema.id}.schema.json${dropped.size > 0 ? ` (dropped: ${[...dropped].join(", ")})` : ""}`);
}

function rewriteReferences(node: unknown, base: string, dropped: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) rewriteReferences(item, base, dropped);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  const reference = record.$ref;
  if (typeof reference === "string" && !reference.startsWith("#")) {
    const [target = "", fragment] = new URL(reference, base).href.split("#");
    const vendored = vendoredUris.get(target);
    if (vendored === undefined) {
      delete record.$ref;
      dropped.add(target);
    } else {
      record.$ref = fragment === undefined ? vendored : `${vendored}#${fragment}`;
    }
  }
  for (const value of Object.values(record)) rewriteReferences(value, base, dropped);
}
