import { defineMessages } from "#src/i18n/define-messages.ts";

export const format = defineMessages(
  {
    numberLocale: "ko-KR",
    bytes: "{amount}바이트",
    days: "{count}일",
    hours: "{count}시간",
    minutes: "{count}분",
    seconds: "{count}초"
  },
  {
    numberLocale: "en-US",
    bytes: "{amount} bytes",
    days: "{count} d",
    hours: "{count} h",
    minutes: "{count} min",
    seconds: "{count} s"
  }
);
