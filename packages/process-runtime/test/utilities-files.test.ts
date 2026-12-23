/**
 * The file utilities on the kernel where the GNU reference cannot answer: terminals (ls's columns,
 * quoting and colors, rm's prompt), owner names, inodes, change times, df, mktemp's modes, mv
 * across file systems, and each utility's --help.
 */
import assert from "node:assert/strict";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { Winsize } from "../../protocol/src/sys/index.ts";
import type { AsyncSys, SpawnAction } from "../../protocol/src/sys/index.ts";
import { FILES_UTILITIES } from "../src/coreutils/files.ts";
import { bootMachine, drain, hostProcess, Lines, shutdown, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const DIR = "/tmp/files-test";
const ENV = ["PATH=/usr/bin:/bin", "HOME=/home/user", "LC_ALL=C", "TZ=UTC"];
const encoder = new TextEncoder();

let checks = 0;
function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

const machine = await bootMachine();
const { shell } = machine;
await shell.mkdirat(AT.AT_FDCWD, DIR, 0o755);

type Result = { readonly stdout: string; readonly stderr: string; readonly code: number };

/** `sh -c script` in DIR with stdout and stderr on pipes. */
async function sh(script: string, env: readonly string[] = []): Promise<Result> {
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const [errRead, errWrite] = await shell.pipe2(O.O_CLOEXEC);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, "/bin/sh", {
    argv: ["sh", "-c", script],
    envp: [...ENV, ...env],
    actions: [
      { kind: "dup2", from: outWrite, to: 1 },
      { kind: "dup2", from: errWrite, to: 2 },
      { kind: "chdir", path: DIR }
    ]
  });
  await shell.close(outWrite);
  await shell.close(errWrite);
  const stdout = await drain(machine, outRead);
  const stderr = await drain(machine, errRead);
  await shell.close(outRead);
  await shell.close(errRead);
  const status = await wait(machine, pid);
  return { stdout, stderr, code: status.kind === "exited" ? status.code : -1 };
}

async function ok(script: string, env: readonly string[] = []): Promise<string> {
  const result = await sh(script, env);
  assert.equal(result.code, 0, `${script} exited ${result.code}: ${result.stderr}`);
  return result.stdout;
}

/** A terminal `columns` wide, with a controlling shell process that owns the master. */
async function terminal(columns: number): Promise<{
  readonly sys: AsyncSys;
  readonly screen: Lines;
  readonly master: number;
  readonly actions: SpawnAction[];
}> {
  const owner = await hostProcess(machine.client);
  const { sys } = owner;
  await sys.setsid();
  const master = await sys.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0);
  await sys.ioctl(master, "TIOCSPTLCK", new Uint8Array(4));
  const slave = `/dev/pts/${new DataView((await sys.ioctl(master, "TIOCGPTN")).buffer).getInt32(0, true)}`;
  await sys.ioctl(master, "TIOCSWINSZ", Winsize.encode({ ws_row: 24, ws_col: columns, ws_xpixel: 0, ws_ypixel: 0 }));
  const actions: SpawnAction[] = [
    { kind: "open", fd: 0, path: slave, flags: O.O_RDWR, mode: 0 },
    { kind: "dup2", from: 0, to: 1 },
    { kind: "dup2", from: 0, to: 2 },
    { kind: "chdir", path: DIR }
  ];
  return { sys, screen: new Lines(owner.reader, master), master, actions };
}

/** What `script` prints on a terminal `columns` wide, with the terminal's \r\n turned back into \n. */
async function onTerminal(script: string, columns: number, env: readonly string[] = []): Promise<string> {
  const { sys, screen, actions } = await terminal(columns);
  await sys.nuriteo_spawn(AT.AT_FDCWD, "/bin/sh", {
    argv: ["sh", "-c", `${script}; echo @@end`],
    envp: [...ENV, ...env],
    actions
  });
  return (await screen.until("@@end")).replace(/@@end$/, "").replaceAll("\r\n", "\n");
}

await ok("mkdir -p sub/deep && touch a.txt b.txt 'space name.txt' sub/x && chmod 755 b.txt && ln -s a.txt link");
for (let index = 0; index < 14; index += 1) await ok(`touch file-${String(index).padStart(2, "0")}.js`);

{
  const tty = await onTerminal("ls", 60);
  const piped = await ok("ls -C -w 60 --quoting-style=shell-escape");
  assert.equal(tty, piped, "ls on a terminal lays out columns at the terminal's width with shell-escape quoting");
  assert.ok(tty.includes("'space name.txt'") && tty.split("\n").length < 10, `columns, quoted: ${JSON.stringify(tty)}`);
  assert.equal(await ok("ls"), `${(await ok("ls -1")).trimEnd()}\n`, "ls into a pipe prints one name per line");
  assert.ok((await ok("ls")).includes("\nspace name.txt\n"), "a pipe gets literal names");
  check(
    "ls: columns at TIOCGWINSZ's width and shell-escape quoting on a terminal, one literal name per line into a pipe"
  );
}

{
  assert.equal(
    await ok("ls -C", ["COLUMNS=30"]),
    await ok("ls -C -w 30"),
    "COLUMNS sets the width when stdout is not a terminal"
  );
  const narrow = await onTerminal("ls", 30, ["COLUMNS=200"]);
  assert.equal(narrow, await ok("ls -C -w 30 --quoting-style=shell-escape"), "the terminal's size wins over COLUMNS");
  check("ls: COLUMNS gives the width off a terminal, the terminal's own size wins on one");
}

{
  const colored = await onTerminal("ls --color=auto sub b.txt", 80, ["TERM=xterm"]);
  assert.ok(
    colored.includes("\x1b[01;32mb.txt\x1b[0m") && colored.includes("\x1b[01;34mdeep\x1b[0m"),
    `auto colors on a terminal: ${JSON.stringify(colored)}`
  );
  assert.ok(!(await ok("ls --color=auto sub b.txt", ["TERM=xterm"])).includes("\x1b"), "auto does not color a pipe");
  const plain = await onTerminal("ls sub", 80, ["TERM=xterm"]);
  assert.ok(!plain.includes("\x1b"), "no --color means no color, as GNU's default");
  check("ls --color=auto colors on a terminal only");
}

{
  const long = await ok("ls -l a.txt");
  assert.match(
    long,
    /^-rw-r--r-- 1 user user 0 \w{3} [ \d]\d \d\d:\d\d a\.txt\n$/,
    "owner names from /etc/passwd, and a recent file shows the time of day"
  );
  assert.equal(await ok("stat -c '%U %G %u' a.txt"), "user user 1000\n");
  check("ls -l and stat show owner and group names from /etc/passwd and /etc/group; recent times show HH:MM");
}

{
  const inode = (await ok("stat -c %i a.txt")).trim();
  assert.equal(await ok("ls -i a.txt"), `${inode} a.txt\n`, "ls -i prints the inode stat reports");
  const listed = await ok("ls -is sub");
  assert.match(listed, /^total 0\n\d+ 0 deep\n\d+ 0 x\n$/, `ls -is in a directory: ${JSON.stringify(listed)}`);
  check("ls -i agrees with stat's inode, and combines with -s");
}

{
  const now = Math.floor(Date.now() / 1000);
  const [ctime, mtime] = (await ok("touch c.txt && stat -c '%Z %Y' c.txt")).trim().split(" ").map(Number) as [
    number,
    number
  ];
  assert.ok(Math.abs(ctime - now) < 120 && Math.abs(mtime - now) < 120, `touch sets now: ${ctime} ${mtime} vs ${now}`);
  const full = await ok("stat a.txt link");
  assert.match(
    full,
    /^ {2}File: a\.txt\n {2}Size: 0 +\tBlocks: 0 +IO Block: 4096 +regular empty file\nDevice: \d+,\d+\tInode: \d+ +Links: 1\nAccess: \(0644\/-rw-r--r--\) {2}Uid: \( 1000\/ {4}user\) {3}Gid: \( 1000\/ {4}user\)\nAccess: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{9} \+0000\nModify: .*\nChange: .*\n Birth: -\n {2}File: link -> a\.txt\n/,
    full
  );
  check("stat's default format, and touch with no time sets the current time");
}

{
  const df = (await ok("df")).split("\n");
  assert.match(df[0] ?? "", /^Filesystem +1K-blocks +Used +Available +Use% +Mounted on$/, "df's header");
  assert.ok(
    df.some((line) => /^tmpfs +\d+ +\d+ +\d+ +\d+% \/tmp$/.test(line)),
    `df lists /tmp: ${JSON.stringify(df)}`
  );
  assert.ok(
    !df.some((line) => line.endsWith(" /proc")),
    "df leaves out file systems without storage, as GNU does without -a"
  );
  assert.match(
    await ok("df -hT a.txt"),
    /^Filesystem +Type +Size +Used +Avail +Use% Mounted on\ntmpfs +tmpfs +\d+(\.\d)?[KMG] +\S+ +\S+ +\d+% \/tmp\n$/
  );
  assert.match(
    await ok("df -P /"),
    /^Filesystem +1024-blocks +Used Available Capacity Mounted on\ntmpfs +\d+ +\d+ +\d+ +\d+% \/\n$/
  );
  const missing = await sh("df nope");
  assert.deepEqual([missing.code, missing.stderr], [1, "df: nope: No such file or directory\n"]);
  check("df: every mount point by default, the mount point of each operand, -h -T -P");
}

{
  const first = (await ok("mktemp -p .")).trim();
  const second = (await ok("mktemp -p .")).trim();
  assert.notEqual(first, second, "two temporary names differ");
  assert.match(first, /^\.\/tmp\.[A-Za-z0-9]{10}$/);
  assert.equal(await ok(`stat -c '%a %F' ${first}`), "600 regular empty file\n");
  const dir = (await ok("mktemp -d")).trim();
  assert.match(dir, /^\/tmp\/tmp\.[A-Za-z0-9]{10}$/, "with no template mktemp uses /tmp");
  assert.equal(await ok(`stat -c '%a %F' ${dir}`), "700 directory\n");
  check("mktemp: unique names, files 0600, directories 0700, /tmp by default");
}

{
  const { sys, screen, master, actions } = await terminal(80);
  await ok("touch locked && chmod 444 locked");
  await sys.nuriteo_spawn(AT.AT_FDCWD, "/bin/sh", {
    argv: ["sh", "-c", "rm locked; ls locked; rm locked; ls locked; echo @@end"],
    envp: ENV,
    actions
  });
  await screen.until("rm: remove write-protected regular empty file 'locked'? ");
  await sys.write(master, encoder.encode("n\n"));
  await screen.until("locked\r\n");
  await screen.until("rm: remove write-protected regular empty file 'locked'? ");
  await sys.write(master, encoder.encode("y\n"));
  const rest = await screen.until("@@end");
  assert.ok(
    rest.includes("ls: cannot access 'locked': No such file or directory"),
    `answering y removed it: ${JSON.stringify(rest)}`
  );
  const piped = await sh("touch locked && chmod 444 locked && rm locked < /dev/null && ls locked");
  assert.equal(piped.code, 2, "with stdin off a terminal rm removes a write-protected file without asking");
  check("rm asks before removing a write-protected file when stdin is a terminal; n keeps it, y removes it");
}

{
  await ok(
    "mkdir -p across/inner && touch -d @1000 across/inner/f && echo data > across/inner/f && touch -d @2000 across/inner/f"
  );
  const before = (await ok("stat -c %d across")).trim();
  assert.equal(await ok("mv -v across /home/user/across"), "renamed 'across' -> '/home/user/across'\n");
  assert.notEqual(
    (await ok("stat -c %d /home/user/across")).trim(),
    before,
    "the destination is on another file system"
  );
  assert.equal(
    await ok("cat /home/user/across/inner/f && stat -c %Y /home/user/across/inner/f && ls -d across; echo $?"),
    "data\n2000\n2\n"
  );
  check(
    "mv across file systems: the rename fails with EXDEV, so mv copies the tree (keeping times) and removes the source"
  );
}

{
  for (const name of Object.keys(FILES_UTILITIES)) {
    const help = await ok(`env ${name} --help`);
    assert.ok(help.startsWith(`Usage: ${name} `), `${name} --help: ${JSON.stringify(help.slice(0, 60))}`);
    assert.ok(help.includes("--help"), `${name} --help lists --help`);
  }
  check(`--help from the option table for all ${Object.keys(FILES_UTILITIES).length} file utilities`);
}

await shutdown(machine);
console.log(`utilities-files: ${checks} checks passed`);
