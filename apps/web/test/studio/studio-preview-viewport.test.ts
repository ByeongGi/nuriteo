import assert from "node:assert/strict";

import {
  DEFAULT_PREVIEW_VIEWPORT,
  PREVIEW_BEZEL,
  PREVIEW_STAGE_GUTTER,
  clampPreviewDimension,
  parsePreviewViewport,
  previewLayout,
  previewPageSize,
  previewSizeLabel,
  resizePreviewViewport,
  rotatePreviewViewport,
  selectPreviewDevice,
  togglePreviewDeviceMode
} from "../../src/projects/studio/_utils/preview-viewport.ts";

const pane = { height: 600, width: 360 };

// "맞춤" fills the pane: no page size, no transform.
assert.equal(previewPageSize(DEFAULT_PREVIEW_VIEWPORT), undefined);
assert.equal(previewLayout(DEFAULT_PREVIEW_VIEWPORT, pane), undefined);
assert.equal(previewSizeLabel(undefined), "맞춤");

// Presets.
const mobile = selectPreviewDevice(DEFAULT_PREVIEW_VIEWPORT, "mobile");
assert.deepEqual(previewPageSize(mobile), { height: 667, width: 375 });
assert.deepEqual(previewPageSize(selectPreviewDevice(mobile, "large-mobile")), { height: 932, width: 430 });
assert.deepEqual(previewPageSize(selectPreviewDevice(mobile, "tablet")), { height: 1024, width: 768 });
assert.deepEqual(previewPageSize(selectPreviewDevice(mobile, "laptop")), { height: 800, width: 1280 });
assert.deepEqual(previewPageSize(selectPreviewDevice(mobile, "desktop")), { height: 900, width: 1440 });

// Fit zoom shrinks to the pane minus its gutter, and never enlarges.
const fitted = previewLayout(mobile, pane);
assert.ok(fitted);
const expected = Math.min(
  (pane.width - PREVIEW_STAGE_GUTTER * 2) / 375,
  (pane.height - PREVIEW_STAGE_GUTTER * 2) / 667
);
assert.equal(fitted.scale, expected);
assert.deepEqual(fitted.box, { height: Math.round(667 * expected), width: Math.round(375 * expected) });
assert.equal(
  previewLayout(mobile, { height: 2000, width: 2000 })?.scale,
  1,
  "a small page in a big pane stays at 100%"
);
const desktop = previewLayout(selectPreviewDevice(mobile, "desktop"), pane);
assert.ok(desktop && desktop.scale < 0.3 && desktop.box.width <= pane.width - PREVIEW_STAGE_GUTTER * 2);

// Fixed zooms ignore the pane.
assert.equal(previewLayout({ ...mobile, zoom: 50 }, pane)?.scale, 0.5);
assert.deepEqual(previewLayout({ ...mobile, zoom: 75 }, pane)?.box, { height: 500, width: 281 });
assert.equal(previewLayout({ ...mobile, zoom: 100 }, pane)?.scale, 1);
assert.equal(previewSizeLabel(previewLayout({ ...mobile, zoom: 75 }, pane)), "375×667 · 75%");

// An unmeasured pane renders at 100% rather than collapsing.
assert.equal(previewLayout(mobile, { height: 0, width: 0 })?.scale, 1);

// The device frame adds its bezel to the scaled box; the page keeps its CSS size.
const framed = previewLayout({ ...mobile, frame: true, zoom: 100 }, pane);
assert.deepEqual(framed?.page, { height: 667, width: 375 });
assert.deepEqual(framed?.logical, { height: 667 + PREVIEW_BEZEL * 2, width: 375 + PREVIEW_BEZEL * 2 });

// Rotation swaps the page size and keeps the preset.
const landscape = rotatePreviewViewport(mobile);
assert.deepEqual(previewPageSize(landscape), { height: 375, width: 667 });
assert.equal(landscape.device, "mobile");
assert.deepEqual(previewPageSize(rotatePreviewViewport(landscape)), { height: 667, width: 375 });

// Typing a size makes it custom, clamped; a preset's exact size is that preset again.
const custom = resizePreviewViewport(mobile, { height: 600, width: 500 });
assert.equal(custom.device, "custom");
assert.deepEqual(previewPageSize(custom), { height: 600, width: 500 });
assert.equal(resizePreviewViewport(custom, { height: 1024, width: 768 }).device, "tablet");
assert.deepEqual(previewPageSize(resizePreviewViewport(mobile, { height: 99_999, width: 10 })), {
  height: 3840,
  width: 200
});
// While rotated, the typed size is what shows.
const rotatedCustom = resizePreviewViewport(landscape, { height: 400, width: 900 });
assert.deepEqual(previewPageSize(rotatedCustom), { height: 400, width: 900 });
assert.equal(rotatedCustom.width, 400, "stored portrait");
assert.equal(clampPreviewDimension(Number.NaN), 200);
assert.equal(clampPreviewDimension(320.6), 321);

// The toggle returns to the last size.
assert.equal(togglePreviewDeviceMode(DEFAULT_PREVIEW_VIEWPORT).device, "mobile");
const off = togglePreviewDeviceMode(custom);
assert.equal(off.device, "fit");
assert.equal(togglePreviewDeviceMode(off).device, "custom");
assert.deepEqual(previewPageSize(togglePreviewDeviceMode(off)), { height: 600, width: 500 });

// Stored values are validated field by field.
assert.deepEqual(parsePreviewViewport(JSON.stringify(custom)), custom);
assert.deepEqual(parsePreviewViewport(null), DEFAULT_PREVIEW_VIEWPORT);
assert.deepEqual(parsePreviewViewport("{nope"), DEFAULT_PREVIEW_VIEWPORT);
assert.deepEqual(parsePreviewViewport("[]"), DEFAULT_PREVIEW_VIEWPORT);
const tampered = parsePreviewViewport(
  JSON.stringify({ device: "tablet", frame: "yes", height: 1, rotated: true, width: 1, zoom: 33 })
);
assert.deepEqual(tampered, { device: "tablet", frame: false, height: 1024, rotated: true, width: 768, zoom: "fit" });
assert.equal(parsePreviewViewport(JSON.stringify({ device: "watch" })).device, "fit");

console.log("studio preview sizes scale the page into the pane");
