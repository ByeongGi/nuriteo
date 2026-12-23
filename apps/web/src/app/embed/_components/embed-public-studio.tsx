"use client";

import type { Project } from "@nuriteo/api-client";
import type { OriginAllowlist } from "@nuriteo/embed-sdk/protocol";
import { useState } from "react";

import { EmbedStudioFrame } from "@/app/embed/_components/embed-studio-frame.tsx";
import { temporaryUuidV7 } from "@/lib/temporary-uuid.ts";
import type { PreviewOriginConfiguration } from "@/runtime/preview-origin-contract.ts";
import type { createSubdomainPreviewBridge } from "@/runtime/subdomain-preview-bridge.ts";

/** A source anyone with the URL may read. */
export type PublicEmbedSource =
  | { readonly kind: "example"; readonly publicId: string; readonly versionNumber: number }
  | { readonly kind: "share"; readonly token: string };

interface Props {
  readonly allowlist: OriginAllowlist;
  readonly name: string;
  readonly source: PublicEmbedSource;
  readonly version: number;
  readonly openHref: string;
  readonly previewConfiguration: PreviewOriginConfiguration;
  readonly runtimeAssetRevision?: string;
}

/**
 * A published example or a share link in the embedded Studio. The Studio runs a throwaway copy:
 * random ids, the source's files instead of a saved project, and the source's public preview
 * binding. Edits stay in this frame; nothing is saved.
 */
export function EmbedPublicStudio({
  allowlist,
  name,
  openHref,
  previewConfiguration,
  runtimeAssetRevision,
  source,
  version
}: Props) {
  const [project] = useState(() => throwawayProject(name, version));

  async function loadContent(_identity: unknown, options: { readonly signal?: AbortSignal } = {}) {
    const content = await loadSourceContent(source, options.signal);
    return {
      descriptor: {
        projectId: project.id,
        projectVersion: version,
        bundleId: content.etag,
        etag: content.etag,
        checksumAlgorithm: "sha-256",
        checksum: "",
        physicalBytes: 0,
        logicalBytes: content.files.reduce((total, file) => total + file.bytes.byteLength, 0),
        fileCount: content.files.length,
        format: "project-bundle-v1",
        downloadUrl: ""
      } as const,
      files: content.files.map((file) => ({ ...file, executable: false }))
    };
  }

  const previewBridgeFactory: typeof createSubdomainPreviewBridge = async (options) => {
    const bridges = await import("@/runtime/subdomain-preview-bridge.ts");
    const common = {
      configuration: options.configuration,
      internalProjectIdentity: options.internalProjectIdentity,
      internalPreviewUrl: options.internalPreviewUrl,
      ...(options.onConnected === undefined ? {} : { onConnected: options.onConnected }),
      ...(options.onConsole === undefined ? {} : { onConsole: options.onConsole }),
      ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
      ...(options.onRecoveryRequired === undefined ? {} : { onRecoveryRequired: options.onRecoveryRequired })
    };
    return source.kind === "example"
      ? bridges.createPublishedExamplePreviewBridge({
          ...common,
          publicId: source.publicId,
          versionNumber: source.versionNumber
        })
      : bridges.createShareLinkPreviewBridge({ ...common, token: source.token });
  };

  return (
    <EmbedStudioFrame
      {...(runtimeAssetRevision === undefined ? {} : { assetRevision: runtimeAssetRevision })}
      embed={{ allowlist, openHref, readOnlySource: true }}
      previewBridgeFactory={previewBridgeFactory}
      previewConfiguration={previewConfiguration}
      project={project}
      resumeProjectContentLoader={async () => ({ resumeProjectContent: loadContent })}
      workspaceScope={project.storageScopeId}
    />
  );
}

async function loadSourceContent(source: PublicEmbedSource, signal: AbortSignal | undefined) {
  const content = await import("@/published-example/public-preview-content.ts");
  const options = signal === undefined ? {} : { signal };
  return source.kind === "example"
    ? content.loadPublicPreviewContent({ publicId: source.publicId, versionNumber: source.versionNumber }, options)
    : content.loadSharedProjectContent(source.token, options);
}

function throwawayProject(name: string, version: number): Project {
  const now = new Date().toISOString();
  return {
    id: temporaryUuidV7(),
    ownerType: "user",
    ownerId: temporaryUuidV7(),
    storageScopeId: temporaryUuidV7(),
    slug: "embedded-project",
    name,
    templateId: "vite-react",
    state: "active",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    version
  };
}
