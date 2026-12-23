// Programs run both on the node layer and on host Node; each prints what it observed so the two
// outputs can be compared byte for byte. `divergence` names an accepted, documented difference.
import { ASYNC_CONTEXT_SCENARIOS } from "./async-context-scenarios.ts";
import { NATIVE_SCENARIOS } from "./native-scenarios.ts";

export type Scenario = {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  /** Relative to the scenario directory; argv[1] is resolved against it. */
  readonly main: string;
  readonly args?: readonly string[];
  readonly stdin?: string;
  readonly expectCode?: number;
  /** When stdout is checked for content rather than compared with host Node. */
  readonly compare?: "stdout" | "code-only";
  /** Files written with mode 0755, such as `#!` scripts. */
  readonly executables?: readonly string[];
  readonly divergence?: string;
  /**
   * Lines that separate processes print to one stdout with no order Node guarantees between them.
   * Their positions are compared as one set; every other line keeps its place.
   */
  readonly unorderedLines?: readonly string[];
};

const big = (lines: number): string =>
  Array.from({ length: lines }, (_value, i) => `line ${i} ${"x".repeat(i % 97)}`).join("\n");

export const SCENARIOS: readonly Scenario[] = [
  {
    name: "fs-sync",
    main: "main.js",
    files: {
      "main.js": `
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, 'work');
fs.mkdirSync(path.join(dir, 'a/b/c'), { recursive: true });
console.log('mkdirp again', fs.mkdirSync(path.join(dir, 'a/b/c'), { recursive: true }));
fs.writeFileSync(path.join(dir, 'a/one.txt'), 'hello');
fs.appendFileSync(path.join(dir, 'a/one.txt'), ' world');
console.log(fs.readFileSync(path.join(dir, 'a/one.txt'), 'utf8'));
console.log(fs.readFileSync(path.join(dir, 'a/one.txt')).toString('hex'));
const st = fs.statSync(path.join(dir, 'a/one.txt'));
console.log(st.isFile(), st.isDirectory(), st.size, st.mode & 0o777, typeof st.mtimeMs, st.mtime instanceof Date);
console.log(fs.statSync(path.join(dir, 'missing'), { throwIfNoEntry: false }));
fs.symlinkSync('one.txt', path.join(dir, 'a/link'));
console.log(fs.readlinkSync(path.join(dir, 'a/link')), fs.lstatSync(path.join(dir, 'a/link')).isSymbolicLink());
console.log(path.relative(dir, fs.realpathSync(path.join(dir, 'a/link'))), path.relative(dir, fs.realpathSync.native(path.join(dir, 'a/link'))));
fs.linkSync(path.join(dir, 'a/one.txt'), path.join(dir, 'a/hard.txt'));
console.log(fs.statSync(path.join(dir, 'a/one.txt')).nlink);
fs.renameSync(path.join(dir, 'a/hard.txt'), path.join(dir, 'a/b/moved.txt'));
console.log(fs.readdirSync(path.join(dir, 'a')));
console.log(fs.readdirSync(path.join(dir, 'a'), { withFileTypes: true }).map((d) => d.name + ':' + d.isDirectory() + ':' + d.isSymbolicLink()));
console.log(fs.readdirSync(dir, { recursive: true }).sort());
const fd = fs.openSync(path.join(dir, 'a/one.txt'), 'r+');
const buf = Buffer.alloc(5);
console.log(fs.readSync(fd, buf, 0, 5, 6), buf.toString());
fs.ftruncateSync(fd, 5);
fs.fsyncSync(fd);
console.log(fs.fstatSync(fd).size);
fs.closeSync(fd);
fs.chmodSync(path.join(dir, 'a/one.txt'), 0o600);
console.log((fs.statSync(path.join(dir, 'a/one.txt')).mode & 0o777).toString(8));
fs.utimesSync(path.join(dir, 'a/one.txt'), 1000, 2000);
console.log(fs.statSync(path.join(dir, 'a/one.txt')).mtimeMs);
fs.accessSync(path.join(dir, 'a/one.txt'), fs.constants.R_OK);
console.log(fs.existsSync(path.join(dir, 'a/one.txt')), fs.existsSync(path.join(dir, 'nope')));
fs.copyFileSync(path.join(dir, 'a/one.txt'), path.join(dir, 'copy.txt'));
try { fs.copyFileSync(path.join(dir, 'a/one.txt'), path.join(dir, 'copy.txt'), fs.constants.COPYFILE_EXCL); } catch (e) { console.log(e.code, e.syscall); }
const tmp = fs.mkdtempSync(path.join(dir, 'tmp-'));
console.log(path.basename(tmp).length, fs.statSync(tmp).isDirectory());
for (const op of [() => fs.readFileSync(path.join(dir, 'nope')), () => fs.rmdirSync(path.join(dir, 'a')), () => fs.mkdirSync(path.join(dir, 'a')), () => fs.openSync(path.join(dir, 'a/one.txt/x'), 'r')]) {
  try { op(); } catch (e) { console.log(e.code, e.errno === -require('os').constants.errno[e.code], e.syscall, path.relative(dir, e.path), e.message.replace(dir, '<dir>')); }
}
fs.rmSync(path.join(dir, 'a'), { recursive: true });
fs.rmSync(path.join(dir, 'gone'), { force: true });
console.log(fs.readdirSync(dir).length);
`
    }
  },
  {
    name: "fs-async-and-promises",
    main: "main.js",
    files: {
      "main.js": `
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const file = path.join(__dirname, 'data.txt');
const order = [];
fs.writeFile(file, 'async data', (err) => {
  order.push('writeFile ' + err);
  fs.readFile(file, 'utf8', (err, text) => {
    order.push('readFile ' + text);
    fs.stat(file, (err, st) => {
      order.push('stat ' + st.size);
      fs.readdir(__dirname, (err, names) => {
        order.push('readdir ' + names.sort().join(','));
        fs.open(file, 'r', (err, fd) => {
          const buf = Buffer.alloc(5);
          fs.read(fd, buf, 0, 5, 0, (err, n) => {
            order.push('read ' + n + ' ' + buf);
            fs.close(fd, () => {
              fs.readFile(path.join(__dirname, 'nope'), (err) => {
                order.push('missing ' + err.code);
                promises().then(() => console.log(order.join('\\n')));
              });
            });
          });
        });
      });
    });
  });
});
async function promises() {
  await fsp.writeFile(file, 'promise data');
  order.push('p.readFile ' + (await fsp.readFile(file, 'utf8')));
  const h = await fsp.open(file, 'r');
  const { bytesRead, buffer } = await h.read(Buffer.alloc(7), 0, 7, 0);
  order.push('p.read ' + bytesRead + ' ' + buffer);
  order.push('p.stat ' + (await h.stat()).size);
  await h.close();
  await fsp.mkdir(path.join(__dirname, 'x/y'), { recursive: true });
  order.push('p.readdir ' + (await fsp.readdir(__dirname)).sort().join(','));
  await fsp.rm(path.join(__dirname, 'x'), { recursive: true });
  try { await fsp.access(path.join(__dirname, 'x')); } catch (e) { order.push('p.access ' + e.code); }
  const dir = await fsp.opendir(__dirname);
  const names = [];
  for await (const d of dir) names.push(d.name);
  order.push('p.opendir ' + names.sort().join(','));
}
`
    }
  },
  {
    name: "stream-pipeline-backpressure",
    main: "main.js",
    files: {
      "main.js": `
const fs = require('fs');
const path = require('path');
const { Transform, pipeline } = require('stream');
const src = path.join(__dirname, 'big.txt');
const dst = path.join(__dirname, 'upper.txt');
const line = 'the quick brown fox jumps over the lazy dog 0123456789\\n';
fs.writeFileSync(src, line.repeat(Math.ceil((5 * 1024 * 1024) / line.length)));
let chunks = 0;
let maxBuffered = 0;
const upper = new Transform({
  highWaterMark: 16 * 1024,
  transform(chunk, enc, cb) {
    chunks++;
    maxBuffered = Math.max(maxBuffered, this.writableLength);
    cb(null, chunk.toString('latin1').toUpperCase());
  },
});
const out = fs.createWriteStream(dst, { highWaterMark: 64 * 1024 });
let drains = 0;
out.on('drain', () => drains++);
pipeline(fs.createReadStream(src, { highWaterMark: 64 * 1024 }), upper, out, (err) => {
  const a = fs.statSync(src).size;
  const b = fs.statSync(dst).size;
  const head = fs.readFileSync(dst, 'latin1').slice(0, 20);
  console.log('done', err, a === b, a > 5e6, head, chunks > 50, drains > 0, maxBuffered <= 64 * 1024);
});
`
    }
  },
  {
    name: "stream-objects-and-iterators",
    main: "main.js",
    files: {
      "main.js": `
const { Readable, Writable, PassThrough, finished } = require('stream');
const { once } = require('events');
async function main() {
  const seen = [];
  for await (const x of Readable.from([1, 2, 3])) seen.push(x);
  console.log(seen);
  const pt = new PassThrough();
  const parts = [];
  pt.on('data', (d) => parts.push(String(d)));
  pt.write('a'); pt.write('b'); pt.end('c');
  await once(pt, 'end');
  console.log(parts.join(''));
  const sink = new Writable({ write(c, e, cb) { setImmediate(cb); } });
  for (let i = 0; i < 5; i++) sink.write('x');
  sink.end();
  await new Promise((r) => finished(sink, r));
  console.log('finished', sink.writableFinished);
  console.log(await Readable.from(['x', 'y']).toArray());
}
main();
`
    }
  },
  {
    name: "timers-order",
    main: "main.js",
    files: {
      "main.js": `
// Only orders Node guarantees: each of these holds however long any step takes.
const log = [];
setTimeout(() => log.push('timeout 5'), 5);
setTimeout(() => log.push('timeout 20'), 20);
const t = setTimeout(() => log.push('never'), 1);
clearTimeout(t);
let n = 0;
const iv = setInterval(() => { log.push('interval ' + ++n); if (n === 3) clearInterval(iv); }, 2);
setImmediate(() => log.push('immediate 1'));
setImmediate(() => { log.push('immediate 2'); setImmediate(() => log.push('immediate nested')); });
require('fs').readFile(__filename, () => {
  setTimeout(() => log.push('io timeout'), 0);
  setImmediate(() => log.push('io immediate'));
});
process.on('exit', () => {
  console.log(log.filter((e) => !e.startsWith('interval') && !e.startsWith('io') && e !== 'timeout 20').join(','));
  console.log(log.filter((e) => e.startsWith('timeout')).join(','));
  console.log(log.filter((e) => e.startsWith('io')).join(','));
  console.log(log.filter((e) => e.startsWith('interval')).join(','));
});
const { setTimeout: sleep } = require('timers/promises');
sleep(1, 'v').then((v) => console.log('timers/promises', v));
// A timer and an immediate set in the same turn run in an order that depends on whether the timer
// is due when the loop starts. Waiting the 5 ms out makes it due, so the first timers phase runs it
// before the check phase runs any immediate. 'timeout 20' stays out of the first line: whether it
// is due by then is up to the clock.
const start = performance.now();
while (performance.now() - start < 10);
`
    }
  },
  {
    name: "tick-and-microtask-order",
    main: "main.js",
    files: {
      "main.js": `
const log = [];
process.nextTick(() => log.push('tick 1'));
Promise.resolve().then(() => log.push('promise 1'));
queueMicrotask(() => log.push('microtask 1'));
process.nextTick(() => { log.push('tick 2'); Promise.resolve().then(() => log.push('promise from tick')); process.nextTick(() => log.push('tick from tick')); });
setTimeout(() => {
  process.nextTick(() => log.push('timer tick'));
  Promise.resolve().then(() => { log.push('timer promise'); process.nextTick(() => log.push('tick from timer promise')); });
  setImmediate(() => {
    Promise.resolve().then(() => { process.nextTick(() => log.push('tick in promise')); Promise.resolve().then(() => log.push('promise in promise')); });
    setTimeout(() => console.log(log.join('\\n')), 5);
  });
}, 1);
`
    }
  },
  {
    name: "timers-drain-between",
    main: "main.js",
    files: {
      "main.js": `
const log = [];
setTimeout(() => {
  log.push('t1');
  Promise.resolve().then(() => log.push('p1'));
  queueMicrotask(() => process.nextTick(() => { log.push('tick from t1 microtask'); Promise.resolve().then(() => log.push('p from that tick')); }));
}, 1);
setTimeout(() => { log.push('t2'); process.nextTick(() => log.push('t2 tick')); }, 1);
setTimeout(() => log.push('t3'), 1);
setTimeout(() => { clearTimeout(cleared); log.push('t4 clears t5'); }, 1);
const cleared = setTimeout(() => log.push('t5'), 1);
setTimeout(() => console.log(log.join('\\n')), 20);
`
    }
  },
  {
    name: "microtask-drain-divergence",
    main: "main.js",
    compare: "stdout",
    divergence:
      "JS cannot drain the microtask queue synchronously (design 8.5). Host Node prints micro,after tickCallback,t1,p1,t2,i1,ip1,i2: " +
      "process._tickCallback() drains microtasks on the spot, and Node drains them between immediates that are due in the same batch. " +
      "The layer runs them when the batch of immediates returns; between timers it ends the task, so they drain there as in Node.",
    files: {
      "main.js":
        "const log=[]; setTimeout(() => { log.push('t1'); Promise.resolve().then(() => log.push('p1')); }, 1); setTimeout(() => log.push('t2'), 1); " +
        "setImmediate(() => { log.push('i1'); Promise.resolve().then(() => log.push('ip1')); }); setImmediate(() => log.push('i2')); " +
        "Promise.resolve().then(() => log.push('micro')); process._tickCallback(); log.push('after tickCallback'); " +
        "const end = Date.now() + 5; while (Date.now() < end); setTimeout(() => console.log(log.join(',')), 20);"
    }
  },
  {
    name: "exit-pending-timer",
    main: "main.js",
    files: {
      "main.js": "setTimeout(() => console.log('fired'), 30); process.on('exit', (c) => console.log('exit', c));"
    }
  },
  {
    name: "exit-unrefed-timer",
    main: "main.js",
    files: {
      "main.js":
        "setTimeout(() => console.log('never'), 50).unref(); setImmediate(() => console.log('immediate')); process.on('exit', (c) => console.log('exit', c));"
    }
  },
  {
    name: "exit-open-read-stream",
    main: "main.js",
    files: {
      "main.js":
        "const s = require('fs').createReadStream(__filename); s.on('data', (d) => console.log('bytes', d.length)); s.on('close', () => console.log('closed')); process.on('exit', (c) => console.log('exit', c));"
    }
  },
  {
    name: "exit-nothing-and-beforeexit",
    main: "main.js",
    files: {
      "main.js": `
let rounds = 0;
process.on('beforeExit', (code) => { console.log('beforeExit', code, rounds); if (rounds++ < 2) setTimeout(() => console.log('revived', rounds), 1); });
process.on('exit', (code) => console.log('exit', code));
console.log('main done');
`
    }
  },
  {
    name: "exit-code-and-process-exit",
    main: "main.js",
    expectCode: 3,
    files: {
      "main.js":
        "process.exitCode = 5; process.on('exit', (c) => { console.log('exit', c, process.exitCode); }); setTimeout(() => { process.exit(3); console.log('unreachable'); }, 1);"
    }
  },
  {
    name: "exit-code-only",
    main: "main.js",
    expectCode: 42,
    files: { "main.js": "process.exitCode = 42; console.log('set');" }
  },
  {
    name: "uncaught-exception",
    main: "main.js",
    expectCode: 1,
    compare: "code-only",
    files: {
      "main.js":
        "console.log('before'); process.on('exit', (c) => console.log('exit', c)); setTimeout(() => { throw new Error('boom'); }, 1);"
    }
  },
  {
    name: "uncaught-exception-handled",
    main: "main.js",
    files: {
      "main.js":
        "process.on('uncaughtException', (e, origin) => console.log('caught', e.message, origin)); setTimeout(() => { throw new Error('boom'); }, 1); setTimeout(() => console.log('still running'), 5);"
    }
  },
  {
    name: "unhandled-rejection",
    main: "main.js",
    expectCode: 1,
    compare: "code-only",
    files: {
      "main.js":
        "console.log('before'); Promise.reject(new Error('nope')); setTimeout(() => console.log('not reached'), 50);"
    }
  },
  {
    name: "unhandled-rejection-listener",
    main: "main.js",
    files: {
      "main.js":
        "process.on('unhandledRejection', (r, p) => console.log('unhandled', r.message, p instanceof Promise)); Promise.reject(new Error('nope')); setTimeout(() => console.log('alive'), 5);"
    }
  },
  {
    name: "require-graph",
    main: "app/main.js",
    files: {
      "app/main.js": `
const lib = require('./lib');
const data = require('./data.json');
const pkg = require('pkg');
const sub = require('pkg/feature');
console.log(lib.name, data.items.length, pkg.kind, sub, require('scoped-x').id);
try { require('pkg/private'); } catch (e) { console.log(e.code); }
try { require('./missing'); } catch (e) { console.log(e.code); }
const { createRequire } = require('module');
const r = createRequire(require('path').join(__dirname, 'node_modules', 'pkg', 'index.js'));
console.log(r('./lib/feature.js'));
console.log(require.resolve('pkg').endsWith('node_modules/pkg/index.cjs'), Object.keys(require.cache).length > 3);
console.log(module.paths[0].endsWith('app/node_modules'), require.main === module);
console.log(typeof require('module').builtinModules.length, require('node:path') === require('path'));
`,
      "app/lib/index.js": "exports.name = 'lib-' + require('./helper').x;",
      "app/lib/helper.js": "module.exports = { x: 42 };",
      "app/data.json": '{"items":[1,2,3]}',
      "app/node_modules/pkg/package.json":
        '{"name":"pkg","exports":{".":{"require":"./index.cjs","import":"./index.mjs"},"./feature":"./lib/feature.js"}}',
      "app/node_modules/pkg/index.cjs": "module.exports = { kind: 'cjs' };",
      "app/node_modules/pkg/index.mjs": "export const kind = 'esm';",
      "app/node_modules/pkg/lib/feature.js": "module.exports = 'feature';",
      "app/node_modules/pkg/private.js": "module.exports = 'private';",
      "app/node_modules/scoped-x/package.json": '{"name":"scoped-x","main":"main.js"}',
      "app/node_modules/scoped-x/main.js": "exports.id = 'scoped';"
    }
  },
  {
    name: "core-modules",
    main: "main.js",
    files: {
      "main.js": `
const os = require('os');
const path = require('path');
const util = require('util');
const { EventEmitter } = require('events');
console.log(os.EOL === '\\n', os.endianness(), typeof os.release(), os.homedir(), os.tmpdir());
console.log(os.cpus().length > 0, os.totalmem() > 0, os.freemem() > 0, typeof os.uptime(), os.loadavg().length, os.availableParallelism() > 0);
console.log(typeof os.userInfo().username, os.hostname().length > 0, os.constants.signals.SIGINT, os.constants.errno.ENOENT);
console.log(path.join('/a/b', '../c', './d'), path.relative(process.cwd(), path.resolve('x')), path.basename('/a/b.txt', '.txt'), path.extname('a.tar.gz'), path.parse('/x/y.z'));
console.log(util.inspect({ a: [1, { b: new Map([[1, 2]]) }], s: new Set(['x']), d: new Date(0), r: /x/g, f() {}, n: null, big: 10n, sym: Symbol('s') }, { depth: 4 }));
console.log(util.format('%s %d %i %j %o', 'str', 4.5, 7.9, { j: 1 }, [1]), util.types.isPromise(Promise.resolve()));
console.log(util.inspect(new Error('err message')).split('\\n')[0]);
class Custom { [util.inspect.custom]() { return 'CUSTOM'; } }
console.log(util.inspect(new Custom()), util.isDeepStrictEqual({ a: 1 }, { a: 1 }));
const b = Buffer.from('héllo wörld');
console.log(b.length, b.toString('base64'), b.toString('hex').slice(0, 10), Buffer.from(b.toString('base64'), 'base64').toString());
console.log(Buffer.concat([Buffer.from([1, 2]), Buffer.alloc(2, 'a')]), Buffer.compare(Buffer.from('a'), Buffer.from('b')), b.indexOf('wö'), b.includes('xyz'));
const w = Buffer.alloc(16); w.writeUInt32BE(0xdeadbeef, 0); w.writeDoubleLE(1.5, 8);
console.log(w.readUInt32BE(0).toString(16), w.readDoubleLE(8), w.subarray(0, 4).swap16().toString('hex'), Buffer.from('aGk', 'base64url').toString());
console.log(new TextDecoder().decode(new TextEncoder().encode('ünïcödé')), Buffer.byteLength('ü€😀'), Buffer.from('😀').toString('utf16le').length);
const e = new EventEmitter();
e.once('x', (v) => console.log('once', v));
e.on('x', (v) => console.log('on', v));
e.emit('x', 1); e.emit('x', 2);
console.log(e.listenerCount('x'), EventEmitter.defaultMaxListeners);
const { StringDecoder } = require('string_decoder');
const sd = new StringDecoder('utf8');
const euro = Buffer.from('€');
console.log(JSON.stringify(sd.write(euro.subarray(0, 1)) + '|' + sd.write(euro.subarray(1)) + '|' + sd.end()));
console.log(new URL('https://user:pw@例え.jp:8080/p/a?q=1#h').href, new URL('../x?y#z', 'http://a/b/c').href, require('url').fileURLToPath('file:///a%20b/c'));
console.log(require('url').pathToFileURL('/tmp/a b#c?d').href, new URLSearchParams('a=1&b=2&a=3').getAll('a'));
console.log(require('zlib').constants.BROTLI_PARAM_MODE, require('zlib').constants.Z_MAX_CHUNK, typeof require('zlib').createGzip);
console.log(require('querystring').stringify({ a: [1, 2], b: 'x y' }), require('assert').strictEqual(1, 1), typeof structuredClone({ a: 1 }));
`
    }
  },
  {
    name: "process-identity",
    main: "main.js",
    compare: "stdout",
    files: {
      "main.js": `
console.log(process.platform, process.arch, process.version, process.versions.node, 'webcontainer' in process.versions, typeof process.versions.v8);
console.log(process.argv.length, process.argv[0], process.argv[2], process.execPath, process.argv0);
console.log(process.cwd(), process.env.HOME, typeof process.pid, process.ppid > 0, process.title, process.release.name);
console.log(process.config.variables.host_arch, process.features.inspector, typeof process.hrtime.bigint(), process.uptime() >= 0, process.memoryUsage().heapUsed >= 0);
process.chdir('/tmp'); console.log(process.cwd());
console.log(process.umask().toString(8), typeof process.getuid(), process.emitWarning.length);
const report = (() => { try { return process.report?.getReport?.(); } catch (e) { return e.code; } })();
console.log(typeof report);
`
    },
    args: ["extra-arg"]
  },
  {
    name: "navigator-language",
    main: "main.js",
    files: {
      "main.js": `
console.log(typeof navigator.language, navigator.language.length > 0, navigator.languages.length);
console.log(navigator.language === new Intl.DateTimeFormat().resolvedOptions().locale);
`
    }
  },
  {
    name: "text-decoder-shared-and-fatal",
    main: "main.js",
    files: {
      "main.js": `
const shared = new Uint8Array(new SharedArrayBuffer(4));
shared.set([0x68, 0x69, 0x21, 0x0a]);
console.log(JSON.stringify(new TextDecoder().decode(shared)), JSON.stringify(new TextDecoder('utf-8', { fatal: true }).decode(shared)));
console.log(JSON.stringify(Buffer.from(shared.buffer).toString()), require('buffer').isUtf8(shared));
for (const bytes of [[0xff], [0xc3], [0x89, 0x50, 0x4e, 0x47]]) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(bytes));
    console.log('decoded');
  } catch (error) {
    console.log(error.name, error.code, error.message, Object.keys(error), error instanceof TypeError);
  }
}
`
    }
  },
  {
    name: "stdin-echo",
    main: "main.js",
    stdin: "first line\nsecond line\n",
    files: {
      "main.js":
        "let all = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => all += d); process.stdin.on('end', () => console.log(JSON.stringify(all.toUpperCase())));"
    }
  },
  {
    name: "big-stdout",
    main: "main.js",
    files: {
      "main.js": `const line = ${JSON.stringify(big(1))}; for (let i = 0; i < 20000; i++) process.stdout.write(i + ' ' + 'y'.repeat(60) + '\\n'); process.stdout.write('end\\n');`
    }
  },
  {
    name: "esm-in-node-worker",
    main: "main.js",
    compare: "stdout",
    divergence:
      "a Node worker has no module service, so import() fails with ERR_NODE_LAYER_ESM_NOT_SUPPORTED, while require() of an ES module evaluates it in the layer; Chrome runs ES modules (tests/system/browser/node-esm.test.ts)",
    files: {
      "main.js": `
import('./x.mjs').then(() => console.log('loaded'), (e) => console.log('import()', e.code));
new Function('return import("node:os")')().then((os) => console.log('HOST MODULE LOADED', os.platform()), (e) => console.log('Function import()', e.code));
(0, eval)('import("node:fs")').then(() => console.log('HOST MODULE LOADED'), (e) => console.log('eval import()', e.code));
try { console.log('require mjs', require('./y.mjs').y); } catch (e) { console.log('require mjs', e.code); }
`,
      "x.mjs": "export const x = 1;",
      "y.mjs": "export const y = 1;"
    }
  },
  {
    name: "fs-linux-errors",
    main: "main.js",
    compare: "stdout",
    divergence: "host Node here is macOS; Linux reports EISDIR for unlink of a directory and errno -39 for ENOTEMPTY",
    files: {
      "main.js": `
const fs = require('fs');
fs.mkdirSync(__dirname + '/d/e', { recursive: true });
for (const op of [() => fs.unlinkSync(__dirname + '/d'), () => fs.rmdirSync(__dirname + '/d'), () => fs.readdirSync(__filename), () => fs.writeFileSync(__dirname + '/d', 'x')]) {
  try { op(); } catch (e) { console.log(e.code, e.errno, e.syscall); }
}
console.log(require('os').constants.errno.EAGAIN, require('fs').constants.O_CREAT, require('fs').constants.O_DIRECTORY, require('os').constants.signals.SIGCHLD);
`
    }
  },
  {
    name: "fs-watch",
    main: "main.js",
    compare: "stdout",
    divergence: "the layer follows inotify as on Linux; a macOS host reports this create as 'change watched'",
    files: {
      "main.js": `
const fs = require('fs');
fs.mkdirSync('watched', { recursive: true });
const watcher = fs.watch('watched', (eventType, filename) => {
  console.log(eventType, filename);
  watcher.close();
});
watcher.on('close', () => console.log('closed'));
fs.writeFileSync('watched/a', 'x');
`
    }
  },
  {
    name: "vm-context",
    main: "main.js",
    files: {
      "main.js": `
const vm = require('vm');
const context = vm.createContext({ seed: 2, log: [] });
console.log(vm.isContext(context), vm.isContext({}));
console.log(vm.runInContext('var x = seed * 21; function f() { return x + 1; } y = f(); log.push(typeof process, typeof require, typeof Array, typeof globalThis.seed); x', context));
console.log(context.x, context.y, typeof context.f, context.log.join());
console.log(vm.runInContext('f() + y', context));
console.log(vm.runInNewContext('a + b', { a: 1, b: 2 }));
console.log(vm.runInContext('(function(){return {webpackChunkName: "chunk", webpackPrefetch: true};})()', vm.createContext(undefined, { name: 'Magic Comment Parser', codeGeneration: { strings: false, wasm: false } })));
console.log(vm.runInContext('this.z = 5; globalThis === this', context), context.z);
const fn = vm.compileFunction('return seed + n', ['n'], { parsingContext: context });
console.log(fn(40));
const script = new vm.Script('seed += 1; seed');
console.log(script.runInContext(context), script.runInContext(context), context.seed);
try { vm.runInContext('throw new TypeError("inside")', context); } catch (error) { console.log(error.message); }
try { vm.runInContext('(', context); } catch (error) { console.log(error.name); }
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
context.als = als;
context.setTimeout = setTimeout;
als.run('in context', () => vm.runInContext('(async () => { await null; await new Promise((resolve) => setTimeout(resolve, 1)); return [als.getStore(), seed].join(); })()', context)).then((value) => console.log('async', value));
`
    }
  },
  {
    name: "async-local-storage",
    main: "main.js",
    files: {
      "main.js": `
const { AsyncLocalStorage } = require("node:async_hooks");
const { Readable } = require("node:stream");
const { setTimeout: sleep } = require("node:timers/promises");
const als = new AsyncLocalStorage();
const out = [];
const seen = (label) => out.push(\`\${label}=\${als.getStore() ?? "-"}\`);

async function* gen() {
  seen("gen-start");
  await null;
  seen("gen-after-await");
  yield 1;
  seen("gen-after-yield");
  yield 2;
}

async function request(id) {
  seen(\`\${id}:sync\`);
  await null;
  seen(\`\${id}:await-null\`);
  await new Promise((resolve) => setTimeout(resolve, id === "a" ? 5 : 1));
  seen(\`\${id}:await-timer\`);
  await Promise.all([sleep(1), Promise.resolve(1)]);
  seen(\`\${id}:promise-all\`);
  await { then: (resolve) => resolve(1) };
  seen(\`\${id}:thenable\`);
  await new Promise((resolve) => process.nextTick(() => { seen(\`\${id}:nextTick\`); resolve(); }));
  await new Promise((resolve) => queueMicrotask(() => { seen(\`\${id}:queueMicrotask\`); resolve(); }));
  await new Promise((resolve) => setImmediate(() => { seen(\`\${id}:setImmediate\`); resolve(); }));
  for await (const chunk of Readable.from(["x", "y"])) seen(\`\${id}:stream-\${chunk}\`);
  seen(\`\${id}:after-stream\`);
  for await (const value of gen()) seen(\`\${id}:gen-\${value}\`);
  seen(\`\${id}:after-gen\`);
  await Promise.resolve().then(() => seen(\`\${id}:then\`));
  await Promise.reject(new Error("x")).catch(() => seen(\`\${id}:catch\`)).finally(() => seen(\`\${id}:finally\`));
  try {
    await Promise.reject(new Error("y"));
  } catch {
    seen(\`\${id}:try-catch\`);
  }
  await eval("(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); seen(id + ':eval-await'); })()");
  const inner = async () => { await sleep(1); seen(\`\${id}:inner\`); return 1; };
  await inner();
  seen(\`\${id}:end\`);
}

als.run("a", () => request("a"));
als.run("b", () => request("b"));
seen("outside");
setTimeout(() => {
  seen("later");
  const sorted = (prefix) => out.filter((line) => line.startsWith(prefix)).join(" ");
  console.log(sorted("a:"));
  console.log(sorted("b:"));
  console.log(out.filter((line) => !/^[ab]:/.test(line)).sort().join(" "));
}, 100);
`
    }
  },
  {
    name: "require-esm",
    main: "main.js",
    files: {
      "main.js": `
const lib = require('./lib.mjs');
console.log(Object.keys(lib).join(), lib[Symbol.toStringTag], lib.__esModule, typeof lib.default);
console.log(lib.count, lib.inc(), lib.count, lib.renamed, lib.fromCjs, lib.osOk, lib.starred, lib.reexported);
console.log(lib.default(), lib.shadow(), lib.meta, lib.Klass.name);
const cycle = require('./cycle-a.mjs');
console.log(cycle.a, cycle.fromB());
try { require('./tla.mjs'); } catch (error) { console.log(error.code); }
console.log(require('dual').kind);
console.log(require('./exports-name.mjs'));
const Module = require('module');
const m = new Module(__dirname + '/compiled.js', module);
m.filename = __dirname + '/compiled.js';
m.paths = Module._nodeModulePaths(__dirname);
m._compile('import { count } from "./lib.mjs"; export default { reactStrictMode: true, count };', m.filename);
console.log(JSON.stringify(m.exports.default), m.exports.__esModule);
import('./lib.mjs').then((ns) => console.log('same instance', ns === lib || ns.inc === lib.inc), (error) => console.log('import()', error.code));
`,
      "lib.mjs": `
import os, { platform } from 'node:os';
import cjs from './plain.cjs';
import * as helper from './helper.mjs';
export let count = 0;
export function inc() { count += 1; return count; }
export { helper as ns };
export { value as renamed } from './helper.mjs';
export * from './star.mjs';
export const fromCjs = cjs.answer;
export const osOk = typeof platform === 'function' && typeof os.platform === 'function' ? 'os' : 'no';
export const reexported = helper.value;
export function shadow() { const helper = { value: 'inner' }; return helper.value; }
export const meta = import.meta.url.endsWith('/lib.mjs') && typeof import.meta.resolve === 'function';
export class Klass {}
export default function () { return 'default ' + count; }
`,
      "helper.mjs": "export const value = 'helper';",
      "star.mjs": "export const starred = 'star'; export default 'not re-exported';",
      "plain.cjs": "module.exports = { answer: 42 };",
      "cycle-a.mjs": "import { b } from './cycle-b.mjs'; export const a = 'a'; export function fromB() { return b; }",
      "cycle-b.mjs": "import { a } from './cycle-a.mjs'; export const b = 'b'; export function seeA() { return a; }",
      "tla.mjs": "await Promise.resolve(); export const x = 1;",
      "exports-name.mjs": "const value = { cjs: true }; export { value as 'module.exports' };",
      "node_modules/dual/package.json": JSON.stringify({
        name: "dual",
        exports: { "module-sync": "./esm.mjs", default: "./cjs.cjs" }
      }),
      "node_modules/dual/esm.mjs": "export const kind = 'esm';",
      "node_modules/dual/cjs.cjs": "exports.kind = 'cjs';"
    }
  },
  {
    name: "webcrypto-secret-keys",
    main: "main.js",
    files: {
      "main.js": `
const crypto = require('crypto');
const { subtle } = crypto.webcrypto;
const hex = (buffer) => Buffer.from(buffer).toString('hex');
(async () => {
  const raw = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
  const iv = Buffer.from('cafebabefacedbaddecaf888', 'hex');
  const gcm = await subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
  const sealed = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from('aad') }, gcm, Buffer.from('server action args'));
  console.log('gcm', hex(sealed));
  console.log('gcm open', Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from('aad') }, gcm, sealed)).toString());
  const tampered = new Uint8Array(sealed.slice(0)); tampered[0] ^= 1;
  await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from('aad') }, gcm, tampered).catch((error) => console.log('tampered', error.name));
  const cbc = await subtle.importKey('raw', raw.subarray(0, 16), 'AES-CBC', false, ['encrypt', 'decrypt']);
  const cbcSealed = await subtle.encrypt({ name: 'AES-CBC', iv: raw.subarray(0, 16) }, cbc, Buffer.from('sixteen byte msg plus more'));
  console.log('cbc', hex(cbcSealed), Buffer.from(await subtle.decrypt({ name: 'AES-CBC', iv: raw.subarray(0, 16) }, cbc, cbcSealed)).toString());
  const ctr = await subtle.importKey('raw', raw.subarray(0, 24), 'AES-CTR', false, ['encrypt']);
  console.log('ctr', hex(await subtle.encrypt({ name: 'AES-CTR', counter: raw.subarray(0, 16), length: 64 }, ctr, Buffer.from('counter mode'))));
  const generated = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const exported = await subtle.exportKey('raw', generated);
  console.log('generated', exported.byteLength, generated.algorithm.name, generated.algorithm.length, generated.extractable, generated.usages.join());
  const jwk = await subtle.exportKey('jwk', gcm);
  console.log('jwk', jwk.kty, jwk.k, jwk.alg);
  const back = await subtle.importKey('jwk', jwk, 'AES-GCM', true, ['decrypt']);
  console.log('jwk round trip', Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from('aad') }, back, sealed)).toString());
  console.log('digest', hex(await subtle.digest('SHA-256', Buffer.from('abc'))), hex(await subtle.digest('SHA-512', new Uint8Array(0))).slice(0, 16));
  const mac = await subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const signature = await subtle.sign('HMAC', mac, Buffer.from('payload'));
  console.log('hmac', hex(signature), await subtle.verify('HMAC', mac, signature, Buffer.from('payload')), await subtle.verify('HMAC', mac, signature, Buffer.from('other')));
  const secret = crypto.createSecretKey(raw);
  console.log('secret', secret.type, secret.symmetricKeySize, secret.export().equals(raw), secret.equals(crypto.createSecretKey(raw)), secret.export({ format: 'jwk' }).kty);
  console.log('keygen', crypto.generateKeySync('aes', { length: 128 }).symmetricKeySize);
  crypto.generateKey('hmac', { length: 64 }, (error, key) => console.log('keygen async', error, key.symmetricKeySize));
  console.log('uuid', /^[0-9a-f-]{36}$/.test(crypto.randomUUID()), crypto.getRandomValues(new Uint8Array(4)).length);
})();
`
    }
  },
  {
    name: "promise-hooks",
    main: "main.js",
    compare: "stdout",
    divergence:
      "V8 reports promise lifecycle events to Node's promise hooks; a worker's engine reports them to no one, so the hooks are accepted and never called",
    files: {
      "main.js": `
const { createHook } = require('async_hooks');
const { promiseHooks } = require('v8');
let promises = 0;
const hook = createHook({ init(id, type) { if (type === 'PROMISE') promises += 1; }, promiseResolve() {} }).enable();
const stop = promiseHooks.onInit(() => {});
Promise.resolve(1).then(() => {
  hook.disable();
  stop();
  console.log('enabled and disabled', promises > 0 ? 'saw promises' : 'saw none');
});
`
    }
  },
  {
    name: "blob",
    main: "main.js",
    files: {
      "main.js": `
const { Blob, File, resolveObjectURL } = require('buffer');
const fs = require('fs');
(async () => {
  const blob = new Blob(['héllo ', new Uint8Array([119, 111]), new Blob(['rld'])], { type: 'text/plain' });
  console.log(blob.size, blob.type, await blob.text());
  console.log(await blob.slice(1, 5).text(), Buffer.from(await blob.slice(-3).arrayBuffer()).toString('hex'), (await blob.bytes()).length);
  const chunks = [];
  for await (const chunk of blob.stream()) chunks.push(Buffer.from(chunk));
  console.log(Buffer.concat(chunks).toString());
  console.log(await new Blob([]).text() === '', (await new Blob([]).arrayBuffer()).byteLength);
  const file = new File(['abc'], 'a.txt', { type: 'text/plain', lastModified: 7 });
  console.log(file.name, file.size, file.lastModified, await file.text());
  const url = URL.createObjectURL(blob);
  console.log(url.startsWith('blob:nodedata:'), await resolveObjectURL(url).text());
  URL.revokeObjectURL(url);
  console.log(resolveObjectURL(url));
  fs.writeFileSync(__dirname + '/data.txt', 'from a file');
  const opened = await fs.openAsBlob(__dirname + '/data.txt');
  console.log(opened.size, await opened.text());
  const response = new Response(blob);
  console.log(await response.text());
  const form = new FormData();
  form.append('f', new Blob(['x']), 'x.txt');
  console.log(form.get('f').name, await form.get('f').text());
})();
`
    }
  },
  {
    name: "write-many-buffers",
    main: "main.js",
    files: {
      "main.js": `
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const file = __dirname + '/0.pack.gz';
const data = [Buffer.from('header'), crypto.createHash('sha256').update('x').digest(), Buffer.alloc(300000, 7), Buffer.from('tail')];
const gzip = zlib.createGzip({ chunkSize: 100 * 1024 * 1024, level: zlib.constants.Z_BEST_SPEED });
const out = fs.createWriteStream(file + '_');
gzip.pipe(out);
out.on('error', (error) => console.log('error', error.code, error.syscall));
out.on('finish', () => {
  fs.renameSync(file + '_', file);
  const back = zlib.gunzipSync(fs.readFileSync(file));
  console.log('wrote', back.length, back.subarray(0, 6).toString(), back.subarray(-4).toString());
  // After the first stream: two at once finish in either order.
  const corked = fs.createWriteStream(__dirname + '/corked.txt');
  corked.cork();
  for (const chunk of many) corked.write(chunk);
  corked.end(() => console.log('corked', fs.readFileSync(__dirname + '/corked.txt', 'utf8').length, fs.readFileSync(__dirname + '/corked.txt', 'utf8').slice(0, 12)));
});
for (const chunk of data.slice(0, -1)) gzip.write(chunk);
gzip.end(data.at(-1));
const many = Array.from({ length: 3000 }, (_, i) => Buffer.from(String(i % 10)));
const fd = fs.openSync(__dirname + '/many.txt', 'w');
console.log('writev', fs.writevSync(fd, many), fs.writevSync(fd, many, 1), fs.fstatSync(fd).size);
fs.closeSync(fd);
const reads = Array.from({ length: 1500 }, () => Buffer.alloc(1));
console.log('readv', fs.readvSync(fs.openSync(__dirname + '/many.txt', 'r'), reads, 0));
`
    }
  },
  ...NATIVE_SCENARIOS,
  ...ASYNC_CONTEXT_SCENARIOS
];
