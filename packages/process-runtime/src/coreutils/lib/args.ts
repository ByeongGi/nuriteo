/**
 * GNU `getopt_long` from a table: short clusters (`-rf`), attached or separate arguments (`-n5`,
 * `-n 5`), long options with unambiguous prefixes (`--rec`), `--name=value`, `--` ending options,
 * and operands permuted after options unless the utility or `POSIXLY_CORRECT` says otherwise.
 */
export type Opt = {
  /** The name the utility reads the option by. */
  readonly key: string;
  readonly short?: string;
  readonly long?: string;
  /** `optional` takes a value only attached, as `--long=value` or `-Xvalue`, as getopt's optional arguments do. */
  readonly arg?: "required" | "optional";
  /** The placeholder shown in `--help`, such as `NUM`. */
  readonly value?: string;
  readonly help: string;
};

/** Options in the order given: later ones override earlier ones where the utility reads only the last. */
export class Options {
  readonly given: readonly (readonly [key: string, value: string | undefined])[];

  constructor(given: readonly (readonly [string, string | undefined])[]) {
    this.given = given;
  }

  has(key: string): boolean {
    return this.given.some(([name]) => name === key);
  }

  count(key: string): number {
    return this.given.filter(([name]) => name === key).length;
  }

  /** The last value given for `key`. */
  value(key: string): string | undefined {
    for (let at = this.given.length - 1; at >= 0; at -= 1) {
      const [name, value] = this.given[at] as readonly [string, string | undefined];
      if (name === key) return value;
    }
    return undefined;
  }

  values(key: string): string[] {
    return this.given.filter(([name]) => name === key).map(([, value]) => value ?? "");
  }

  /** Which of `keys` came last, for options that override each other (`ls -t` and `-S`). */
  last(...keys: readonly string[]): string | undefined {
    for (let at = this.given.length - 1; at >= 0; at -= 1) {
      const [name] = this.given[at] as readonly [string, string | undefined];
      if (keys.includes(name)) return name;
    }
    return undefined;
  }
}

export type ParseSettings = {
  /** Stop at the first operand, as POSIX getopt does. */
  readonly permute: boolean;
  /** `-5` means this option with value `5` (`head -5`). */
  readonly digits?: string;
  /** This option's value is split into arguments that replace it, parsed in turn (`env -S`). */
  readonly split?: { readonly key: string; readonly words: (value: string) => readonly string[] };
};

export type Parsed = { readonly options: Options; readonly operands: readonly string[] };

/** What went wrong, worded as glibc's getopt words it. `hint` adds the `Try '... --help'` line. */
export class UsageError extends Error {
  readonly hint: boolean;

  constructor(message: string, hint = true) {
    super(message);
    this.hint = hint;
  }
}

export function parseArgs(table: readonly Opt[], argv: readonly string[], settings: ParseSettings): Parsed {
  const given: [string, string | undefined][] = [];
  const operands: string[] = [];
  let args = argv;
  const push = (key: string, value: string | undefined, next: number): number => {
    given.push([key, value]);
    if (value === undefined || settings.split?.key !== key) return next;
    args = [...settings.split.words(value), ...args.slice(next + 1)];
    return -1;
  };
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] as string;
    if (arg === "--") {
      operands.push(...args.slice(at + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const opt = longOption(table, name, arg);
      if (opt.arg === undefined) {
        if (eq !== -1) throw new UsageError(`option '--${opt.long ?? name}' doesn't allow an argument`);
        given.push([opt.key, undefined]);
      } else if (eq !== -1) at = push(opt.key, arg.slice(eq + 1), at);
      else if (opt.arg === "optional") given.push([opt.key, undefined]);
      else {
        const value = args[at + 1];
        if (value === undefined) throw new UsageError(`option '--${opt.long ?? name}' requires an argument`);
        at = push(opt.key, value, at + 1);
      }
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      if (settings.digits !== undefined && /^-\d+$/.test(arg)) {
        given.push([settings.digits, arg.slice(1)]);
        continue;
      }
      for (let index = 1; index < arg.length; index += 1) {
        const char = arg[index] as string;
        const opt = table.find((candidate) => candidate.short === char);
        if (opt === undefined) throw new UsageError(`invalid option -- '${char}'`);
        if (opt.arg === undefined) {
          given.push([opt.key, undefined]);
          continue;
        }
        if (opt.arg === "optional") {
          given.push([opt.key, index + 1 < arg.length ? arg.slice(index + 1) : undefined]);
          break;
        }
        if (index + 1 < arg.length) at = push(opt.key, arg.slice(index + 1), at);
        else {
          const value = args[at + 1];
          if (value === undefined) throw new UsageError(`option requires an argument -- '${char}'`);
          at = push(opt.key, value, at + 1);
        }
        break;
      }
      continue;
    }
    if (!settings.permute) {
      operands.push(...args.slice(at));
      break;
    }
    operands.push(arg);
  }
  return { options: new Options(given), operands };
}

function longOption(table: readonly Opt[], name: string, arg: string): Opt {
  const exact = table.find((opt) => opt.long === name);
  if (exact !== undefined) return exact;
  const matches = table.filter((opt) => opt.long?.startsWith(name) === true);
  const distinct = [...new Map(matches.map((opt) => [opt.key, opt])).values()];
  if (name !== "" && distinct.length === 1) return distinct[0] as Opt;
  if (name !== "" && distinct.length > 1)
    throw new UsageError(
      `option '--${name}' is ambiguous; possibilities:${distinct.map((opt) => ` '--${opt.long ?? ""}'`).join("")}`
    );
  throw new UsageError(`unrecognized option '${arg}'`);
}

/** `--help` text: the synopsis, then each supported option. */
export function helpText(name: string, usage: string, summary: string, table: readonly Opt[]): string {
  const rows = table.map((opt) => {
    const value =
      opt.arg === "required"
        ? `${opt.long === undefined ? " " : "="}${opt.value ?? "ARG"}`
        : opt.arg === "optional"
          ? `[=${opt.value ?? "ARG"}]`
          : "";
    const flags = [
      opt.short === undefined ? undefined : `-${opt.short}`,
      opt.long === undefined ? undefined : `--${opt.long}`
    ]
      .filter((flag) => flag !== undefined)
      .join(", ");
    return [`  ${flags}${value}`, opt.help] as const;
  });
  const width = Math.min(Math.max(0, ...rows.map(([left]) => left.length)) + 2, 32);
  const body = rows
    .map(([left, help]) =>
      left.length + 2 > width ? `${left}\n${" ".repeat(width)}${help}` : `${left.padEnd(width)}${help}`
    )
    .join("\n");
  return [
    `Usage: ${name} ${usage}`,
    summary,
    "",
    ...(rows.length > 0 ? ["Options supported here:", body, ""] : []),
    "      --help     display this help and exit",
    "      --version  output version information and exit",
    "",
    "Any other option is not supported and fails with a usage error.",
    ""
  ].join("\n");
}
