import { text } from "./lib/bytes.ts";
import { errnoOf } from "./lib/errors.ts";
import { openInput, readAll } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** The canonical name `/etc/hosts` gives `host`: the first name on a line that lists it. There is no resolver. */
function canonical(run: Run, host: string): string {
  let fd: number;
  try {
    fd = openInput(run.sys, "/etc/hosts");
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return host;
  }
  try {
    for (const line of text(readAll(run.sys, fd)).split("\n")) {
      const [, ...names] = line.replace(/#.*/, "").trim().split(/\s+/);
      if (names.includes(host)) return names[0] as string;
    }
    return host;
  } finally {
    run.sys.close(fd);
  }
}

export default utility({
  name: "hostname",
  usage: "[-s|-f|-d]",
  summary:
    "Print the host name. Setting it is refused: only root may, and the kernel's user is not root. -f and -d read /etc/hosts; there is no DNS.",
  options: [
    { key: "s", short: "s", long: "short", help: "short host name" },
    { key: "f", short: "f", long: "fqdn", help: "long host name (FQDN)" },
    { key: "f", long: "long", help: "same as --fqdn" },
    { key: "d", short: "d", long: "domain", help: "DNS domain name" }
  ],
  main(run) {
    if (run.operands.length > 0) run.fail("you must be root to change the host name");
    const host = run.sys.uname().nodename;
    const mode = run.options.last("s", "f", "d");
    if (mode === "s") run.out.text(`${host.split(".")[0] ?? host}\n`);
    else if (mode === undefined) run.out.text(`${host}\n`);
    else {
      const full = canonical(run, host);
      const dot = full.indexOf(".");
      if (mode === "f") run.out.text(`${full}\n`);
      else if (dot !== -1) run.out.text(`${full.slice(dot + 1)}\n`);
    }
    return 0;
  }
});
