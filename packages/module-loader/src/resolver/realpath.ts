import { lstat, readlink, stat } from "../fs.ts";
import type { Effect } from "../fs.ts";
import { resolve } from "../paths.ts";

export type RealpathCache = Map<string, string>;

/**
 * `fs.realpathSync` from Node's `lib/fs.js`: walks the path one component at a time, follows
 * each symlink and starts over from its target. Returns null where Node would throw ENOENT or
 * ELOOP. The cache maps a prefix to its resolved form, as Node's `realpathCacheKey` cache does.
 */
export function* realpath(cache: RealpathCache, input: string): Effect<string | null> {
  let path = resolve(input);
  const original = path;
  const hit = cache.get(path);
  if (hit !== undefined) return hit;
  let current = "/";
  let pos = 1;
  let hops = 0;
  while (pos < path.length) {
    const next = path.indexOf("/", pos);
    const previous = current;
    let base: string;
    if (next === -1) {
      base = previous + path.slice(pos);
      current = base;
      pos = path.length;
    } else {
      current += path.slice(pos, next + 1);
      base = previous + path.slice(pos, next);
      pos = next + 1;
    }
    const known = cache.get(base);
    if (known === base) continue;
    let resolvedLink: string;
    if (known !== undefined) {
      resolvedLink = known;
    } else {
      const kind = yield* lstat(base);
      if (kind === null) return null;
      if (kind !== "symlink") {
        cache.set(base, base);
        continue;
      }
      if ((yield* stat(base)) === null) return null;
      const target = yield* readlink(base);
      if (target === null) return null;
      resolvedLink = resolve(previous, target);
      cache.set(base, resolvedLink);
    }
    hops += 1;
    if (hops > 40) return null;
    path = resolve(resolvedLink, path.slice(pos));
    current = "/";
    pos = 1;
  }
  cache.set(original, path);
  return path;
}
