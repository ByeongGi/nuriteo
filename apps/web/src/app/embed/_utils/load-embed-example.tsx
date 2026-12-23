import { getMessages } from "#src/i18n/server.ts";
import type { PublicPublishedExample } from "@nuriteo/api-client";

import { EmbedPublicStudio } from "@/app/embed/_components/embed-public-studio.tsx";
import { EmbedMessage } from "@/app/embed/_components/embed-message.tsx";
import { runtimeAssetRevisionProps } from "@/app/embed/_utils/runtime-asset-revision.ts";
import { embedPolicy } from "#src/embed/embed-policy.ts";
import { previewOriginConfiguration } from "#src/lib/preview/config.ts";
import { ApiError } from "@/services/http/api.ts";

/** Renders an example embed, or a message that fits in the frame when it cannot be shown. */
export async function renderEmbedExample(load: () => Promise<PublicPublishedExample>, openHref: string) {
  try {
    const example = await load();
    return (
      <EmbedPublicStudio
        {...runtimeAssetRevisionProps()}
        allowlist={embedPolicy("public").allowlist}
        name={example.name}
        source={{ kind: "example", publicId: example.publicId, versionNumber: example.versionNumber }}
        version={example.versionNumber}
        openHref={openHref}
        previewConfiguration={previewOriginConfiguration()}
      />
    );
  } catch (error) {
    const t = await getMessages();
    const e = t.embed.pages;
    if (error instanceof ApiError && error.status === 404) {
      return <EmbedMessage title={e.exampleNotFoundTitle} description={e.exampleNotFoundDescription} />;
    }
    return (
      <EmbedMessage
        title={e.exampleFailedTitle}
        description={e.exampleFailedDescription}
        actionHref={openHref}
        actionLabel={t.embed.frame.openInNuriteo}
      />
    );
  }
}
