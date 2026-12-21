"use client";

import { useEffect, useMemo, useState } from "react";

import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";
import { dateFormatFor, MINUTE, relativeTimeLabel } from "#src/lib/relative-time.ts";

/** The server renders the date, so the first client render matches it. The browser then shows how long ago that was. */
export function RelativeTime({ value }: Readonly<{ value: string }>) {
  const [now, setNow] = useState<number>();
  const locale = useLocale();
  const t = useMessages();
  const dateFormat = useMemo(() => dateFormatFor(locale), [locale]);
  const dateTimeFormat = useMemo(() => dateFormatFor(locale, { dateStyle: "medium", timeStyle: "short" }), [locale]);

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <time dateTime={value} title={dateTimeFormat.format(new Date(value))}>
      {now === undefined ? dateFormat.format(new Date(value)) : relativeTimeLabel(value, now, t, dateFormat)}
    </time>
  );
}
