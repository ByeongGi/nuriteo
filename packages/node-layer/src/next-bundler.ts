/**
 * Which bundler Next.js runs here, decided where every Node process starts.
 *
 * Next.js 16 defaults to Turbopack, a native binary that cannot load in this runtime, so a plain
 * `next dev` or `next build` runs webpack: the process starts with IS_WEBPACK_TEST, which Next's
 * bundler choice (dist/lib/bundler.js parseBundlerArgs, and createServer for `require("next")`)
 * reads as if `--webpack` were given; nothing else in Next reads it. Turbopack runs only when the
 * user asks for it as Next lets them anywhere: `--turbopack` or `--turbo` on the Next CLI, or
 * TURBOPACK in the environment. It then loads through @swissspidy/next-turbopack-wasi, a WASI
 * build of Next's bindings, by the variable its README documents.
 *
 * The default's value tells it apart from a variable the user set, because each new Node process
 * inherits its parent's environment: `npm run dev` passes npm's IS_WEBPACK_TEST to the
 * `next dev --turbopack` its script runs, and that process drops the default again. A value the user
 * set is theirs, and Next reports any conflict with it. Next's own children (the dev server, build
 * and static generation workers) inherit the TURBOPACK that Next sets once it chose Turbopack.
 * The Next tests assert which bundler each command ran, so a Next upgrade that stops reading these
 * variables fails them.
 */

export const TURBOPACK_WASI = "@swissspidy/next-turbopack-wasi";
/** IS_WEBPACK_TEST as the platform sets it. Next reads any non-empty value as `--webpack`. */
export const WEBPACK_DEFAULT = "kernel-default";

/** `node .../node_modules/next/dist/bin/next` or the `.bin/next` link a script or npx runs. */
const NEXT_CLI = /(?:^|\/)next(?:\/dist\/bin\/next)?$/;
/** Next reads its bundler variables as JavaScript truthiness. */
const set = (value: string | undefined): boolean => value !== undefined && value !== "";

export type BundlerStart = {
  readonly env: Readonly<Record<string, string>>;
  /**
   * The Next CLI script, when this process is a `next dev` or `next build` that asked for Turbopack
   * through the WASI build: the binding must be installed where Next resolves it from.
   */
  readonly turbopackCli: string | undefined;
};

/** `env` with the bundler default for a process started with `argv` (`node`, the script, its arguments). */
export function nextBundler(argv: readonly string[], env: Readonly<Record<string, string>>): BundlerStart {
  const script = argv[1];
  const cli = script !== undefined && NEXT_CLI.test(script);
  const args = argv.slice(2);
  // An emptied IS_WEBPACK_TEST leaves a command with no bundler flag Next's own default, Turbopack.
  const flagged = args.includes("--turbopack") || args.includes("--turbo");
  const unflagged = !flagged && !args.includes("--webpack") && env["IS_WEBPACK_TEST"] === "";
  const turbopack = (cli && (flagged || unflagged)) || set(env["TURBOPACK"]) || set(env["IS_TURBOPACK_TEST"]);
  const rspack = set(env["NEXT_RSPACK"]) || set(env["NEXT_TEST_USE_RSPACK"]);
  const result: Record<string, string> = { ...env };
  if (env["IS_WEBPACK_TEST"] === undefined || env["IS_WEBPACK_TEST"] === WEBPACK_DEFAULT) {
    if (turbopack || rspack) delete result["IS_WEBPACK_TEST"];
    else result["IS_WEBPACK_TEST"] = WEBPACK_DEFAULT;
  }
  if (turbopack) result["__INTERNAL_CUSTOM_TURBOPACK_BINDINGS"] ??= TURBOPACK_WASI;
  const command = args.find((arg) => !arg.startsWith("-")) ?? "dev";
  const bundles = command === "dev" || command === "build";
  return {
    env: result,
    turbopackCli:
      cli && turbopack && bundles && result["__INTERNAL_CUSTOM_TURBOPACK_BINDINGS"] === TURBOPACK_WASI
        ? script
        : undefined
  };
}

const minor = (version: string): string => version.split(".").slice(0, 2).join(".");

type Manifest = { readonly version?: string; readonly sandburg?: { readonly next?: string } };

/**
 * The package.json of `name` as `require` would find it from `file`, read directly: this runs before
 * Node's module loader is ready.
 */
function findManifest(file: string, name: string, requireBuiltin: (id: string) => unknown): Manifest | undefined {
  const fs = requireBuiltin("fs") as { readFileSync(file: string, encoding: "utf8"): string };
  const path = requireBuiltin("path") as {
    resolve(...parts: string[]): string;
    dirname(file: string): string;
    basename(file: string): string;
    join(...parts: string[]): string;
  };
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, "node_modules", name, "package.json"), "utf8")) as Manifest;
      } catch {
        // Not installed here; look further up, as Node does.
      }
    }
    if (dir === path.dirname(dir)) return undefined;
  }
}

/**
 * Whether the WASI build of Turbopack is installed where Next resolves it from, seen from the Next
 * CLI at `script`. When it is not, says what to install and returns false. A build from another
 * patch release of Next (16.5.1 with the 16.5.0 build passed the Next journey) is named on one line;
 * one from another minor release is refused.
 */
export function turbopackBindingReady(
  script: string,
  requireBuiltin: (id: string) => unknown,
  writeStderr: (text: string) => void
): boolean {
  const binding = findManifest(script, TURBOPACK_WASI, requireBuiltin);
  if (binding === undefined) {
    writeStderr(
      `Turbopack's native binary cannot run in this runtime, and its WebAssembly build is not installed. Install it with:\n` +
        `  npm pkg set 'overrides.${TURBOPACK_WASI}.next=$next' && npm install -D ${TURBOPACK_WASI}\n` +
        `Without --turbopack (or TURBOPACK), next uses webpack.\n`
    );
    return false;
  }
  const next = findManifest(script, "next", requireBuiltin)?.version;
  const builtFrom = binding.sandburg?.next;
  if (builtFrom === undefined || next === undefined || builtFrom === next) return true;
  const line = `${TURBOPACK_WASI} ${binding.version ?? ""} is Turbopack from Next.js ${builtFrom}; this project has Next.js ${next}.`;
  // Another minor release changes the bindings' interface: Next 16.4.6 with the 16.5.0 build compiled,
  // then ended `next build` with napi's "Failed to get external value" and exit code 1.
  if (minor(builtFrom) !== minor(next)) {
    writeStderr(
      `${line} A build from another minor release does not work with it. Install a build for Next.js ${minor(next)} (npm view ${TURBOPACK_WASI} versions), or run without --turbopack.\n`
    );
    return false;
  }
  writeStderr(`${line}\n`);
  return true;
}
