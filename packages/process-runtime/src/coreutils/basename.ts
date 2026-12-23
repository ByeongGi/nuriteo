import { utility } from "./lib/util.ts";
import { quote } from "./lib/errors.ts";

/** The last component of `path`: trailing slashes dropped, `/` for a path of only slashes. */
export function lastComponent(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "") return path === "" ? "" : "/";
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

export default utility({
  name: "basename",
  usage: "NAME [SUFFIX]\n  or:  basename OPTION... NAME...",
  summary: "Print NAME with any leading directory components removed. If specified, also remove a trailing SUFFIX.",
  options: [
    { key: "a", short: "a", long: "multiple", help: "support multiple arguments and treat each as a NAME" },
    {
      key: "s",
      short: "s",
      long: "suffix",
      arg: "required",
      value: "SUFFIX",
      help: "remove a trailing SUFFIX; implies -a"
    },
    { key: "z", short: "z", long: "zero", help: "end each output line with NUL, not newline" }
  ],
  main(run) {
    const { options, operands } = run;
    if (operands.length === 0) run.usage("missing operand");
    const multiple = options.has("a") || options.has("s");
    if (!multiple && operands.length > 2) run.usage(`extra operand ${quote(operands[2] as string)}`);
    const suffix = options.value("s") ?? (multiple ? undefined : operands[1]);
    const names = multiple ? operands : operands.slice(0, 1);
    const end = options.has("z") ? "\0" : "\n";
    for (const operand of names) {
      const base = lastComponent(operand);
      const strip = suffix !== undefined && suffix !== "" && base !== suffix && base.endsWith(suffix);
      run.out.text(`${strip ? base.slice(0, -suffix.length) : base}${end}`);
    }
    return 0;
  }
});
