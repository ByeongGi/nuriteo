import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export const PREVIEW_DEVICE_PRESETS = [
  { height: 667, id: "mobile", width: 375 },
  { height: 932, id: "large-mobile", width: 430 },
  { height: 1024, id: "tablet", width: 768 },
  { height: 800, id: "laptop", width: 1280 },
  { height: 900, id: "desktop", width: 1440 }
] as const;

export type PreviewPresetId = (typeof PREVIEW_DEVICE_PRESETS)[number]["id"];
/** "fit" fills the pane like a normal browser window; "custom" is a size typed by hand. */
export type PreviewDevice = PreviewPresetId | "custom" | "fit";
export type PreviewZoom = "fit" | 50 | 75 | 100;

export const PREVIEW_ZOOMS: readonly PreviewZoom[] = ["fit", 50, 75, 100];
export const PREVIEW_DIMENSION_MIN = 200;
export const PREVIEW_DIMENSION_MAX = 3840;
/** The device frame's bezel on each side, in CSS pixels of the page. */
export const PREVIEW_BEZEL = 12;
/** Space kept around a scaled page inside the pane. */
export const PREVIEW_STAGE_GUTTER = 16;

export interface PreviewViewport {
  readonly device: PreviewDevice;
  readonly frame: boolean;
  /** Portrait size; `rotated` swaps it. */
  readonly height: number;
  readonly rotated: boolean;
  readonly width: number;
  readonly zoom: PreviewZoom;
}

export const DEFAULT_PREVIEW_VIEWPORT: PreviewViewport = {
  device: "fit",
  frame: false,
  height: 667,
  rotated: false,
  width: 375,
  zoom: "fit"
};

export interface Size {
  readonly height: number;
  readonly width: number;
}

export function clampPreviewDimension(value: number): number {
  if (!Number.isFinite(value)) return PREVIEW_DIMENSION_MIN;
  return Math.min(PREVIEW_DIMENSION_MAX, Math.max(PREVIEW_DIMENSION_MIN, Math.round(value)));
}

export function previewPreset(id: PreviewDevice) {
  return PREVIEW_DEVICE_PRESETS.find((preset) => preset.id === id);
}

export function selectPreviewDevice(viewport: PreviewViewport, device: PreviewDevice): PreviewViewport {
  const preset = previewPreset(device);
  if (preset === undefined) return { ...viewport, device };
  return { ...viewport, device, height: preset.height, width: preset.width };
}

/** Typing a size makes it a custom one, unless it is exactly a preset's. */
export function resizePreviewViewport(viewport: PreviewViewport, size: Size): PreviewViewport {
  const width = clampPreviewDimension(size.width);
  const height = clampPreviewDimension(size.height);
  const portrait = viewport.rotated ? { height: width, width: height } : { height, width };
  const preset = PREVIEW_DEVICE_PRESETS.find(
    (candidate) => candidate.width === portrait.width && candidate.height === portrait.height
  );
  return { ...viewport, ...portrait, device: preset?.id ?? "custom" };
}

export function rotatePreviewViewport(viewport: PreviewViewport): PreviewViewport {
  return { ...viewport, rotated: !viewport.rotated };
}

/** Turns device sizing on (the last size, or 모바일) or off (fill the pane). */
export function togglePreviewDeviceMode(viewport: PreviewViewport): PreviewViewport {
  if (viewport.device !== "fit") return { ...viewport, device: "fit" };
  const preset = PREVIEW_DEVICE_PRESETS.find(
    (candidate) => candidate.width === viewport.width && candidate.height === viewport.height
  );
  return { ...viewport, device: preset?.id ?? "custom" };
}

/** The page's size in CSS pixels, or undefined when it fills the pane. */
export function previewPageSize(viewport: PreviewViewport): Size | undefined {
  if (viewport.device === "fit") return undefined;
  return viewport.rotated
    ? { height: viewport.width, width: viewport.height }
    : { height: viewport.height, width: viewport.width };
}

export interface PreviewLayout {
  /** The scaled box the page and its frame take in the pane. */
  readonly box: Size;
  /** Unscaled size of the page plus its frame. */
  readonly logical: Size;
  readonly page: Size;
  readonly scale: number;
}

/**
 * Where a device-sized page sits in a pane of `pane` size: the page renders at its real size and
 * is scaled with a CSS transform. "fit" zoom shrinks it to the pane, never enlarging past 100%.
 */
export function previewLayout(viewport: PreviewViewport, pane: Size): PreviewLayout | undefined {
  const page = previewPageSize(viewport);
  if (page === undefined) return undefined;
  const bezel = viewport.frame ? PREVIEW_BEZEL * 2 : 0;
  const logical = { height: page.height + bezel, width: page.width + bezel };
  const scale = viewport.zoom === "fit" ? fitScale(logical, pane) : viewport.zoom / 100;
  return {
    box: { height: Math.round(logical.height * scale), width: Math.round(logical.width * scale) },
    logical,
    page,
    scale
  };
}

function fitScale(logical: Size, pane: Size): number {
  const width = Math.max(1, pane.width - PREVIEW_STAGE_GUTTER * 2);
  const height = Math.max(1, pane.height - PREVIEW_STAGE_GUTTER * 2);
  if (pane.width <= 0 || pane.height <= 0) return 1;
  return Math.min(1, width / logical.width, height / logical.height);
}

/** "375×667 · 62%"; the percent is the scale actually shown. */
export function previewSizeLabel(layout: PreviewLayout | undefined, t: Pick<Messages, "studioSession"> = ko): string {
  if (layout === undefined) return t.studioSession.viewport.fit;
  return `${layout.page.width}×${layout.page.height} · ${Math.round(layout.scale * 100)}%`;
}

export function previewDeviceLabel(device: PreviewDevice, t: Pick<Messages, "studioSession"> = ko): string {
  return t.studioSession.viewport[device];
}

export function previewZoomLabel(zoom: PreviewZoom, t: Pick<Messages, "studioSession"> = ko): string {
  return zoom === "fit" ? t.studioSession.viewport.zoomFit : `${zoom}%`;
}

interface JsonRecord {
  readonly [key: string]: unknown;
}

const PREVIEW_DEVICES: readonly PreviewDevice[] = [
  "fit",
  "custom",
  ...PREVIEW_DEVICE_PRESETS.map((preset) => preset.id)
];

/** Reads a stored viewport, falling back field by field to the default. */
export function parsePreviewViewport(value: string | null | undefined): PreviewViewport {
  if (value === null || value === undefined) return DEFAULT_PREVIEW_VIEWPORT;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return DEFAULT_PREVIEW_VIEWPORT;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return DEFAULT_PREVIEW_VIEWPORT;
  const record = parsed as JsonRecord;
  const device = PREVIEW_DEVICES.find((candidate) => candidate === record.device) ?? DEFAULT_PREVIEW_VIEWPORT.device;
  const zoom = PREVIEW_ZOOMS.find((candidate) => candidate === record.zoom) ?? DEFAULT_PREVIEW_VIEWPORT.zoom;
  const width = typeof record.width === "number" ? clampPreviewDimension(record.width) : DEFAULT_PREVIEW_VIEWPORT.width;
  const height =
    typeof record.height === "number" ? clampPreviewDimension(record.height) : DEFAULT_PREVIEW_VIEWPORT.height;
  const sized = previewPreset(device) ?? { height, width };
  return {
    device,
    frame: record.frame === true,
    height: sized.height,
    rotated: record.rotated === true,
    width: sized.width,
    zoom
  };
}
