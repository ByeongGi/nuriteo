"use client";

import { useSuggestedSlug } from "@/app/(workspace)/_hooks/use-suggested-slug.ts";
import { TextField } from "@/components/ui/field.tsx";

const SLUG_PATTERN = "[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?";

interface NameAndSlugFieldsProps {
  readonly disabled: boolean;
  readonly nameField: "displayName" | "name";
  readonly nameLabel: string;
  readonly namePlaceholder: string;
  readonly slugLabel: string;
  readonly slugPlaceholder: string;
}

export function NameAndSlugFields({ disabled, nameField, nameLabel, namePlaceholder, slugLabel, slugPlaceholder }: NameAndSlugFieldsProps) {
  const { changeName, changeSlug, slug } = useSuggestedSlug();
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
        description="영문 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다. 만든 뒤에는 바꿀 수 없습니다."
        disabled={disabled}
        label={slugLabel}
        maxLength={63}
        name="slug"
        pattern={SLUG_PATTERN}
        placeholder={slugPlaceholder}
        required
        spellCheck={false}
        title="영문 소문자나 숫자로 시작하고 끝나야 하며, 중간에 하이픈을 쓸 수 있습니다."
        value={slug}
        onValueChange={changeSlug}
      />
    </>
  );
}
