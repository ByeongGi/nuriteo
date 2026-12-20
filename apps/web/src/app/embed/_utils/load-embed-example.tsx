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
    if (error instanceof ApiError && error.status === 404) {
      return <EmbedMessage title="예제를 찾을 수 없습니다" description="게시가 취소되었거나 주소가 바뀌었습니다." />;
    }
    return <EmbedMessage title="예제를 불러오지 못했습니다" description="서버가 잠시 응답하지 않습니다. 잠시 후 페이지를 새로고침하세요." actionHref={openHref} actionLabel="NURITEO에서 열기" />;
  }
}
