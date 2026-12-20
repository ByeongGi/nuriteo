// How a failed crypto job's DoThreadPoolWork leaves its CryptoErrorStore (src/crypto/crypto_util.{h,cc}),
// over native/openssl.cc's oc_job_failed, for the jobs whose results are ArrayBuffers or booleans.
import type { OpenSSL } from "./openssl.ts";

/** NodeCryptoError's messages that a job's DeriveBits adds after capturing OpenSSL's errors. */
export const NODE_CRYPTO_ERROR = {
  argon2: "Argon2 derivation failed",
  hkdf: "HKDF derivation failed",
  pbkdf2: "PBKDF2 derivation failed",
  scrypt: "scrypt derivation failed"
} as const;

const DERIVING_BITS_FAILED = "Deriving bits failed";

/**
 * Throws a failed job's error from what OpenSSL queued. With `inserted`, as DeriveBits does with
 * errors->Capture() then errors->Insert(...): the message is `inserted` and every captured error is in
 * opensslErrorStack. Without, as DeriveBitsJob::DoThreadPoolWork does: the captured errors, or
 * "Deriving bits failed" with code ERR_CRYPTO_OPERATION_FAILED when OpenSSL queued none.
 */
export function throwJobFailure(openssl: OpenSSL, inserted?: string): never {
  openssl.call("oc_job_failed", 0);
  const error = openssl.takeError() ?? new Error(DERIVING_BITS_FAILED);
  const stack = Reflect.get(error, "opensslErrorStack") as string[] | undefined;
  const captured = error.message !== DERIVING_BITS_FAILED || stack !== undefined;
  // CryptoErrorStore::ToException decorates the error with the first error OpenSSL queued, which
  // Capture() puts last: the message oc_job_failed chose.
  const primary = /^error:([0-9A-F]{8}):/i.exec(error.message);
  if (inserted === undefined) {
    if (!captured) Object.assign(error, { code: "ERR_CRYPTO_OPERATION_FAILED" });
    else if (primary !== null) openssl.decorate(error, Number.parseInt(primary[1] ?? "0", 16));
    throw error;
  }
  const result = new Error(inserted);
  if (captured) Object.assign(result, { opensslErrorStack: [...(stack ?? []), error.message] });
  if (primary !== null) openssl.decorate(result, Number.parseInt(primary[1] ?? "0", 16));
  throw result;
}
