import type { Metadata } from "next";

import { NewActivationInvitation } from "@/app/(admin)/admin/access/invitations/_components/activation-invitations.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.accessInvitationsNew.title };
}

export default function NewActivationInvitationPage() {
  return <NewActivationInvitation />;
}
