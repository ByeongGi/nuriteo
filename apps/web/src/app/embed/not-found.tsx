import { getMessages } from "#src/i18n/server.ts";
import { EmbedMessage } from "@/app/embed/_components/embed-message.tsx";

export default async function EmbedNotFound() {
  const e = (await getMessages()).embed.pages;
  return <EmbedMessage title={e.notFoundTitle} description={e.notFoundDescription} />;
}
