import { Accounts } from "./lib/passwd.ts";
import { quote } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";

export default utility({
  name: "whoami",
  usage: "[OPTION]...",
  summary: "Print the user name associated with the current effective user ID. Same as id -un.",
  options: [],
  main(run) {
    const [extra] = run.operands;
    if (extra !== undefined) run.usage(`extra operand ${quote(extra)}`);
    const euid = run.sys.geteuid();
    const user = new Accounts(run.sys).byUid(euid);
    run.out.text(`${user?.name ?? run.fail(`cannot find name for user ID ${euid}`)}\n`);
    return 0;
  }
});
