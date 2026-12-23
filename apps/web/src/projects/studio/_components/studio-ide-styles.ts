import { tv } from "tailwind-variants";

export const studioIconButtonStyles = tv({
  base: "size-8 min-h-8 shrink-0 rounded-sm text-muted-foreground hover:text-foreground aria-pressed:bg-selected aria-pressed:text-accent-foreground focus-visible:ring-offset-0 max-[48rem]:size-10 max-[48rem]:min-h-10 pointer-coarse:size-11 pointer-coarse:min-h-11"
});

export const studioBarStyles = tv({
  slots: {
    bar: "flex min-h-12 min-w-0 shrink-0 items-center gap-2 border-b border-border bg-sidebar px-2 max-[48rem]:flex-wrap max-[48rem]:gap-y-1 max-[48rem]:py-1.5",
    title:
      "m-0 min-w-0 max-w-[min(28vw,24rem)] truncate text-sm font-semibold text-foreground max-[48rem]:max-w-none max-[48rem]:flex-1",
    back: "grid size-8 shrink-0 place-items-center rounded-sm text-muted-foreground no-underline hover:bg-hover hover:text-foreground max-[48rem]:size-10 pointer-coarse:size-11"
  }
});

/** A thin drag strip for a mouse; on a touch screen a 24px strip with a visible grip, so a finger can find it. */
export const studioSplitterStyles = tv({
  base: "absolute z-20 touch-none pointer-coarse:after:absolute pointer-coarse:after:rounded-full pointer-coarse:after:bg-strong-border pointer-coarse:after:content-['']",
  variants: {
    edge: {
      left: "inset-y-0 left-[-0.25rem] w-2 cursor-col-resize max-[72rem]:hidden pointer-coarse:left-[-0.75rem] pointer-coarse:w-6 pointer-coarse:after:inset-y-[calc(50%-1.5rem)] pointer-coarse:after:left-[calc(50%-0.1875rem)] pointer-coarse:after:w-1.5",
      right:
        "inset-y-0 right-[-0.25rem] w-2 cursor-col-resize max-[72rem]:hidden pointer-coarse:right-[-0.75rem] pointer-coarse:w-6 pointer-coarse:after:inset-y-[calc(50%-1.5rem)] pointer-coarse:after:left-[calc(50%-0.1875rem)] pointer-coarse:after:w-1.5",
      top: "inset-x-0 top-[-0.25rem] h-2 cursor-row-resize pointer-coarse:top-[-0.75rem] pointer-coarse:h-6 pointer-coarse:after:inset-x-[calc(50%-1.5rem)] pointer-coarse:after:top-[calc(50%-0.1875rem)] pointer-coarse:after:h-1.5"
    }
  }
});

export const ideStyles = tv({
  slots: {
    shell: "relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-surface text-sm text-foreground",
    runState: "flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground",
    headerActions:
      "ml-auto flex min-w-0 shrink-0 items-center gap-1 max-[48rem]:w-full max-[48rem]:flex-wrap max-[48rem]:justify-end",
    saveState:
      "flex min-h-8 shrink-0 cursor-pointer whitespace-nowrap items-center gap-1.5 rounded-sm border-0 bg-transparent px-2 text-xs font-medium hover:bg-hover max-[48rem]:mr-auto max-[48rem]:min-h-10 pointer-coarse:min-h-11",
    panelToggle:
      "min-h-8 gap-1.5 px-2 text-xs text-muted-foreground aria-pressed:bg-selected aria-pressed:text-accent-foreground max-[48rem]:min-h-10 pointer-coarse:min-h-11",
    saveButton: "ml-1 min-h-8 gap-2 px-3 text-xs [&_kbd]:font-sans max-[48rem]:min-h-10 pointer-coarse:min-h-11",
    menuTrigger:
      "grid size-8 shrink-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-muted-foreground hover:bg-hover hover:text-foreground data-[popup-open]:bg-hover max-[48rem]:size-10 pointer-coarse:size-11",
    quickOpen:
      "absolute left-1/2 top-12 z-50 grid w-[min(38rem,calc(100%-2rem))] -translate-x-1/2 grid-rows-[auto_minmax(0,1fr)] overflow-hidden rounded-lg border border-border bg-raised shadow-overlay",
    quickOpenInput: "rounded-none border-0 border-b border-border bg-transparent font-mono shadow-none focus:ring-0",
    quickOpenList: "m-0 grid max-h-80 list-none overflow-auto p-1",
    quickOpenItem:
      "flex min-h-9 pointer-coarse:min-h-11 w-full items-center justify-start gap-2 rounded-sm px-2 text-left font-normal aria-[current=true]:bg-selected [&_strong]:shrink-0 [&_strong]:font-medium [&_small]:min-w-0 [&_small]:flex-1 [&_small]:truncate [&_small]:text-right [&_small]:text-xs [&_small]:text-muted-foreground",
    notice:
      "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2 text-sm [&_p]:m-0 [&_p]:min-w-0 [&_p]:flex-1 [&_p]:basis-64",
    workbench: "grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] max-[72rem]:overflow-auto",
    activity: "flex min-h-0 flex-col items-center gap-1 border-r border-border bg-sidebar py-2",
    files: "relative flex min-h-0 min-w-0 flex-col border-r border-border bg-sidebar",
    panelHeading:
      "flex min-h-10 shrink-0 items-center justify-between gap-2 pl-3 pr-1.5 pointer-coarse:flex-wrap pointer-coarse:gap-y-0",
    panelTitle: "m-0 truncate text-xs font-semibold text-foreground",
    fileActions: "ml-auto flex shrink-0 items-center",
    fileOperation:
      "grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-1 px-2 pb-2 [&_label]:col-span-full [&_label]:text-xs [&_label]:text-muted-foreground",
    sidebarInput: "min-h-8 px-2 font-mono text-xs pointer-coarse:min-h-11",
    searchArea: "grid shrink-0 gap-1.5 px-2 pb-2",
    searchRow: "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-1",
    searchOption:
      "size-8 min-h-8 pointer-coarse:size-11 pointer-coarse:min-h-11 rounded-sm p-0 font-mono text-xs text-muted-foreground aria-pressed:bg-selected aria-pressed:text-accent-foreground",
    searchCount: "m-0 text-xs text-muted-foreground",
    fileList: "min-h-0 flex-1 overflow-auto px-1.5 pb-3",
    searchResults: "m-0 grid list-none gap-px p-0",
    searchResult:
      "grid w-full grid-cols-[minmax(0,1fr)_auto] justify-normal gap-x-2 gap-y-0.5 rounded-sm px-2 py-1.5 text-left font-mono text-xs font-normal [&_strong]:truncate [&_strong]:font-medium [&_small]:text-xs [&_small]:text-muted-foreground [&_span]:col-span-full [&_span]:truncate [&_span]:text-muted-foreground",
    fileEmpty: "m-0 px-2 py-4 text-xs leading-relaxed text-muted-foreground",
    fileMore: "mt-2 min-h-8 pointer-coarse:min-h-11 w-full text-xs text-link",
    editorStack: "grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] bg-surface",
    editor: "flex min-h-0 min-w-0 flex-col",
    editorTabs: "flex min-h-10 pointer-coarse:min-h-11 min-w-0 shrink-0 items-stretch border-b border-border bg-subtle",
    editorTabList: "flex min-w-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden",
    editorTabHint: "self-center px-3 text-xs text-muted-foreground",
    editorTab:
      "flex max-w-64 shrink-0 items-center border-r border-border pr-1 text-muted-foreground [&.is-active]:bg-surface [&.is-active]:text-foreground [&.is-active]:shadow-[inset_0_2px_0_var(--n-color-action-primary)] [&.is-preview_strong]:italic",
    editorTabSelect:
      "h-full min-w-0 gap-2 rounded-none border-0 pl-3 pr-1 text-xs font-normal text-inherit hover:bg-transparent [&_strong]:truncate [&_strong]:font-normal",
    editorTabClose: "size-6 min-h-6",
    editorActions: "flex shrink-0 items-center border-l border-border px-1",
    editorBreadcrumbs:
      "flex min-h-7 min-w-0 shrink-0 items-center gap-1 overflow-x-auto px-3 font-mono text-xs text-muted-foreground",
    editorHost: "relative min-h-0 min-w-0 flex-1 overflow-hidden",
    editorPanes:
      "grid h-full min-h-0 min-w-0 grid-cols-1 divide-x divide-border data-[split=true]:grid-cols-2 max-[56rem]:data-[split=true]:grid-cols-1 max-[56rem]:data-[split=true]:grid-rows-2 max-[56rem]:data-[split=true]:divide-x-0 max-[56rem]:data-[split=true]:divide-y [&>div]:min-h-0 [&>div]:min-w-0",
    splitPane: "grid min-h-0 min-w-0 grid-rows-[2rem_minmax(0,1fr)]",
    splitPaneBar:
      "flex min-w-0 items-center justify-between gap-2 border-b border-border bg-subtle pl-3 pr-1 font-mono text-xs text-muted-foreground [&_span]:truncate",
    dirtyMark: "inline-block size-2 shrink-0 rounded-full bg-warning",
    empty:
      "grid min-h-0 flex-1 place-content-center justify-items-center gap-2 p-6 text-center text-sm text-muted-foreground [&_p]:m-0 [&_p]:max-w-md [&_p]:text-xs [&_p]:leading-relaxed [&_strong]:text-foreground",
    utility:
      "relative grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] border-l border-border bg-surface max-[72rem]:col-span-full max-[72rem]:min-h-96 max-[72rem]:border-l-0 max-[72rem]:border-t",
    preview: "flex min-h-0 min-w-0 flex-col overflow-hidden",
    previewToolbar: "flex min-h-10 shrink-0 items-center gap-1.5 border-b border-border bg-subtle px-1.5",
    previewControls: "flex shrink-0 items-center",
    previewAddress: "min-w-0 flex-1",
    previewAddressInput: "min-h-8 pointer-coarse:min-h-11 border-border px-2.5 font-mono text-xs shadow-none",
    previewFrame: "relative min-h-0 flex-1 overflow-hidden",
    previewStopped:
      "absolute inset-0 grid place-content-center justify-items-center gap-2 bg-raised/95 p-6 text-center text-sm [&_p]:m-0 [&_p]:max-w-sm [&_p]:text-xs [&_p]:leading-relaxed [&_p]:text-muted-foreground",
    recovery: "grid shrink-0 gap-2 border-b border-warning/30 bg-warning-subtle px-3 py-2 text-sm",
    recoveryItem: "flex flex-wrap items-center gap-x-3 gap-y-2 [&_p]:m-0 [&_p]:min-w-0 [&_p]:flex-1 [&_p]:basis-72",
    terminal: "relative flex min-h-0 flex-col border-t border-border bg-surface",
    terminalToolbar: "flex min-h-9 shrink-0 items-stretch justify-between gap-2 border-b border-border bg-subtle px-1",
    terminalTabs: "flex min-w-0 items-stretch overflow-x-auto overflow-y-hidden",
    terminalTab:
      "h-auto min-h-9 pointer-coarse:min-h-11 shrink-0 rounded-none border-0 px-2.5 text-xs font-normal text-muted-foreground aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-[inset_0_-2px_0_var(--n-color-action-primary)] focus-visible:ring-inset focus-visible:ring-offset-0",
    terminalActions: "flex shrink-0 items-center",
    panelBody: "min-h-0 flex-1 overflow-auto px-3 py-2 text-xs",
    panelEmpty: "m-0 py-1 text-xs text-muted-foreground",
    runtimeList:
      "m-0 grid list-none content-start p-0 [&>li]:flex [&>li]:items-center [&>li]:justify-between [&>li]:gap-4 [&>li]:border-b [&>li]:border-muted-border [&>li]:py-1.5 [&>li:last-child]:border-b-0 [&_strong]:truncate [&_strong]:font-mono [&_strong]:font-medium [&_span]:truncate [&_span]:text-muted-foreground",
    runtimeAction: "min-h-8 pointer-coarse:min-h-11 px-2.5 text-xs",
    consoleList: "m-0 grid list-none p-0 font-mono",
    consoleEntry:
      "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b border-muted-border py-1 last:border-b-0 [&_p]:m-0 [&_p]:min-w-0 [&_p]:whitespace-pre-wrap [&_p]:break-words [&_small]:font-sans [&_small]:text-xs [&_small]:text-subtle-foreground [&_pre]:col-span-full [&_pre]:m-0 [&_pre]:whitespace-pre-wrap [&_pre]:pt-1 [&_pre]:text-muted-foreground",
    problem: "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2",
    mobileTabs:
      "grid shrink-0 auto-cols-fr grid-flow-col border-t border-border bg-sidebar pb-[env(safe-area-inset-bottom)]",
    mobileTab:
      "flex min-h-14 min-w-0 flex-col items-center justify-center gap-0.5 rounded-none border-0 bg-transparent px-1 text-xs font-normal text-muted-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground aria-[current=page]:shadow-[inset_0_2px_0_var(--n-color-action-primary)] focus-visible:ring-inset focus-visible:ring-offset-0 [&_svg]:size-5",
    mobileEditToggle:
      "min-h-11 shrink-0 gap-1.5 rounded-none border-0 border-l border-border px-3 text-xs aria-pressed:bg-selected aria-pressed:text-accent-foreground",
    status:
      "flex min-h-8 min-w-0 shrink-0 items-center gap-x-3 border-t border-border bg-sidebar pl-3 pr-1.5 text-xs text-muted-foreground max-[48rem]:py-1",
    statusDraft: "flex min-w-0 items-center gap-2 truncate",
    statusFile: "ml-auto shrink-0 tabular-nums max-[48rem]:hidden",
    statusAction:
      "min-h-6 shrink-0 rounded-sm px-2 text-xs shadow-none max-[48rem]:ml-auto max-[48rem]:min-h-10 pointer-coarse:min-h-11"
  },
  variants: {
    sidebarOpen: {
      false: { files: "hidden" }
    },
    previewOpen: {
      false: { utility: "hidden" }
    },
    focus: {
      true: { activity: "hidden", files: "hidden", utility: "hidden" }
    },
    editorOpen: {
      false: { activity: "hidden", files: "hidden", editorStack: "hidden", utility: "border-l-0" }
    },
    // Phone panes fill the workbench one at a time; the bottom tab bar picks which.
    layout: {
      desktop: {},
      tablet: {},
      phone: {
        workbench: "flex flex-col max-[72rem]:overflow-hidden",
        activity: "hidden",
        files: "hidden flex-1 border-r-0",
        editorStack: "hidden flex-1",
        utility: "hidden flex-1 max-[72rem]:min-h-0 max-[72rem]:border-t-0",
        terminal: "flex-1 border-t-0",
        status: "hidden"
      }
    },
    pane: {
      editor: {},
      files: {},
      preview: {},
      terminal: {}
    }
  },
  compoundVariants: [
    { layout: "phone", pane: "files", class: { files: "flex" } },
    { layout: "phone", pane: "editor", class: { editorStack: "grid", terminal: "hidden" } },
    { layout: "phone", pane: "terminal", class: { editorStack: "grid", editor: "hidden" } },
    { layout: "phone", pane: "preview", class: { utility: "grid" } }
  ]
});

export const noticeTones = {
  danger: "border-danger/30 bg-danger-subtle text-foreground [&>svg]:text-danger",
  warning: "border-warning/30 bg-warning-subtle text-foreground [&>svg]:text-warning"
} as const;

export const runtimeDot = tv({
  base: "size-2 shrink-0 rounded-full",
  variants: {
    tone: {
      neutral: "bg-subtle-foreground",
      progress: "animate-pulse bg-warning motion-reduce:animate-none",
      success: "bg-success",
      danger: "bg-danger"
    }
  }
});
