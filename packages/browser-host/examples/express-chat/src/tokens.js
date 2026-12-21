import { createHmac, timingSafeEqual } from "node:crypto";

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** `내용.서명` 모양의 토큰. 내용은 누구나 읽지만 키가 없으면 고칠 수 없습니다. */
export function createTokens(secret, now = Date.now) {
  const signature = (payload) => createHmac("sha256", secret).update(payload).digest();

  return {
    sign({ id, name }) {
      const payload = Buffer.from(JSON.stringify({ id, name, expires: now() + WEEK })).toString("base64url");
      return `${payload}.${signature(payload).toString("base64url")}`;
    },
    /** 서명이 맞고 기한이 남았으면 사용자, 아니면 undefined */
    verify(token) {
      const [payload, given, ...rest] = String(token).split(".");
      if (!payload || !given || rest.length > 0) return undefined;
      const expected = signature(payload);
      const actual = Buffer.from(given, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
      // 서명이 맞으므로 우리가 만든 JSON입니다.
      const { id, name, expires } = JSON.parse(Buffer.from(payload, "base64url").toString());
      return expires > now() ? { id, name } : undefined;
    }
  };
}
