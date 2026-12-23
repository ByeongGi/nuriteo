"use client";

import { useContext, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { tv } from "tailwind-variants";

import { Button } from "#src/components/ui/button.tsx";
import {
  DialogBackdrop,
  DialogClose,
  DialogPopup,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogViewport
} from "#src/components/ui/dialog.tsx";
import { Input } from "#src/components/ui/input.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { SegmentedControl } from "#src/components/ui/segmented-control.tsx";
import { StudioFileIcon, StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { StudioNavigationContext } from "@/projects/studio/_components/studio-navigation.ts";
import { studioCommands, type StudioCommand } from "@/projects/studio/_hooks/studio-commands.ts";
import { fuzzyMatch, fuzzyMatchPath, rankFuzzy, type FuzzyMatch } from "@/projects/studio/_utils/fuzzy-match.ts";
import {
  EDITOR_SHORTCUTS,
  SHORTCUT_GROUPS,
  STUDIO_SHORTCUTS,
  detectKeyPlatform,
  formatChord,
  shortcutLabel,
  shortcutName,
  type KeyPlatform
} from "@/projects/studio/_utils/studio-shortcuts.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import type { RuntimeWorkspaceFile } from "#src/runtime/runtime-adapter.ts";

const FILE_RESULT_LIMIT = 50;
const COMMAND_PREFIX = ">";
/** A keyword-only match ranks below any match in the label. */
const KEYWORD_MATCH_PENALTY = 40;

const paletteStyles = tv({
  slots: {
    hint: "m-0 flex flex-wrap gap-x-3 border-t border-border px-3 py-2 text-xs text-muted-foreground [&_kbd]:font-sans",
    group: "px-2 pb-1 pt-2 text-xs font-medium text-subtle-foreground",
    command:
      "flex min-h-9 w-full items-center justify-start gap-2 rounded-sm px-2 text-left font-normal text-foreground no-underline hover:bg-hover aria-[current=true]:bg-selected aria-disabled:text-muted-foreground [&_kbd]:ml-auto [&_kbd]:shrink-0 [&_kbd]:font-sans [&_kbd]:text-xs [&_kbd]:text-muted-foreground",
    reason: "truncate text-xs text-subtle-foreground",
    mark: "bg-transparent font-semibold text-link"
  }
});

type PaletteItem =
  | { readonly file: RuntimeWorkspaceFile; readonly kind: "file"; readonly positions: readonly number[] }
  | { readonly command: StudioCommand; readonly kind: "command"; readonly positions: readonly number[] };

function matchCommand(query: string, command: StudioCommand): FuzzyMatch | undefined {
  const label = fuzzyMatch(query, command.label);
  if (label !== undefined) return label;
  const keywords = command.keywords === undefined ? undefined : fuzzyMatch(query, command.keywords);
  return keywords === undefined ? undefined : { positions: [], score: keywords.score - KEYWORD_MATCH_PENALTY };
}

function Highlighted({
  offset = 0,
  positions,
  text
}: Readonly<{ offset?: number; positions: readonly number[]; text: string }>) {
  const styles = paletteStyles();
  const hits = new Set(positions.map((position) => position - offset));
  const segments: { hit: boolean; text: string }[] = [];
  for (const [index, character] of [...text].entries()) {
    const hit = hits.has(index);
    const last = segments.at(-1);
    if (last?.hit === hit) last.text += character;
    else segments.push({ hit, text: character });
  }
  return segments.map((segment, index) =>
    segment.hit ? (
      <mark className={styles.mark()} key={index}>
        {segment.text}
      </mark>
    ) : (
      <span key={index}>{segment.text}</span>
    )
  );
}

/**
 * The Studio's palette: ⌘P finds files by fuzzy name, ⌘⇧P (a leading ">") runs commands.
 * Deleting the ">" switches to files, as in VS Code.
 */
export function StudioCommandPalette({ session }: { readonly session: StudioShellSession }) {
  const {
    css,
    explorerFiles,
    isQuickOpenOpen,
    project,
    quickOpenIndex,
    quickOpenQuery,
    selectFile,
    setIsQuickOpenOpen,
    setQuickOpenIndex,
    setQuickOpenQuery,
    showMobilePane
  } = session;
  const styles = paletteStyles();
  const t = useMessages();
  const p = t.studioSession.palette;
  const navigation = useContext(StudioNavigationContext);
  const platform = useMemo(() => detectKeyPlatform(), []);
  const listRef = useRef<HTMLUListElement | null>(null);
  const deferredQuery = useDeferredValue(quickOpenQuery);
  const isCommandMode = quickOpenQuery.startsWith(COMMAND_PREFIX);
  const commands = isQuickOpenOpen && isCommandMode ? studioCommands(session, navigation?.links, t) : [];
  const fileItems = useMemo(() => {
    if (!isQuickOpenOpen || deferredQuery.startsWith(COMMAND_PREFIX)) return [];
    return rankFuzzy(
      deferredQuery,
      explorerFiles,
      (query, file) => fuzzyMatchPath(query, file.path),
      FILE_RESULT_LIMIT
    ).map(({ item, positions }): PaletteItem => ({ file: item, kind: "file", positions }));
  }, [deferredQuery, explorerFiles, isQuickOpenOpen]);
  const items: readonly PaletteItem[] = isCommandMode
    ? rankFuzzy(quickOpenQuery.slice(COMMAND_PREFIX.length), commands, matchCommand).map(
        ({ item, positions }): PaletteItem => ({ command: item, kind: "command", positions })
      )
    : fileItems;
  const activeIndex = Math.min(quickOpenIndex, Math.max(items.length - 1, 0));

  useEffect(() => {
    listRef.current?.querySelector(`[data-palette-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  if (!isQuickOpenOpen) return null;
  const label = isCommandMode ? p.commandPalette : p.quickOpen;

  function activate(index: number): void {
    listRef.current?.querySelector<HTMLElement>(`[data-palette-index="${index}"]`)?.click();
  }

  function runCommand(command: StudioCommand): void {
    if (command.disabledReason !== undefined || command.kind !== "action") return;
    setIsQuickOpenOpen(false);
    command.run();
  }

  // Group headings only while the list keeps its order; ranked results mix groups.
  const showsGroups = quickOpenQuery.slice(COMMAND_PREFIX.length).trim().length === 0;
  let previousGroup: string | undefined;
  return (
    <>
      <div className="absolute inset-0 z-40" aria-hidden="true" onPointerDown={() => setIsQuickOpenOpen(false)} />
      <section className={css.quickOpen()} aria-label={label}>
        <label className="sr-only" htmlFor={`quick-open-${project.id}`}>
          {label}
        </label>
        <Input
          className={css.quickOpenInput()}
          id={`quick-open-${project.id}`}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          value={quickOpenQuery}
          placeholder={isCommandMode ? p.commandPlaceholder : p.filePlaceholder}
          onChange={(event) => {
            setQuickOpenQuery(event.currentTarget.value);
            setQuickOpenIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setIsQuickOpenOpen(false);
            }
            if (event.key === "ArrowDown" && items.length > 0) {
              event.preventDefault();
              setQuickOpenIndex((activeIndex + 1) % items.length);
            }
            if (event.key === "ArrowUp" && items.length > 0) {
              event.preventDefault();
              setQuickOpenIndex((activeIndex - 1 + items.length) % items.length);
            }
            if (event.key === "Enter" && items.length > 0) {
              event.preventDefault();
              activate(activeIndex);
            }
          }}
        />
        {items.length > 0 && (
          <ul className={css.quickOpenList()} ref={listRef}>
            {items.map((item, index) => {
              const current = index === activeIndex ? "true" : undefined;
              if (item.kind === "file") {
                const nameStart = item.file.path.lastIndexOf("/") + 1;
                return (
                  <li key={item.file.path}>
                    <Button
                      className={css.quickOpenItem()}
                      data-palette-index={index}
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-current={current}
                      onMouseEnter={() => setQuickOpenIndex(index)}
                      onClick={() => {
                        selectFile(item.file.path);
                        showMobilePane("editor");
                        setIsQuickOpenOpen(false);
                      }}
                    >
                      <StudioFileIcon path={item.file.path} />
                      <strong>
                        <Highlighted
                          offset={nameStart}
                          positions={item.positions}
                          text={item.file.path.slice(nameStart)}
                        />
                      </strong>
                      <small>
                        <Highlighted positions={item.positions} text={item.file.path} />
                      </small>
                    </Button>
                  </li>
                );
              }
              const { command } = item;
              const heading =
                !showsGroups || command.group === previousGroup ? null : (
                  <p className={styles.group()} aria-hidden="true">
                    {command.group}
                  </p>
                );
              previousGroup = command.group;
              const keys = command.shortcut === undefined ? undefined : shortcutLabel(command.shortcut, platform);
              const content = (
                <>
                  <span className="min-w-0 truncate">
                    <Highlighted positions={item.positions} text={command.label} />
                  </span>
                  {command.disabledReason === undefined ? null : (
                    <span className={styles.reason()}>{command.disabledReason}</span>
                  )}
                  {keys === undefined ? null : <kbd>{keys}</kbd>}
                </>
              );
              return (
                <li key={command.id}>
                  {heading}
                  {command.kind === "link" ? (
                    <a
                      className={styles.command()}
                      data-palette-index={index}
                      href={command.href}
                      aria-current={current}
                      onMouseEnter={() => setQuickOpenIndex(index)}
                      onClick={() => setIsQuickOpenOpen(false)}
                    >
                      {content}
                    </a>
                  ) : (
                    <Button
                      className={styles.command()}
                      data-palette-index={index}
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-current={current}
                      aria-disabled={command.disabledReason !== undefined || undefined}
                      onMouseEnter={() => setQuickOpenIndex(index)}
                      onClick={() => runCommand(command)}
                    >
                      {content}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {items.length === 0 && (
          <p className="m-0 p-4 text-sm text-muted-foreground">{isCommandMode ? p.noCommands : p.noFiles}</p>
        )}
        <p className={styles.hint()}>
          <span>{p.footerKeys}</span>
          <span>
            {isCommandMode ? (
              p.footerFiles
            ) : (
              <>
                {p.footerCommands}
                <kbd>{shortcutLabel("commandPalette", platform)}</kbd>
              </>
            )}
          </span>
        </p>
      </section>
    </>
  );
}

const sheetStyles = tv({
  slots: {
    popup: "grid max-h-[min(40rem,85vh)] max-w-2xl grid-rows-[auto_minmax(0,1fr)] gap-4 overflow-hidden",
    header: "flex flex-wrap items-center justify-between gap-3",
    body: "grid min-h-0 gap-5 overflow-auto pr-1",
    section:
      "grid gap-1 [&_h3]:m-0 [&_h3]:text-xs [&_h3]:font-semibold [&_h3]:text-muted-foreground [&_p]:m-0 [&_p]:text-xs [&_p]:text-subtle-foreground",
    list: "m-0 grid gap-0 p-0",
    row: "flex min-h-8 items-center justify-between gap-4 border-b border-muted-border py-1 text-sm last:border-b-0 [&_dt]:min-w-0 [&_dd]:m-0 [&_dd]:flex [&_dd]:shrink-0 [&_dd]:flex-wrap [&_dd]:justify-end [&_dd]:gap-1",
    key: "rounded-sm border border-border bg-subtle px-1.5 py-0.5 font-sans text-xs text-foreground"
  }
});

const PLATFORM_OPTIONS = [
  { label: "macOS", value: "mac" },
  { label: "Windows·Linux", value: "other" }
] as const satisfies readonly { readonly label: string; readonly value: KeyPlatform }[];

/** Every shortcut from the registry, grouped, with keys for the chosen platform. */
export function StudioShortcutSheet({ session }: { readonly session: StudioShellSession }) {
  const { isShortcutSheetOpen, setIsShortcutSheetOpen } = session;
  const styles = sheetStyles();
  const t = useMessages();
  const p = t.studioSession.palette;
  const groups = t.studioSession.shortcutGroups;
  const [platform, setPlatform] = useState<KeyPlatform>(() => detectKeyPlatform());
  const commentChord = formatChord({ key: "/", mod: true }, platform);
  const shortcuts = [...STUDIO_SHORTCUTS, ...EDITOR_SHORTCUTS];
  return (
    <DialogRoot open={isShortcutSheetOpen} onOpenChange={setIsShortcutSheetOpen}>
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup className={styles.popup()}>
            <div className={styles.header()}>
              <DialogTitle className="m-0">{p.shortcutsTitle}</DialogTitle>
              <div className="flex items-center gap-2">
                <SegmentedControl
                  aria-label={p.keyNotation}
                  size="compact"
                  options={PLATFORM_OPTIONS}
                  value={platform}
                  onValueChange={setPlatform}
                />
                <DialogClose
                  render={
                    <Button className="size-8 min-h-8" size="icon" variant="ghost" aria-label={p.closeShortcuts} />
                  }
                >
                  <StudioIcon name="close" />
                </DialogClose>
              </div>
            </div>
            <div className={styles.body()}>
              {SHORTCUT_GROUPS.map((group) => {
                const studio = shortcuts.filter((shortcut) => shortcut.group === group);
                if (studio.length === 0) return null;
                return (
                  <section className={styles.section()} key={group} aria-labelledby={`shortcut-group-${group}`}>
                    <h3 id={`shortcut-group-${group}`}>{groups[group]}</h3>
                    {group === "editor" ? <p>{p.editorNote}</p> : null}
                    <dl className={styles.list()}>
                      {studio.map((shortcut) => (
                        <div className={styles.row()} key={shortcut.id}>
                          <dt>{shortcutName(shortcut.id, t)}</dt>
                          <dd>
                            {shortcut.keys[platform].map((chord) => (
                              <kbd
                                className={styles.key()}
                                key={formatChord(chord, platform)}
                                title={chord.outsideText ? p.outsideText : undefined}
                              >
                                {formatChord(chord, platform)}
                              </kbd>
                            ))}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                );
              })}
              <p className="m-0 text-xs text-muted-foreground">{formatMessage(p.sheetNote, { chord: commentChord })}</p>
            </div>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}
