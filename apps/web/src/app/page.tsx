import { getCurrentUser } from "@/services/session/api.ts";
import { getSetupStatus } from "@/services/setup/api.ts";

import { redirect } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { HomeEntry } from "#src/app/_components/home-entry.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import {
  isExplicitlySignedOut,
  safeRequestReference
} from "#src/lib/api/presentation-error.ts";

export default async function HomePage() {
  let client: Awaited<ReturnType<typeof createServerApiClient>>;

  try {
    client = await createServerApiClient();
  } catch (error) {
    return <HomeServiceUnavailable error={error} />;
  }

  const [setupResult, currentUserResult] = await Promise.allSettled([
    getSetupStatus(client),
    getCurrentUser(client)
  ]);

  if (setupResult.status === "rejected") {
    return <HomeServiceUnavailable error={setupResult.reason} />;
  }
  if (setupResult.value.data.bootstrapRequired) redirect("/setup");
  if (currentUserResult.status === "fulfilled") redirect("/workspaces");
  if (!isExplicitlySignedOut(currentUserResult.reason)) {
    return <HomeServiceUnavailable error={currentUserResult.reason} />;
  }

  return <HomeEntry />;
}

function HomeServiceUnavailable({ error }: { readonly error: unknown }) {
  return (
    <EntryUnavailable
      description="서버가 시작 중이거나 잠시 응답하지 않습니다. 저장된 프로젝트와 설정은 그대로 있습니다. 잠시 후 다시 시도하세요."
      reference={safeRequestReference(error)}
      retryHref="/"
      title="NURITEO에 연결할 수 없습니다"
    />
  );
}
