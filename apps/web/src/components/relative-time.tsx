"use client";

import { useEffect, useState } from "react";

import { dateFormat, MINUTE, relativeTimeLabel } from "#src/lib/relative-time.ts";

const dateTimeFormat = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

/** The server renders the date, so the first client render matches it. The browser then shows how long ago that was. */
export function RelativeTime({ value }: Readonly<{ value: string }>) {
  const [now, setNow] = useState<number>();

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <time dateTime={value} title={dateTimeFormat.format(new Date(value))}>
      {now === undefined ? dateFormat.format(new Date(value)) : relativeTimeLabel(value, now)}
    </time>
  );
}
