import assert from "node:assert/strict";

import {
  initialStudioFile,
  initialStudioFiles,
  visibleStudioExplorerFiles
} from "../../src/projects/studio/_utils/explorer-files.ts";

const files = [
  { path: "package.json" },
  { path: "src/main.tsx" },
  { path: "node_modules/left-pad/index.js" },
  { path: "node_modules/.pnpm/left-pad@1.3.0/node_modules/left-pad/index.js" },
  { path: ".pnpm-store/v10/files/00/hash" },
  { path: "packages/web/node_modules/react/index.js" },
  { path: "docs/node-modules-notes.md" }
];

assert.deepEqual(
  visibleStudioExplorerFiles(files).map((file) => file.path),
  ["package.json", "src/main.tsx", "docs/node-modules-notes.md"]
);

const openable = [
  { kind: "text", path: "index.html" },
  { kind: "binary", path: "logo.png" },
  { kind: "text", path: "src/App.tsx" }
];
assert.equal(
  initialStudioFile(openable, null)?.path,
  "src/App.tsx",
  "a fresh Studio opens the component, not the HTML shell"
);
assert.equal(initialStudioFile(openable, "index.html")?.path, "index.html", "the file in the URL wins");
assert.equal(
  initialStudioFile(openable, "logo.png")?.path,
  "src/App.tsx",
  "a binary file cannot be the initial text file"
);
assert.equal(initialStudioFile([{ kind: "text", path: "README.md" }], null)?.path, "README.md");
assert.equal(initialStudioFile([], null), undefined);

console.log("studio explorer hides npm and pnpm install trees");

// ?file=a,b opens every listed text file; the first one shows.
assert.deepEqual(initialStudioFiles(openable, ["index.html", "src/App.tsx"]), ["index.html", "src/App.tsx"]);
assert.deepEqual(
  initialStudioFiles(openable, ["missing.ts", "logo.png", "index.html"]),
  ["index.html"],
  "missing and binary files are skipped"
);
assert.deepEqual(initialStudioFiles(openable, []), ["src/App.tsx"], "no list keeps the usual first file");
assert.deepEqual(initialStudioFiles([], ["a.ts"]), []);
