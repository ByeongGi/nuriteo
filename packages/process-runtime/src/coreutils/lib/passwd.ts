import type { Sys } from "../../../../protocol/src/sys/index.ts";
import { errnoOf } from "./errors.ts";
import { openInput, readAll } from "./io.ts";
import { text } from "./bytes.ts";

/** A `/etc/passwd` entry. */
export type User = { readonly name: string; readonly uid: number; readonly gid: number };
/** A `/etc/group` entry with its supplementary members. */
export type Group = { readonly name: string; readonly gid: number; readonly members: readonly string[] };

function rows(sys: Sys, path: string): string[][] {
  let fd: number;
  try {
    fd = openInput(sys, path);
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return [];
  }
  try {
    return text(readAll(sys, fd))
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => line.split(":"));
  } finally {
    sys.close(fd);
  }
}

/** The user and group databases, as `getpwnam`, `getpwuid` and `getgrgid` read them from files. */
export class Accounts {
  readonly users: readonly User[];
  readonly groups: readonly Group[];

  constructor(sys: Sys) {
    this.users = rows(sys, "/etc/passwd").map(([name = "", , uid = "", gid = ""]) => ({
      name,
      uid: Number(uid),
      gid: Number(gid)
    }));
    this.groups = rows(sys, "/etc/group").map(([name = "", , gid = "", members = ""]) => ({
      name,
      gid: Number(gid),
      members: members === "" ? [] : members.split(",")
    }));
  }

  byUid(uid: number): User | undefined {
    return this.users.find((user) => user.uid === uid);
  }

  /** A user by name, or else by number, as `id` and `chown` look one up. */
  lookup(name: string): User | undefined {
    return this.users.find((user) => user.name === name) ?? (/^\d+$/.test(name) ? this.byUid(Number(name)) : undefined);
  }

  groupName(gid: number): string | undefined {
    return this.groups.find((group) => group.gid === gid)?.name;
  }

  /** `primary` first, then every group listing `name` as a member, as `getgrouplist` orders them. */
  groupsOf(name: string | undefined, primary: number): number[] {
    const gids = [primary];
    for (const group of this.groups) {
      if (name !== undefined && group.members.includes(name) && !gids.includes(group.gid)) gids.push(group.gid);
    }
    return gids;
  }
}
