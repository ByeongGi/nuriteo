const won = new Intl.NumberFormat("ko-KR", { style: "currency", currency: "KRW" });
const compact = new Intl.NumberFormat("ko-KR", { notation: "compact", maximumFractionDigits: 1 });
// 서버와 브라우저의 시간대가 달라도 같은 글자가 나오도록 시간대를 고정합니다.
const date = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeZone: "Asia/Seoul" });

export const formatWon = (value: number): string => won.format(value);
export const formatCompact = (value: number): string => compact.format(value);
export const formatDate = (iso: string): string => date.format(new Date(iso));
