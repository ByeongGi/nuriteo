import { utility } from "./lib/util.ts";

export default utility({
  name: "printenv",
  usage: "[OPTION]... [VARIABLE]...",
  summary:
    "Print the values of the specified environment VARIABLE(s). With no VARIABLE, print name and value pairs for them all.",
  usageStatus: 2,
  options: [{ key: "0", short: "0", long: "null", help: "end each output line with NUL, not newline" }],
  main(run) {
    const end = run.options.has("0") ? "\0" : "\n";
    if (run.operands.length === 0) {
      run.out.text(
        Object.entries(run.env)
          .map(([name, value]) => `${name}=${value}${end}`)
          .join("")
      );
      return 0;
    }
    let missing = false;
    for (const name of run.operands) {
      const value = name.includes("=") ? undefined : run.env[name];
      if (value === undefined) missing = true;
      else run.out.text(`${value}${end}`);
    }
    return missing ? 1 : 0;
  }
});
