"use client";

import { useSuggestedSlug } from "@/app/(workspace)/_hooks/use-suggested-slug.ts";
import { TextField } from "@/components/ui/field.tsx";
import { useMessages } from "@/i18n/i18n-provider.tsx";

const SLUG_PATTERN = "[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?";

interface NameAndSlugFieldsProps {
  readonly disabled: boolean;
  readonly nameField: "displayName" | "name";
  readonly nameLabel: string;
  readonly namePlaceholder: string;
  readonly slugLabel: string;
  readonly slugPlaceholder: string;
}

export function NameAndSlugFields({
  disabled,
  nameField,
  nameLabel,
  namePlaceholder,
  slugLabel,
  slugPlaceholder
}: NameAndSlugFieldsProps) {
  const { changeName, changeSlug, slug } = useSuggestedSlug();
  const t = useMessages();
  return (
    <>
      <TextField
        autoComplete="off"
        disabled={disabled}
        label={nameLabel}
        maxLength={200}
        name={nameField}
        placeholder={namePlaceholder}
        required
        onValueChange={changeName}
      />
      <TextField
        autoCapitalize="none"
        autoComplete="off"
        description={t.slugField.description}
        disabled={disabled}
        label={slugLabel}
        maxLength={63}
        name="slug"
        pattern={SLUG_PATTERN}
        placeholder={slugPlaceholder}
        required
        spellCheck={false}
        title={t.slugField.patternTitle}
        value={slug}
        onValueChange={changeSlug}
      />
    </>
  );
}
