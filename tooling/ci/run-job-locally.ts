// Runs the `run:` steps of one GitHub Actions job in a Linux container built from
// tooling/ci/Containerfile, in order, continuing past failures, and prints a pass/fail table.
//
//   node tooling/ci/run-job-locally.ts <workflow> <job> [--platform linux/amd64] [--steps 3,5-7] [--logs dir] [--list]
//
// The container gets a copy of the working tree (tracked and untracked, not ignored files),
// committed into a fresh git repository as actions/checkout would leave it. Steps that use
// actions are mapped by hand: checkout, pnpm, Node and Rust setup are what the image provides;
// any other action is listed as skipped.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Step = { index: number; label: string; run?: string; uses?: string; env: Record<string, string> };
type Job = { env: Record<string, string>; steps: Step[] };

const IMAGE = "localhost/nuriteo-ci-runner:local";
const PROVIDED_ACTIONS = ["actions/checkout@", "pnpm/action-setup@", "actions/setup-node@", "dtolnay/rust-toolchain@"];

function usage(): never {
  console.error(
    "usage: node tooling/ci/run-job-locally.ts <workflow> <job> [--platform linux/amd64] [--steps 3,5-7] [--logs dir] [--list]"
  );
  process.exit(2);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function scalar(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

// Reads `key: value` pairs, folding `key: |` and `key: >-` blocks, at one indentation.
function readMapping(
  lines: string[],
  start: number,
  indent: number
): { map: Record<string, string>; blocks: Record<string, string[]>; end: number } {
  const map: Record<string, string> = {};
  const blocks: Record<string, string[]> = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) {
      i += 1;
      continue;
    }
    if (indentOf(line) < indent) break;
    if (indentOf(line) > indent) {
      i += 1;
      continue;
    }
    const match = /^\s*([\w.-]+):\s*(.*)$/.exec(line);
    if (!match) break;
    const [, key, rest] = match;
    i += 1;
    if (rest === "|" || rest === ">-" || rest === ">" || rest === "|-") {
      const body: string[] = [];
      while (i < lines.length && (lines[i].trim() === "" || indentOf(lines[i]) > indent)) {
        body.push(lines[i]);
        i += 1;
      }
      const bodyIndent = Math.min(...body.filter((l) => l.trim() !== "").map(indentOf));
      const text = body.map((l) => l.slice(bodyIndent));
      map[key] = rest.startsWith(">")
        ? text
            .map((l) => l.trim())
            .filter(Boolean)
            .join(" ")
        : text.join("\n").trimEnd();
    } else if (rest === "") {
      const body: string[] = [];
      while (i < lines.length && (lines[i].trim() === "" || indentOf(lines[i]) > indent)) {
        body.push(lines[i]);
        i += 1;
      }
      blocks[key] = body;
    } else {
      map[key] = scalar(rest);
    }
  }
  return { map, blocks, end: i };
}

function nestedMap(body: string[] | undefined): Record<string, string> {
  if (!body) return {};
  const first = body.find((l) => l.trim() !== "");
  if (!first) return {};
  return readMapping(body, 0, indentOf(first)).map;
}

function parseJob(file: string, jobId: string): Job {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsAt < 0) throw new Error(`${file} has no jobs`);
  const jobAt = lines.findIndex((l, i) => i > jobsAt && new RegExp(`^  ${jobId}:\\s*$`).test(l));
  if (jobAt < 0) throw new Error(`${file} has no job ${jobId}`);
  const job = readMapping(lines, jobAt + 1, 4);
  const stepsBody = job.blocks.steps ?? [];
  const steps: Step[] = [];
  let current: string[] | undefined;
  const flush = () => {
    if (!current) return;
    // Turn "- key: v" into "  key: v" so the step reads as one mapping.
    const dashIndent = indentOf(current[0]);
    current[0] = " ".repeat(dashIndent) + "  " + current[0].trimStart().slice(2);
    const step = readMapping(current, 0, dashIndent + 2);
    const run = step.map.run;
    const uses = step.map.uses;
    steps.push({
      index: steps.length + 1,
      label: step.map.name ?? run?.split("\n")[0] ?? uses ?? "?",
      run,
      uses,
      env: nestedMap(step.blocks.env)
    });
  };
  for (const line of stepsBody) {
    if (/^\s*- /.test(line) && indentOf(line) === indentOf(stepsBody.find((l) => /^\s*- /.test(l)) ?? line)) {
      flush();
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  flush();
  return { env: nestedMap(job.blocks.env), steps };
}

function parseSelection(spec: string | undefined, count: number): Set<number> {
  const all = new Set(Array.from({ length: count }, (_, i) => i + 1));
  if (!spec) return all;
  const chosen = new Set<number>();
  for (const part of spec.split(",")) {
    const [a, b] = part.split("-").map(Number);
    for (let n = a; n <= (b ?? a); n += 1) chosen.add(n);
  }
  return chosen;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function snapshotWorkingTree(repo: string, tarPath: string): void {
  const listed = execFileSync("git", ["-C", repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
    maxBuffer: 1 << 28
  })
    .split("\0")
    .filter((p) => p !== "" && fs.lstatSync(path.join(repo, p), { throwIfNoEntry: false }));
  const listFile = `${tarPath}.list`;
  fs.writeFileSync(listFile, listed.join("\0"));
  execFileSync("tar", ["-c", "-f", tarPath, "-C", repo, "--null", "-T", listFile], {
    env: { ...process.env, COPYFILE_DISABLE: "1" }
  });
}

function main(): void {
  const args = process.argv.slice(2);
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--list") {
      options.list = "";
    } else if (args[i].startsWith("--")) {
      options[args[i].slice(2)] = args[i + 1];
      i += 1;
    } else {
      positional.push(args[i]);
    }
  }
  const [workflowArg, jobId] = positional;
  if (!workflowArg || !jobId) usage();
  const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const workflow = fs.existsSync(workflowArg)
    ? workflowArg
    : path.join(repo, ".github/workflows", workflowArg.endsWith(".yml") ? workflowArg : `${workflowArg}.yml`);
  const job = parseJob(workflow, jobId);
  const selected = parseSelection(options.steps, job.steps.length);
  if ("list" in options) {
    for (const step of job.steps)
      console.log(
        `${String(step.index).padStart(3)}  ${step.run ? "run " : "uses"}  ${step.label}${Object.keys(step.env).length ? `  env ${JSON.stringify(step.env)}` : ""}`
      );
    return;
  }
  const platform = options.platform ?? `linux/${os.arch() === "arm64" ? "arm64" : "amd64"}`;
  const arch = platform.split("/")[1];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logs = path.resolve(
    options.logs ?? path.join(os.tmpdir(), "nuriteo-ci", `${path.basename(workflow, ".yml")}-${jobId}-${stamp}`)
  );
  fs.mkdirSync(logs, { recursive: true });

  const image = spawnSync("podman", ["image", "exists", `${IMAGE}-${arch}`]);
  if (image.status !== 0) {
    if (arch !== (os.arch() === "arm64" ? "arm64" : "amd64")) {
      // Pulling another platform's base images would move the local node, rust and ubuntu tags to it.
      throw new Error(
        `no ${IMAGE}-${arch}; build it yourself with podman build --platform ${platform}, knowing it retags the base images`
      );
    }
    execFileSync(
      "podman",
      [
        "build",
        "--platform",
        platform,
        "-t",
        `${IMAGE}-${arch}`,
        "-f",
        path.join(repo, "tooling/ci/Containerfile"),
        path.join(repo, "tooling/ci")
      ],
      { stdio: "inherit" }
    );
  }

  const script: string[] = [
    "set -u",
    "work=/home/runner/work/nuriteo/nuriteo",
    'mkdir -p "$work" && cd "$work" && tar -xf /ci/source.tar',
    "git init -q -b main && git add -A && git -c user.name=ci -c user.email=ci@localhost commit -q -m snapshot",
    'export CI=true GITHUB_ACTIONS=true GITHUB_WORKSPACE="$work" RUNNER_TEMP=/home/runner/temp RUNNER_OS=Linux GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/main',
    'mkdir -p "$RUNNER_TEMP" && export GITHUB_ENV="$RUNNER_TEMP/github-env" GITHUB_PATH="$RUNNER_TEMP/github-path" && : > "$GITHUB_ENV" && : > "$GITHUB_PATH"',
    ...Object.entries(job.env).map(
      ([k, v]) =>
        `export ${k}=${shellQuote(v.replaceAll("${{ github.workspace }}", "/home/runner/work/nuriteo/nuriteo"))}`
    ),
    ": > /ci/results.tsv"
  ];
  for (const step of job.steps) {
    if (step.uses) {
      const provided = PROVIDED_ACTIONS.some((a) => step.uses!.startsWith(a));
      script.push(
        `printf '%s\\t%s\\t%s\\t%s\\n' ${step.index} ${provided ? "image" : "skipped"} 0 ${shellQuote(step.uses)} >> /ci/results.tsv`
      );
      continue;
    }
    if (!selected.has(step.index)) {
      script.push(
        `printf '%s\\t%s\\t%s\\t%s\\n' ${step.index} unselected 0 ${shellQuote(step.label)} >> /ci/results.tsv`
      );
      continue;
    }
    const log = `/ci/step-${String(step.index).padStart(2, "0")}.log`;
    const env = Object.entries(step.env)
      .map(([k, v]) => `${k}=${shellQuote(v)}`)
      .join(" ");
    script.push(
      `echo "::step ${step.index} ${shellQuote(step.label).slice(1, -1).replaceAll('"', "")}"`,
      "start=$(date +%s)",
      // A `run:` step without `shell:` runs as `bash -e {0}` on GitHub's Linux runners.
      `(set -a; . "$GITHUB_ENV"; set +a; [ -s "$GITHUB_PATH" ] && PATH="$(paste -sd: "$GITHUB_PATH"):$PATH"; cd "$work" && env ${env} bash -e -c ${shellQuote(step.run!)}) > ${log} 2>&1`,
      "code=$?",
      `printf '%s\\t%s\\t%s\\t%s\\n' ${step.index} $([ $code -eq 0 ] && echo pass || echo "fail($code)") $(( $(date +%s) - start )) ${shellQuote(step.label)} >> /ci/results.tsv`
    );
  }

  fs.writeFileSync(path.join(logs, "job.sh"), script.join("\n") + "\n");
  snapshotWorkingTree(repo, path.join(logs, "source.tar"));
  const name = `nuriteo-ci-${jobId}-${process.pid}`;
  console.log(`logs: ${logs}`);
  const run = spawnSync(
    "podman",
    [
      "run",
      "--rm",
      "--name",
      name,
      "--platform",
      platform,
      "--shm-size",
      "2g",
      "-v",
      `${logs}:/ci`,
      "-v",
      `nuriteo-ci-pnpm-store-${arch}:/home/runner/.local/share/pnpm`,
      "-v",
      `nuriteo-ci-cargo-registry-${arch}:/usr/local/cargo/registry`,
      "-v",
      `nuriteo-ci-playwright-${arch}:/home/runner/.cache/ms-playwright`,
      `${IMAGE}-${arch}`,
      "bash",
      "/ci/job.sh"
    ],
    { stdio: "inherit" }
  );
  fs.rmSync(path.join(logs, "source.tar"));
  fs.rmSync(path.join(logs, "source.tar.list"));

  const rows = fs.existsSync(path.join(logs, "results.tsv"))
    ? fs.readFileSync(path.join(logs, "results.tsv"), "utf8").trim().split("\n").filter(Boolean)
    : [];
  console.log(`\n${path.basename(workflow)} / ${jobId} on ${platform}`);
  for (const row of rows) {
    const [index, status, seconds, label] = row.split("\t");
    console.log(`${index.padStart(3)}  ${status.padEnd(10)} ${`${seconds}s`.padStart(6)}  ${label}`);
  }
  const failed = rows.some((r) => r.split("\t")[1].startsWith("fail"));
  process.exit(run.status !== 0 || failed ? 1 : 0);
}

main();
