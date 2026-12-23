import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_EMBED_OPTIONS,
  embedUrlSearchParams,
  normalizeInitialPath,
  parseEmbedUrlOptions
} from "../src/options.ts";
import { embedUrl, githubUrl, projectUrl } from "../src/sources.ts";

const parse = (query: string) => parseEmbedUrlOptions(new URLSearchParams(query));

test("no options means the defaults", () => {
  assert.deepEqual(parse(""), DEFAULT_EMBED_OPTIONS);
});

test("URL options parse", () => {
  assert.deepEqual(
    parse("file=src/a.ts,README.md&view=preview&terminal=1&theme=dark&hideExplorer=1&ctl=1&initialpath=/about"),
    {
      files: ["src/a.ts", "README.md"],
      view: "preview",
      terminal: true,
      hideExplorer: true,
      theme: "dark",
      clickToLoad: true,
      initialPath: "/about"
    }
  );
  assert.deepEqual(parse("file=a.ts&file=b.ts,a.ts").files, ["a.ts", "b.ts"], "repeats and duplicates collapse");
  assert.deepEqual(parse("file=../x,,ok.ts").files, ["ok.ts"]);
  assert.equal(parse("terminal=dev").terminal, true, "the Studio's old deep link still opens the terminal");
  assert.equal(parse("terminal=0").terminal, false);
  assert.equal(parse("hideTerminal").terminal, false);
  assert.equal(parse("hideTerminal=1&terminal=1").terminal, false, "hiding wins");
  assert.equal(parse("terminal=maybe").terminal, undefined);
  assert.equal(parse("hideExplorer").hideExplorer, true);
  assert.equal(parse("hideExplorer=0").hideExplorer, false);
  assert.equal(parse("view=split").view, "both");
  assert.equal(parse("theme=blue").theme, undefined);
  assert.equal(parse("initialpath=about").initialPath, "/about");
  assert.equal(parse("initialpath=//evil.example").initialPath, undefined);
  assert.equal(parse("initialPath=/x").initialPath, "/x");
});

test("serializing and parsing agree", () => {
  const options = {
    openFile: ["src/a.ts", "b.ts"],
    view: "editor",
    terminal: false,
    hideExplorer: true,
    theme: "light",
    clickToLoad: true,
    initialPath: "/x?y=1"
  } as const;
  const parsed = parseEmbedUrlOptions(embedUrlSearchParams(options));
  assert.deepEqual(parsed, {
    files: ["src/a.ts", "b.ts"],
    view: "editor",
    terminal: false,
    hideExplorer: true,
    theme: "light",
    clickToLoad: true,
    initialPath: "/x?y=1"
  });
  assert.equal(embedUrlSearchParams({ view: "both" }).toString(), "", "defaults stay out of the URL");
  assert.equal(normalizeInitialPath(" "), undefined);
});

test("source URLs", () => {
  const origin = "https://nuriteo.example.com/ignored/path";
  assert.equal(
    embedUrl(origin, { example: "abc_DEF-1" }, { openFile: "a.ts" }),
    "https://nuriteo.example.com/embed/examples/abc_DEF-1?file=a.ts"
  );
  assert.equal(
    embedUrl(origin, { example: "abc", version: 3 }),
    "https://nuriteo.example.com/embed/examples/abc/versions/3"
  );
  assert.equal(embedUrl(origin, { share: "tok" }), "https://nuriteo.example.com/embed/share/tok");
  assert.equal(
    embedUrl(origin, { workspaceId: "w1", projectId: "p1" }),
    "https://nuriteo.example.com/embed/workspaces/w1/projects/p1"
  );
  assert.equal(
    projectUrl(origin, { workspaceId: "w1", projectId: "p1" }, { view: "editor" }),
    "https://nuriteo.example.com/workspaces/w1/projects/p1/studio?view=editor"
  );
  assert.equal(projectUrl(origin, { example: "abc" }), "https://nuriteo.example.com/examples/abc");
  assert.equal(githubUrl(origin, "vitejs/vite"), "https://nuriteo.example.com/github/vitejs/vite");
  assert.equal(
    githubUrl(origin, "https://github.com/vitejs/vite.git", {}, true),
    "https://nuriteo.example.com/embed/github/vitejs/vite"
  );
  assert.throws(() => embedUrl(origin, { example: "../x" }), TypeError);
  assert.throws(() => embedUrl(origin, { example: "abc", version: 0 }), TypeError);
  assert.throws(() => embedUrl("javascript:alert(1)", { example: "abc" }), TypeError);
  assert.throws(() => githubUrl(origin, "owner/repo/extra"), TypeError);
  assert.throws(() => githubUrl(origin, "owner"), TypeError);
});
