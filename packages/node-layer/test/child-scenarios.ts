// child_process and process-signal programs, each run under host Node and under the layer.
import type { Scenario } from "./scenarios.ts";

export const CHILD_SCENARIOS: readonly Scenario[] = [
  {
    name: "child-pipes-backpressure",
    main: "main.js",
    files: {
      "main.js": `
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)']);
const chunk = Buffer.alloc(64 * 1024);
for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 7) & 255;
const total = 5 * 1024 * 1024;
let sent = 0, drains = 0, received = 0, sum = 0;
child.stdout.on('data', (d) => { received += d.length; for (let i = 0; i < d.length; i++) sum = (sum + d[i]) % 65521; });
function pump() {
  while (sent < total) {
    sent += chunk.length;
    if (!child.stdin.write(chunk)) { drains++; child.stdin.once('drain', pump); return; }
  }
  child.stdin.end();
}
pump();
child.on('close', (code, signal) => console.log('received', received, 'checksum', sum, 'exit', code, signal, 'waited for drain', drains > 0));
`
    }
  },
  {
    name: "child-exit-codes-and-signals",
    main: "main.js",
    files: {
      "main.js": `
const { spawn } = require('child_process');
function run(code, kill) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { if (kill && d.includes('ready')) child.kill(kill); });
    child.on('exit', (exitCode, signal) => resolve(exitCode + ' ' + signal + ' killed=' + child.killed));
  });
}
(async () => {
  console.log('exit 7:', await run('process.exit(7)'));
  console.log('kills itself:', await run("process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000)"));
  console.log('SIGKILL:', await run("console.log('ready'); setInterval(() => {}, 1000)", 'SIGKILL'));
  console.log('SIGTERM handled:', await run("process.on('SIGTERM', () => process.exit(42)); console.log('ready'); setInterval(() => {}, 1000)", 'SIGTERM'));
  console.log('SIGINT unhandled:', await run("process.on('SIGUSR2', () => {}); console.log('ready'); setInterval(() => {}, 1000)", 'SIGINT'));
  console.log('throws:', await run('throw new Error("x")'));
  console.log('beforeExit code:', await run('process.exitCode = 5'));
})();
`
    }
  },
  {
    name: "child-spawnsync-variants",
    main: "main.js",
    files: {
      "main.js": `
const cp = require('child_process');
const node = process.execPath;
const text = (value) => (value === null || value === undefined ? value : String(value));
const show = (label, r) => console.log(label, JSON.stringify({ status: r.status, signal: r.signal, stdout: text(r.stdout), stderr: text(r.stderr), error: r.error && r.error.code }));
show('input', cp.spawnSync(node, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'abc' }));
show('encoding', cp.spawnSync(node, ['-e', 'console.log("\\u00e9"); console.error("err")'], { encoding: 'utf8' }));
show('status', cp.spawnSync(node, ['-e', 'process.exit(9)']));
show('timeout', cp.spawnSync(node, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 1500 }));
show('killSignal', cp.spawnSync(node, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 1500, killSignal: 'SIGKILL' }));
const big = cp.spawnSync(node, ['-e', 'process.stdout.write("x".repeat(300000))'], { maxBuffer: 1000 });
console.log('maxBuffer', big.status, big.signal, big.error && big.error.code, big.stdout.length > 1000);
show('enoent', cp.spawnSync('definitely-not-a-command-xyz'));
console.log('execSync', JSON.stringify(String(cp.execSync('echo hi && echo there'))));
console.log('execFileSync', cp.execFileSync(node, ['-p', '6 * 7'], { encoding: 'utf8' }).trim());
try { cp.execFileSync(node, ['-e', 'console.error("bad"); process.exit(3)'], { stdio: 'pipe' }); } catch (e) { console.log('execFileSync throws', e.status, String(e.stderr).trim()); }
try { cp.execSync('exit 5', { stdio: 'pipe' }); } catch (e) { console.log('execSync throws', e.status); }
show('uid', cp.spawnSync(node, ['-e', '0'], { uid: 0 }));
`
    }
  },
  {
    // No pipe to the child (inherited or ignored stdio), one it closed early, and one a grandchild keeps open.
    name: "child-spawnsync-timeout",
    main: "main.js",
    files: {
      "main.js": `
const cp = require('child_process');
const node = process.execPath;
const forever = 'setInterval(() => {}, 1000)';
const timed = (label, run) => { const at = Date.now(); const r = run(); console.log(label, r.status, r.signal, r.error && r.error.code, 'in time', Date.now() - at < 6000); };
timed('inherit', () => cp.spawnSync(node, ['-e', forever], { stdio: 'inherit', timeout: 1000 }));
timed('ignore', () => cp.spawnSync(node, ['-e', forever], { stdio: 'ignore', timeout: 1000, killSignal: 'SIGKILL' }));
timed('closed pipes', () => cp.spawnSync('sh', ['-c', 'exec >&- 2>&-; sleep 7; :'], { timeout: 1000 }));
timed('grandchild', () => cp.spawnSync('sh', ['-c', 'echo out; sleep 7; :'], { timeout: 1000 }));
timed('ends first', () => cp.spawnSync(node, ['-e', 'process.exit(4)'], { stdio: 'inherit', timeout: 20000 }));
try { cp.execFileSync(node, ['-e', forever], { stdio: 'inherit', timeout: 1000 }); } catch (error) { console.log('execFileSync', error.code, error.signal); }
// The orphaned sleeps end before this scenario does.
cp.spawnSync('sleep', ['7']);
`
    }
  },
  {
    name: "child-exec-shell",
    main: "main.js",
    files: {
      "main.js": `
const cp = require('child_process');
cp.exec('echo one && false || echo two; echo "$GREETING" | cat; echo to-stderr >&2; exit 3', { env: { ...process.env, GREETING: 'hi  there' } }, (err, stdout, stderr) => {
  console.log('exec', JSON.stringify(stdout), JSON.stringify(stderr), err && err.code);
  const child = cp.spawn('node -p "process.argv.length" && echo "$0 ok"', { shell: true });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.on('close', (code) => {
    console.log('spawn shell', JSON.stringify(out), code);
    cp.execFile('node', ['-e', 'console.log("found on PATH")'], (error, found) => console.log('execFile', error, JSON.stringify(found)));
  });
});
`
    }
  },
  {
    name: "child-tree-three-levels",
    main: "main.js",
    args: ["1"],
    files: {
      "main.js": `
const { spawn, execFileSync } = require('child_process');
const level = Number(process.argv[2]);
const parent = Number(process.argv[3] || 0);
const ppidOk = parent === 0 || process.ppid === parent;
if (level === 3) {
  console.log('level 3 ppid ok', ppidOk);
} else if (level === 2) {
  const below = execFileSync(process.execPath, [__filename, '3', String(process.pid)], { encoding: 'utf8' });
  process.stdout.write(below + 'level 2 ppid ok ' + ppidOk + '\\n');
} else {
  const child = spawn(process.execPath, [__filename, '2', String(process.pid)]);
  let below = '';
  child.stdout.on('data', (d) => (below += d));
  child.on('close', (code) => process.stdout.write(below + 'level 1 child exit ' + code + '\\n'));
}
`
    }
  },
  {
    name: "child-env-cwd",
    main: "main.js",
    files: {
      "main.js": `
const cp = require('child_process');
const fs = require('fs');
fs.mkdirSync('sub/deeper', { recursive: true });
process.env.INHERITED = 'yes';
const report = 'console.log(process.env.INHERITED, process.env.EXTRA, require("path").relative(process.argv[1], process.cwd()))';
console.log(cp.execFileSync(process.execPath, ['-e', report, __dirname], { encoding: 'utf8' }).trim());
console.log(cp.execFileSync(process.execPath, ['-e', report, __dirname], { cwd: 'sub/deeper', encoding: 'utf8' }).trim());
console.log(cp.execFileSync(process.execPath, ['-e', report, __dirname], { env: { PATH: process.env.PATH, EXTRA: 'only' }, encoding: 'utf8' }).trim());
const missing = cp.spawnSync(process.execPath, ['-e', '0'], { cwd: 'no/such/dir' });
console.log('missing cwd', missing.error && missing.error.code);
process.chdir('sub');
console.log(cp.execSync('pwd', { encoding: 'utf8' }).trim().endsWith('/sub'));
`
    }
  },
  {
    name: "child-shebang-scripts",
    main: "main.js",
    executables: ["tool.js", "direct.js"],
    files: {
      "tool.js": "#!/usr/bin/env node\nconsole.log('tool', process.argv.slice(2).join(' '));\n",
      "direct.js": "#!/usr/bin/env node\nprocess.exitCode = Number(process.argv[2]);\n",
      "plain.js": "console.log('never');\n",
      "main.js": `
const cp = require('child_process');
console.log(cp.execFileSync('./tool.js', ['a', 'b'], { encoding: 'utf8' }).trim());
console.log(cp.execSync('./tool.js c && ./direct.js 0', { encoding: 'utf8' }).trim());
console.log('exit', cp.spawnSync('./direct.js', ['6']).status);
console.log('not executable', cp.spawnSync('./plain.js').error.code);
cp.spawn('./tool.js', ['async'], { stdio: 'inherit' }).on('exit', (code) => console.log('async exit', code));
`
    }
  },
  {
    name: "child-stdio-inherit",
    main: "main.js",
    stdin: "shared stdin\n",
    files: {
      "main.js": `
const { spawn } = require('child_process');
console.log('before');
const child = spawn(process.execPath, ['-e', 'process.stdin.on("data", (d) => console.log("child read", JSON.stringify(String(d))))'], { stdio: 'inherit' });
child.on('exit', (code) => {
  console.log('after', code);
  spawn(process.execPath, ['-e', 'console.log("to fd 2 via 1")'], { stdio: ['ignore', 2, 'inherit'] }).on('exit', (c) => console.log('fd slot', c));
});
`
    }
  },
  {
    name: "process-signals",
    main: "main.js",
    files: {
      "main.js": `
const { spawn } = require('child_process');
console.log('kill 0', process.kill(process.pid, 0));
try { process.kill(2147483, 0); } catch (e) { console.log('missing pid', e.code, e.syscall); }
try { process.on('SIGKILL', () => {}); } catch (e) { console.log('SIGKILL listener', e.code, e.syscall); }
process.once('SIGUSR1', (signal) => console.log('got', signal));
process.kill(process.pid, 'SIGUSR1');
console.log('sent');
let sigchld = 0;
process.on('SIGCHLD', () => sigchld++);
spawn(process.execPath, ['-e', '0']).on('exit', () => setTimeout(() => {
  console.log('SIGCHLD seen', sigchld > 0);
  process.removeAllListeners('SIGCHLD');
  process.on('SIGHUP', () => { console.log('SIGHUP handled, exiting'); process.exit(0); });
  process.kill(process.pid, 'SIGHUP');
}, 100));
`
    }
  },
  {
    name: "child-detached",
    main: "main.js",
    files: {
      "main.js": `
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'console.log("detached child ran")'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
child.on('exit', (code, signal) => console.log('detached exit', code, signal));
`
    }
  },
  {
    name: "child-fork-ipc",
    main: "main.js",
    // The child's and the parent's disconnect events race: Node 24.17.0 on Linux printed the
    // child's line first in 9 of 300 runs idle and 143 of 300 under CPU load.
    unorderedLines: ["child disconnected", "parent saw disconnect"],
    files: {
      "child.js": `
process.on('message', (m) => {
  if (m === 'bye') return process.disconnect();
  process.send({ echo: m, argv: process.argv.slice(2), connected: process.connected, channel: typeof process.channel });
});
process.on('disconnect', () => console.log('child disconnected'));
`,
      "main.js": `
const { fork } = require('child_process');
const child = fork('child.js', ['x', 'y']);
let replies = 0;
child.on('message', (m) => {
  console.log('parent got', JSON.stringify(m));
  if (++replies === 3) child.send('bye');
});
child.on('disconnect', () => console.log('parent saw disconnect'));
child.on('exit', (code, signal) => console.log('child exit', code, signal, 'connected', child.connected));
for (const value of [1, 'two', { three: [3] }]) child.send(value);
`
    }
  }
];
