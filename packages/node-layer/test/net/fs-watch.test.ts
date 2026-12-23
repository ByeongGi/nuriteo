// fs.watch and fs.watchFile on the node layer, compared line by line with Node 26.15.1 on Linux.
// `node fs-watch.test.ts --emit <dir>` writes the scripts so they can be rerun in a Linux container.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openSession } from "../harness.ts";

const MAIN = String.raw`
const fs = require('fs');
const path = require('path');
const root = path.resolve('work');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root);
const at = (...parts) => path.join(root, ...parts);
let seen = [];
const record = (eventType, filename) => seen.push(eventType + ' ' + filename);
async function step(label, act) {
  act();
  await new Promise((resolve) => setTimeout(resolve, 150));
  console.log(label + ': ' + (seen.join(', ') || '-'));
  seen = [];
}

async function directory() {
  fs.mkdirSync(at('d'));
  fs.mkdirSync(at('out'));
  fs.writeFileSync(at('out', 'c'), 'c');
  const watcher = fs.watch(at('d'), record);
  let closed = false;
  watcher.on('close', () => { closed = true; });
  await step('dir create', () => fs.writeFileSync(at('d', 'a'), 'x'));
  await step('dir overwrite', () => fs.writeFileSync(at('d', 'a'), 'yy'));
  await step('dir append', () => fs.appendFileSync(at('d', 'a'), 'z'));
  await step('dir chmod', () => fs.chmodSync(at('d', 'a'), 0o600));
  await step('dir rename within', () => fs.renameSync(at('d', 'a'), at('d', 'b')));
  await step('dir move out', () => fs.renameSync(at('d', 'b'), at('out', 'b')));
  await step('dir move in', () => fs.renameSync(at('out', 'c'), at('d', 'c')));
  await step('dir mkdir', () => fs.mkdirSync(at('d', 'sub')));
  await step('dir rmdir', () => fs.rmdirSync(at('d', 'sub')));
  await step('dir unlink', () => fs.unlinkSync(at('d', 'c')));
  await step('dir closed', () => {
    watcher.close();
    fs.writeFileSync(at('d', 'after'), 'x');
  });
  console.log('close emitted ' + closed);
}

async function file() {
  fs.writeFileSync(at('f'), 'one');
  const watcher = fs.watch(at('f'), { encoding: 'buffer' }, (eventType, filename) => record(eventType, Buffer.isBuffer(filename) + ':' + filename));
  await step('file write', () => fs.writeFileSync(at('f'), 'two!'));
  await step('file utimes', () => fs.utimesSync(at('f'), 1000, 2000));
  await step('file rename self', () => fs.renameSync(at('f'), at('g')));
  await step('file write after move', () => fs.appendFileSync(at('g'), '+'));
  await step('file unlink self', () => fs.unlinkSync(at('g')));
  watcher.close();
}

async function directorySelf() {
  fs.mkdirSync(at('e'));
  const watcher = fs.watch(at('e'), record);
  await step('dir rmdir self', () => fs.rmdirSync(at('e')));
  watcher.close();
}

async function twoWatchers() {
  fs.mkdirSync(at('t'));
  const first = fs.watch(at('t'), (eventType, filename) => {
    record('first ' + eventType, filename);
    second.close();
  });
  const second = fs.watch(at('t'), (eventType, filename) => record('second ' + eventType, filename));
  await step('two watchers, first closes second', () => fs.writeFileSync(at('t', 'x'), 'x'));
  await step('two watchers, after close', () => fs.writeFileSync(at('t', 'y'), 'y'));
  first.close();
}

async function recursive() {
  fs.mkdirSync(at('r'));
  fs.writeFileSync(at('r', 'old'), 'o');
  const watcher = fs.watch(at('r'), { recursive: true }, record);
  await step('recursive mkdir', () => fs.mkdirSync(at('r', 'n')));
  await step('recursive nested create', () => fs.writeFileSync(at('r', 'n', 'x'), 'x'));
  await step('recursive nested append', () => fs.appendFileSync(at('r', 'n', 'x'), 'y'));
  await step('recursive nested unlink', () => fs.unlinkSync(at('r', 'n', 'x')));
  watcher.close();
}

function missing() {
  try {
    fs.watch('missing-path');
  } catch (error) {
    console.log('watch missing: ' + [error.code, error.errno, error.syscall, error.path, error.filename, error.message].join(' | '));
  }
  console.log('watch missing, no throw: ' + (fs.watch('missing-path', { throwIfNoEntry: false }) !== undefined));
}

async function watchFile() {
  const target = at('wf');
  const show = (label) => (curr, prev) =>
    seen.push(label + ' size ' + curr.size + '<-' + prev.size + ' nlink ' + curr.nlink + '<-' + prev.nlink + ' file ' + curr.isFile() + ' ' + typeof curr.size + ' zero-mtime ' + (curr.mtimeMs == 0) + '<-' + (prev.mtimeMs == 0));
  const plain = show('plain');
  fs.watchFile(target, { interval: 20 }, plain);
  await step('watchFile missing', () => {});
  await step('watchFile create', () => fs.writeFileSync(target, 'abc'));
  await step('watchFile grow', () => fs.appendFileSync(target, 'de'));
  await step('watchFile utimes', () => fs.utimesSync(target, 3000, 4000));
  await step('watchFile unchanged', () => fs.readFileSync(target));
  await step('watchFile delete', () => fs.unlinkSync(target));
  await step('watchFile still missing', () => {});
  fs.unwatchFile(target, plain);
  await step('watchFile after unwatch', () => fs.writeFileSync(target, 'zz'));
  fs.watchFile(target, { interval: 20, bigint: true }, show('bigint'));
  await step('watchFile existing', () => {});
  await step('watchFile bigint grow', () => fs.appendFileSync(target, 'q'));
  fs.unwatchFile(target);
  await step('watchFile after unwatch all', () => fs.appendFileSync(target, 'r'));
}

(async () => {
  await directory();
  await file();
  await directorySelf();
  await twoWatchers();
  await recursive();
  missing();
  await watchFile();
})();
`;

const LIFETIME = String.raw`
const fs = require('fs');
fs.mkdirSync('life', { recursive: true });
fs.watch('life', { persistent: false }, () => {});
fs.watch('life').unref();
fs.watchFile('life/file', { persistent: false }, () => {});
fs.watchFile('life/other', () => {});
fs.unwatchFile('life/other');
const held = fs.watch('life');
setTimeout(() => {
  console.log('the persistent watcher held the loop');
  held.close();
}, 100).unref();
process.on('exit', (code) => console.log('exit ' + code));
`;

const SCRIPTS: Readonly<Record<string, string>> = { "main.js": MAIN, "lifetime.js": LIFETIME };

/**
 * Output of the scripts under the node:26.15.1 image (linux/aarch64) in podman, identical over
 * three runs: `podman run --rm --network none -v <emitted>:/src:ro node:26.15.1 sh -c
 * 'mkdir /w && cp /src/*.js /w && cd /w && node main.js && node lifetime.js'`.
 */
const LINUX: Readonly<Record<string, string>> = {
  "main.js": `dir create: rename a, change a
dir overwrite: change a
dir append: change a
dir chmod: change a
dir rename within: rename a, rename b
dir move out: rename b
dir move in: rename c
dir mkdir: rename sub
dir rmdir: rename sub
dir unlink: rename c
dir closed: -
close emitted true
file write: change true:f
file utimes: change true:f
file rename self: rename true:f
file write after move: change true:f
file unlink self: change true:f, rename true:f, rename true:f
dir rmdir self: rename e, rename e
two watchers, first closes second: first rename x, first change x
two watchers, after close: first rename y, first change y
recursive mkdir: rename n
recursive nested create: rename n/x, change n/x
recursive nested append: change n/x
recursive nested unlink: rename n/x
watch missing: ENOENT | -2 | watch | missing-path | missing-path | ENOENT: no such file or directory, watch 'missing-path'
watch missing, no throw: true
watchFile missing: plain size 0<-0 nlink 0<-0 file false number zero-mtime true<-true
watchFile create: plain size 3<-0 nlink 1<-0 file true number zero-mtime false<-true
watchFile grow: plain size 5<-3 nlink 1<-1 file true number zero-mtime false<-false
watchFile utimes: plain size 5<-5 nlink 1<-1 file true number zero-mtime false<-false
watchFile unchanged: -
watchFile delete: plain size 0<-5 nlink 0<-1 file false number zero-mtime true<-false
watchFile still missing: -
watchFile after unwatch: -
watchFile existing: -
watchFile bigint grow: bigint size 3<-2 nlink 1<-1 file true bigint zero-mtime false<-false
watchFile after unwatch all: -
`,
  "lifetime.js": "the persistent watcher held the loop\nexit 0\n"
};

const emitAt = process.argv.indexOf("--emit");
if (emitAt >= 0) {
  const dir = path.resolve(process.argv[emitAt + 1] ?? ".");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(dir, name), text);
  console.log(`wrote ${Object.keys(SCRIPTS).join(", ")} to ${dir}`);
} else {
  const session = await openSession();
  try {
    for (const [name, text] of Object.entries(SCRIPTS)) {
      const dir = "/workspace/fs-watch";
      await session.plumber.writeFiles({ [`${dir}/${name}`]: text });
      const run = await session.run({ argv: [`${dir}/${name}`], cwd: dir, timeoutMs: 60_000 });
      assert.equal(run.stderr, "", `${name} wrote nothing to stderr`);
      assert.equal(run.code, 0, `${name} exit code`);
      assert.deepEqual(
        run.stdout.split("\n"),
        (LINUX[name] ?? "").split("\n"),
        `${name} matches Node on Linux event by event`
      );
      console.log(`  ok ${name} matches Node 26.15.1 on Linux`);
    }
  } finally {
    await session.close();
  }
}
