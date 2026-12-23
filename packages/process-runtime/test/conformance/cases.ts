import { createHash } from "node:crypto";
import fs from "node:fs";

/**
 * One conformance case: a script run as `sh -c SCRIPT` in a fresh copy of the tree, with `stdin`
 * on fd 0 (else /dev/null). Stdout and the exit status must match the reference exactly; stderr
 * must match in class (empty or not), or exactly when `stderr` is `"exact"`.
 */
export type Case = {
  readonly name: string;
  readonly script: string;
  readonly stdin?: string;
  /** Binary standard input (a GNU-made `.gz` or `.tar.gz`), in place of `stdin`. */
  readonly stdinBase64?: string;
  readonly stderr?: "exact";
  /** The interpreter: `sh` (dash) unless the case is about bash mode. */
  readonly shell?: "bash";
  /**
   * Standard input is the slave of a fresh pty, the case's controlling terminal, with stdout and
   * stderr still in files. The reference gets its pty from util-linux `script`.
   */
  readonly tty?: true;
};

/** A case the kernel side is known to answer differently, and why; kept honest by the runner. */
export type Deviations = Readonly<Record<string, string>>;

export type Group = { readonly name: string; readonly cases: readonly Case[]; readonly deviations: Deviations };

/** What the reference printed. Stdout that is not valid UTF-8 is kept as base64. */
export type Expected = {
  readonly hash: string;
  readonly stdout?: string;
  readonly stdoutBase64?: string;
  readonly stderr: string;
  readonly status: number;
};

export type ExpectedFile = { readonly reference: string; readonly cases: Readonly<Record<string, Expected>> };

/** CONFORMANCE_DIR points both at another directory with `cases/` and `expected/`, for corpora kept out of the repository. */
const ROOT =
  process.env["CONFORMANCE_DIR"] === undefined
    ? new URL("./", import.meta.url)
    : new URL(`file://${process.env["CONFORMANCE_DIR"].replace(/\/?$/, "/")}`);
const CASES_DIR = new URL("./cases/", ROOT);
export const EXPECTED_DIR = new URL("./expected/", ROOT);

export function caseHash(entry: Case): string {
  return createHash("sha256")
    .update(
      `${entry.tty === true ? "tty\0" : ""}${entry.shell ?? ""}${entry.script}\0${entry.stdin ?? ""}${entry.stdinBase64 === undefined ? "" : `\0${entry.stdinBase64}`}`
    )
    .digest("hex")
    .slice(0, 16);
}

/** The case's directory name: the same on both sides, so printed paths agree. */
export function caseId(group: string, entry: Case): string {
  return `${group}.${entry.name}`.replace(/[^A-Za-z0-9_.-]/g, "_");
}

/** Every group under `cases/`, or only the named ones. */
export async function loadGroups(only: readonly string[] = []): Promise<Group[]> {
  const names = fs
    .readdirSync(CASES_DIR)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => file.slice(0, -3))
    .filter((name) => only.length === 0 || only.includes(name))
    .sort();
  const groups: Group[] = [];
  for (const name of names) {
    const module = (await import(new URL(`${name}.ts`, CASES_DIR).href)) as {
      CASES: readonly Case[];
      DEVIATIONS?: Deviations;
    };
    const seen = new Set<string>();
    for (const entry of module.CASES) {
      if (seen.has(entry.name)) throw new Error(`case ${name}/${entry.name} is defined twice`);
      seen.add(entry.name);
    }
    groups.push({ name, cases: module.CASES, deviations: module.DEVIATIONS ?? {} });
  }
  return groups;
}

export function readExpected(group: string): ExpectedFile | undefined {
  const file = new URL(`${group}.json`, EXPECTED_DIR);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as ExpectedFile) : undefined;
}

export function expectedStdout(expected: Expected): Buffer {
  return expected.stdoutBase64 === undefined
    ? Buffer.from(expected.stdout ?? "", "utf8")
    : Buffer.from(expected.stdoutBase64, "base64");
}

/** The bytes a case gives its standard input. */
export function caseStdin(entry: Case): string | Uint8Array {
  return entry.stdinBase64 === undefined ? (entry.stdin ?? "") : Buffer.from(entry.stdinBase64, "base64");
}
