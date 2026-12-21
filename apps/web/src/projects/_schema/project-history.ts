import { z } from "zod";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export function versionNameSchema(t: Pick<Messages, "projectPanels"> = ko) {
  return z.string().max(200, t.projectPanels.history.versionNameTooLong);
}

export const projectVersionNameSchema = versionNameSchema();
