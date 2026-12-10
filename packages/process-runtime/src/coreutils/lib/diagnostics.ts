import { utf8 } from "./bytes.ts";
import { writeAll } from "./io.ts";
import type { Run } from "./util.ts";

/**
 * Diagnostics under the name the program was invoked by (`/usr/bin/printf: ...`), as GNU's
 * `error()` prints them, after flushing what stdout holds.
 */
export function reporter(run: Run): (message: string) => void {
  const name = run.context.argv[0] ?? run.name;
  return (message) => {
    run.out.flush();
    try {
      writeAll(run.sys, 2, utf8(`${name}: ${message}\n`));
    } catch {
      // A utility without a usable stderr carries on, as one whose fprintf failed would.
    }
  };
}
