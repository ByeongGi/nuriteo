import assert from "node:assert/strict";

import {
  isPhoneHiddenCommand,
  isStudioEditorReadOnly,
  phonePaneFallback,
  phonePaneForCommand,
  phonePanesFor,
  studioLayoutFor,
  visualViewportBox
} from "../../src/projects/studio/_utils/studio-layout.ts";

// Width decides the phone layout whatever the pointer; a wider touch screen is a tablet.
assert.equal(studioLayoutFor({ coarsePointer: true, narrow: true }), "phone");
assert.equal(studioLayoutFor({ coarsePointer: false, narrow: true }), "phone");
assert.equal(studioLayoutFor({ coarsePointer: true, narrow: false }), "tablet");
assert.equal(studioLayoutFor({ coarsePointer: false, narrow: false }), "desktop");

// A phone opens files view-only until editing is turned on; a read-only draft stays read-only everywhere.
assert.equal(isStudioEditorReadOnly({ canWrite: true, isMobileEditing: false, layout: "phone" }), true);
assert.equal(isStudioEditorReadOnly({ canWrite: true, isMobileEditing: true, layout: "phone" }), false);
assert.equal(isStudioEditorReadOnly({ canWrite: true, isMobileEditing: false, layout: "tablet" }), false);
assert.equal(isStudioEditorReadOnly({ canWrite: true, isMobileEditing: false, layout: "desktop" }), false);
assert.equal(isStudioEditorReadOnly({ canWrite: false, isMobileEditing: true, layout: "phone" }), true);
assert.equal(isStudioEditorReadOnly({ canWrite: false, isMobileEditing: false, layout: "desktop" }), true);

// Without a keyboard the Studio keeps its CSS height; with one it follows the visual viewport.
assert.equal(visualViewportBox({ height: 844, offsetTop: 0 }, 844), undefined);
assert.equal(visualViewportBox({ height: 843.5, offsetTop: 0 }, 844), undefined);
assert.deepEqual(visualViewportBox({ height: 480.4, offsetTop: 0 }, 844), { height: 480, offsetTop: 0 });
assert.deepEqual(visualViewportBox({ height: 480, offsetTop: 120.6 }, 844), { height: 480, offsetTop: 121 });

// The phone palette drops desktop pane commands and preview sizes, and shows where a command lands.
for (const id of [
  "view.sidebar",
  "view.focus",
  "view.preview",
  "view.bottomPanel",
  "editor.split",
  "viewport.toggle",
  "viewport.iphone-se"
])
  assert.equal(isPhoneHiddenCommand(id), true, id);
for (const id of ["file.quickOpen", "editor.format", "terminal.new", "run.start"])
  assert.equal(isPhoneHiddenCommand(id), false, id);
assert.equal(phonePaneForCommand("view.search"), "files");
assert.equal(phonePaneForCommand("file.new"), "files");
assert.equal(phonePaneForCommand("view.problems"), "terminal");
assert.equal(phonePaneForCommand("terminal.show"), "terminal");
assert.equal(phonePaneForCommand("run.start"), "preview");
assert.equal(phonePaneForCommand("editor.format"), "editor");
assert.equal(phonePaneForCommand("file.saveServer"), undefined);

// An embed's view limits the phone panes; the full Studio keeps all four.
assert.deepEqual(phonePanesFor({ editorOpen: false, embedded: false, previewOpen: false }), [
  "files",
  "editor",
  "preview",
  "terminal"
]);
assert.deepEqual(phonePanesFor({ editorOpen: false, embedded: true, previewOpen: true }), ["preview"]);
assert.deepEqual(phonePanesFor({ editorOpen: true, embedded: true, previewOpen: false }), [
  "files",
  "editor",
  "terminal"
]);
assert.equal(phonePaneFallback("editor", ["preview"]), "preview");
assert.equal(phonePaneFallback("preview", ["files", "editor", "terminal"]), "editor");
assert.equal(phonePaneFallback("terminal", ["files", "editor", "preview", "terminal"]), undefined);

console.log("studio layout: ok");
