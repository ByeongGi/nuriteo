import {
  forwardCollaborationMutation,
  invalidCollaborationRoute,
  uuidPathSegment
} from "#src/lib/api/collaboration-bff.ts";

type ProjectRouteContext = { readonly params: Promise<{ projectId: string }> };

const TREE_REFERENCE =
  /^(?:current|(?:version|recovery):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
const MAX_PATH_BYTES = 512;
const encoder = new TextEncoder();

const QUERY_RULES = {
  from: (value: string) => TREE_REFERENCE.test(value),
  path: (value: string) =>
    value.length > 0 && encoder.encode(value).byteLength <= MAX_PATH_BYTES && !/[\u0000-\u001f\u007f]/u.test(value),
  to: (value: string) => TREE_REFERENCE.test(value)
} as const;

export type ProjectChangeQueryKey = keyof typeof QUERY_RULES;

/**
 * Forwards a read of project changes or a history comparison. Every listed
 * query key must appear exactly once and nothing else is passed upstream.
 */
export async function forwardProjectChangeRead(
  request: Request,
  context: ProjectRouteContext,
  suffix: "/changes" | "/changes/file" | "/history/compare" | "/history/compare/file",
  keys: readonly ProjectChangeQueryKey[]
): Promise<Response> {
  const projectId = uuidPathSegment((await context.params).projectId);
  if (projectId === undefined) return invalidCollaborationRoute(request);
  const supplied = new URL(request.url).searchParams;
  for (const key of supplied.keys()) {
    if (!(keys as readonly string[]).includes(key)) return invalidCollaborationRoute(request);
  }
  const query = new URLSearchParams();
  for (const key of keys) {
    const values = supplied.getAll(key);
    const value = values[0];
    if (values.length !== 1 || value === undefined || !QUERY_RULES[key](value))
      return invalidCollaborationRoute(request);
    query.set(key, value);
  }
  return forwardCollaborationMutation(request, {
    method: "GET",
    path: `/api/v1/projects/${projectId}${suffix}${query.size === 0 ? "" : `?${query.toString()}`}`,
    requireCsrf: false,
    withBody: false
  });
}

/** Forwards a Git mutation that is fenced by the linked remote's ETag. */
export async function forwardProjectGitMutation(
  request: Request,
  context: ProjectRouteContext,
  suffix: "/changes/revert" | "/git/branches" | "/git/switch",
  options: { readonly commitOutcomeUnknown?: boolean } = {}
): Promise<Response> {
  const projectId = uuidPathSegment((await context.params).projectId);
  if (projectId === undefined) return invalidCollaborationRoute(request);
  return forwardCollaborationMutation(request, {
    ...(options.commitOutcomeUnknown === true ? { commitOutcomeUnknown: true } : {}),
    etagKind: "git-remote",
    maxBodyBytes: 65_536,
    method: "POST",
    path: `/api/v1/projects/${projectId}${suffix}`,
    requireCsrf: true,
    withBody: true,
    withEtag: true
  });
}
