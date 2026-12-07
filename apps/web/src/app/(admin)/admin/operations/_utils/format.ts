/** A fixed zone keeps server-rendered times equal to the hydrated ones. */
const dateTimeFormat = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

export function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : dateTimeFormat.format(date);
}

export function formatCount(value: number): string {
  return value.toLocaleString("ko-KR");
}

/** Accepts decimal strings because storage totals can exceed the safe integer range. */
export function formatBytes(value: number | string): string {
  let amount = BigInt(value);
  const units = ["바이트", "KB", "MB", "GB", "TB", "PB"] as const;
  let unit = 0;
  let remainder = 0n;
  while (amount >= 1024n && unit < units.length - 1) {
    remainder = amount % 1024n;
    amount /= 1024n;
    unit += 1;
  }
  const tenths = (remainder * 10n) / 1024n;
  const fraction = tenths === 0n ? "" : `.${tenths}`;
  return unit === 0 ? `${amount}${units[0]}` : `${amount.toLocaleString("ko-KR")}${fraction} ${units[unit]}`;
}

export function formatDuration(seconds: number): string {
  if (seconds > 0 && seconds % 86_400 === 0) return `${formatCount(seconds / 86_400)}일`;
  if (seconds > 0 && seconds % 3_600 === 0) return `${formatCount(seconds / 3_600)}시간`;
  if (seconds > 0 && seconds % 60 === 0) return `${formatCount(seconds / 60)}분`;
  return `${formatCount(seconds)}초`;
}

export function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}초`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}분`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}시간`;
  return `${Math.floor(seconds / 86_400)}일`;
}
