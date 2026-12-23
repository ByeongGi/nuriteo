import { environmentNameProblem } from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
import type { EnvironmentNameProblem } from "@nuriteo/api-client";

export interface DotenvEntry {
  readonly name: string;
  readonly value: string;
}

export interface DotenvProblem {
  /** 1-based line the entry starts on. */
  readonly line: number;
  readonly name?: string;
  readonly reason: "syntax" | "unterminated" | EnvironmentNameProblem;
}

export interface DotenvParse {
  readonly entries: readonly DotenvEntry[];
  readonly problems: readonly DotenvProblem[];
}

const ASSIGNMENT = /^\s*(?:export\s+)?([^=\s]+)\s*=(.*)$/u;
const DOUBLE_QUOTE_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
  $: "$"
};

/**
 * Reads `.env` text the way dotenv does: `NAME=value` lines, `export` allowed, `#` comments,
 * single quotes literal, double quotes with `\n`-style escapes and line breaks, and a later
 * line for the same name winning. Names the server refuses are reported, not returned.
 */
export function parseDotenv(text: string): DotenvParse {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const entries = new Map<string, string>();
  const problems: DotenvProblem[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = ASSIGNMENT.exec(line);
    if (match === null) {
      problems.push({ line: lineNumber, reason: "syntax" });
      continue;
    }
    const name = match[1] ?? "";
    const raw = (match[2] ?? "").trimStart();
    let value: string;
    const quote = raw[0];
    if (quote === '"' || quote === "'") {
      let body = raw.slice(1);
      let end = closingQuote(body, quote);
      while (end < 0 && index + 1 < lines.length) {
        index += 1;
        body += `\n${lines[index] ?? ""}`;
        end = closingQuote(body, quote);
      }
      if (end < 0) {
        problems.push({ line: lineNumber, name, reason: "unterminated" });
        continue;
      }
      const inner = body.slice(0, end);
      value =
        quote === '"'
          ? inner.replace(/\\(.)/gu, (escape, character: string) => DOUBLE_QUOTE_ESCAPES[character] ?? escape)
          : inner;
    } else {
      value = raw.replace(/\s+#.*$/u, "").trim();
    }
    const nameProblem = environmentNameProblem(name);
    if (nameProblem !== undefined) {
      problems.push({ line: lineNumber, name, reason: nameProblem });
      continue;
    }
    entries.delete(name);
    entries.set(name, value);
  }
  return { entries: [...entries].map(([name, value]) => ({ name, value })), problems };
}

function closingQuote(body: string, quote: '"' | "'"): number {
  for (let index = 0; index < body.length; index += 1) {
    if (quote === '"' && body[index] === "\\") {
      index += 1;
      continue;
    }
    if (body[index] === quote) return index;
  }
  return -1;
}

/** Korean text for a problem in pasted `.env` text; `describeDotenvProblem` takes the viewer's messages. */
export function dotenvProblemMessage(problem: DotenvProblem): string {
  return describeDotenvProblem(problem, ko);
}

export function describeDotenvProblem(problem: DotenvProblem, t: Pick<Messages, "projectPanels">): string {
  const e = t.projectPanels.environment;
  const subject =
    problem.name === undefined
      ? formatMessage(e.line, { line: problem.line })
      : formatMessage(e.lineWithName, { line: problem.line, name: problem.name });
  return formatMessage(e[problem.reason], { subject });
}
