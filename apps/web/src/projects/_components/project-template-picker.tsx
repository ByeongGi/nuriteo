import type { ProjectTemplateId } from "@nuriteo/api-client";
import { tv } from "tailwind-variants";

import { Badge } from "#src/components/ui/badge.tsx";
import { RadioControl, RadioGroupRoot, RadioIndicator, radioGroupStyles } from "#src/components/ui/radio-group.tsx";
import { PROJECT_TEMPLATE_NAMES } from "#src/projects/_utils/project-templates.ts";

interface TemplateOption {
  readonly description: string;
  readonly id: ProjectTemplateId;
  readonly recommended: boolean;
}

const TEMPLATE_OPTIONS: readonly TemplateOption[] = [
  {
    description: "화면 위주의 웹 앱. 고친 내용이 미리보기에 바로 반영됩니다.",
    id: "vite-react",
    recommended: true
  },
  {
    description: "여러 페이지와 서버 코드가 있는 웹 앱. App Router를 사용합니다.",
    id: "next-app",
    recommended: false
  }
];

const pickerStyles = tv({
  slots: {
    root: "m-0 grid min-w-0 gap-2 border-0 p-0",
    legend: "mb-2 p-0 text-sm font-medium text-foreground",
    name: "flex flex-wrap items-center gap-2",
    hint: "m-0 text-xs text-subtle-foreground"
  }
});

export function ProjectTemplatePicker({ disabled }: Readonly<{ disabled: boolean }>) {
  const styles = pickerStyles();
  const radio = radioGroupStyles({ layout: "columns" });
  return (
    <fieldset className={styles.root()} disabled={disabled}>
      <legend className={styles.legend()}>시작 템플릿</legend>
      <RadioGroupRoot className={radio.group()} defaultValue="vite-react" disabled={disabled} name="templateId" required>
        {TEMPLATE_OPTIONS.map((template) => (
          <label className={radio.option()} key={template.id}>
            <RadioControl className={radio.control()} value={template.id}><RadioIndicator className={radio.indicator()} /></RadioControl>
            <span className={radio.copy()}>
              <span className={radio.optionLabel({ className: styles.name() })}>
                {PROJECT_TEMPLATE_NAMES[template.id]}
                {template.recommended ? <Badge size="sm" tone="accent" variant="status">추천</Badge> : null}
              </span>
              <span className={radio.optionDescription()}>{template.description}</span>
            </span>
          </label>
        ))}
      </RadioGroupRoot>
      <p className={styles.hint()}>템플릿은 프로젝트 생성 후 변경할 수 없습니다.</p>
    </fieldset>
  );
}
