/**
 * Stands in for Prettier inside the YAML language server's worker (next.config.ts swaps it in):
 * the server's formatter is switched off there, since the editor formats YAML with the project's
 * Prettier, so the worker does not need to carry a second copy of it.
 */
export function format(): Promise<string> {
  return Promise.reject(new Error("The YAML language server does not format; the editor's Prettier does."));
}
