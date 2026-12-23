// Generates src/generated/node-data.ts from the kernel syscall table and Node's own source.
// Usage: node packages/node-layer/scripts/generate-node-data.ts [--check]
import fs from "node:fs";
import path from "node:path";

import { DLOPEN, ERRNO_ALIASES, MODE_BITS, SIGNALS } from "./linux-supplement.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const nodeRoot = path.join(packageRoot, "third_party/node");
const tablePath = path.resolve(packageRoot, "../protocol/syscalls.json");
const outPath = path.join(packageRoot, "src/generated/node-data.ts");

/** The build this layer presents itself as: no OpenSSL, inspector, SQLite, FFI, or ICU; POSIX. */
const BUILD_MACROS: ReadonlyMap<string, number> = new Map([
  ["HAVE_OPENSSL", 0],
  ["HAVE_INSPECTOR", 0],
  ["HAVE_SQLITE", 0],
  ["HAVE_FFI", 0],
  ["NODE_HAVE_I18N_SUPPORT", 0],
  ["HAVE_AMARO", 0],
  ["NODE_USE_V8_PLATFORM", 1],
  ["__POSIX__", 1],
  ["_WIN32", 0],
  ["_MSC_VER", 0],
  ["__linux__", 1],
  ["DEBUG", 0],
  ["NODE_REPORT", 1],
  ["OPENSSL_NO_ENGINE", 1],
  ["NODE_OPENSSL_HAS_QUIC", 0],
  ["V8_ENABLE_SANDBOX", 0],
  ["NODE_WANT_INTERNALS", 1]
]);

/**
 * The option table is Node's as an OpenSSL build has it: the layer's crypto and TLS are OpenSSL
 * (node-native.wasm), so --openssl-config, --tls-cipher-list, --use-system-ca, --secure-heap and
 * the rest exist and parse as in host Node. Only node_options.{h,cc} see these.
 */
const read = (rel: string): string => fs.readFileSync(path.join(nodeRoot, rel), "utf8");

/** MAJOR and MINOR of the bundled OpenSSL (deps/openssl/openssl/VERSION.dat), which node-native.wasm builds. */
const bundledOpenssl = new Map(
  [...read("deps/openssl/openssl/VERSION.dat").matchAll(/^(MAJOR|MINOR)=(\d+)$/gm)].map(([, key = "", value = ""]) => [
    key,
    Number(value)
  ])
);

const OPTION_MACROS: ReadonlyMap<string, number> = new Map([
  ...BUILD_MACROS,
  ["HAVE_OPENSSL", 1],
  ["OPENSSL_VERSION_MAJOR", bundledOpenssl.get("MAJOR") ?? 0],
  ["OPENSSL_VERSION_MINOR", bundledOpenssl.get("MINOR") ?? 0]
]);

/** C source without comments; string literals are kept whole. */
const stripComments = (source: string): string =>
  source.replace(
    /("(?:[^"\\\n]|\\.)*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match, literal: string | undefined) => literal ?? ""
  );

type Table = { readonly errno: Record<string, number>; readonly flags: Record<string, Record<string, number>> };

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && "errno" in value && "flags" in value;
}

function loadTable(): Map<string, number> {
  const parsed: unknown = JSON.parse(fs.readFileSync(tablePath, "utf8"));
  if (!isTable(parsed)) throw new Error(`${tablePath} has no errno and flags groups`);
  const values = new Map<string, number>(Object.entries(parsed.errno));
  for (const group of Object.values(parsed.flags)) {
    for (const [name, value] of Object.entries(group)) {
      const seen = values.get(name);
      if (seen !== undefined && seen !== value) throw new Error(`table defines ${name} twice: ${seen} and ${value}`);
      values.set(name, value);
    }
  }
  return values;
}

const table = loadTable();

function supplement(): Map<string, number> {
  const values = new Map<string, number>();
  const add = (name: string, value: number): void => {
    if (table.has(name)) throw new Error(`${name} is in syscalls.json now; delete it from linux-supplement.ts`);
    values.set(name, value);
  };
  for (const [name, value] of Object.entries({ ...SIGNALS, ...MODE_BITS, ...DLOPEN })) add(name, value);
  for (const [alias, target] of Object.entries(ERRNO_ALIASES)) {
    const value = table.get(target);
    if (value === undefined) throw new Error(`${alias} aliases ${target}, which syscalls.json lacks`);
    add(alias, value);
  }
  return values;
}

const linux = new Map([...table, ...supplement()]);

/** `#define NAME value` and enum members from a C header, as far as they are plain numbers. */
function cDefines(source: string): Map<string, number> {
  const values = new Map<string, number>();
  for (const match of source.matchAll(
    /^\s*#\s*define\s+(\w+)\s+\(?\s*(-?(?:0x[0-9a-fA-F]+|\d+)|'.')\s*\)?\s*(?:\/\*.*)?$/gm
  )) {
    const [, name, raw] = match;
    if (name === undefined || raw === undefined) continue;
    values.set(name, raw.startsWith("'") ? raw.charCodeAt(1) : Number(raw));
  }
  for (const body of source.matchAll(/enum\s*\w*\s*\{([^}]*)\}/g)) {
    let next = 0;
    for (const member of (body[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").split(",")) {
      const m = /^\s*(\w+)\s*(?:=\s*(-?(?:0x[0-9a-fA-F]+|\d+)))?\s*$/.exec(member);
      if (m === null || m[1] === undefined) continue;
      next = m[2] === undefined ? next : Number(m[2]);
      if (!values.has(m[1])) values.set(m[1], next);
      next += 1;
    }
  }
  return values;
}

/** The lines of `source` that survive its `#if` blocks under BUILD_MACROS and `isDefined`. */
function preprocess(
  source: string,
  isDefined: (name: string) => boolean,
  macros: ReadonlyMap<string, number> = BUILD_MACROS
): string[] {
  // As the C preprocessor does: `defined(X)` is 0 or 1, and any other unknown identifier is 0.
  const macroDefined = (name: string): boolean => (macros.has(name) ? macros.get(name) !== 0 : isDefined(name));
  const evaluate = (condition: string): boolean => {
    const expr = condition
      .replace(/\/\/.*$|\/\*.*?\*\//g, "")
      .replace(/defined\s*\(?\s*(\w+)\s*\)?/g, (_m, name: string) => (macroDefined(name) ? "1" : "0"))
      // ncrypto.h's OPENSSL_VERSION_PREREQ(maj, min): the OpenSSL in use is at least maj.min.
      .replace(/\bOPENSSL_VERSION_PREREQ\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)/g, (_m, major: string, minor: string) => {
        const have = macros.get("OPENSSL_VERSION_MAJOR") ?? 0;
        const haveMinor = macros.get("OPENSSL_VERSION_MINOR") ?? 0;
        return have > Number(major) || (have === Number(major) && haveMinor >= Number(minor)) ? "1" : "0";
      })
      .replace(/\b[A-Za-z_]\w*\b/g, (name) => String(macros.get(name) ?? 0))
      .replace(/(\d+)L\b/g, "$1");
    if (!/^[\d\s()!&|<>=+\-*xa-fA-F]*$/.test(expr)) throw new Error(`cannot evaluate #if ${condition}`);
    return Boolean(Function(`return (${expr});`)());
  };
  const kept: string[] = [];
  const stack: { active: boolean; taken: boolean }[] = [];
  const active = (): boolean => stack.every((frame) => frame.active);
  for (const line of source.split("\n")) {
    const directive = /^\s*#\s*(ifdef|ifndef|if|elif|else|endif)\b\s*(.*)$/.exec(line);
    if (directive === null) {
      if (active()) kept.push(line);
      continue;
    }
    const [, kind, rest = ""] = directive;
    const top = stack.at(-1);
    switch (kind) {
      case "ifdef":
      case "ifndef":
      case "if": {
        const outer = active();
        const name = rest.trim().split(/\s/)[0] ?? "";
        const value = !outer
          ? false
          : kind === "if"
            ? evaluate(rest)
            : (macros.has(name) ? macros.get(name) !== 0 : isDefined(name)) === (kind === "ifdef");
        stack.push({ active: value, taken: value });
        break;
      }
      case "elif":
        if (top === undefined) throw new Error("#elif without #if");
        top.active = !top.taken && stack.slice(0, -1).every((frame) => frame.active) && evaluate(rest);
        top.taken ||= top.active;
        break;
      case "else":
        if (top === undefined) throw new Error("#else without #if");
        top.active = !top.taken && stack.slice(0, -1).every((frame) => frame.active);
        top.taken = true;
        break;
      case "endif":
        stack.pop();
        break;
    }
    if (active() && kind !== undefined && /^\s*#\s*define/.test(line)) kept.push(line);
  }
  return kept;
}

// ---- constants binding

const uvHeaders = cDefines(read("deps/uv/include/uv.h") + read("deps/uv/include/uv/unix.h"));
const nodeHeaders = cDefines(read("src/node_constants.h") + read("src/tracing/trace_event_legacy.h"));

function constantValue(name: string, local: ReadonlyMap<string, string>): number | undefined {
  const alias = local.get(name);
  if (alias !== undefined) return constantValue(alias, local);
  return linux.get(name) ?? uvHeaders.get(name) ?? nodeHeaders.get(name);
}

function constantsBinding(): Record<string, Record<string, number>> {
  const source = read("src/node_constants.cc");
  const groups: Record<string, Record<string, number>> = {};
  const unknown: string[] = [];
  for (const fn of source.matchAll(/^void (Define\w+Constants)\(Local<Object> target\) \{\n([\s\S]*?)^\}/gm)) {
    const [, name, body = ""] = fn;
    if (name === undefined) continue;
    const local = new Map<string, string>();
    const lines = preprocess(body, (macro) => local.has(macro) || constantValue(macro, local) !== undefined);
    const group: Record<string, number> = {};
    for (const line of lines) {
      const define = /^\s*#\s*define\s+(\w+)\s+(\w+)\s*$/.exec(line);
      if (define?.[1] !== undefined && define[2] !== undefined) local.set(define[1], define[2]);
      const constant = /NODE_DEFINE_CONSTANT\(target,\s*(\w+)\)/.exec(line);
      if (constant?.[1] === undefined) continue;
      const value = constantValue(constant[1], local);
      if (value === undefined) unknown.push(`${name}.${constant[1]}`);
      else group[constant[1]] = value;
    }
    groups[name] = group;
  }
  if (unknown.length > 0) throw new Error(`no Linux value for ${unknown.join(", ")}`);
  const pick = (name: string): Record<string, number> => groups[name] ?? {};
  return {
    "os.dlopen": pick("DefineDLOpenConstants"),
    "os.errno": { ...pick("DefineErrnoConstants"), ...pick("DefineWindowsErrorConstants") },
    "os.signals": pick("DefineSignalConstants"),
    "os.priority": pick("DefinePriorityConstants"),
    os: { UV_UDP_REUSEADDR: constantValue("UV_UDP_REUSEADDR", new Map()) ?? 0 },
    fs: pick("DefineFsConstants"),
    crypto: pick("DefineCryptoConstants"),
    trace: pick("DefineTraceConstants"),
    internal: pick("DefineInternalConstants")
  };
}

// ---- zlib constants (node_zlib.cc DefineZlibConstants over zlib, brotli, and zstd headers)

/** Every `#define NAME expr` and enum member `NAME = expr` (or implicit) in `source`, unevaluated. */
function cSymbols(source: string): Map<string, string> {
  const clean = stripComments(source);
  const symbols = new Map<string, string>();
  for (const m of clean.matchAll(/^\s*#\s*define\s+(\w+)[ \t]+([^\n]+)$/gm))
    symbols.set(m[1] ?? "", (m[2] ?? "").trim());
  for (const body of clean.matchAll(/enum\s*\w*\s*\{([^}]*)\}/g)) {
    let previous = "-1";
    for (const member of (body[1] ?? "").split(",")) {
      const m = /^\s*(\w+)\s*(?:=\s*([^]+?))?\s*$/.exec(member);
      if (m === null || m[1] === undefined) continue;
      const value = m[2] ?? `(${previous}) + 1`;
      if (!symbols.has(m[1])) symbols.set(m[1], value);
      previous = m[1];
    }
  }
  for (const m of clean.matchAll(/BROTLI_ERROR_CODE\((\w*),\s*(\w+),\s*(-?\d+)\)/g)) {
    symbols.set(`BROTLI_DECODER${m[1] === "_" ? "_" : m[1]}${m[2]}`, m[3] ?? "");
  }
  return symbols;
}

function evaluateSymbol(name: string, symbols: ReadonlyMap<string, string>, seen = new Set<string>()): number {
  const expr = symbols.get(name);
  if (expr === undefined) throw new Error(`no definition for ${name}`);
  if (expr.includes("numeric_limits<double>::infinity()")) return Number.POSITIVE_INFINITY;
  if (seen.has(name)) throw new Error(`${name} refers to itself`);
  const resolved = expr
    .replace(/\b([A-Za-z_]\w*)\b/g, (id: string) => `(${evaluateSymbol(id, symbols, new Set([...seen, name]))})`)
    .replace(/\b(0x[0-9a-fA-F]+|\d+)[uUlL]+\b/g, "$1");
  if (!/^[\d\s()+\-*<>|&x.a-fA-FInfity]*$/.test(resolved)) throw new Error(`cannot evaluate ${name} = ${expr}`);
  return Number(Function(`return (${resolved});`)());
}

function zlibConstants(): Record<string, number> {
  const zlibSource = read("src/node_zlib.cc");
  const symbols = new Map([
    ...cSymbols(read("deps/zstd/lib/zstd_errors.h")),
    ...cSymbols(read("deps/zstd/lib/zstd.h")),
    ...cSymbols(read("deps/brotli/c/include/brotli/decode.h")),
    ...cSymbols(read("deps/brotli/c/include/brotli/encode.h")),
    ...cSymbols(read("deps/zlib/zlib.h")),
    ...cSymbols(zlibSource)
  ]);
  const start = zlibSource.indexOf("void DefineZlibConstants(");
  const body = zlibSource.slice(start, zlibSource.indexOf("\n}\n", start));
  // Node 26 defines the brotli decoder's codes by expanding decode.h's BROTLI_DECODER_ERROR_CODES_LIST
  // with `V(PREFIX, NAME, CODE)` -> BROTLI_DECODER##PREFIX##NAME, in the list's order.
  const decodeHeader = read("deps/brotli/c/include/brotli/decode.h");
  const listStart = decodeHeader.indexOf("#define BROTLI_DECODER_ERROR_CODES_LIST(");
  const list = decodeHeader.slice(listStart, decodeHeader.indexOf("\n\n", listStart));
  const decoderCodes = [...list.matchAll(/BROTLI_ERROR_CODE\((\w+),\s*(\w+),\s*(-?\d+)\)/g)].map(
    (m): [string, number] => [`BROTLI_DECODER${m[1] ?? ""}${m[2] ?? ""}`, Number(m[3])]
  );
  const entries: [string, number][] = [];
  for (const m of body.matchAll(
    /NODE_DEFINE_CONSTANT\(\s*target,\s*(\w+)\s*\)|^\s*BROTLI_DECODER_ERROR_CODES_LIST\(\s*V\s*,/gm
  )) {
    if (m[1] === undefined) entries.push(...decoderCodes);
    else entries.push([m[1], evaluateSymbol(m[1], symbols)]);
  }
  return Object.fromEntries(entries);
}

// ---- uv error map

function uvErrors(): [string, number, string][] {
  const errnoHeader = read("deps/uv/include/uv/errno.h");
  const fallbacks = cDefines(errnoHeader);
  const entries: [string, number, string][] = [];
  for (const match of read("deps/uv/include/uv.h").matchAll(/XX\((\w+),\s*"([^"]*)"\)/g)) {
    const [, name, message] = match;
    if (name === undefined || message === undefined) continue;
    const systemBacked = new RegExp(`#if defined\\(${name}\\) && !defined\\(_WIN32\\)`).test(errnoHeader);
    const value = systemBacked && linux.has(name) ? -(linux.get(name) ?? 0) : fallbacks.get(`UV__${name}`);
    if (value === undefined) throw new Error(`no value for UV_${name}`);
    entries.push([name, value, message]);
  }
  return entries;
}

// ---- symbols

function symbolList(macro: string): [string, string][] {
  const source = read("src/env_properties.h");
  const start = source.indexOf(`#define ${macro}(V)`);
  const body = source.slice(start, source.indexOf("\n\n", start));
  return [...body.matchAll(/V\((\w+),[\s\\]*"([^"]+)"\)/g)].map((m) => [m[1] ?? "", m[2] ?? ""]);
}

// ---- CLI options

type OptionType = "boolean" | "integer" | "uinteger" | "string" | "stringList" | "hostPort" | "v8" | "noop";
type OptionValue =
  | boolean
  | number
  | string
  | readonly string[]
  | { readonly host: string; readonly port: number }
  | undefined;
type OptionInfo = {
  readonly name: string;
  readonly type: OptionType;
  readonly helpText: string;
  readonly envVarSettings: number;
  readonly defaultIsTrue: boolean;
  readonly value: OptionValue;
};

function cppString(expr: string): string {
  return [...expr.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1] ?? ""}"`) as string).join("");
}

function splitArgs(text: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] ?? "";
    if (quoted) {
      current += c;
      if (c === "\\") current += text[++i] ?? "";
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    if (c === "(" || c === "{" || c === "<") depth += 1;
    if (c === ")" || c === "}" || c === ">") depth -= 1;
    if (c === "," && depth === 0) {
      args.push(current.trim());
      current = "";
    } else current += c;
  }
  if (current.trim() !== "") args.push(current.trim());
  return args;
}

/** Each `class X : public Options` member: its C++ type and initializer. */
function optionMembers(): Map<string, { type: string; init: string | undefined; statics: Map<string, string> }> {
  const header = preprocess(stripComments(read("src/node_options.h")), () => false, OPTION_MACROS).join("\n");
  const members = new Map<string, { type: string; init: string | undefined; statics: Map<string, string> }>();
  // File-level `#define NAME true|false|<number>` (EXPERIMENTALS_DEFAULT_VALUE) that defaults may name.
  const defines = new Map<string, string>();
  for (const d of header.matchAll(/^#\s*define\s+(\w+)\s+(true|false|-?\d+)\s*$/gm)) {
    defines.set(d[1] ?? "", d[2] === "true" ? "1" : d[2] === "false" ? "0" : (d[2] ?? ""));
  }
  for (const cls of header.matchAll(/^class (\w+) : public Options \{([\s\S]*?)^\};/gm)) {
    const [, className, body = ""] = cls;
    const statics = new Map<string, string>(defines);
    for (const s of body.matchAll(/static (?:const|constexpr) \w+ (\w+)\s*=\s*([^;]+);/g)) {
      const value = (s[2] ?? "").trim();
      statics.set(s[1] ?? "", value === "true" ? "1" : value === "false" ? "0" : value);
    }
    for (const m of body.matchAll(
      /^\s+(bool|std::string|std::vector<std::string>|int64_t|uint64_t|HostPort)\s+(\w+)\s*(?:=\s*([^;]+)|(\{[^;]*\}))?;/gm
    )) {
      members.set(`${className}::${m[2] ?? ""}`, { type: m[1] ?? "", init: m[3] ?? m[4], statics });
    }
    // Node 26 declares most booleans as 1-bit fields: DEFINE_BOOL_FIELD(name) [= init];
    for (const m of body.matchAll(/^\s+DEFINE_BOOL_FIELD\((\w+)\)\s*(?:=\s*([^;]+))?;/gm)) {
      members.set(`${className}::${m[1] ?? ""}`, { type: "bool", init: m[2]?.trim(), statics });
    }
  }
  return members;
}

function evalNumber(expr: string, statics: ReadonlyMap<string, string>): number {
  const resolved = expr.replace(/\b[A-Za-z_]\w*\b/g, (id) => {
    const value = statics.get(id) ?? BUILD_MACROS.get(id)?.toString();
    if (value === undefined) throw new Error(`unknown identifier ${id} in ${expr}`);
    return `(${value})`;
  });
  if (!/^[\d\s+\-*()]+$/.test(resolved)) throw new Error(`not a numeric expression: ${expr}`);
  return Function(`return ${resolved}`)() as number;
}

function defaultValue(
  type: string,
  init: string | undefined,
  statics: ReadonlyMap<string, string>,
  defaultIsTrue: boolean
): OptionValue {
  switch (type) {
    case "bool":
      if (defaultIsTrue) return true;
      if (init === undefined) return false;
      if (init === "true" || init === "false") return init === "true";
      return evalNumber(init, statics) !== 0;
    case "std::string":
      return init === undefined ? "" : cppString(init);
    case "std::vector<std::string>":
      return init === undefined ? [] : [...init.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
    case "int64_t":
    case "uint64_t":
      return init === undefined ? 0 : evalNumber(init, statics);
    case "HostPort": {
      const [host = "", port = "0"] = splitArgs((init ?? "{}").slice(1, -1));
      return { host: cppString(host), port: evalNumber(port.replace("kDefaultInspectorPort", "9229"), statics) };
    }
    default:
      throw new Error(`unhandled option type ${type}`);
  }
}

const TYPE_OF: Record<string, OptionType> = {
  bool: "boolean",
  "std::string": "string",
  "std::vector<std::string>": "stringList",
  int64_t: "integer",
  uint64_t: "uinteger",
  HostPort: "hostPort"
};

const ENV_SETTINGS: Record<string, number> = { kAllowedInEnvvar: 0, kDisallowedInEnvvar: 1 };

/** The options class (`DebugOptions`, ...) of the `XOptionsParser::XOptionsParser(` constructor last opened before `index`. */
function parserClassAt(source: string, index: number): string {
  let found: string | undefined;
  for (const ctor of source.matchAll(/\b(\w+)OptionsParser::\1OptionsParser\(/g)) {
    if (ctor.index > index) break;
    found = `${ctor[1] ?? ""}Options`;
  }
  if (found === undefined) throw new Error(`no options parser constructor before offset ${index}`);
  return found;
}

function cliOptions(): { options: OptionInfo[]; aliases: [string, string[]][] } {
  const members = optionMembers();
  const source = preprocess(stripComments(read("src/node_options.cc")), () => false, OPTION_MACROS).join("\n");
  const options = new Map<string, OptionInfo>();
  const aliases: [string, string[]][] = [];
  for (const call of source.matchAll(/\b(AddOption|AddAlias)\(((?:"(?:[^"\\]|\\.)*"|[^;"])*?)\);/g)) {
    const args = splitArgs(call[2] ?? "");
    if (call[1] === "AddAlias") {
      const [from = "", to = ""] = args;
      aliases.push([cppString(from), to.startsWith("{") ? splitArgs(to.slice(1, -1)).map(cppString) : [cppString(to)]]);
      continue;
    }
    const [nameExpr = "", helpExpr = "", field = "", env = "kDisallowedInEnvvar", defaultArg] = args;
    const name = cppString(nameExpr);
    const envVarSettings = ENV_SETTINGS[env];
    if (envVarSettings === undefined) throw new Error(`${name}: unknown env setting ${env}`);
    const defaultIsTrue = defaultArg === "true";
    const base = { name, helpText: cppString(helpExpr), envVarSettings, defaultIsTrue };
    if (field.startsWith("V8Option") || field.startsWith("NoOp")) {
      options.set(name, { ...base, type: field.startsWith("V8Option") ? "v8" : "noop", value: undefined });
      continue;
    }
    // BOOL_FIELD(name) names a bit-field of the options class whose parser constructor encloses the call.
    const bitField = /^BOOL_FIELD\((\w+)\)$/.exec(field)?.[1];
    const member =
      bitField === undefined ? /&(\w+::\w+)/.exec(field)?.[1] : `${parserClassAt(source, call.index)}::${bitField}`;
    const decl = member === undefined ? undefined : members.get(member);
    if (decl === undefined) throw new Error(`${name}: no member for ${field}`);
    const type = TYPE_OF[decl.type];
    if (type === undefined) throw new Error(`${name}: unknown type ${decl.type}`);
    options.set(name, { ...base, type, value: defaultValue(decl.type, decl.init, decl.statics, defaultIsTrue) });
  }
  return { options: [...options.values()].sort((a, b) => (a.name < b.name ? -1 : 1)), aliases };
}

// ---- versions

function release(): { name: string; lts: string | undefined } {
  const lts = /#define NODE_VERSION_LTS_CODENAME "([^"]*)"/.exec(read("src/node_version.h"))?.[1];
  const isLts = /#define NODE_VERSION_IS_LTS 1/.test(read("src/node_version.h"));
  return { name: "node", lts: isLts ? lts : undefined };
}

/** The OpenSSL release Node bundles; lib/ gates require('crypto') on process.versions.openssl. */
function opensslVersion(): string {
  const fields = new Map(
    [...read("deps/openssl/openssl/VERSION.dat").matchAll(/^(\w+)=(.*)$/gm)].map(([, key = "", value = ""]) => [
      key,
      value
    ])
  );
  return `${fields.get("MAJOR")}.${fields.get("MINOR")}.${fields.get("PATCH")}${fields.get("PRE_RELEASE_TAG") ?? ""}`;
}

function versions(): Record<string, string> {
  const node = cDefines(read("src/node_version.h"));
  const uv = cDefines(read("deps/uv/include/uv/version.h"));
  const v8 = cDefines(read("deps/v8/include/v8-version.h"));
  const acorn: unknown = JSON.parse(read("deps/acorn/acorn/package.json"));
  const acornVersion = typeof acorn === "object" && acorn !== null && "version" in acorn ? String(acorn.version) : "";
  return {
    node: `${node.get("NODE_MAJOR_VERSION")}.${node.get("NODE_MINOR_VERSION")}.${node.get("NODE_PATCH_VERSION")}`,
    acorn: acornVersion,
    openssl: opensslVersion(),
    uv: `${uv.get("UV_VERSION_MAJOR")}.${uv.get("UV_VERSION_MINOR")}.${uv.get("UV_VERSION_PATCH")}`,
    v8: `${v8.get("V8_MAJOR_VERSION")}.${v8.get("V8_MINOR_VERSION")}.${v8.get("V8_BUILD_NUMBER")}.${v8.get("V8_PATCH_LEVEL")}`,
    modules: String(node.get("NODE_MODULE_VERSION"))
  };
}

// ---- Node's own enums

/** `AsyncWrap::ProviderType`: NONE first, in macro order, crypto providers only with OpenSSL. */
function asyncProviders(): string[] {
  const header = preprocess(read("src/async_wrap.h"), () => false).join("\n");
  const list = (macro: string): string[] => {
    const start = header.indexOf(`#define ${macro}(V)`);
    if (start < 0) return [];
    const body = header.slice(start, header.indexOf("\n\n", start));
    return [...body.matchAll(/V\((\w+)\)/g)].map((m) => m[1] ?? "");
  };
  return [...list("NODE_ASYNC_NON_CRYPTO_PROVIDER_TYPES"), ...list("NODE_ASYNC_CRYPTO_PROVIDER_TYPES")];
}

function exitCodes(): Record<string, number> {
  const header = read("src/node_exit_code.h");
  const start = header.indexOf("#define EXIT_CODE_LIST(V)");
  const body = header.slice(start, header.indexOf("\n\n", start));
  return Object.fromEntries([...body.matchAll(/V\((\w+),\s*(\d+)\)/g)].map((m) => [`k${m[1] ?? ""}`, Number(m[2])]));
}

/** `enum encoding` in node.h, as `string_decoder.encodings` lists it by value. */
function encodings(): string[] {
  const body = /enum encoding \{([^}]*)\}/.exec(read("src/node.h"))?.[1] ?? "";
  const names: Record<string, string> = {
    ASCII: "ascii",
    UTF8: "utf8",
    BASE64: "base64",
    UCS2: "utf16le",
    BINARY: "latin1",
    HEX: "hex",
    BUFFER: "buffer",
    BASE64URL: "base64url"
  };
  return body
    .split(",")
    .map((member) => member.trim())
    .filter((member) => member !== "" && !member.includes("="))
    .map((member) => {
      const name = names[member];
      if (name === undefined) throw new Error(`unknown encoding ${member}`);
      return name;
    });
}

/** The `V(NAME, "label")` entries of a list macro, in order. */
function macroList(rel: string, macro: string): string[] {
  const source = read(rel);
  const start = source.indexOf(`#define ${macro}(V)`);
  if (start < 0) throw new Error(`${macro} is not in ${rel}`);
  const body = source.slice(start, source.indexOf("\n\n", start));
  return [...body.matchAll(/V\((\w+),/g)].map((m) => m[1] ?? "");
}

// ---- http2 constants (node_http2.cc Initialize over node_http2.h, node_http_common.h, and nghttp2.h)

/** The V(...) entries of an X-macro, with the macros it names expanded in place; each entry's arguments as written. */
function xMacro(source: string, macro: string): string[][] {
  const clean = stripComments(source).replace(/\\\n/g, " ");
  const body = new RegExp(`#define ${macro}\\(V\\)([^\\n]*)`).exec(clean)?.[1];
  if (body === undefined) throw new Error(`${macro} is not defined`);
  const entries: string[][] = [];
  for (const m of body.matchAll(/\b(V|\w+)\(([^()]*)\)/g)) {
    if (m[1] === "V") entries.push(splitArgs(m[2] ?? "").map((arg) => arg.trim()));
    else if (m[2]?.trim() === "V") entries.push(...xMacro(source, m[1] ?? ""));
  }
  return entries;
}

/** `constexpr <type> NAME = expr;` declarations, unevaluated. */
function constexprs(source: string): Map<string, string> {
  return new Map(
    [...stripComments(source).matchAll(/constexpr\s+[\w:]+\s+(\w+)\s*=\s*([^;]+);/g)].map((m) => [
      m[1] ?? "",
      (m[2] ?? "").trim()
    ])
  );
}

function http2Constants(): {
  hidden: Record<string, number>;
  visible: Record<string, number | string>;
  errorNames: string[];
} {
  const http2 = read("src/node_http2.h");
  const common = read("src/node_http_common.h");
  const symbols = new Map([
    ...cSymbols(read("deps/nghttp2/lib/includes/nghttp2/nghttp2.h")),
    ...cSymbols(http2),
    ...constexprs(http2),
    ...cSymbols(common)
  ]);
  const sources = http2 + common;
  const value = (name: string): number => evaluateSymbol(name, symbols);
  const names = (macro: string): string[] => xMacro(sources, macro).map(([name]) => name ?? "");
  const visible: Record<string, number | string> = {};
  for (const name of names("HTTP2_CONSTANTS")) visible[name] = value(name);
  visible["NGHTTP2_DEFAULT_WEIGHT"] = value("NGHTTP2_DEFAULT_WEIGHT");
  for (const [name, literal] of xMacro(sources, "HTTP_KNOWN_HEADERS"))
    visible[`HTTP2_HEADER_${name}`] = cppString(literal ?? "");
  for (const [name, literal] of xMacro(sources, "HTTP_KNOWN_METHODS"))
    visible[`HTTP2_METHOD_${name}`] = cppString(literal ?? "");
  for (const [name, code] of xMacro(sources, "HTTP_STATUS_CODES")) visible[`HTTP_STATUS_${name}`] = Number(code);
  return {
    hidden: Object.fromEntries(names("HTTP2_HIDDEN_CONSTANTS").map((name) => [name, value(name)])),
    visible,
    errorNames: names("HTTP2_ERROR_CODES")
  };
}

// ---- output

function render(): string {
  const constants = constantsBinding();
  const { options, aliases } = cliOptions();
  const h2 = http2Constants();
  const json = (value: unknown): string => JSON.stringify(value, null, 2);
  return [
    "// Generated by packages/node-layer/scripts/generate-node-data.ts from packages/protocol/syscalls.json,",
    "// scripts/linux-supplement.ts, and third_party/node. Do not edit by hand.",
    "",
    `export const NODE_VERSIONS = ${json(versions())} as const;`,
    "",
    `export const NODE_RELEASE = ${json(release())} as const;`,
    "",
    `export const PRIVATE_SYMBOLS = ${json(symbolList("PER_ISOLATE_PRIVATE_SYMBOL_PROPERTIES"))} as const;`,
    "",
    `export const PER_ISOLATE_SYMBOLS = ${json(symbolList("PER_ISOLATE_SYMBOL_PROPERTIES"))} as const;`,
    "",
    `export const OS_CONSTANTS = ${json(constants["os"])} as const;`,
    `export const ERRNO_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["os.errno"])};`,
    `export const SIGNAL_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["os.signals"])};`,
    `export const PRIORITY_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["os.priority"])};`,
    `export const DLOPEN_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["os.dlopen"])};`,
    `export const FS_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["fs"])};`,
    `export const CRYPTO_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["crypto"])};`,
    "/** Infinity is spelled out: JSON has no literal for Z_MAX_CHUNK. */",
    `export const ZLIB_CONSTANTS: Readonly<Record<string, number>> = ${json(zlibConstants()).replace(/: null/g, ": Infinity")};`,
    `export const TRACE_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["trace"])};`,
    `export const INTERNAL_CONSTANTS: Readonly<Record<string, number>> = ${json(constants["internal"])};`,
    "",
    "/** internalBinding('http2'): the non-enumerable constants (NODE_DEFINE_HIDDEN_CONSTANT), then the rest in Node's order. */",
    `export const HTTP2_HIDDEN_CONSTANTS: Readonly<Record<string, number>> = ${json(h2.hidden)};`,
    `export const HTTP2_CONSTANTS: Readonly<Record<string, number | string>> = ${json(h2.visible)};`,
    `export const HTTP2_ERROR_NAMES = ${json(h2.errorNames)} as const;`,
    "",
    `export const ASYNC_PROVIDERS = ${json(asyncProviders())} as const;`,
    "",
    `export const EXIT_CODES = ${json(exitCodes())} as const;`,
    "",
    `export const ENCODINGS = ${json(encodings())} as const;`,
    "",
    "/** The constructors and namespaces (capitalized names) on Node's global: ECMAScript's and the web APIs Node has. */",
    `export const GLOBAL_INTERFACES: readonly string[] = ${json(
      Object.getOwnPropertyNames(globalThis)
        .filter((name) => /^[A-Z]/u.test(name))
        .sort()
    )};`,
    "",
    `export const PERFORMANCE_MILESTONES = ${json(macroList("src/node_perf_common.h", "NODE_PERFORMANCE_MILESTONES"))} as const;`,
    "",
    `export const PERFORMANCE_ENTRY_TYPES = ${json(macroList("src/node_perf_common.h", "NODE_PERFORMANCE_ENTRY_TYPES"))} as const;`,
    "",
    "/** libuv's error map on Linux: name, code, message. */",
    `export const UV_ERRORS: readonly (readonly [string, number, string])[] = ${json(uvErrors())};`,
    "",
    'export type CliOptionType = "boolean" | "integer" | "uinteger" | "string" | "stringList" | "hostPort" | "v8" | "noop";',
    "export type CliOptionValue = boolean | number | string | readonly string[] | { readonly host: string; readonly port: number } | undefined;",
    "export type CliOption = { readonly name: string; readonly type: CliOptionType; readonly helpText: string; readonly envVarSettings: number; readonly defaultIsTrue: boolean; readonly value?: CliOptionValue };",
    "",
    "/** Every option Node's parser defines, with its default for this build (no OpenSSL, inspector, SQLite, ICU). */",
    `export const CLI_OPTIONS: readonly CliOption[] = ${json(options)};`,
    "",
    `export const CLI_ALIASES: readonly (readonly [string, readonly string[]])[] = ${json(aliases)};`,
    ""
  ].join("\n");
}

const output = render();
if (process.argv.includes("--check")) {
  if (!fs.existsSync(outPath) || fs.readFileSync(outPath, "utf8") !== output) {
    console.error(
      `${path.relative(process.cwd(), outPath)} is stale; run node packages/node-layer/scripts/generate-node-data.ts`
    );
    process.exit(1);
  }
  console.log("node-data.ts is up to date");
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, output);
  console.log(`wrote ${path.relative(process.cwd(), outPath)}`);
}
