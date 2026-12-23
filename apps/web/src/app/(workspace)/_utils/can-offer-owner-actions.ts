import { listOrganizationMembers } from "@/services/organizations/api.ts";
import { getCurrentUser } from "@/services/session/api.ts";

import type { createServerApiClient } from "#src/lib/api/server-client.ts";

/**
 * Hides owner actions from people who are certainly not owners. The member list is capped, so someone
 * missing from it may still be an owner: they keep the action and the server decides.
 */
export async function canOfferOwnerActions(
  client: Awaited<ReturnType<typeof createServerApiClient>>,
  organizationId: string
): Promise<boolean> {
  try {
    const [current, members] = await Promise.all([
      getCurrentUser(client),
      listOrganizationMembers(client, organizationId)
    ]);
    return members.data.items.find((member) => member.userId === current.data.user.id)?.role !== "member";
  } catch {
    return true;
  }
}
