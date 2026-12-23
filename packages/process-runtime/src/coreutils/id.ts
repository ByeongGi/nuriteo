import { Accounts } from "./lib/passwd.ts";
import { quote } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** Whose ids to print: the caller's real and effective ones, or a looked-up user's. */
type Ids = {
  readonly uid: number;
  readonly euid: number;
  readonly gid: number;
  readonly egid: number;
  readonly groups: readonly number[];
};

function selfIds(run: Run, accounts: Accounts): Ids {
  const { sys } = run;
  const uid = sys.getuid();
  const euid = sys.geteuid();
  const egid = sys.getegid();
  const groups = accounts.groupsOf(accounts.byUid(euid)?.name, egid);
  return { uid, euid, gid: sys.getgid(), egid, groups: [...new Set([sys.getgid(), ...groups])] };
}

function named(id: number, name: string | undefined): string {
  return name === undefined ? String(id) : `${id}(${name})`;
}

function report(run: Run, accounts: Accounts, ids: Ids): void {
  const { options } = run;
  const real = options.has("r");
  const names = options.has("n");
  const userName = (uid: number) => accounts.byUid(uid)?.name;
  const one = (id: number, name: string | undefined, kind: string): string => {
    if (!names) return String(id);
    if (name !== undefined) return name;
    run.error(`cannot find name for ${kind} ID ${id}`);
    return String(id);
  };
  if (options.has("u")) {
    const uid = real ? ids.uid : ids.euid;
    run.out.text(`${one(uid, userName(uid), "user")}\n`);
  } else if (options.has("g")) {
    const gid = real ? ids.gid : ids.egid;
    run.out.text(`${one(gid, accounts.groupName(gid), "group")}\n`);
  } else if (options.has("G")) {
    run.out.text(`${ids.groups.map((gid) => one(gid, accounts.groupName(gid), "group")).join(" ")}\n`);
  } else {
    let line = `uid=${named(ids.uid, userName(ids.uid))} gid=${named(ids.gid, accounts.groupName(ids.gid))}`;
    if (ids.euid !== ids.uid) line += ` euid=${named(ids.euid, userName(ids.euid))}`;
    if (ids.egid !== ids.gid) line += ` egid=${named(ids.egid, accounts.groupName(ids.egid))}`;
    line += ` groups=${ids.groups.map((gid) => named(gid, accounts.groupName(gid))).join(",")}`;
    run.out.text(`${line}\n`);
  }
}

export default utility({
  name: "id",
  usage: "[OPTION]... [USER]...",
  summary:
    "Print user and group information for each specified USER, or (when USER omitted) for the current process. Supplementary groups come from /etc/group, since the kernel has no getgroups.",
  options: [
    { key: "g", short: "g", long: "group", help: "print only the effective group ID" },
    { key: "G", short: "G", long: "groups", help: "print all group IDs" },
    { key: "n", short: "n", long: "name", help: "print a name instead of a number, for -u,-g,-G" },
    { key: "r", short: "r", long: "real", help: "print the real ID instead of the effective ID, with -u,-g,-G" },
    { key: "u", short: "u", long: "user", help: "print only the effective user ID" }
  ],
  main(run) {
    const { options } = run;
    const only = ["u", "g", "G"].filter((key) => options.has(key)).length;
    if (only > 1) run.fail('cannot print "only" of more than one choice');
    if (only === 0 && (options.has("n") || options.has("r")))
      run.fail("cannot print only names or real IDs in default format");
    const accounts = new Accounts(run.sys);
    if (run.operands.length === 0) {
      report(run, accounts, selfIds(run, accounts));
      return 0;
    }
    for (const name of run.operands) {
      const user = accounts.lookup(name);
      if (user === undefined) {
        run.error(`${quote(name)}: no such user`);
        continue;
      }
      report(run, accounts, {
        uid: user.uid,
        euid: user.uid,
        gid: user.gid,
        egid: user.gid,
        groups: accounts.groupsOf(user.name, user.gid)
      });
    }
    return 0;
  }
});
