"use client";

import { tv } from "tailwind-variants";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

import { Input } from "#src/components/ui/input.tsx";
import { projectSizeLimitsText } from "#src/projects/_utils/project-limits.ts";

const fieldStyles = tv({
  slots: {
    root: "grid min-w-0 gap-2",
    label: "text-sm font-medium text-foreground",
    input:
      "cursor-pointer py-1.5 file:mr-3 file:cursor-pointer file:rounded-sm file:border-0 file:bg-subtle file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-foreground",
    hint: "m-0 text-xs leading-relaxed text-subtle-foreground"
  }
});

export const PROJECT_ARCHIVE_FIELD = "archive";

export function ProjectZipImportField({ disabled }: Readonly<{ disabled: boolean }>) {
  const t = useMessages();
  const f = t.projectPanels.fileImport;
  const styles = fieldStyles();
  return (
    <div className={styles.root()}>
      <label className={styles.label()} htmlFor="project-archive">
        {f.zipLabel}
      </label>
      <Input
        accept=".zip,application/zip,application/x-zip-compressed"
        aria-describedby="project-archive-hint"
        className={styles.input()}
        disabled={disabled}
        id="project-archive"
        name={PROJECT_ARCHIVE_FIELD}
        required
        type="file"
      />
      <p className={styles.hint()} id="project-archive-hint">
        {formatMessage(f.zipHint, { limits: projectSizeLimitsText(t) })}
      </p>
    </div>
  );
}
