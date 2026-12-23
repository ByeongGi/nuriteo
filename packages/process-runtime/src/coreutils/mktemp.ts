import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { errnoOf, quote, strerror } from "./lib/errors.ts";
import { joinPath, tryStat } from "./lib/fs.ts";
import { utility } from "./lib/util.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const ATTEMPTS = 100;

export default utility({
  name: "mktemp",
  usage: "[OPTION]... [TEMPLATE]",
  summary:
    "Create a temporary file or directory, safely, and print its name. TEMPLATE must contain at least 3 consecutive 'X's in last component. If TEMPLATE is not specified, use tmp.XXXXXXXXXX, and --tmpdir is implied.",
  options: [
    { key: "d", short: "d", long: "directory", help: "create a directory, not a file" },
    { key: "u", short: "u", long: "dry-run", help: "do not create anything; merely print a name (unsafe)" },
    { key: "q", short: "q", long: "quiet", help: "suppress diagnostics about file/dir-creation failure" },
    {
      key: "suffix",
      long: "suffix",
      arg: "required",
      value: "SUFF",
      help: "append SUFF to TEMPLATE; SUFF must not contain a slash"
    },
    {
      key: "p",
      short: "p",
      long: "tmpdir",
      arg: "required",
      value: "DIR",
      help: "interpret TEMPLATE relative to DIR; if DIR is empty, use $TMPDIR if set, else /tmp"
    },
    {
      key: "t",
      short: "t",
      help: "interpret TEMPLATE as a single file name component, relative to $TMPDIR, else DIR from -p, else /tmp"
    }
  ],
  main(run) {
    const { options, operands, sys } = run;
    if (operands.length > 1) run.usage("too many templates");
    const given = operands[0];
    const template = given ?? "tmp.XXXXXXXXXX";
    const envDir = run.env["TMPDIR"] === "" ? undefined : run.env["TMPDIR"];
    const p = options.value("p");
    let dir: string | undefined;
    if (options.has("t")) dir = envDir ?? (p === "" ? undefined : p) ?? "/tmp";
    else if (p !== undefined) dir = p === "" ? (envDir ?? "/tmp") : p;
    else if (given === undefined) dir = envDir ?? "/tmp";
    if (dir !== undefined && template.startsWith("/"))
      return run.fail(`invalid template, ${quote(template)}; with --tmpdir, it may not be absolute`);
    if (options.has("t") && template.includes("/"))
      return run.fail(`invalid template, ${quote(template)}, contains directory separator`);
    const suffixOption = options.value("suffix");
    if (suffixOption?.includes("/"))
      return run.fail(`invalid suffix ${quote(suffixOption)}, contains directory separator`);
    if (suffixOption !== undefined && !template.endsWith("X"))
      return run.fail(`with --suffix, template ${quote(template)} must end in X`);
    const end = suffixOption === undefined ? template.lastIndexOf("X") + 1 : template.length;
    const suffix = (suffixOption ?? "") + template.slice(end);
    const head = template.slice(0, end);
    const xs = /X*$/.exec(head)?.[0].length ?? 0;
    const full = dir === undefined ? template : joinPath(dir, template);
    if (xs < 3) return run.fail(`too few X's in template ${quote(full + (suffixOption ?? ""))}`);
    const stem = head.slice(0, head.length - xs);
    const directory = options.has("d");
    const what = directory ? "directory" : "file";
    let failure: unknown;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const random = [...sys.getrandom(xs, 0)].map((byte) => LETTERS[byte % LETTERS.length]).join("");
      const name = `${stem}${random}${suffix}`;
      const path = dir === undefined ? name : joinPath(dir, name);
      try {
        if (options.has("u")) {
          if (tryStat(sys, path, false) !== undefined) continue;
        } else if (directory) sys.mkdirat(AT.AT_FDCWD, path, 0o700);
        else sys.close(sys.openat(AT.AT_FDCWD, path, O.O_RDWR | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC, 0o600));
        run.out.text(`${path}\n`);
        return 0;
      } catch (error) {
        failure = error;
        if (errnoOf(error) !== ERRNO.EEXIST) break;
      }
    }
    if (options.has("q")) return 1;
    return run.fail(
      `failed to create ${what} via template ${quote(full + (suffixOption ?? ""))}: ${failure === undefined ? "File exists" : strerror(failure)}`
    );
  }
});
