import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openSession } from "./harness.ts";
import type { GuestRun, Session } from "./harness.ts";

const SCRATCH = process.env["VK_NODE_PKGS"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-node/pkgs";
const INSTALL = [
  "S=/private/tmp/claude-501/s/683499648818/scratchpad/vk-node; mkdir -p $S/home $S/cache $S/pkgs; touch $S/npmrc; cd $S/pkgs;",
  "echo '{\"name\":\"vk-node-pkgs\",\"private\":true}' > package.json;",
  "HOME=$S/home npm_config_userconfig=$S/npmrc npm_config_cache=$S/cache npm install --registry=https://registry.npmjs.org/ --no-audit --no-fund",
  "semver@7.8.6 minimist@1.2.8 glob@10.5.0 fast-glob@3.3.3 tar@6.2.1 acorn@8.19.0 prettier@3.10.2 jose@5.10.0 jsonwebtoken@9.0.2"
].join(" ");
const GUEST_DIR = "/workspace/pkgs";
const BATCH = 200;
const only = process.env["INVOCATION"];

type Invocation = {
  readonly name: string;
  /** argv after `node`, relative to the workspace root, which is also the cwd. */
  readonly argv: readonly string[];
  readonly expectCode?: number;
  readonly timeoutMs?: number;
  /** Packages the invocation needs; it is skipped where the installed tree predates them. */
  readonly needs?: readonly string[];
  /** An evidenced layer gap: host Node must succeed, the layer must fail with stderr matching `stderr`. */
  readonly gap?: { readonly reason: string; readonly stderr: RegExp };
};

const FNV = `
const fnv = (bytes) => { let h = 0x811c9dc5; for (const b of bytes) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, '0'); };
`;

const SCRIPTS: Readonly<Record<string, string>> = {
  "scripts/jwt.js": `
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const jose = require('jose');
// Fixed keys, so RS256 and EdDSA signatures and the AES-GCM ciphertext are the same on every run.
const KEYS = {"rsa": "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDGroqAg5SyNuGB\\nzt6MM4C99Y//NR8VD9lldFhyClioqK/5LdEphQKWH20JMhHPd5FUDXrkUXfy2F35\\nOq3xawzsa2pDw+4OGyQmDjIvVkpsML3konhMXbOtPUpnbWMVFTRF5PwNfoHP0Ivc\\nqZ3ywxGHQ+WphbUh/hWCPKgv+l4ZgYsn/Kd9MbWShY3kvW9qzIn6THrhjzzDqlzL\\nhEwUxxWk6m9GtaKLMEmm5VL/jTDVJgcUdLf2kEn/hv6aalYRUGkIgx90IdrptyYx\\nKxKUJc0bFjaoxOk1O8z5C57/vA6PttYTGeFBZOAxZWgCRNK9kmhdH7Qd/UHBvXNO\\n68wLjl/pAgMBAAECggEADLMxGanpIimT6W8TY4ISfRIEISiAhiFVoI1hVSWhwsli\\nbKeOTGMhZf5rdkA3FzxQLXLdiiUTAvjsEneHxHwDskRJ4W8JLOmoBxUdOOo0Wg1I\\nXIo67YnuNE9/DafWXFo9byi5KK7cSWM0ek4O6wR0S5TLF2nIL3x4XEzYS2JrpW5s\\nRSvttc6ozWsDOvZvMgrovVM6jgNG0dnqfTe5c0i56gbjamArVBAMsTVPa3IhozIH\\nkEwrnxJnKGRxC2KuI6OkHznobZ6aK+TxBE/m2jEDr4i6R+/s1DPdOQ2017aCo9i0\\nZ3vJ/lhJzejVe6O4usLLUBKUyq7h1bEIvmyNtogRKQKBgQD3jsjjn6HXWMLrArTl\\nZXJTJwASfLKqwHJJ0gG7Jy5uX9Lc+X566uRn06c3seWgXRHrZEg0YxRxNj3a84fm\\nQDmTpI9bWlKDc40J5bUQnjM2s8/A+8NvepJj4r5PZdd2eQvsfFZfNFETkaoOfCf/\\ntayCjpgVwVrgqA8oRukiEnwQgwKBgQDNdQ/mqkfeRRCMRiB1wJXoMyUC/6Aq7/xW\\nTATu2lkmA47d7UZBNGP8iek5TG9yz5uUB41jxapZby+UvVD57d97oPAMF57PG63I\\nU7c51WWHoVpYAmAZfG8yLduhDxd268KIx6n4xDeyudLBTsvFQ5HtvzXAmovC9nP+\\nEP/xO9EKIwKBgH6i7wbp4QtdH5DCuLDkXUBGIhZS7b7FZXF32WTYnTrfD+n0Qwwz\\n3pVyQwcNnM6U7ZbBnOIXkRx8x9WaYHmbfxiUxLTRloYh9RMMC7ytgLtJ7kvlPktn\\noz0vf3T0Pu0e7MeTr0dSZusgx6JTRs7bK505vnjaiVeFAQP0ikvgstBrAoGBALmk\\nHEn/chCTtvAILSw4Zzr3e2nKL56cWRRge9SV1hdS/7PmwKQKAo4czm7Hcav7ikem\\ny0prQBCvNf7fUFuDY3sBX+SNMyFPkSaA/f1zo9l5IXiELPDaTl64sMpGKJ17SLru\\nLdZo9Sq4XIXt/JCxDRoUuyzcd4whw4y9L4V41tihAoGAIZPTGIrQ82mLxezRjgE3\\n8wWip6+uAOg7epjKjDeKdW/2Lu2ZPEZPgoBH5UX5IQGgsUBvk3ThDYPMDE8M8YEz\\nbRuzyT1TbzlSBH6vN84MxGSq9d7OQpGr5aY98meJveLCZSeO7lYzFfGURvkh6EC0\\nok62lUZRTbQLFYPTz5YGHIw=\\n-----END PRIVATE KEY-----\\n", "ec": "-----BEGIN PRIVATE KEY-----\\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgQ1OIK31lpPUzrlGb\\nfDVDVIyZ45CgVL0GoyoaH8tBZnihRANCAARkASujDQnaVYd5gcp1A/MNMPk0Yaba\\n61prU5PrwcRFwRPRzzr2Dl4fD2gcLlrWNNwBdDpFgm+rB6d6Gxvp5uqD\\n-----END PRIVATE KEY-----\\n", "ed": "-----BEGIN PRIVATE KEY-----\\nMC4CAQAwBQYDK2VwBCIEIHbJk7HuudSFR3axM1/rQuXbPh+8ZFLz5HeUzOL4/yoR\\n-----END PRIVATE KEY-----\\n"};
const rsa = crypto.createPrivateKey(KEYS.rsa), ec = crypto.createPrivateKey(KEYS.ec), ed = crypto.createPrivateKey(KEYS.ed);
const pub = (key) => crypto.createPublicKey(key);
const payload = { sub: 'user-1', role: 'admin', iat: 1700000000 };
(async () => {
  const rs = jwt.sign(payload, KEYS.rsa, { algorithm: 'RS256', keyid: 'k1' });
  console.log('jsonwebtoken RS256', rs);
  console.log('jsonwebtoken RS256 verify', JSON.stringify(jwt.verify(rs, pub(rsa).export({ type: 'spki', format: 'pem' }), { algorithms: ['RS256'], ignoreExpiration: true })));
  const es = jwt.sign(payload, KEYS.ec, { algorithm: 'ES256' });
  console.log('jsonwebtoken ES256 verify', JSON.stringify(jwt.verify(es, pub(ec), { algorithms: ['ES256'] })), es.split('.')[2].length);
  try { jwt.verify(rs.slice(0, -2) + 'AA', pub(rsa)); } catch (e) { console.log('jsonwebtoken tampered', e.name, e.message); }
  const josePs = await new jose.SignJWT(payload).setProtectedHeader({ alg: 'PS256' }).sign(rsa);
  console.log('jose PS256 verify', JSON.stringify((await jose.jwtVerify(josePs, pub(rsa))).payload));
  const joseRs = await new jose.SignJWT(payload).setProtectedHeader({ alg: 'RS256' }).sign(rsa);
  console.log('jose RS256', joseRs);
  const joseEd = await new jose.SignJWT(payload).setProtectedHeader({ alg: 'EdDSA' }).sign(ed);
  console.log('jose EdDSA', joseEd);
  console.log('jose EdDSA verify', JSON.stringify((await jose.jwtVerify(joseEd, pub(ed))).protectedHeader));
  const joseEs = await new jose.SignJWT(payload).setProtectedHeader({ alg: 'ES256' }).sign(ec);
  console.log('jose ES256 verify', JSON.stringify((await jose.jwtVerify(joseEs, pub(ec))).payload));
  console.log('jose cross verify', JSON.stringify((await jose.jwtVerify(rs, pub(rsa))).payload), jwt.verify(joseRs, pub(rsa)).sub);
  const jwk = await jose.exportJWK(pub(ec));
  console.log('jose JWK', JSON.stringify(jwk), await jose.calculateJwkThumbprint(jwk));
  const secret = crypto.createHash('sha256').update('dir key').digest();
  const jwe = await new jose.EncryptJWT(payload).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' }).encrypt(secret);
  console.log('jose JWE A256GCM', JSON.stringify((await jose.jwtDecrypt(jwe, secret)).payload));
  const { publicKey, privateKey } = await jose.generateKeyPair('RSA-OAEP-256');
  const jwe2 = await new jose.CompactEncrypt(new TextEncoder().encode('sealed')).setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A128CBC-HS256' }).encrypt(publicKey);
  console.log('jose JWE RSA-OAEP-256', new TextDecoder().decode((await jose.compactDecrypt(jwe2, privateKey)).plaintext));
  const key = crypto.createHash('sha256').update('aes key').digest(), iv = Buffer.alloc(12, 7);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('header'));
  const ct = Buffer.concat([cipher.update('attack at dawn'), cipher.final()]);
  const tag = cipher.getAuthTag();
  console.log('aes-256-gcm', ct.toString('hex'), tag.toString('hex'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from('header'));
  decipher.setAuthTag(tag);
  console.log('aes-256-gcm decrypt', Buffer.concat([decipher.update(ct), decipher.final()]).toString());
})();
`,
  "scripts/minimist.js": `
const parse = require('minimist');
const argv = parse(process.argv.slice(2), { boolean: ['v'], string: ['name'], alias: { n: 'name' }, default: { level: 3 }, '--': true });
console.log(JSON.stringify(argv));
`,
  "scripts/glob.js": `
const { globSync, glob, Glob } = require('glob');
(async () => {
  console.log(globSync('**/*.{js,md}', { cwd: 'tree' }).sort().join('\\n'));
  console.log('--');
  console.log((await glob('tree/**', { nodir: true, dot: true, ignore: 'tree/**/skip/**' })).sort().join('\\n'));
  console.log('--');
  const found = [];
  for await (const entry of new Glob('**/', { cwd: 'tree', withFileTypes: true })) found.push(entry.relativePosix() + ' ' + entry.isDirectory());
  console.log(found.sort().join('\\n'));
})();
`,
  "scripts/fast-glob.js": `
const fg = require('fast-glob');
(async () => {
  console.log(fg.sync(['**/*.js', '!**/skip/**'], { cwd: 'tree' }).sort().join('\\n'));
  console.log('--');
  console.log((await fg('tree/**', { onlyDirectories: true, dot: true })).sort().join('\\n'));
  console.log('--');
  const entries = await fg('**', { cwd: 'tree', dot: true, stats: true });
  console.log(entries.map((e) => e.path + ' ' + e.stats.size).sort().join('\\n'));
  const streamed = [];
  for await (const p of fg.stream('**/*.md', { cwd: 'tree' })) streamed.push(String(p));
  console.log(streamed.sort().join('\\n'));
})();
`,
  "scripts/tar-create.js": `
const tar = require('tar');
const fs = require('fs');
fs.rmSync('out', { recursive: true, force: true });
fs.mkdirSync('out');
(async () => {
  await tar.c({ file: 'out/tree.tar', cwd: 'tree', portable: true }, ['.']);
  tar.c({ file: 'out/sync.tar', cwd: 'tree', portable: true, sync: true }, ['lib', 'a.js']);
  const entries = [];
  await tar.t({ file: 'out/tree.tar', onentry: (e) => entries.push(e.type + ' ' + e.path + ' ' + e.size) });
  console.log(entries.sort().join('\\n'));
  const syncEntries = [];
  tar.t({ file: 'out/sync.tar', sync: true, onentry: (e) => syncEntries.push(e.path) });
  console.log(syncEntries.sort().join('\\n'));
  console.log('sizes', fs.statSync('out/tree.tar').size, fs.statSync('out/sync.tar').size);
})();
`,
  "scripts/tar-extract.js": `
${FNV}
const tar = require('tar');
const fs = require('fs');
const path = require('path');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? [p + '/', ...walk(p)] : [p + ' ' + fs.statSync(p).size + ' ' + fnv(fs.readFileSync(p))];
});
(async () => {
  fs.mkdirSync('out/x', { recursive: true });
  await tar.x({ file: 'out/tree.tar', cwd: 'out/x' });
  console.log(walk('out/x').join('\\n'));
  fs.mkdirSync('out/y', { recursive: true });
  await new Promise((resolve, reject) => fs.createReadStream('out/sync.tar').pipe(tar.x({ cwd: 'out/y', strip: 1 })).on('finish', resolve).on('error', reject));
  console.log(walk('out/y').join('\\n'));
  console.log(walk('tree').map((line) => line.replace(/^tree/, 'out/x')).join('\\n') === walk('out/x').join('\\n') ? 'round trip identical' : 'round trip differs');
})();
`,
  "scripts/tar-gzip.js": `
${FNV}
const tar = require('tar');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
fs.rmSync('out/gz', { recursive: true, force: true });
fs.mkdirSync('out/gz/x', { recursive: true });
(async () => {
  // A fixed mtime: the host tree and the kernel's copy are created at different instants, and the bytes are hashed.
  await tar.c({ file: 'out/gz/tree.tgz', cwd: 'tree', gzip: true, portable: true, mtime: new Date(1700000000000) }, ['.']);
  const tgz = fs.readFileSync('out/gz/tree.tgz');
  // The gzip header's OS byte is the host's (3 on Linux, 19 on macOS); the layer is Linux.
  const linux = Buffer.from(tgz);
  linux[9] = 3;
  console.log('tgz', tgz.length, fnv(linux), 'tar', fnv(zlib.gunzipSync(tgz)));
  console.log('integrity sha512-' + crypto.createHash('sha512').update(linux).digest('base64'));
  console.log('shasum', crypto.createHash('sha1').update(linux).digest('hex'));
  await tar.x({ file: 'out/gz/tree.tgz', cwd: 'out/gz/x' });
  const entries = [];
  await tar.t({ file: 'out/gz/tree.tgz', onentry: (e) => entries.push(e.path + ' ' + e.size) });
  console.log(entries.sort().join('\\n'));
  console.log(fs.readFileSync('out/gz/x/docs/readme.md', 'utf8').length, fnv(fs.readFileSync('out/gz/x/big.bin')));
})();
`,
  "scripts/acorn.js": `
${FNV}
const acorn = require('acorn');
const fs = require('fs');
const file = process.argv[2];
const sourceType = process.argv[3] || 'script';
const src = fs.readFileSync(file, 'utf8');
const t0 = Date.now();
const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType, locations: true });
const counts = new Map();
const types = [];
const stack = [ast];
let nodes = 0;
while (stack.length > 0) {
  const node = stack.pop();
  if (node === null || typeof node !== 'object') continue;
  if (Array.isArray(node)) { for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]); continue; }
  if (typeof node.type === 'string') { nodes++; counts.set(node.type, (counts.get(node.type) || 0) + 1); types.push(node.type, node.start); }
  for (const key of Object.keys(node)) if (key !== 'loc') stack.push(node[key]);
}
const top = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8);
console.log(file, src.length, 'chars', nodes, 'nodes', counts.size, 'types', 'hash', fnv(Buffer.from(types.join(','))));
console.log(top.map(([k, v]) => k + '=' + v).join(' '));
process.stderr.write('parse+walk ms ' + (Date.now() - t0) + '\\n');
`,
  "scripts/prettier-standalone.js": `
const fs = require('fs');
const prettier = require('prettier/standalone');
const babel = require('prettier/plugins/babel');
const estree = require('prettier/plugins/estree');
const markdown = require('prettier/plugins/markdown');
(async () => {
  for (const file of process.argv.slice(2)) {
    const parser = file.endsWith('.md') ? 'markdown' : 'babel';
    const out = await prettier.format(fs.readFileSync(file, 'utf8'), { parser, plugins: [babel, estree, markdown] });
    process.stdout.write('=== ' + file + '\\n' + out);
  }
})().catch((error) => { console.error(error); process.exit(2); });
`
};

function seededTree(): Record<string, string | Uint8Array> {
  const bin = new Uint8Array(300_000);
  let x = 12345;
  for (let i = 0; i < bin.length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    bin[i] = x >>> 24;
  }
  const long = `tree/long/${"d".repeat(60)}/${"e".repeat(60)}/file-with-a-long-name.txt`;
  return {
    "tree/a.js": "const a = 1;\nmodule.exports = a;\n",
    "tree/b.md": "# B\n",
    "tree/.hidden.js": "// hidden\n",
    "tree/lib/c.js": "exports.c = 3;\n",
    "tree/lib/deep/d.js": "exports.d = 4;\n",
    "tree/lib/deep/notes.md": "deep notes\n",
    "tree/skip/e.js": "exports.e = 5;\n",
    "tree/docs/readme.md": "readme\n".repeat(200),
    "tree/big.bin": bin,
    [long]: "long path entry needs a pax header\n",
    "input/ugly.js": "const   x= {a:1,b:[1,2,3],   c:function( y ){return y*2}};\nasync function  f(){ await   Promise.all([x.c(1),x.c(2)]) ; return `t${x.a}` }\nclass A extends B{ #p=1; static s(){ return this?.#p ?? 0 } }\n",
    "input/ugly.md": "Title\n===\n\n* one\n* two\n\n\n|a|b|\n|-|-|\n|1|2|\n"
  };
}

const INVOCATIONS: readonly Invocation[] = [
  { name: "semver-range-sort", argv: ["node_modules/semver/bin/semver.js", "-r", ">=1.2.0 <3.0.0", "2.9.9", "1.0.0", "1.2.3", "3.0.0", "1.10.0", "2.0.0-beta.1"] },
  { name: "semver-increment", argv: ["node_modules/semver/bin/semver.js", "-i", "preminor", "--preid", "rc", "1.2.3"] },
  { name: "semver-coerce-loose", argv: ["node_modules/semver/bin/semver.js", "--coerce", "-l", "v2.3 is out", "=1.4.x"] },
  { name: "semver-no-match", argv: ["node_modules/semver/bin/semver.js", "-r", "^9", "1.0.0", "2.0.0"], expectCode: 1 },
  { name: "minimist", argv: ["scripts/minimist.js", "-v", "--name=x", "-abc", "--no-color", "--num", "42", "-n", "y", "pos1", "--", "--raw", "-z"] },
  { name: "glob", argv: ["scripts/glob.js"] },
  { name: "fast-glob", argv: ["scripts/fast-glob.js"] },
  { name: "tar-create", argv: ["scripts/tar-create.js"] },
  { name: "tar-extract", argv: ["scripts/tar-extract.js"] },
  { name: "tar-gzip", argv: ["scripts/tar-gzip.js"] },
  { name: "acorn-typescript-plugin", argv: ["scripts/acorn.js", "node_modules/prettier/plugins/typescript.js"], timeoutMs: 120_000 },
  { name: "acorn-prettier-esm", argv: ["scripts/acorn.js", "node_modules/prettier/index.mjs", "module"], timeoutMs: 120_000 },
  { name: "acorn-cli", argv: ["node_modules/acorn/bin/acorn", "--ecma2024", "--locations", "node_modules/minimist/index.js"] },
  { name: "jwt-and-aes-gcm", argv: ["scripts/jwt.js"], timeoutMs: 120_000, needs: ["jose", "jsonwebtoken"] },
  { name: "prettier-standalone", argv: ["scripts/prettier-standalone.js", "input/ugly.js", "input/ugly.md", "node_modules/minimist/index.js"], timeoutMs: 120_000 },
  {
    name: "prettier-cli",
    argv: ["node_modules/prettier/bin/prettier.cjs", "input/ugly.js"],
    timeoutMs: 120_000,
    gap: {
      reason: "prettier's CLI loads its ES module entry with import(), which needs the browser's module service; Chrome runs it and matches host Node (packages/module-loader/test/browser/node-esm.test.ts)",
      stderr: /ERR_NODE_LAYER_ESM_NOT_SUPPORTED/
    }
  }
];

function listTree(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile()) out.push(path.relative(root, abs));
    }
  };
  visit(root);
  return out;
}

async function seedGuest(session: Session, files: Readonly<Record<string, string | Uint8Array>>): Promise<number> {
  const entries = Object.entries(files);
  for (let i = 0; i < entries.length; i += BATCH) {
    await session.plumber.writeFiles(Object.fromEntries(entries.slice(i, i + BATCH).map(([rel, data]) => [`${GUEST_DIR}/${rel}`, data])));
  }
  return entries.length;
}

function seedHost(dir: string, files: Readonly<Record<string, string | Uint8Array>>): void {
  for (const [rel, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  }
}

type HostRun = { readonly code: number; readonly stdout: string; readonly stderr: string; readonly ms: number };

function runOnHost(dir: string, invocation: Invocation): HostRun {
  const start = performance.now();
  const result = spawnSync(process.execPath, invocation.argv, {
    cwd: dir,
    input: "",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env["PATH"] ?? "", HOME: "/home/user" }
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, ms: performance.now() - start };
}

if (!fs.existsSync(path.join(SCRATCH, "node_modules"))) {
  console.log(`SKIP packages.test: no installed tree at ${SCRATCH}/node_modules. Install it with:\n  ${INSTALL}`);
  process.exit(0);
}

const nodeModules = path.join(SCRATCH, "node_modules");
const workspace: Record<string, string | Uint8Array> = { ...SCRIPTS, ...seededTree() };
for (const rel of listTree(nodeModules)) workspace[`node_modules/${rel}`] = fs.readFileSync(path.join(nodeModules, rel));

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-pkgs-"));
seedHost(hostDir, workspace);

const session = await openSession();
const missing = new Map<string, Set<string>>();
const failures: string[] = [];
const gaps: string[] = [];
let passed = 0;
try {
  const seedStart = performance.now();
  const count = await seedGuest(session, workspace);
  console.log(`seeded ${count} files into ${GUEST_DIR} in ${(performance.now() - seedStart).toFixed(0)} ms`);
  console.log("timings are single runs: layer = session.run wall time (worker boot included), host = spawnSync wall time");
  for (const invocation of INVOCATIONS) {
    if (only !== undefined && invocation.name !== only) continue;
    const absent = (invocation.needs ?? []).filter((name) => !fs.existsSync(path.join(nodeModules, name)));
    if (absent.length > 0) {
      console.log(`  SKIP ${invocation.name}: ${absent.join(", ")} not installed in ${SCRATCH}; reinstall with the command above`);
      continue;
    }
    const start = performance.now();
    const layer: GuestRun = await session.run({ argv: invocation.argv, cwd: GUEST_DIR, timeoutMs: invocation.timeoutMs ?? 60_000 });
    const layerMs = performance.now() - start;
    const host = runOnHost(hostDir, invocation);
    for (const [name, members] of Object.entries(layer.missing)) {
      const set = missing.get(name) ?? new Set<string>();
      members.forEach((member) => set.add(member));
      missing.set(name, set);
    }
    const timing = `layer ${layerMs.toFixed(0)} ms (guest total ${layer.timings.totalMs.toFixed(0)} ms), host ${host.ms.toFixed(0)} ms`;
    try {
      assert.equal(host.code, invocation.expectCode ?? 0, `host exit code (host stderr: ${host.stderr})`);
      if (invocation.gap !== undefined) {
        assert.notEqual(layer.code, 0, "the layer gap still fails");
        assert.match(layer.stderr, invocation.gap.stderr, "the layer fails for the recorded reason");
        gaps.push(invocation.name);
        console.log(`  GAP ${invocation.name}: ${invocation.gap.reason} [${timing}]`);
        continue;
      }
      assert.equal(layer.code, host.code, `exit code matches host Node (layer stderr: ${layer.stderr.slice(0, 2000)})`);
      assert.equal(layer.stdout, host.stdout, "stdout matches host Node");
      passed += 1;
      console.log(`  ok ${invocation.name} (${host.stdout.length} stdout chars) [${timing}]`);
    } catch (error) {
      failures.push(invocation.name);
      console.log(`  FAIL ${invocation.name} [${timing}]: ${error instanceof Error ? error.message.slice(0, 3000) : String(error)}`);
      if (layer.stderr !== "") console.log(`    layer stderr: ${layer.stderr.slice(0, 2000)}`);
    }
  }
} finally {
  await session.close();
  fs.rmSync(hostDir, { recursive: true, force: true });
}
const union = [...missing].filter(([, members]) => members.size > 0).map(([name, members]) => `${name}: ${[...members].sort().join(", ")}`);
console.log(`binding members read but not provided (union):\n    ${union.length > 0 ? union.join("\n    ") : "(none)"}`);
console.log(`invocations: ${passed} passed, ${gaps.length} recorded gaps, ${failures.length} failed${failures.length > 0 ? ` (${failures.join(", ")})` : ""}`);
if (failures.length > 0) process.exitCode = 1;
