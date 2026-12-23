"use client";

import { useState } from "react";
import { tv } from "tailwind-variants";

import { Badge } from "#src/components/ui/badge.tsx";
import { RadioControl, RadioGroupRoot, RadioIndicator, radioGroupStyles } from "#src/components/ui/radio-group.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { SearchField } from "#src/components/ui/search-field.tsx";
import {
  availableProjectTemplates,
  DEFAULT_PROJECT_TEMPLATE,
  matchesTemplateQuery,
  PROJECT_TEMPLATE_GROUPS
} from "#src/projects/_utils/project-templates.ts";

/** Past this many templates the picker offers a search field. */
const SEARCH_THRESHOLD = 5;

const pickerStyles = tv({
  slots: {
    root: "m-0 grid min-w-0 gap-3 border-0 p-0",
    legend: "mb-2 p-0 text-sm font-medium text-foreground",
    group: "grid min-w-0 gap-2",
    groupLabel: "m-0 text-xs font-semibold text-subtle-foreground",
    body: "flex min-w-0 items-start gap-3",
    icon: "grid size-9 shrink-0 place-items-center rounded-md border border-muted-border bg-muted text-xs font-bold text-foreground",
    name: "flex flex-wrap items-center gap-2",
    hint: "m-0 text-xs text-subtle-foreground",
    empty: "m-0 rounded-md border border-dashed border-muted-border p-4 text-center text-sm text-subtle-foreground"
  }
});

/**
 * The starter template a new project is created from, grouped as 프레임워크 / 백엔드 / 기본. With
 * the virtual kernel off, the kernel-only templates are not offered. Search hides options rather
 * than unmounting them, so the chosen template is still submitted with the form.
 */
export function ProjectTemplatePicker({
  disabled,
  virtualKernel
}: Readonly<{ disabled: boolean; virtualKernel: boolean }>) {
  const styles = pickerStyles();
  const radio = radioGroupStyles({ layout: "columns" });
  const t = useMessages();
  const p = t.templatePicker;
  const [query, setQuery] = useState("");
  const templates = availableProjectTemplates(virtualKernel);
  const visible = new Set(
    templates
      .filter((template) => matchesTemplateQuery(template, query, p.descriptions[template.id]))
      .map((template) => template.id)
  );
  return (
    <fieldset className={styles.root()} disabled={disabled}>
      <legend className={styles.legend()}>{p.legend}</legend>
      {templates.length > SEARCH_THRESHOLD ? (
        <SearchField
          disabled={disabled}
          label={p.search}
          placeholder={p.searchPlaceholder}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          // Enter in the search field filters; it must not submit the project form.
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
        />
      ) : null}
      <RadioGroupRoot
        className={styles.root()}
        defaultValue={DEFAULT_PROJECT_TEMPLATE}
        disabled={disabled}
        name="templateId"
        required
      >
        {PROJECT_TEMPLATE_GROUPS.map((group) => {
          const members = templates.filter((template) => template.group === group.id);
          if (members.length === 0) return null;
          const groupHidden = members.every((template) => !visible.has(template.id));
          return (
            <section aria-label={p.groups[group.id]} className={styles.group()} hidden={groupHidden} key={group.id}>
              <h3 className={styles.groupLabel()}>{p.groups[group.id]}</h3>
              <div className={radio.group()}>
                {members.map((template) => (
                  <label className={radio.option()} hidden={!visible.has(template.id)} key={template.id}>
                    <RadioControl className={radio.control()} value={template.id}>
                      <RadioIndicator className={radio.indicator()} />
                    </RadioControl>
                    <span className={styles.body()}>
                      <span aria-hidden="true" className={styles.icon()}>
                        {template.mark}
                      </span>
                      <span className={radio.copy()}>
                        <span className={radio.optionLabel({ className: styles.name() })}>
                          {template.name}
                          {template.id === DEFAULT_PROJECT_TEMPLATE ? (
                            <Badge size="sm" tone="accent" variant="status">
                              {p.recommended}
                            </Badge>
                          ) : null}
                        </span>
                        <span className={radio.optionDescription()}>{p.descriptions[template.id]}</span>
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </section>
          );
        })}
      </RadioGroupRoot>
      {visible.size === 0 ? (
        <p className={styles.empty()} role="status">
          {formatMessage(p.empty, { query })}
        </p>
      ) : null}
      <p className={styles.hint()}>{p.hint}</p>
    </fieldset>
  );
}
