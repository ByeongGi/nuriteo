import { z } from "zod";

import type { Messages } from "#src/i18n/messages/index.ts";

const projectSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export type ProjectSource = "template" | "zip";

export function createProjectCreateSchema(t: Pick<Messages, "projectCreate">) {
  return z.object({
    name: z.string().min(1, t.projectCreate.nameRequired).max(200, t.projectCreate.nameTooLong),
    slug: z
      .string()
      .min(1, t.projectCreate.slugRequired)
      .max(63, t.projectCreate.slugTooLong)
      .regex(projectSlugPattern, t.projectCreate.slugPattern),
    templateId: z.enum(
      [
        "vite-react",
        "next-app",
        "vite-vue",
        "vite-svelte",
        "vite-vanilla",
        "node-express",
        "next-dashboard",
        "react-kanban",
        "express-chat"
      ],
      t.projectCreate.templateRequired
    )
  });
}
