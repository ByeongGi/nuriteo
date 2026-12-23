import type { Case, Deviations } from "../cases.ts";

const ALL =
  "%a|%A|%b|%B|%c|%C|%d|%D|%e|%F|%g|%G|%h|%H|%I|%j|%k|%l|%m|%M|%n|%N|%p|%P|%q|%r|%R|%s|%S|%t|%T|%u|%U|%V|%w|%W|%x|%X|%y|%Y|%z|%:z|%::z|%:::z|%Z|%%";
/** Dates around year boundaries, where %U, %W, %V and %G disagree, and others. */
const EPOCHS = [
  0,
  1609459200,
  1735516800,
  1798934400,
  951782400,
  1700000000,
  1234567890,
  -1,
  -86400 * 400,
  4102444800,
  1704164645
];

export const CASES: readonly Case[] = [
  ...EPOCHS.map((epoch) => ({ name: `all-${epoch}`, script: `date -d @${epoch} '+${ALL}'` })),
  { name: "default-format", script: "date -d @1704164645" },
  { name: "default-format-utc", script: "date -u -d @0" },
  {
    name: "flags",
    script: "date -d @1704164645 '+[%-d][%_d][%0e][%-e][%^a][%^B][%#Z][%#p][%#a][%^p][%-H][%_H][%-j][%_j][%-m][%_m]'"
  },
  {
    name: "widths",
    script: "date -d @1704164645 '+[%10Y][%_10Y][%-10Y][%3d][%_5m][%05e][%1H][%4j][%12s][%3N][%6N][%9N][%N][%-N]'"
  },
  { name: "width-on-text", script: "date -d @1704164645 '+[%10a][%-10a][%_10B][%010b][%^10A][%8Z][%_8Z][%#10b]'" },
  { name: "width-on-composite", script: "date -d @1704164645 '+[%12D][%_12F][%12T][%-12R][%15c]'" },
  { name: "width-on-zone", script: "date -d @1704164645 '+[%8z][%_8z][%-8z][%10:z][%_10:z]'" },
  { name: "nanoseconds", script: "date -d @1.25 '+%s.%N %3N %1N %s'" },
  { name: "negative-fraction", script: "date -d @-1.25 '+%s %N %T'" },
  { name: "unknown-sequence", script: "date -d @0 '+%Q|%E|%O|%5|%'" },
  { name: "eo-modifiers", script: "date -d @1704164645 '+%Ey %EY %Od %OH %Ec'" },
  { name: "plus-only", script: "date -d @0 +; echo status $?" },
  { name: "no-plus", script: "date -d @0 '%Y'; echo $?", stderr: "exact" },
  { name: "extra-operand", script: "date -d @0 +%Y +%m; echo $?", stderr: "exact" },
  { name: "utc-overrides-tz", script: "env TZ=UTC-9 date -u -d @0 '+%T %Z %z'" },
  { name: "tz-fixed", script: "env TZ=UTC-9 date -d @0 '+%T %Z %z %:z'" },
  { name: "tz-negative", script: "env TZ=EST+5 date -d @0 '+%T %Z %z %::z %:::z'" },
  { name: "tz-minutes", script: "env TZ='<+0530>-5:30' date -d @0 '+%T %Z %z %:::z'" },
  { name: "tz-seconds", script: "env TZ='ABC-1:02:03' date -d @0 '+%T %Z %z %::z %:::z'" },
  { name: "tz-empty", script: "env TZ= date -d @0 '+%T %Z %z'" },
  { name: "tz-unset", script: "env -u TZ date -d @0 '+%T %Z %z'" },
  { name: "tz-utc0", script: "env TZ=UTC0 date -d @0 '+%Z %z'" },
  { name: "tz-unknown-name", script: "env TZ=Nowhere date -d @0 '+%T %Z %z'" },
  { name: "tz-default-format", script: "env TZ=JST-9 date -d @1704164645" },
  { name: "iso-dates", script: "date -d 2024-01-02 '+%F %T %s'" },
  { name: "iso-datetime-space", script: "date -d '2024-01-02 03:04:05' '+%F %T %s'" },
  { name: "iso-datetime-t", script: "date -d 2024-01-02T03:04:05 '+%F %T %s'" },
  { name: "iso-zulu", script: "date -d 2024-01-02T03:04:05Z '+%F %T %s'" },
  { name: "iso-offset", script: "date -d 2024-01-02T03:04:05+09:00 '+%F %T %s'" },
  { name: "iso-offset-compact", script: "date -d '2024-01-02 03:04:05 -0130' '+%F %T %s'" },
  { name: "iso-fraction", script: "date -d '2024-01-02 03:04:05.123456789' '+%F %T.%N'" },
  { name: "iso-minutes", script: "date -d '2024-01-02 03:04' '+%F %T'" },
  { name: "iso-local-tz", script: "env TZ=JST-9 date -d '2024-01-02 03:04:05' '+%F %T %s'" },
  { name: "iso-with-utc-flag", script: "date -u -d '2024-01-02 03:04:05' +%s" },
  { name: "compact-date", script: "date -d 20240102 +%F" },
  { name: "leap-day", script: "date -d 2024-02-29 +%j" },
  { name: "invalid-day", script: "date -d 2023-02-29; echo $?", stderr: "exact" },
  { name: "invalid-date", script: "date -d foo; echo $?", stderr: "exact" },
  { name: "invalid-epoch", script: "date -d @x; echo $?", stderr: "exact" },
  { name: "epoch-negative", script: "date -d @-86400 '+%F %T'" },
  { name: "epoch-large", script: "date -d @253402300799 '+%F %T'" },
  { name: "days-ago", script: "date -d '2024-03-01 1 day ago' +%F" },
  { name: "days-ago-plural", script: "date -d '2024-03-01 10 days ago' +%F" },
  { name: "days-forward", script: "date -d '2024-12-31 +2 days' +%F" },
  { name: "days-forward-bare", script: "date -d '2024-12-31 2 days' +%F" },
  { name: "weeks-hours", script: "date -d '2024-01-02 03:04:05 1 week 3 hours ago' '+%F %T'" },
  {
    name: "yesterday-tomorrow-of-date",
    script: "date -d '2024-03-01 yesterday' +%F; date -d '2024-02-28 tomorrow' +%F"
  },
  { name: "epoch-relative", script: "date -d '@0' +%s" },
  { name: "reference", script: "date -r a.txt '+%F %T %s'" },
  { name: "reference-default", script: "date -r new.txt" },
  { name: "reference-symlink", script: "date -r link +%s" },
  { name: "reference-dir", script: "date -r dir +%s" },
  { name: "reference-missing", script: "date -r nope; echo $?", stderr: "exact" },
  { name: "rfc-email", script: "date -R -d @1704164645" },
  { name: "rfc-email-long", script: "date --rfc-email -d @1704164645; env TZ=JST-9 date -R -d @0" },
  { name: "iso-default", script: "date -I -d @1704164645" },
  {
    name: "iso-levels",
    script:
      "date -Ihours -d @1704164645; date -Iminutes -d @1704164645; date -Iseconds -d @1704164645; date -Ins -d @1704164645.5; date --iso-8601=date -d @0"
  },
  { name: "iso-tz", script: "env TZ=JST-9 date -Iseconds -d @0" },
  { name: "iso-bad", script: "date -Ifoo -d @0; echo $?", stderr: "exact" },
  {
    name: "rfc-3339",
    script:
      "date --rfc-3339=date -d @1704164645; date --rfc-3339=seconds -d @1704164645; date --rfc-3339=ns -d @1704164645.5"
  },
  { name: "rfc-3339-missing", script: "date --rfc-3339 -d @0; echo $?", stderr: "exact" },
  { name: "conflicting-formats", script: "date -R -I -d @0; echo $?", stderr: "exact" },
  { name: "format-and-iso", script: "date -I -d @0 +%Y; echo $?", stderr: "exact" },
  { name: "date-and-reference", script: "date -d @0 -r a.txt; echo $?", stderr: "exact" },
  { name: "bad-option", script: "date -z; echo $?", stderr: "exact" },
  {
    name: "month-overflow",
    script:
      "date -d '2024-01-31 1 month' +%F; date -d '2024-02-29 1 year' +%F; date -d '2024-03-31 -1 month' +%F; date -d '2024-01-02 2 years ago' +%F"
  },
  { name: "negative-minutes-offset", script: "env TZ='<-0330>3:30' date -d @0 '+%T %Z %z %:z %:::z'" },
  {
    name: "relative-units",
    script:
      "date -d '2024-01-02 03:04:05 90 minutes' '+%F %T'; date -d '2024-01-02 03:04:05 -30 sec' '+%F %T'; date -d '2024-01-02 fortnight' +%F; date -d '2024-01-02 03:04:05 +1 hour 2 min' +%T"
  },
  { name: "zone-name", script: "env TZ=Asia/Seoul date -d @0 '+%T %Z %z'" },
  { name: "zone-dst-rule", script: "env TZ=EST5EDT date -d @1720000000 '+%T %Z %z'" },
  { name: "utc-long", script: "date --utc --date=@86400 +%F; date --universal -d @0 +%F" }
];

export const DEVIATIONS: Deviations = {
  "zone-name":
    "the kernel has no tz database; TZ=Asia/Seoul reads as glibc reads it without a zone file: name Asia, offset 0",
  "zone-dst-rule": "daylight saving rules in TZ are not applied; EST5EDT stays at EST all year"
};
