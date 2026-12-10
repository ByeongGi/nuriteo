import type { EntryKind, Effect } from "../fs.ts";
import type { CjsParent } from "./cjs.ts";
import type { Conditions } from "./esm.ts";
import type { PackageJsonCache } from "./package-json.ts";
import type { RealpathCache } from "./realpath.ts";

export type BuiltinNames = {
  /** Names `require("x")` and `import "x"` reach without the `node:` scheme. */
  readonly withoutScheme: ReadonlySet<string>;
  /** Names only `node:x` reaches, such as `node:test`. */
  readonly schemeOnly: ReadonlySet<string>;
};

/** What the ported algorithms share: the caches and the two hooks the Node originals do not have. */
export type ResolverState = {
  readonly packageJson: PackageJsonCache;
  readonly realpaths: RealpathCache;
  readonly builtins: BuiltinNames;
  stat(path: string): Effect<EntryKind | null>;
  /** `BuiltinModule.normalizeRequirableId`: the builtin's name without `node:`, or undefined. */
  requirableBuiltin(request: string): string | undefined;
  /** The substitution table applied to a bare ESM specifier; undefined when no entry applies. */
  substitute(specifier: string, base: URL): Effect<URL | undefined>;
  /** The same for a bare `require` request; returns the replacement's filename. */
  substituteRequire(request: string, parent: CjsParent, conditions: Conditions): Effect<string | undefined>;
};
