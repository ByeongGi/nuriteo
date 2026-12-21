import type { Workspace } from "@nuriteo/api-client";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

type WorkspaceOwnerMessages = Pick<Messages, "workspaceOwner">;

export function resolveWorkspaceSelection(
  workspaces: readonly Workspace[],
  requestedScope: string | readonly string[] | undefined
): string | undefined {
  if (typeof requestedScope === "string") {
    const requested = workspaces.find(
      (workspace) => workspace.storageScopeId === requestedScope
    );
    if (requested !== undefined) {
      return requested.storageScopeId;
    }
  }

  return (
    workspaces.find((workspace) => workspace.ownerType === "user") ?? workspaces[0]
  )?.storageScopeId;
}

export function workspaceOwnerLabel(workspace: Workspace, t: WorkspaceOwnerMessages = ko): string {
  return workspace.ownerType === "user" ? t.workspaceOwner.user : t.workspaceOwner.organization;
}

export function workspacePlaceLabel(workspace: Workspace, t: WorkspaceOwnerMessages = ko): string {
  if (workspace.ownerType === "user") return t.workspaceOwner.userPlace;
  return t.workspaceOwner.organizationPlace;
}
