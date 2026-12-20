import { tv } from "tailwind-variants";

import { Input } from "#src/components/ui/input.tsx";
import { formatByteLimit, PROJECT_IMPORT_LIMITS } from "#src/projects/_utils/project-file-import.ts";

const fieldStyles = tv({
  slots: {
    root: "grid min-w-0 gap-2",
    label: "text-sm font-medium text-foreground",
    input: "cursor-pointer py-1.5 file:mr-3 file:cursor-pointer file:rounded-sm file:border-0 file:bg-subtle file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-foreground",
    hint: "m-0 text-xs leading-relaxed text-subtle-foreground"
  }
});

export const PROJECT_ARCHIVE_FIELD = "archive";

const LIMIT_HINT = `파일 ${PROJECT_IMPORT_LIMITS.maxFiles}개, 파일 하나 ${formatByteLimit(PROJECT_IMPORT_LIMITS.maxFileBytes)}, 전체 ${formatByteLimit(PROJECT_IMPORT_LIMITS.maxTotalBytes)}까지 가져옵니다.`;

export function ProjectZipImportField({ disabled }: Readonly<{ disabled: boolean }>) {
  const styles = fieldStyles();
  return (
    <div className={styles.root()}>
      <label className={styles.label()} htmlFor="project-archive">zip 파일</label>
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
        모든 파일이 한 폴더 안에 있으면 그 폴더를 벗겨 프로젝트 맨 위에 둡니다. node_modules와 .git 폴더는 가져오지 않습니다. {LIMIT_HINT} 시작 템플릿은 package.json을 보고 정합니다.
      </p>
    </div>
  );
}
