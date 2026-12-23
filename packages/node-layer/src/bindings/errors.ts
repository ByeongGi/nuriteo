/** An error as node_errors.h's THROW_ERR_* builds it: the given class, with `code` set on it. */
export function codedError(
  Kind: ErrorConstructor | TypeErrorConstructor | RangeErrorConstructor,
  code: string,
  message: string
): Error {
  const error = new Kind(message);
  Object.defineProperty(error, "code", { value: code, writable: true, enumerable: true, configurable: true });
  return error;
}
