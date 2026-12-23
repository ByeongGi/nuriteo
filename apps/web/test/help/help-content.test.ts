import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectHelpPages,
  GENERATED_HELP_CONTENT_PATH,
  HELP_INDEX_FILE,
  helpPageSlug,
  renderHelpContentModule
} from "../../src/help/help-content-build.ts";
import { HELP_PAGES } from "../../src/help/help-content.generated.ts";
import { localizeSource } from "../i18n/localized-source.ts";
import { REPOSITORY_BLOB_URL, resolveHelpHref } from "../../src/help/help-links.ts";
import { headingId, helpLinks, parseHelpInline, parseHelpMarkdown } from "../../src/help/help-markdown.ts";
import {
  CLOSED_STUDIO_TOUR,
  markStudioTourSeen,
  resetStudioTour,
  shouldShowStudioTour,
  STUDIO_TOUR_STEPS,
  studioTourReducer,
  studioTourStorageKey
} from "../../src/projects/studio/_utils/studio-tour.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repositoryRoot = path.resolve(webRoot, "../..");
const docsRoot = path.join(repositoryRoot, "docs/user");
const readDoc = (file: string) => {
  const filePath = path.join(docsRoot, file);
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : undefined;
};
const readWeb = (file: string) => readFileSync(path.join(webRoot, file), "utf8");

// The tour: five steps over the Studio's regions, kept per user, never shown without storage.
assert.deepEqual(
  STUDIO_TOUR_STEPS.map((step) => step.target),
  ["files", "editor", "terminal", "preview", "save"]
);

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const storage = new MemoryStorage();
assert.equal(shouldShowStudioTour("user-a", storage), true, "a user who never saw the tour gets it");
markStudioTourSeen("user-a", storage);
assert.equal(shouldShowStudioTour("user-a", storage), false, "a finished or dismissed tour stays closed");
assert.equal(shouldShowStudioTour("user-b", storage), true, "the mark is per user, not per browser");
assert.equal(storage.values.has(studioTourStorageKey("user-a")), true);
resetStudioTour("user-a", storage);
assert.equal(shouldShowStudioTour("user-a", storage), true, "the help page can bring the tour back");
assert.equal(
  shouldShowStudioTour("user-a", undefined),
  false,
  "no storage means no tour rather than a tour on every open"
);
const blocked = {
  getItem(): string | null {
    throw new Error("SecurityError");
  },
  removeItem(): void {
    throw new Error("SecurityError");
  },
  setItem(): void {
    throw new Error("SecurityError");
  }
};
assert.equal(shouldShowStudioTour("user-a", blocked), false);
assert.doesNotThrow(() => markStudioTourSeen("user-a", blocked));
assert.doesNotThrow(() => resetStudioTour("user-a", blocked));

let tour = studioTourReducer(CLOSED_STUDIO_TOUR, "next");
assert.deepEqual(tour, CLOSED_STUDIO_TOUR, "a closed tour ignores navigation");
tour = studioTourReducer(tour, "start");
assert.deepEqual(tour, { open: true, step: 0 });
assert.deepEqual(studioTourReducer(tour, "back"), { open: true, step: 0 }, "back stops at the first step");
for (let step = 1; step < STUDIO_TOUR_STEPS.length; step += 1) {
  tour = studioTourReducer(tour, "next");
  assert.deepEqual(tour, { open: true, step });
}
assert.deepEqual(studioTourReducer(tour, "back"), { open: true, step: STUDIO_TOUR_STEPS.length - 2 });
assert.deepEqual(studioTourReducer(tour, "next"), CLOSED_STUDIO_TOUR, "next on the last step finishes the tour");
assert.deepEqual(studioTourReducer(tour, "close"), CLOSED_STUDIO_TOUR);
assert.deepEqual(
  studioTourReducer(studioTourReducer(tour, "close"), "start"),
  { open: true, step: 0 },
  "a reopened tour starts over"
);

// Every region a step points at carries its marker, and the shell opens the panel a step needs.
const studioSources = [
  "src/projects/studio/_components/studio-shell-chrome.tsx",
  "src/projects/studio/_components/studio-shell-header.tsx",
  "src/projects/studio/_components/studio-terminal-session.tsx",
  "src/projects/studio/_components/studio-preview-session.tsx"
]
  .map(readWeb)
  .join("\n");
for (const step of STUDIO_TOUR_STEPS) {
  assert.match(
    studioSources,
    new RegExp(`data-studio-tour="${step.target}"`, "u"),
    `the ${step.target} step needs a region to point at`
  );
}
assert.match(
  readWeb("src/projects/_components/project-ide-shell.tsx"),
  /<StudioTour onShowTarget=\{showTourTarget\} \/>/u
);
assert.match(
  localizeSource(readWeb("src/projects/studio/_components/studio-shell-header.tsx")),
  /tour\.dispatch\("start"\)[\s\S]+Studio 둘러보기/u,
  "the Studio menu reopens the tour"
);

// The Markdown subset.
const sample = parseHelpMarkdown(
  [
    "# 제목",
    "",
    "첫 문단에 `코드`와 **굵게**, [링크](./studio.md#편집기)가 있고",
    "다음 줄로 이어집니다.",
    "",
    "## 두 번째 제목",
    "",
    "| 키 | 설명 |",
    "| --- | --- |",
    "| `` Ctrl+` `` | 터미널 |",
    "",
    "1. 하나",
    "2. 둘",
    "",
    "> 참고",
    "",
    "```bash",
    "npm run dev",
    "```"
  ].join("\n")
);
assert.equal(sample.title, "제목");
assert.deepEqual(
  sample.blocks.map((block) => block.kind),
  ["paragraph", "heading", "table", "list", "quote", "code"]
);
assert.deepEqual(helpLinks(sample), ["./studio.md#편집기"]);
assert.deepEqual(
  parseHelpInline("`` Ctrl+` ``"),
  [{ kind: "code", text: "Ctrl+`" }],
  "double backticks hold a backtick"
);
assert.equal(headingId("1. 워크스페이스 고르기"), "1-워크스페이스-고르기");
assert.deepEqual(resolveHelpHref("./studio.md#편집기"), { external: false, href: "/help/studio#편집기" });
assert.deepEqual(resolveHelpHref("./README.md"), { external: false, href: "/help" });
assert.deepEqual(resolveHelpHref("../release/known-limitations.md"), {
  external: true,
  href: `${REPOSITORY_BLOB_URL}/docs/release/known-limitations.md`
});
assert.deepEqual(resolveHelpHref("https://example.com/a"), { external: true, href: "https://example.com/a" });

// Every page /help links to exists in docs/user/, and the app serves exactly what the docs say.
assert.ok(HELP_PAGES.length >= 8, "the help index lists the user docs");
for (const page of HELP_PAGES) {
  assert.ok(
    readDoc(`${page.slug}.md`) !== undefined,
    `/help links to ${page.slug}, which needs docs/user/${page.slug}.md`
  );
  assert.ok(page.title !== "" && page.summary !== "", `${page.slug} needs a title and an opening paragraph`);
}
assert.equal(
  readWeb(GENERATED_HELP_CONTENT_PATH),
  renderHelpContentModule(collectHelpPages(readDoc)),
  `${GENERATED_HELP_CONTENT_PATH} is out of date: run pnpm --filter @nuriteo/web help:content`
);
for (const required of [
  "getting-started",
  "projects",
  "studio",
  "saving-and-versions",
  "git",
  "sharing",
  "shortcuts",
  "troubleshooting"
]) {
  assert.ok(
    HELP_PAGES.some((page) => page.slug === required),
    `the help pages cover ${required}`
  );
}

// Links between pages land on a page, and on a heading of it when they name one.
const slugs = new Set(HELP_PAGES.map((page) => page.slug));
const documents = new Map(HELP_PAGES.map((page) => [page.slug, parseHelpMarkdown(page.markdown)]));
const index = parseHelpMarkdown(readDoc(HELP_INDEX_FILE) ?? "");
for (const [from, document] of [["README", index] as const, ...documents]) {
  for (const href of helpLinks(document)) {
    const slug = helpPageSlug(href);
    if (slug !== undefined) {
      assert.ok(slug === "README" || slugs.has(slug), `${from}.md links to ${href}, which is not a help page`);
      const anchor = href.split("#")[1];
      if (anchor !== undefined && slug !== "README") {
        const target = documents.get(slug);
        assert.ok(
          target?.blocks.some((block) => block.kind === "heading" && block.id === anchor),
          `${from}.md links to a missing heading: ${href}`
        );
      }
      continue;
    }
    if (href.startsWith("../")) {
      const file = path.resolve(docsRoot, href.split("#")[0] ?? "");
      assert.ok(existsSync(file), `${from}.md links to ${href}, which does not exist in the repository`);
    }
  }
}

// The way in: /help, the app sidebar and account menu, the Studio menu, and both READMEs.
assert.match(readWeb("src/app/(authenticated)/help/page.tsx"), /HELP_PAGES\.map[\s\S]+helpPageHref\(page\.slug\)/u);
assert.match(readWeb("src/app/(authenticated)/help/[slug]/page.tsx"), /notFound\(\)/u);
assert.match(localizeSource(readWeb("src/app/_components/app-shell.tsx")), /href="\/help"[\s\S]{0,200}도움말/u);
assert.match(localizeSource(readWeb("src/app/_components/account-menu.tsx")), /href="\/help"[\s\S]{0,200}도움말/u);
assert.match(
  localizeSource(readWeb("src/app/(studio)/projects/[projectId]/studio/_components/project-studio-screen.tsx")),
  /href="\/help"[^>]*target="_blank"[^>]*>\s*도움말/u,
  "help opens beside the Studio so its draft stays"
);
for (const readme of ["README.md", "README.ko.md"]) {
  assert.match(
    readFileSync(path.join(repositoryRoot, readme), "utf8"),
    /\(\.\/docs\/user\/README\.md\)/u,
    `${readme} links to the user docs`
  );
}

// The first-run guide on an empty workspace.
const projectList = localizeSource(
  readWeb("src/app/(workspace)/workspaces/[workspaceId]/_components/project-list.tsx")
);
assert.match(projectList, /label: "템플릿으로 시작"/u);
assert.match(projectList, /href: "\/examples"/u);
assert.match(projectList, /href: "\/help\/getting-started"/u);
