import assert from "node:assert/strict";

import { fuzzyMatch, fuzzyMatchPath, rankFuzzy } from "../../src/projects/studio/_utils/fuzzy-match.ts";

assert.deepEqual(fuzzyMatch("", "anything"), { positions: [], score: 0 });
assert.equal(fuzzyMatch("xyz", "src/App.tsx"), undefined);
assert.equal(fuzzyMatch("ppa", "src/App.tsx"), undefined, "order matters");
assert.deepEqual(fuzzyMatch("APP", "src/App.tsx")?.positions, [4, 5, 6], "case-insensitive");
assert.deepEqual(fuzzyMatch("a p p", "src/App.tsx")?.positions, [4, 5, 6], "spaces in the query are ignored");
// The match is tightened to the shortest window ending at the first full match.
assert.deepEqual(fuzzyMatch("app", "a/p/App.tsx")?.positions, [4, 5, 6]);
// Consecutive and word-boundary matches beat scattered ones.
const contiguous = fuzzyMatch("main", "src/main.tsx");
const scattered = fuzzyMatch("main", "src/m/a/i/n.ts");
assert.ok(contiguous && scattered && contiguous.score > scattered.score);
assert.ok(
  (fuzzyMatch("ft", "fileTree.ts")?.score ?? 0) > (fuzzyMatch("ft", "loftier.ts")?.score ?? 0),
  "camelCase boundaries count"
);
// Korean labels match syllable by syllable.
assert.deepEqual(fuzzyMatch("서저", "서버에 저장")?.positions, [0, 4]);

// Paths prefer a match in the file name.
assert.deepEqual(fuzzyMatchPath("btn", "src/components/Button.tsx")?.positions, [15, 18, 20]);
const paths = ["src/b/t/n.ts", "src/components/Button.tsx", "README.md", "src/routes/button-test.ts"];
const ranked = rankFuzzy("btn", paths, (query, path) => fuzzyMatchPath(query, path)).map((match) => match.item);
assert.equal(ranked.includes("README.md"), false);
assert.equal(ranked.at(-1), "src/b/t/n.ts", "a scattered directory match ranks last");
assert.deepEqual(
  rankFuzzy("", paths, (query, path) => fuzzyMatchPath(query, path)).map((match) => match.item),
  paths,
  "an empty query keeps the order"
);
assert.equal(
  rankFuzzy("s", paths, (query, path) => fuzzyMatchPath(query, path), 2).length,
  2,
  "the limit applies after ranking"
);
// Shorter names win a tie.
assert.deepEqual(
  rankFuzzy("app", ["src/AppLayout.tsx", "src/App.tsx"], (query, path) => fuzzyMatchPath(query, path)).map(
    (match) => match.item
  ),
  ["src/App.tsx", "src/AppLayout.tsx"]
);
// A large workspace ranks quickly.
const many = Array.from({ length: 5_000 }, (_, index) => `src/generated/module-${index}.ts`);
const started = performance.now();
assert.equal(
  rankFuzzy("module-4999", many, (query, path) => fuzzyMatchPath(query, path), 50)[0]?.item,
  "src/generated/module-4999.ts"
);
assert.ok(performance.now() - started < 500, "ranking 5,000 paths must stay interactive");

console.log("studio fuzzy matcher ranks files and commands");
