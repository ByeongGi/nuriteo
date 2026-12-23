export type RepositoryHost = "github" | "gitlab";

/** A hosted repository named by `/github/...` or `/gitlab/...`. */
export interface RepositoryRoute {
  readonly host: RepositoryHost;
  /** `owner/repo` (GitHub) or `group[/subgroup...]/repo` (GitLab). */
  readonly repository: string;
  /** `<branch-or-tag>[/<directory>]`; Core resolves slashed branch names. */
  readonly treePath: string | undefined;
}

const MAX_GITLAB_SEGMENTS = 20;
const MAX_TREE_PATH_LENGTH = 1_024;
const REPOSITORY_SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/u;

/**
 * Parses the path after `/github/` or `/gitlab/`, mirroring the hosts' own
 * web URLs: `owner/repo[/tree/<ref>/<path>]` on GitHub and
 * `group/.../repo[/-/tree/<ref>/<path>]` on GitLab. Anything else is rejected.
 */
export function parseRepositoryRoute(
  host: RepositoryHost,
  rawSegments: readonly string[]
): RepositoryRoute | undefined {
  const segments = decodeSegments(rawSegments);
  if (segments === undefined) return undefined;
  const { repositoryEnd, restStart } = repositoryBounds(host, segments);
  const repositorySegments = segments
    .slice(0, repositoryEnd)
    .map((segment, index, all) => (index === all.length - 1 ? segment.replace(/\.git$/u, "") : segment));
  const maxSegments = host === "github" ? 2 : MAX_GITLAB_SEGMENTS;
  if (
    repositorySegments.length < 2 ||
    repositorySegments.length > maxSegments ||
    !repositorySegments.every(isRepositorySegment)
  ) {
    return undefined;
  }
  const rest = segments.slice(restStart);
  if (restStart > repositoryEnd && rest.length === 0) return undefined;
  const treePath = parseTreePath(rest);
  if (treePath === null) return undefined;
  return { host, repository: repositorySegments.join("/"), treePath };
}

/** The canonical in-app path for a parsed route, used to come back after sign-in. */
export function repositoryRoutePath(route: RepositoryRoute): string {
  const treePrefix = route.host === "gitlab" ? "/-/tree" : "/tree";
  const tree = route.treePath === undefined ? "" : `${treePrefix}/${route.treePath}`;
  return `/${route.host}/${route.repository}${tree}`
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** The repository's last segment, a natural default Project name. */
export function repositoryName(route: RepositoryRoute): string {
  return route.repository.split("/").at(-1) ?? route.repository;
}

/** A Project address derived from the repository name. */
export function suggestedProjectSlug(name: string): string {
  const normalized = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63)
    .replace(/-+$/gu, "");
  return normalized === "" ? "repository" : normalized;
}

/**
 * GitHub repositories are exactly `owner/repo`. GitLab paths may nest groups,
 * so the `-` separator (when present) ends the repository path.
 */
function repositoryBounds(
  host: RepositoryHost,
  segments: readonly string[]
): { repositoryEnd: number; restStart: number } {
  if (host === "github") return { repositoryEnd: 2, restStart: 2 };
  const separator = segments.indexOf("-");
  if (separator === -1) return { repositoryEnd: segments.length, restStart: segments.length };
  return { repositoryEnd: separator, restStart: separator + 1 };
}

function decodeSegments(segments: readonly string[]): readonly string[] | undefined {
  const decoded: string[] = [];
  for (const segment of segments) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (value === "" || value === "." || value === ".." || /[/\\\u0000-\u001f\u007f]/u.test(value)) {
      return undefined;
    }
    decoded.push(value);
  }
  return decoded;
}

function isRepositorySegment(segment: string): boolean {
  return REPOSITORY_SEGMENT.test(segment) && !segment.startsWith(".");
}

/** `undefined` means no tree path; `null` means the remainder is not a tree URL. */
function parseTreePath(rest: readonly string[]): string | undefined | null {
  if (rest.length === 0) return undefined;
  if (rest[0] !== "tree" || rest.length < 2) return null;
  const treePath = rest.slice(1).join("/");
  return treePath.length > MAX_TREE_PATH_LENGTH ? null : treePath;
}
