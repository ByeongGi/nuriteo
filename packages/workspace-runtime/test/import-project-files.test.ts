import assert from "node:assert/strict";

import { createPreviewWorkflowController } from "../src/index.ts";

// An imported project holds exactly its own files: the framework workflow's scaffold (Next.js's
// app/about/page.tsx, tsconfig.json) never adds one, or the Studio refuses to open the project.
const projects = {
  next: { "app/page.tsx": "export default () => null;\n", "package.json": '{"dependencies":{"next":"16.5.1"}}\n' },
  react: { "package.json": "{}\n", "src/only.tsx": "export {};\n" },
  vanilla: { "server.js": "console.log(1);\n" }
};
for (const [name, contents] of Object.entries(projects)) {
  const controller = createPreviewWorkflowController({});
  controller.importProjectFiles(Object.entries(contents).map(([path, content]) => ({ path, content })));
  const exported = controller.exportProjectFiles().map((file) => [file.path, new TextDecoder().decode(file.bytes)]);
  assert.deepEqual(Object.fromEntries(exported), contents, `${name} keeps exactly its files`);
  controller.dispose();
}
console.log("workspace-runtime import project files ok");
