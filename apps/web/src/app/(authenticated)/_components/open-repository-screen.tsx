import { unstable_rethrow } from "next/navigation";

import { OpenRepositoryForm } from "@/app/(authenticated)/_components/open-repository-form.tsx";
import { parseRepositoryRoute } from "@/app/(authenticated)/_utils/repository-route.ts";
import type { RepositoryHost } from "@/app/(authenticated)/_utils/repository-route.ts";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

const EXAMPLES = { github: "/github/<소유자>/<저장소>/tree/<브랜치>/<폴더>", gitlab: "/gitlab/<그룹>/<저장소>/-/tree/<브랜치>/<폴더>" } as const;

/**
 * `/github/...` and `/gitlab/...` entry. The authenticated layout already
 * sends signed-out visitors to sign-in and back to this exact URL.
 */
export async function OpenRepositoryScreen({ host, segments }: Readonly<{ host: RepositoryHost; segments: readonly string[] }>) {
  const route = parseRepositoryRoute(host, segments);
  if (route === undefined) {
    return (
      <EntryUnavailable
        embedded
        description={`저장소 주소 형식이 올바르지 않습니다. ${EXAMPLES[host]} 형식으로 열어 주세요.`}
        retryHref="/workspaces"
        title="저장소 주소를 확인하세요"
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
        description="워크스페이스 목록을 불러오지 못했습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/workspaces"
        title="워크스페이스를 일시적으로 사용할 수 없습니다"
      />
    );
  }
  return (
    <div className="mx-auto grid w-full max-w-2xl gap-6 py-6">
      <OpenRepositoryForm route={route} workspaces={workspaces} />
    </div>
  );
}
