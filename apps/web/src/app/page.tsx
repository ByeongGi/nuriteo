import { getCurrentUser } from "@/services/session/api.ts";
import { getSetupStatus } from "@/services/setup/api.ts";

import { redirect } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { HomeEntry } from "#src/app/_components/home-entry.tsx";
import { getMessages } from "#src/i18n/server.ts";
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

async function HomeServiceUnavailable({ error }: { readonly error: unknown }) {
  const t = await getMessages();
  return (
    <EntryUnavailable
      description={t.errors.homeUnavailableDescription}
      reference={safeRequestReference(error)}
      retryHref="/"
      title={t.errors.homeUnavailableTitle}
    />
  );
}
