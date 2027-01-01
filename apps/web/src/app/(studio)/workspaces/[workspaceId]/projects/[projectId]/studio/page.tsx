import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { ProjectStudioScreen } from "@/app/(studio)/projects/[projectId]/studio/_components/project-studio-screen.tsx";
import { getMessages } from "#src/i18n/server.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { getCurrentUser } from "@/services/session/api.ts";
import { previewOriginConfiguration } from "#src/lib/preview/config.ts";
import { virtualKernelSetup } from "#src/runtime/kernel/runtime-config.ts";
import { runtimeHostLabel, runtimeOrigin } from "#src/runtime/kernel/runtime-origin.ts";

const CONTENT_HASH = /^[0-9a-f]{64}$/u;

interface Props {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { projectId, workspaceId } = await params;
  try {
    return { title: `${(await loadProjectContext(workspaceId, projectId)).project.data.name} Studio` };
  } catch {
    return { title: "Studio" };
  }
}

export default async function WorkspaceProjectStudioPage({ params }: Props) {
  const { projectId, workspaceId } = await params;

  try {
    const { client, project, workspace } = await loadProjectContext(workspaceId, projectId);
    const userId = (await getCurrentUser(client)).data.user.id;
    const virtualKernel = await virtualKernelProps(async () => userId, project.data.id);

    return (
      <ProjectStudioScreen
        {...runtimeAssetRevisionProps()}
        {...virtualKernel}
        previewConfiguration={previewOriginConfiguration()}
        project={project.data}
        projectEtag={project.etag}
        userId={userId}
        workspaceLabel={workspace.displayLabel}
        workspaceScope={workspace.storageScopeId}
      />
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    const t = await getMessages();
    return (
      <EntryUnavailable
        title={t.studio.unavailableTitle}
        description={t.studio.runtimeUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/projects`}
      />
    );
  }
}

/**
 * NURITEO_VIRTUAL_KERNEL=1 runs the Studio terminal on the virtual kernel; the build must have
 * run with the same setting so public/kernel-runtime/ exists. The kernel runs on this user's
 * runtime origin for the project (runtime-origin.ts), named with the runtime signing key
 * (runtime-config.ts). In loopback development without a runtime domain or key the terminal says
 * the deployment has no kernel; a misconfigured deployment gets no Studio rather than a weaker
 * kernel. Off by default.
 */
async function virtualKernelProps(
  userId: () => Promise<string>,
  projectId: string
): Promise<{ readonly virtualKernel?: { readonly runtimeOrigin?: string; readonly networkGateway?: boolean } }> {
  if (process.env.NURITEO_VIRTUAL_KERNEL !== "1") return {};
  const setup = virtualKernelSetup();
  if (setup.status === "misconfigured") {
    console.error(`NURITEO_VIRTUAL_KERNEL=1 is misconfigured: ${setup.problem}`);
    throw new Error("the virtual kernel's runtime origin is misconfigured");
  }
  if (setup.status !== "ready") return { virtualKernel: {} };
  return {
    virtualKernel: {
      runtimeOrigin: runtimeOrigin(setup.origin, await runtimeHostLabel(setup.signingKey, await userId(), projectId)),
      // Core reads the same variable and decides; this only spares the kernel a way that is not there.
      networkGateway: process.env.NURITEO_NETWORK_GATEWAY_ENABLED?.toLowerCase() === "true"
    }
  };
}

function runtimeAssetRevisionProps(): { readonly runtimeAssetRevision?: string } {
  const revision = process.env.NURITEO_RUNTIME_ASSET_REVISION;
  return revision !== undefined && CONTENT_HASH.test(revision) ? { runtimeAssetRevision: revision } : {};
}
