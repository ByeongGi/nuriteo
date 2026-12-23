// `nuriteo-install`, the guest program the Studio's run button calls instead of a bare `npm install`
// (docs/design/virtual-kernel.md 10.6). After npm installs, it keeps a snapshot of node_modules in
// the project's own store, keyed by everything the tree depends on: package.json, the lockfile,
// .npmrc, the platform, Node's and npm's versions. On the next run it skips npm when node_modules
// still carries that key, and restores the snapshot when node_modules is gone or another lockfile
// put it back. Snapshots are hard links, so a snapshot costs inodes, not a second copy of the bytes.
// It runs in guest Node and uses Node's own modules only; scripts/build-install-tool.ts bundles it.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Bumped when the snapshot layout or the key's inputs change; older snapshots are then never matched. */
export const SNAPSHOT_FORMAT = 2;
/** node_modules' record of the key it was installed or restored for. */
export const MARKER = ".nuriteo-install.json";
/** In node_modules while npm works on it; one still there on the next run means that install never finished. */
export const INSTALLING = ".nuriteo-installing";
/** Snapshots per project; each further one removes the least recently used. */
export const KEEP_SNAPSHOTS = 3;
/** Directories in node_modules that tools write as caches while they run (Vite's prebundle, loaders' caches): not part of an install. */
const CACHE_DIRECTORIES = new Set([".cache", ".vite", ".vite-temp"]);
const SNAPSHOT_RECORD = "snapshot.json";

export type InstallInputs = {
  readonly platform: string;
  readonly arch: string;
  readonly node: string;
  readonly npm: string;
  readonly manifest: Uint8Array;
  readonly lockfile: Uint8Array;
  readonly npmrc: Uint8Array | undefined;
};

/**
 * The key of an installed tree: SHA-256 over each input, length-prefixed so no two different sets
 * of inputs hash the same bytes. A missing .npmrc and an empty one are different inputs.
 */
export function installKey(inputs: InstallInputs): string {
  const hash = crypto.createHash("sha256");
  const field = (bytes: Uint8Array | undefined): void => {
    const length = Buffer.alloc(9);
    length.writeUInt8(bytes === undefined ? 0 : 1, 0);
    length.writeBigUInt64LE(BigInt(bytes?.byteLength ?? 0), 1);
    hash.update(length);
    if (bytes !== undefined) hash.update(bytes);
  };
  for (const text of [`nuriteo-install/${SNAPSHOT_FORMAT}`, inputs.platform, inputs.arch, inputs.node, inputs.npm])
    field(Buffer.from(text, "utf8"));
  field(inputs.manifest);
  field(inputs.lockfile);
  field(inputs.npmrc);
  return hash.digest("hex");
}

function readOptional(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The installing npm's version, from its package.json beside the `npm` on PATH; `unknown` if there is none. */
export function npmVersion(pathVariable: string | undefined): string {
  for (const directory of (pathVariable ?? "").split(path.delimiter)) {
    if (directory === "") continue;
    try {
      const cli = fs.realpathSync(path.join(directory, "npm"));
      const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(cli), "..", "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (manifest.name === "npm" && typeof manifest.version === "string") return manifest.version;
    } catch {
      continue;
    }
  }
  return "unknown";
}

/** The project's inputs, or undefined while it has no package-lock.json (npm writes one on its first install). */
export function readInputs(project: string, npm: string): InstallInputs | undefined {
  const manifest = readOptional(path.join(project, "package.json"));
  const lockfile = readOptional(path.join(project, "package-lock.json"));
  if (manifest === undefined || lockfile === undefined) return undefined;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    npm,
    manifest,
    lockfile,
    npmrc: readOptional(path.join(project, ".npmrc"))
  };
}

/** The key node_modules says it holds, or undefined. */
export function markedKey(project: string): string | undefined {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(project, "node_modules", MARKER), "utf8")) as { key?: unknown };
    return typeof record.key === "string" ? record.key : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the marker as a new file, so the snapshot's hard link to the old one keeps its bytes. */
function mark(project: string, key: string): void {
  const marker = path.join(project, "node_modules", MARKER);
  const temporary = `${marker}.${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify({ key, at: new Date().toISOString() })}\n`);
  fs.renameSync(temporary, marker);
}

/**
 * Whether node_modules has every package the lockfile installs (optional ones may be absent: npm
 * skips those for another platform). A person who deleted one gets a real install, not a skip.
 */
export function treeComplete(project: string): boolean {
  let lock: { packages?: Record<string, { optional?: boolean; dev?: boolean }> };
  try {
    lock = JSON.parse(fs.readFileSync(path.join(project, "package-lock.json"), "utf8")) as typeof lock;
  } catch {
    return false;
  }
  for (const [location, entry] of Object.entries(lock.packages ?? {})) {
    if (!location.startsWith("node_modules/") || entry.optional === true) continue;
    if (!fs.existsSync(path.join(project, location, "package.json"))) return false;
  }
  return true;
}

/**
 * Whether an install of node_modules was cut short (a reload, Ctrl-C). npm takes any directory with
 * the right package.json for an installed package, so it would keep a half-unpacked one for good.
 * Our own install leaves INSTALLING; an `npm install` typed in the terminal has not written its
 * hidden lockfile, which comes last.
 */
export function installUnfinished(project: string): boolean {
  const modules = path.join(project, "node_modules");
  if (!fs.existsSync(modules)) return false;
  return (
    fs.existsSync(path.join(modules, INSTALLING)) ||
    (markedKey(project) === undefined && !fs.existsSync(path.join(modules, ".package-lock.json")))
  );
}

/**
 * Removes the packages in node_modules that npm's hidden lockfile does not record at the version
 * they have. npm writes that file last, when a run finishes, and npm takes any directory with the
 * right package.json for an installed package, so these are what a run cut short (`npm install x`,
 * then Ctrl-C or a reload) unpacked, possibly in part. The next npm install would prune or replace
 * them anyway; it would keep them only if the cut-short run had already saved them to package.json
 * or the lockfile. Links (workspaces, `npm link`) and dot-directories are left alone. Returns their
 * paths relative to the project.
 */
export function removeUnrecordedPackages(project: string): string[] {
  let recorded: Record<string, { version?: unknown; link?: unknown }>;
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(project, "node_modules/.package-lock.json"), "utf8")) as {
      packages?: unknown;
    };
    if (typeof lock.packages !== "object" || lock.packages === null) return [];
    recorded = lock.packages as typeof recorded;
  } catch {
    return [];
  }
  const removed: string[] = [];
  const visit = (modules: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(project, modules), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const location = `${modules}/${entry.name}`;
      if (entry.name.startsWith("@") && entry.isDirectory()) {
        visit(location);
        continue;
      }
      if (!entry.isDirectory()) continue;
      const record = recorded[location];
      if (record?.link === true) continue;
      // A package.json that is missing or cut off is damage; one without a version (a git or file
      // dependency) is not, and npm records it without one too.
      let manifest: { version?: unknown } | undefined;
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(project, location, "package.json"), "utf8")) as {
          version?: unknown;
        };
      } catch {
        manifest = undefined;
      }
      if (
        record === undefined ||
        manifest === undefined ||
        (typeof record.version === "string" && record.version !== manifest.version)
      ) {
        fs.rmSync(path.join(project, location), { recursive: true, force: true });
        removed.push(location);
        continue;
      }
      visit(`${location}/node_modules`);
    }
  };
  visit("node_modules");
  return removed;
}

/** Removes the trees an interrupted restoreSnapshot left beside node_modules. */
function removeUnfinishedRestore(project: string): void {
  for (const name of fs.readdirSync(project))
    if (/^\.node_modules\.(?:restoring|replaced)-\d+$/u.test(name))
      fs.rmSync(path.join(project, name), { recursive: true, force: true });
}

/** Copies the tree at `from` to `to` as hard links: directories and symlinks are made anew, files share inodes. */
export function linkTree(from: string, to: string, skip: (name: string) => boolean = () => false): number {
  let files = 0;
  fs.mkdirSync(to);
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip(entry.name)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(source), target);
    else if (entry.isDirectory()) files += linkTree(source, target);
    else if (entry.isFile()) {
      fs.linkSync(source, target);
      files += 1;
    }
  }
  return files;
}

type SnapshotRecord = { readonly key: string; readonly usedAt: number; readonly files: number };

function readRecord(directory: string): SnapshotRecord | undefined {
  try {
    const record = JSON.parse(
      fs.readFileSync(path.join(directory, SNAPSHOT_RECORD), "utf8")
    ) as Partial<SnapshotRecord>;
    return typeof record.key === "string" && typeof record.usedAt === "number" && typeof record.files === "number"
      ? { key: record.key, usedAt: record.usedAt, files: record.files }
      : undefined;
  } catch {
    return undefined;
  }
}

function writeRecord(directory: string, record: SnapshotRecord): void {
  const file = path.join(directory, SNAPSHOT_RECORD);
  fs.writeFileSync(`${file}.${process.pid}`, `${JSON.stringify(record)}\n`);
  fs.renameSync(`${file}.${process.pid}`, file);
}

/** The snapshot for `key` under `root`, if one was completed: its record is written last. */
export function findSnapshot(root: string, key: string): SnapshotRecord | undefined {
  const record = readRecord(path.join(root, key));
  return record?.key === key ? record : undefined;
}

/** Removes a snapshot, its record first: an interrupted removal must not leave a record that vouches for half a tree. */
function removeSnapshot(directory: string): void {
  fs.rmSync(path.join(directory, SNAPSHOT_RECORD), { force: true });
  fs.rmSync(directory, { recursive: true, force: true });
}

/** Snapshots node_modules under `root/<key>`, then prunes to KEEP_SNAPSHOTS. */
export function saveSnapshot(project: string, root: string, key: string, now = Date.now()): SnapshotRecord {
  fs.mkdirSync(root, { recursive: true });
  const building = path.join(root, `.building-${key}-${process.pid}`);
  fs.rmSync(building, { recursive: true, force: true });
  fs.mkdirSync(building);
  const files = linkTree(path.join(project, "node_modules"), path.join(building, "node_modules"), (name) =>
    CACHE_DIRECTORIES.has(name)
  );
  const record = { key, usedAt: now, files };
  writeRecord(building, record);
  const final = path.join(root, key);
  removeSnapshot(final);
  fs.renameSync(building, final);
  prune(root);
  return record;
}

/** Replaces node_modules with the snapshot for `key`; undefined when there is none, or when files are missing from it, which discards it. */
export function restoreSnapshot(
  project: string,
  root: string,
  key: string,
  now = Date.now()
): SnapshotRecord | undefined {
  const record = findSnapshot(root, key);
  if (record === undefined) return undefined;
  const modules = path.join(project, "node_modules");
  const incoming = path.join(project, `.node_modules.restoring-${process.pid}`);
  const outgoing = path.join(project, `.node_modules.replaced-${process.pid}`);
  fs.rmSync(incoming, { recursive: true, force: true });
  const source = path.join(root, key);
  if (
    !fs.existsSync(path.join(source, "node_modules")) ||
    linkTree(path.join(source, "node_modules"), incoming) !== record.files
  ) {
    fs.rmSync(incoming, { recursive: true, force: true });
    removeSnapshot(source);
    return undefined;
  }
  const had = fs.existsSync(modules);
  if (had) fs.renameSync(modules, outgoing);
  fs.renameSync(incoming, modules);
  if (had) fs.rmSync(outgoing, { recursive: true, force: true });
  mark(project, key);
  const used = { ...record, usedAt: now };
  writeRecord(path.join(root, key), used);
  return used;
}

/** Keeps the KEEP_SNAPSHOTS most recently used snapshots and removes the rest, and any a crash left half built. */
export function prune(root: string): void {
  const complete: { readonly name: string; readonly usedAt: number }[] = [];
  for (const name of fs.readdirSync(root)) {
    const record = name.startsWith(".building-") ? undefined : readRecord(path.join(root, name));
    if (record?.key === name) complete.push({ name, usedAt: record.usedAt });
    else if (!name.endsWith(`-${process.pid}`)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
  complete.sort((left, right) => right.usedAt - left.usedAt);
  for (const { name } of complete.slice(KEEP_SNAPSHOTS)) removeSnapshot(path.join(root, name));
}

/**
 * Removes `@next/swc-wasm-*` directories Next.js left without a whole package. Next makes the
 * directory before it downloads into it and never downloads into one that exists, so a first
 * `next dev` cut short (a reload, Ctrl-C, a lost connection) would fail to load SWC from then on.
 */
export function removeUnfinishedSwc(project: string): number {
  const scope = path.join(project, "node_modules/next/wasm/@next");
  let names: string[];
  try {
    names = fs.readdirSync(scope);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return 0;
    throw error;
  }
  const unfinished = names.filter(
    (name) =>
      name.startsWith("swc-wasm-") &&
      ["package.json", "wasm.js", "wasm_bg.wasm"].some((file) => !fs.existsSync(path.join(scope, name, file)))
  );
  for (const name of unfinished) fs.rmSync(path.join(scope, name), { recursive: true, force: true });
  return unfinished.length;
}

export type InstallEnvironment = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (line: string) => void;
  /** Runs `npm install` with these arguments; resolves to its exit status, or to 128 and the signal's number when one interrupted it. */
  readonly npmInstall: (args: readonly string[]) => Promise<number>;
};

export function snapshotRoot(env: Readonly<Record<string, string | undefined>>): string {
  return env["NURITEO_INSTALL_SNAPSHOTS"] ?? path.join(env["HOME"] ?? "/home/user", ".cache/nuriteo/install-snapshots");
}

const short = (key: string): string => key.slice(0, 12);

/** The program: skip, restore, or install and snapshot. Returns the exit status. */
export async function runInstall(args: readonly string[], context: InstallEnvironment): Promise<number> {
  const project = context.cwd;
  const root = snapshotRoot(context.env);
  const npm = npmVersion(context.env["PATH"]);
  if (removeUnfinishedSwc(project) > 0)
    context.log("nuriteo-install: 받다가 끊긴 Next.js SWC를 지웠습니다. next가 다시 내려받습니다");
  removeUnfinishedRestore(project);
  const unfinished = installUnfinished(project);
  const unrecorded = unfinished ? [] : removeUnrecordedPackages(project);
  if (unrecorded.length > 0)
    context.log(
      `nuriteo-install: 끝나지 않은 npm 실행이 남긴 패키지를 지웠습니다: ${unrecorded.map((location) => location.replace(/^node_modules\//u, "")).join(", ")}`
    );
  // Arguments name packages or change how npm installs: npm decides, and the snapshot follows.
  const before = args.length === 0 ? readInputs(project, npm) : undefined;
  if (before !== undefined) {
    const key = installKey(before);
    if (!unfinished && markedKey(project) === key && treeComplete(project)) {
      context.log(
        `nuriteo-install: node_modules가 package.json, package-lock.json과 맞아 설치를 건너뜁니다 (스냅샷 ${short(key)})`
      );
      return 0;
    }
    const started = Date.now();
    const restored = restoreSnapshot(project, root, key);
    if (restored !== undefined) {
      context.log(
        `nuriteo-install: 설치 스냅샷 ${short(key)}에서 node_modules를 되살렸습니다 (파일 ${restored.files}개, ${Date.now() - started} ms)`
      );
      return 0;
    }
  }
  const modules = path.join(project, "node_modules");
  if (unfinished) {
    context.log("nuriteo-install: 끝나지 않은 설치가 남긴 node_modules를 지우고 다시 설치합니다");
    fs.rmSync(modules, { recursive: true, force: true });
  }
  fs.mkdirSync(modules, { recursive: true });
  fs.writeFileSync(path.join(modules, INSTALLING), "");
  const status = await context.npmInstall(args);
  // An npm that failed put node_modules back as it was; one a signal ended did not.
  if (status <= 128) {
    fs.rmSync(path.join(modules, INSTALLING), { force: true });
    if (fs.existsSync(modules) && fs.readdirSync(modules).length === 0) fs.rmdirSync(modules);
  }
  if (status !== 0) return status;
  const after = readInputs(project, npm);
  if (after === undefined || !fs.existsSync(modules)) return 0;
  const key = installKey(after);
  try {
    const started = Date.now();
    mark(project, key);
    const saved = saveSnapshot(project, root, key);
    context.log(
      `nuriteo-install: 설치 스냅샷 ${short(key)}을 남겼습니다 (파일 ${saved.files}개, ${Date.now() - started} ms)`
    );
  } catch (error) {
    // The install itself succeeded; a snapshot is only a shortcut for next time.
    context.log(
      `nuriteo-install: 설치 스냅샷을 남기지 못했습니다: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return 0;
}

/**
 * Runs npm on the terminal. A signal that ends it (Ctrl-C, the terminal hanging up on a reload)
 * reaches this process too, and is what tells an interrupted npm from a failed one: npm exits 1 for both.
 */
export function npmInstall(args: readonly string[]): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  let interrupted: number | undefined;
  const names = ["SIGINT", "SIGHUP", "SIGTERM"] as const;
  const onSignal = (_name: NodeJS.Signals, number: number): void => {
    interrupted ??= number;
  };
  for (const name of names) process.on(name, onSignal);
  const settle = (): void => {
    for (const name of names) process.off(name, onSignal);
  };
  spawn("npm", ["install", ...args], { stdio: "inherit" })
    .on("error", (error) => {
      settle();
      reject(error);
    })
    .on("exit", (code, signal) => {
      settle();
      const number = signal === null ? interrupted : os.constants.signals[signal];
      resolve(number === undefined ? (code ?? 1) : 128 + number);
    });
  return promise;
}

/** The guest program's entry: npm's own output goes straight to the terminal. */
export async function main(): Promise<void> {
  process.exitCode = await runInstall(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    log: (line) => process.stderr.write(`${line}\n`),
    npmInstall
  });
}
