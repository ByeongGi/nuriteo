"use client";

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { tv } from "tailwind-variants";

import { Input } from "#src/components/ui/input.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/ko.ts";
import {
  MenuGroupLabel,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuRoot,
  MenuTrigger
} from "#src/components/ui/menu.tsx";
import { StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { StudioIconButton } from "@/projects/studio/_components/studio-icon-button.tsx";
import {
  PREVIEW_BEZEL,
  PREVIEW_DEVICE_PRESETS,
  PREVIEW_DIMENSION_MAX,
  PREVIEW_DIMENSION_MIN,
  PREVIEW_STAGE_GUTTER,
  PREVIEW_ZOOMS,
  previewDeviceLabel,
  previewPageSize,
  previewSizeLabel,
  previewZoomLabel,
  resizePreviewViewport,
  rotatePreviewViewport,
  selectPreviewDevice,
  togglePreviewDeviceMode,
  type PreviewDevice,
  type PreviewLayout,
  type PreviewViewport,
  type Size
} from "@/projects/studio/_utils/preview-viewport.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

const viewportStyles = tv({
  slots: {
    bar: "flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-border bg-subtle px-1.5 py-1 text-xs",
    trigger:
      "flex min-h-8 shrink-0 cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent px-2 text-xs font-medium text-foreground hover:bg-hover data-[popup-open]:bg-hover max-[48rem]:min-h-10",
    sizeForm: "flex shrink-0 items-center gap-1 text-muted-foreground",
    sizeInput: "h-8 min-h-8 w-16 px-1.5 text-center font-mono text-xs tabular-nums shadow-none",
    readout: "ml-auto truncate pr-1 font-mono text-xs tabular-nums text-muted-foreground"
  }
});

const stageStyles = tv({
  slots: {
    stage: "absolute inset-0",
    canvas: "size-full",
    box: "size-full",
    page: "size-full"
  },
  variants: {
    sized: {
      true: {
        stage: "overflow-auto bg-subtle",
        canvas: "grid min-h-full min-w-full w-max place-items-center",
        box: "relative size-auto shrink-0",
        page: "size-auto origin-top-left overflow-hidden bg-white shadow-overlay ring-1 ring-border"
      }
    },
    frame: {
      true: { page: "rounded-[28px] bg-foreground ring-0 [&>iframe]:rounded-[16px]" }
    }
  }
});

const styles = viewportStyles();

function RadioMenu<Value extends string>({
  label,
  onValueChange,
  options,
  value,
  valueLabel
}: Readonly<{
  label: string;
  onValueChange: (value: Value) => void;
  options: readonly { readonly label: string; readonly value: Value }[];
  value: Value;
  valueLabel: string;
}>) {
  return (
    <MenuRoot>
      <MenuTrigger className={styles.trigger()} aria-label={`${label}: ${valueLabel}`} title={label}>
        <span className="tabular-nums">{valueLabel}</span>
        <StudioIcon className="size-3 shrink-0" name="chevronDown" />
      </MenuTrigger>
      <MenuPortal>
        <MenuPositioner align="start" side="bottom" sideOffset={4}>
          <MenuPopup className="w-56">
            <MenuRadioGroup value={value} onValueChange={(next: Value) => onValueChange(next)}>
              <MenuGroupLabel>{label}</MenuGroupLabel>
              {options.map((option) => (
                <MenuRadioItem closeOnClick key={option.value} value={option.value}>
                  <MenuRadioItemIndicator className="data-[unchecked]:invisible" keepMounted aria-hidden="true">
                    <StudioIcon name="check" />
                  </MenuRadioItemIndicator>
                  <span className="tabular-nums">{option.label}</span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
}

function deviceOptions(t: Messages): readonly { readonly label: string; readonly value: PreviewDevice }[] {
  return [
    { label: t.studioSession.viewport.fitPanel, value: "fit" },
    ...PREVIEW_DEVICE_PRESETS.map((preset) => ({
      label: `${previewDeviceLabel(preset.id, t)} · ${preset.width}×${preset.height}`,
      value: preset.id
    }))
  ];
}

function zoomOptions(t: Messages): readonly { readonly label: string; readonly value: string }[] {
  return PREVIEW_ZOOMS.map((zoom) => ({ label: previewZoomLabel(zoom, t), value: String(zoom) }));
}

/** Toolbar button: device sizing on (the last size) or off (fill the pane). */
export function PreviewViewportToggle({ session }: { readonly session: StudioShellSession }) {
  const { previewViewport, setPreviewViewport } = session;
  const v = useMessages().studioSession.viewport;
  const isOn = previewViewport.device !== "fit";
  return (
    <StudioIconButton
      icon="device"
      label={isOn ? v.fitToPanel : v.deviceSize}
      aria-pressed={isOn}
      onClick={() => setPreviewViewport(togglePreviewDeviceMode)}
    />
  );
}

function PreviewSizeForm({ onResize, page }: Readonly<{ onResize: (size: Size) => void; page: Size }>) {
  const v = useMessages().studioSession.viewport;
  const formRef = useRef<HTMLFormElement | null>(null);
  // Two fields and no submit button: Enter would not submit the form by itself.
  const submitOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    formRef.current?.requestSubmit();
  };
  return (
    <form
      className={styles.sizeForm()}
      ref={formRef}
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        onResize({ height: Number(data.get("height")), width: Number(data.get("width")) });
      }}
    >
      <Input
        className={styles.sizeInput()}
        name="width"
        aria-label={v.width}
        type="number"
        inputMode="numeric"
        min={PREVIEW_DIMENSION_MIN}
        max={PREVIEW_DIMENSION_MAX}
        defaultValue={page.width}
        onKeyDown={submitOnEnter}
        onBlur={() => formRef.current?.requestSubmit()}
      />
      <span aria-hidden="true">×</span>
      <Input
        className={styles.sizeInput()}
        name="height"
        aria-label={v.height}
        type="number"
        inputMode="numeric"
        min={PREVIEW_DIMENSION_MIN}
        max={PREVIEW_DIMENSION_MAX}
        defaultValue={page.height}
        onKeyDown={submitOnEnter}
        onBlur={() => formRef.current?.requestSubmit()}
      />
    </form>
  );
}

/** The device controls under the preview toolbar, while device sizing is on. */
export function PreviewViewportBar({
  layout,
  session
}: Readonly<{ layout: PreviewLayout | undefined; session: StudioShellSession }>) {
  const { previewViewport: viewport, setPreviewViewport } = session;
  const t = useMessages();
  const v = t.studioSession.viewport;
  const page = previewPageSize(viewport);
  if (page === undefined) return null;
  return (
    <div className={styles.bar()} role="toolbar" aria-label={v.toolbar}>
      <RadioMenu
        label={v.device}
        options={deviceOptions(t)}
        value={viewport.device}
        valueLabel={previewDeviceLabel(viewport.device, t)}
        onValueChange={(device) => setPreviewViewport((current) => selectPreviewDevice(current, device))}
      />
      <PreviewSizeForm
        key={`${page.width}x${page.height}`}
        page={page}
        onResize={(size) => setPreviewViewport((current) => resizePreviewViewport(current, size))}
      />
      <StudioIconButton
        icon="rotate"
        label={v.rotate}
        aria-pressed={viewport.rotated}
        onClick={() => setPreviewViewport(rotatePreviewViewport)}
      />
      <RadioMenu
        label={v.zoom}
        options={zoomOptions(t)}
        value={String(viewport.zoom)}
        valueLabel={previewZoomLabel(viewport.zoom, t)}
        onValueChange={(value) =>
          setPreviewViewport((current) => ({
            ...current,
            zoom: PREVIEW_ZOOMS.find((zoom) => String(zoom) === value) ?? "fit"
          }))
        }
      />
      <StudioIconButton
        icon="device"
        label={v.frame}
        aria-pressed={viewport.frame}
        onClick={() => setPreviewViewport((current) => ({ ...current, frame: !current.frame }))}
      />
      <span className={styles.readout()} aria-live="polite">
        {previewSizeLabel(layout, t)}
      </span>
    </div>
  );
}

/** The pane's inner size, which "fit" zoom scales the page into. */
export function usePreviewStageSize(): readonly [(element: HTMLDivElement | null) => void, Size] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<Size>({ height: 0, width: 0 });
  useEffect(() => {
    if (element === null) return;
    const measure = () => setSize({ height: element.clientHeight, width: element.clientWidth });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, size];
}

/**
 * Hosts the preview iframe. A device-sized page renders at its real CSS size and is scaled with a
 * transform; the wrappers stay the same elements in every mode, so changing size never reloads
 * the iframe or drops its preview bridge.
 */
export function PreviewStage({
  children,
  layout,
  stageRef,
  viewport
}: Readonly<{
  children: ReactNode;
  layout: PreviewLayout | undefined;
  stageRef: (element: HTMLDivElement | null) => void;
  viewport: PreviewViewport;
}>) {
  const sized = layout !== undefined;
  const stage = stageStyles({ frame: sized && viewport.frame, sized });
  const canvasStyle: CSSProperties | undefined = sized ? { padding: PREVIEW_STAGE_GUTTER } : undefined;
  const boxStyle: CSSProperties | undefined = sized
    ? { height: layout.box.height, width: layout.box.width }
    : undefined;
  const bezel = viewport.frame ? PREVIEW_BEZEL : 0;
  const pageStyle: CSSProperties | undefined = sized
    ? {
        height: layout.logical.height,
        padding: bezel,
        transform: `scale(${layout.scale})`,
        width: layout.logical.width
      }
    : undefined;
  return (
    <div className={stage.stage()} ref={stageRef} data-preview-device={viewport.device}>
      <div className={stage.canvas()} style={canvasStyle}>
        <div className={stage.box()} style={boxStyle}>
          <div className={stage.page()} style={pageStyle}>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
