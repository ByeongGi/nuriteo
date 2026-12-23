"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { SelectField } from "#src/components/ui/field.tsx";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";
import { LOCALE_NAMES, LOCALES, localeCookie, parseLocale } from "#src/i18n/locale.ts";

interface LanguageSelectorProps {
  readonly className?: string;
  readonly description?: string;
  readonly labelHidden?: boolean;
  readonly triggerClassName?: string;
}

/**
 * Saves the chosen language in a cookie and re-renders the server components, so the root
 * layout's `<html lang>` and every dictionary switch without a full reload.
 */
export function LanguageSelector({
  className,
  description,
  labelHidden = false,
  triggerClassName
}: LanguageSelectorProps) {
  const t = useMessages();
  const current = useLocale();
  const router = useRouter();
  const [value, setValue] = useState(current);
  const [isPending, startTransition] = useTransition();

  function updateLanguage(next: string) {
    const locale = parseLocale(next);
    if (locale === undefined) return;
    document.cookie = localeCookie(locale);
    document.documentElement.lang = locale;
    setValue(locale);
    startTransition(() => router.refresh());
  }

  return (
    <SelectField
      {...(className === undefined ? {} : { className })}
      {...(description === undefined ? {} : { description })}
      density="compact"
      disabled={isPending}
      label={t.language.fieldLabel}
      labelHidden={labelHidden}
      options={LOCALES.map((locale) => ({ value: locale, label: LOCALE_NAMES[locale] }))}
      {...(triggerClassName === undefined ? {} : { triggerClassName })}
      value={value}
      onValueChange={updateLanguage}
    />
  );
}
