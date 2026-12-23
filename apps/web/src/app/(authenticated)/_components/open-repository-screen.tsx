import { unstable_rethrow } from "next/navigation";

import { OpenRepositoryForm } from "@/app/(authenticated)/_components/open-repository-form.tsx";
import { parseRepositoryRoute } from "@/app/(authenticated)/_utils/repository-route.ts";
import type { RepositoryHost } from "@/app/(authenticated)/_utils/repository-route.ts";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { getMessages } from "#src/i18n/server.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

/**
 * `/github/...` and `/gitlab/...` entry. The authenticated layout already
 * sends signed-out visitors to sign-in and back to this exact URL.
 */
export async function OpenRepositoryScreen({
  host,
  segments
}: Readonly<{ host: RepositoryHost; segments: readonly string[] }>) {
  const m = (await getMessages()).accountPages.openRepository;
  const route = parseRepositoryRoute(host, segments);
  if (route === undefined) {
    return (
      <EntryUnavailable
        embedded
        description={formatMessage(m.invalidRouteDescription, { example: m.examples[host] })}
        retryHref="/workspaces"
        title={m.invalidRouteTitle}
      />
    );
  }
  let workspaces;
  try {
    workspaces = (await getCurrentWorkspaces(await createServerApiClient())).data.workspaces;
  } catch (error) {
    unstable_rethrow(error);
    return (
      <EntryUnavailable
        embedded
        description={m.workspacesUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/workspaces"
        title={m.workspacesUnavailableTitle}
      />
    );
  }
  return (
    <div className="mx-auto grid w-full max-w-2xl gap-6 py-6">
      <OpenRepositoryForm route={route} workspaces={workspaces} />
    </div>
  );
}
