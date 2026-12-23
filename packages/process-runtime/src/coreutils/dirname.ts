import { utility } from "./lib/util.ts";

/** `path` without its last component: `.` when it has no slash, `/` when only the root is left. */
function parent(path: string): string {
  if (/^\/+$/.test(path)) return "/";
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  if (slash === -1) return ".";
  const head = trimmed.slice(0, slash).replace(/\/+$/, "");
  return head === "" ? "/" : head;
}

export default utility({
  name: "dirname",
  usage: "[OPTION] NAME...",
  summary:
    "Output each NAME with its last non-slash component and trailing slashes removed; if NAME contains no /'s, output '.' (meaning the current directory).",
  options: [{ key: "z", short: "z", long: "zero", help: "end each output line with NUL, not newline" }],
  main(run) {
    if (run.operands.length === 0) run.usage("missing operand");
    const end = run.options.has("z") ? "\0" : "\n";
    for (const operand of run.operands) run.out.text(`${parent(operand)}${end}`);
    return 0;
  }
});
