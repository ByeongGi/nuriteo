import { quote } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";

/** uname's fields in the order it prints them, whatever order the options came in. */
const FIELDS = [
  { key: "s", long: "kernel-name", help: "print the kernel name" },
  { key: "n", long: "nodename", help: "print the network node hostname" },
  { key: "r", long: "kernel-release", help: "print the kernel release" },
  { key: "v", long: "kernel-version", help: "print the kernel version" },
  { key: "m", long: "machine", help: "print the machine hardware name" },
  { key: "p", long: "processor", help: "print the processor type (unknown here)" },
  { key: "i", long: "hardware-platform", help: "print the hardware platform (unknown here)" },
  { key: "o", long: "operating-system", help: "print the operating system" }
] as const;

const UNKNOWN = "unknown";

export default utility({
  name: "uname",
  usage: "[OPTION]...",
  summary: "Print certain system information. With no OPTION, same as -s.",
  options: [
    {
      key: "a",
      short: "a",
      long: "all",
      help: "print all information, in the following order, except omit -p and -i if unknown"
    },
    ...FIELDS.map((field) => ({ ...field, short: field.key }))
  ],
  main(run) {
    const [extra] = run.operands;
    if (extra !== undefined) run.usage(`extra operand ${quote(extra)}`);
    const info = run.sys.uname();
    const values: Record<(typeof FIELDS)[number]["key"], string> = {
      s: info.sysname,
      n: info.nodename,
      r: info.release,
      v: info.version,
      m: info.machine,
      p: UNKNOWN,
      i: UNKNOWN,
      o: "GNU/Linux"
    };
    const all = run.options.has("a");
    const chosen = FIELDS.filter(
      ({ key }) => run.options.has(key) || (all && !((key === "p" || key === "i") && values[key] === UNKNOWN))
    );
    run.out.text(`${(chosen.length === 0 ? [FIELDS[0]] : chosen).map(({ key }) => values[key]).join(" ")}\n`);
    return 0;
  }
});
