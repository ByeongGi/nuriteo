/** `windowMs` 동안 `limit`번까지 true를 돌려주는 함수를 만듭니다. */
export function createRateLimit({ limit, windowMs, now = Date.now }) {
  const uses = new Map();

  return (key) => {
    const since = now() - windowMs;
    // 오래 쉰 사용자를 지워 메모리가 계속 늘지 않게 합니다.
    for (const [other, times] of uses) if (times.at(-1) <= since) uses.delete(other);
    const recent = (uses.get(key) ?? []).filter((time) => time > since);
    if (recent.length >= limit) return false;
    uses.set(key, [...recent, now()]);
    return true;
  };
}
