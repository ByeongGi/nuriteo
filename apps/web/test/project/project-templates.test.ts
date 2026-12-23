import assert from "node:assert/strict";

import { listKernelOnlyTemplates, listProjectTemplates } from "@nuriteo/browser-host/templates";

import {
  availableProjectTemplates,
  isKernelOnlyTemplate,
  matchesTemplateQuery,
  PROJECT_TEMPLATE_GROUPS,
  PROJECT_TEMPLATE_NAMES,
  PROJECT_TEMPLATES
} from "../../src/projects/_utils/project-templates.ts";

// Every product template is offered with the kernel on; with it off, only the ones the shipped runtime runs.
assert.deepEqual(
  availableProjectTemplates(true).map((template) => template.id),
  [
    "vite-react",
    "next-app",
    "vite-vue",
    "vite-svelte",
    "node-express",
    "vite-vanilla",
    "next-dashboard",
    "react-kanban",
    "express-chat"
  ]
);
assert.deepEqual(
  availableProjectTemplates(false).map((template) => template.id),
  ["vite-react", "next-app"]
);

// The picker's kernel-only flag is the runtime package's: a template is kernel-only exactly when it has no shipped variant.
const shipped = new Set<string>(listProjectTemplates().map((template) => template.id));
const kernelOnly = new Set<string>(listKernelOnlyTemplates().map((template) => template.id));
for (const template of PROJECT_TEMPLATES) {
  assert.equal(isKernelOnlyTemplate(template.id), kernelOnly.has(template.id), `${template.id} kernel-only`);
  assert.equal(
    template.kernelOnly,
    !shipped.has(template.id),
    `${template.id} has a shipped variant only when it is not kernel-only`
  );
  assert.equal(PROJECT_TEMPLATE_NAMES[template.id], template.name);
  assert.ok(PROJECT_TEMPLATE_GROUPS.some((group) => group.id === template.group));
}
assert.deepEqual(
  PROJECT_TEMPLATE_GROUPS.map((group) => group.label),
  ["프레임워크", "백엔드", "기본", "예제"]
);

const byQuery = (query: string): string[] =>
  PROJECT_TEMPLATES.filter((template) => matchesTemplateQuery(template, query)).map((template) => template.id);
assert.deepEqual(
  byQuery(""),
  PROJECT_TEMPLATES.map((template) => template.id)
);
assert.deepEqual(byQuery("VUE"), ["vite-vue"]);
assert.deepEqual(byQuery("서버"), ["next-app", "node-express", "next-dashboard", "express-chat"]);
assert.deepEqual(byQuery("react"), ["vite-react", "next-app", "react-kanban"]);
assert.deepEqual(byQuery("  next   react "), ["next-app"]);
assert.deepEqual(byQuery("예제"), ["next-dashboard", "react-kanban", "express-chat"]);
assert.deepEqual(byQuery("스벨트"), ["vite-svelte"]);
assert.deepEqual(byQuery("rails"), []);

console.log("project templates ok");
