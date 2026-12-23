import assert from "node:assert/strict";

import {
  AI_CONTEXT_BUDGET_BYTES,
  buildAiChatContext,
  trimAiHistory,
  truncateBytes
} from "../../src/projects/studio/_utils/ai-context.ts";
import {
  aiEditWrite,
  applyAiPatchBlocks,
  normalizeAiEditPath,
  previewAiEdit
} from "../../src/projects/studio/_utils/ai-edits.ts";

const files = new Map([
  ["src/App.tsx", "export function App() {\n  return <h1>Hello</h1>;\n}\n"],
  ["README.md", "# demo\n\nhello hello\n"]
]);
const read = (path: string) => files.get(path);

// Path safety
assert.equal(normalizeAiEditPath("src/App.tsx"), "src/App.tsx");
assert.equal(normalizeAiEditPath("./src//App.tsx"), "src/App.tsx");
assert.equal(normalizeAiEditPath("/etc/passwd"), undefined);
assert.equal(normalizeAiEditPath("../outside.txt"), undefined);
assert.equal(normalizeAiEditPath("src/../../x"), undefined);
assert.equal(normalizeAiEditPath("src\\App.tsx"), undefined);
assert.equal(normalizeAiEditPath("C:/Windows"), undefined);
assert.equal(normalizeAiEditPath("a\u0000b"), undefined);
assert.equal(normalizeAiEditPath("./"), undefined);
assert.equal(normalizeAiEditPath(`${"a".repeat(1025)}`), undefined);

// create
assert.deepEqual(previewAiEdit({ op: "create", path: "src/new.ts", content: "x" }, read), {
  ok: true,
  op: "create",
  path: "src/new.ts",
  before: "",
  after: "x"
});
assert.deepEqual(previewAiEdit({ op: "create", path: "README.md", content: "x" }, read), {
  ok: false,
  op: "create",
  path: "README.md",
  error: "이미 있는 파일입니다."
});

// replace
const replaced = previewAiEdit(
  { op: "replace", path: "./README.md", content: "# new\n", description: "rewrite" },
  read
);
assert.deepEqual(replaced, {
  ok: true,
  op: "replace",
  path: "README.md",
  before: files.get("README.md"),
  after: "# new\n",
  description: "rewrite"
});
assert.equal(previewAiEdit({ op: "replace", path: "missing.md", content: "" }, read).ok, false);

// delete
const deleted = previewAiEdit({ op: "delete", path: "README.md" }, read);
assert.equal(deleted.ok && deleted.after, undefined);
assert.equal(previewAiEdit({ op: "delete", path: "nope" }, read).ok, false);

// patch
const patched = previewAiEdit(
  { op: "patch", path: "src/App.tsx", blocks: [{ search: "Hello", replace: "안녕" }] },
  read
);
assert.ok(patched.ok);
assert.equal(patched.after, "export function App() {\n  return <h1>안녕</h1>;\n}\n");
const ambiguous = previewAiEdit(
  { op: "patch", path: "README.md", blocks: [{ search: "hello", replace: "bye" }] },
  read
);
assert.equal(ambiguous.ok, false);
assert.match(ambiguous.ok ? "" : ambiguous.error, /여러 곳/u);
const missingSearch = applyAiPatchBlocks("abc", [
  { search: "a", replace: "z" },
  { search: "q", replace: "r" }
]);
assert.deepEqual(missingSearch, {
  ok: false,
  error: "바꿀 코드를 파일에서 찾지 못했습니다 (2번째 블록). 파일이 그사이 바뀌었을 수 있습니다."
});
// Blocks apply in sequence, so a later block can match text an earlier one produced.
assert.deepEqual(
  applyAiPatchBlocks("abc", [
    { search: "a", replace: "xy" },
    { search: "yb", replace: "B" }
  ]),
  { ok: true, content: "xBc" }
);
assert.equal(previewAiEdit({ op: "patch", path: "../x", blocks: [{ search: "a", replace: "b" }] }, read).ok, false);

// Writes
assert.deepEqual(aiEditWrite({ ok: true, op: "create", path: "a", before: "", after: "1" }), {
  kind: "create",
  path: "a",
  content: "1"
});
assert.deepEqual(aiEditWrite({ ok: true, op: "patch", path: "a", before: "0", after: "1" }), {
  kind: "write",
  path: "a",
  content: "1"
});
assert.deepEqual(aiEditWrite({ ok: true, op: "delete", path: "a", before: "0", after: undefined }), {
  kind: "delete",
  path: "a"
});

// Context caps
const many = Array.from({ length: 6_000 }, (_, index) => `src/file-${index}.ts`);
const built = buildAiChatContext({
  openFile: { path: "src/App.tsx", content: "app" },
  selection: { path: "src/App.tsx", content: "Hello", startLine: 2, endLine: 2 },
  filePaths: many,
  attachments: [
    { path: "src/App.tsx", content: "duplicate of open file" },
    { path: "big.txt", content: "x".repeat(200 * 1024) },
    ...Array.from({ length: 25 }, (_, index) => ({ path: `a-${index}.txt`, content: "a" }))
  ]
});
assert.equal(built.context.openFile?.path, "src/App.tsx");
assert.deepEqual(built.context.selection, { path: "src/App.tsx", text: "Hello", startLine: 2, endLine: 2 });
assert.equal(built.context.attachments?.length, 20);
assert.ok(built.context.attachments?.every((file) => file.path !== "big.txt" && file.path !== "src/App.tsx"));
assert.equal(built.context.fileTree?.length, 5_000);
assert.ok(built.notices.some((notice) => notice.includes("big.txt")));
assert.ok(built.notices.some((notice) => notice.includes("20개")));
assert.ok(built.notices.some((notice) => notice.includes("파일 트리")));
assert.ok(new TextEncoder().encode(JSON.stringify(built.context)).byteLength < AI_CONTEXT_BUDGET_BYTES + 64 * 1024);
assert.deepEqual(buildAiChatContext({}).context, {});

// History
const history = trimAiHistory([
  { role: "assistant", content: "orphan" },
  { role: "user", content: "q1" },
  { role: "assistant", content: "a1" },
  { role: "user", content: "q2" }
]);
assert.deepEqual(
  history.map((message) => message.content),
  ["q1", "a1", "q2"]
);
const longHistory = trimAiHistory(
  Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `m${index}`
  })).concat([{ role: "user", content: "last" }])
);
assert.ok(longHistory.length <= 40);
assert.equal(longHistory[0]?.role, "user");
assert.equal(longHistory.at(-1)?.content, "last");
const truncated = truncateBytes("가".repeat(100), 30);
assert.ok(new TextEncoder().encode(truncated).byteLength <= 30);
assert.ok(truncated.endsWith("(생략됨)"));
