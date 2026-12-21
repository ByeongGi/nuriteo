import { NotFoundState } from "#src/app/_components/system-state.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function AuthenticatedNotFound() {
  const t = await getMessages();
  return <NotFoundState homeHref="/workspaces" homeLabel={t.errors.goToWorkspaces} />;
}
