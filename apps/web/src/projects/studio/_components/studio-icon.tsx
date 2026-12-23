import type { ReactNode } from "react";

const STROKE_PATHS = {
  ai: (
    <>
      <path d="M7 2.5 8.3 6l3.2 1.3-3.2 1.3L7 12 5.7 8.6 2.5 7.3 5.7 6z" />
      <path d="M12 2v2.5M10.75 3.25h2.5M12 10.75v2.5M10.75 12h2.5" />
    </>
  ),
  back: <path d="M13 8H3M7 4 3 8l4 4" />,
  check: <path d="m3.5 8.5 3 3 6-7" />,
  chevronDown: <path d="m4.5 6.25 3.5 3.5 3.5-3.5" />,
  chevronRight: <path d="m6.25 4.5 3.5 3.5-3.5 3.5" />,
  clear: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="m4.25 4.25 7.5 7.5" />
    </>
  ),
  command: (
    <path d="M5.5 5.5h5v5h-5zM5.5 5.5V4a1.5 1.5 0 1 0-1.5 1.5zM10.5 5.5V4A1.5 1.5 0 1 1 12 5.5zM5.5 10.5V12A1.5 1.5 0 1 1 4 10.5zM10.5 10.5V12a1.5 1.5 0 1 0 1.5-1.5z" />
  ),
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  code: <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />,
  download: <path d="M8 2.5v8M4.75 7.25 8 10.5l3.25-3.25M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.25" />
      <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </>
  ),
  device: (
    <>
      <rect x="4.5" y="1.75" width="7" height="12.5" rx="1.25" />
      <path d="M7.25 11.75h1.5" />
    </>
  ),
  error: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 5v3.5M8 10.9v.1" />
    </>
  ),
  external: <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />,
  globe: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M2.25 8h11.5M8 2.25c1.6 1.6 2.4 3.5 2.4 5.75S9.6 12.15 8 13.75C6.4 12.15 5.6 10.25 5.6 8S6.4 3.85 8 2.25Z" />
    </>
  ),
  files: (
    <>
      <path d="M5.5 2.5h4l3 3v6h-7z" />
      <path d="M9.5 2.5v3h3M10.5 13.5h-7v-8" />
    </>
  ),
  focus: <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />,
  folder: <path d="M2 4a1 1 0 0 1 1-1h3.25l1.5 1.75H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />,
  help: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M6.4 6.3a1.65 1.65 0 1 1 2.35 1.5c-.5.24-.75.6-.75 1.1v.3M8 11.1v.1" />
    </>
  ),
  format: <path d="M2.5 3.5h11M5.5 6.5h8M5.5 9.5h8M2.5 12.5h11" />,
  forward: <path d="M3 8h10M9 4l4 4-4 4" />,
  keyboard: (
    <>
      <rect x="1.75" y="4" width="12.5" height="8" rx="1.25" />
      <path d="M4.5 6.5h.01M7 6.5h.01M9.5 6.5h.01M12 6.5h.01M5.5 9.5h5" />
    </>
  ),
  more: <path d="M3.5 8v.01M8 8v.01M12.5 8v.01" strokeWidth="2" />,
  newFile: (
    <>
      <path d="M8.5 2.5h-5v11h4M8.5 2.5l3.5 3.5v1.5M8.5 2.5V6H12" />
      <path d="M11.5 9.5v4M9.5 11.5h4" />
    </>
  ),
  newFolder: (
    <>
      <path d="M7.5 13H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h3.25l1.5 1.75H13a1 1 0 0 1 1 1v2" />
      <path d="M11.75 9.5v4M9.75 11.5h4" />
    </>
  ),
  panelBottom: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M2 9.5h12" />
    </>
  ),
  panelRight: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M9.5 2.5v11" />
    </>
  ),
  play: <path d="M5 3.25v9.5L12.5 8z" />,
  plus: <path d="M8 3v10M3 8h10" />,
  power: <path d="M8 2v5.5M4.6 4.1a5.25 5.25 0 1 0 6.8 0" />,
  refresh: <path d="M13 8a5 5 0 1 1-1.5-3.55L13 6M13 2.75V6H9.75" />,
  rename: <path d="m10.5 3 2.5 2.5-7.25 7.25L3 13l.25-2.75zM9 4.5 11.5 7" />,
  rotate: (
    <>
      <path d="M2.75 8a5.25 5.25 0 0 1 9-3.7L13 5.5" />
      <path d="M13 2.5v3h-3M13.25 8a5.25 5.25 0 0 1-9 3.7L3 10.5M3 13.5v-3h3" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.25 3.25" />
    </>
  ),
  split: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M8 2.5v11" />
    </>
  ),
  terminal: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="m4.75 6.25 2 1.75-2 1.75M8.5 10.25h2.75" />
    </>
  ),
  trash: <path d="M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.6 9h6.8l.6-9M6.75 7v4M9.25 7v4" />,
  upload: <path d="M8 10.5v-8M4.75 5.75 8 2.5l3.25 3.25M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2" />,
  warning: <path d="M8 2.5 14 13H2zM8 6.5V9.5M8 11.2v.1" />
} satisfies Record<string, ReactNode>;

export type StudioIconName = keyof typeof STROKE_PATHS;

const FILE_TYPES = {
  config: {
    className: "text-subtle-foreground",
    path: (
      <>
        <path d="M2.5 5h5M11 5h2.5M2.5 11H5M8.5 11h5" />
        <circle cx="9.25" cy="5" r="1.75" />
        <circle cx="6.75" cy="11" r="1.75" />
      </>
    )
  },
  file: { className: "text-subtle-foreground", path: <path d="M9 2H4v12h8V5zM9 2v3h3M6 8h4M6 10.5h4" /> },
  html: { className: "text-danger", path: <path d="M5 5 2 8l3 3M11 5l3 3-3 3M9.25 3.5l-2.5 9" /> },
  image: {
    className: "text-success",
    path: (
      <>
        <rect x="2" y="3" width="12" height="10" rx="1.25" />
        <circle cx="5.75" cy="6.25" r="1" />
        <path d="m2.5 12 4-3.5 2 1.5 2.5-3 3 3.5" />
      </>
    )
  },
  javascript: {
    className: "text-warning",
    path: (
      <>
        <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="1.5" />
        <path d="M6.5 7v3.9c0 1.2-2 1.3-2.4.2M12 7.5c-.6-.8-2.9-.7-2.9.6 0 1.5 3 .9 3 2.5 0 1.5-2.5 1.5-3.1.4" />
      </>
    )
  },
  json: {
    className: "text-warning",
    path: <path d="M6 2.5c-3 0-.5 5-3.5 5.5C5.5 8.5 3 13.5 6 13.5M10 2.5c3 0 .5 5 3.5 5.5-3 .5-.5 5.5-3.5 5.5" />
  },
  lock: {
    className: "text-subtle-foreground",
    path: (
      <>
        <rect x="3" y="7" width="10" height="7" rx="1.25" />
        <path d="M5 7V5a3 3 0 0 1 6 0v2M8 9.75v1.5" />
      </>
    )
  },
  markdown: {
    className: "text-info",
    path: <path d="M2 11.5v-7l2.75 3 2.75-3v7M11.5 4.5v6.75M9.25 9l2.25 2.5L13.75 9" />
  },
  react: {
    className: "text-info",
    path: (
      <>
        <circle cx="8" cy="8" r=".9" fill="currentColor" />
        <ellipse cx="8" cy="8" rx="6.25" ry="2.4" />
        <ellipse cx="8" cy="8" rx="6.25" ry="2.4" transform="rotate(60 8 8)" />
        <ellipse cx="8" cy="8" rx="6.25" ry="2.4" transform="rotate(120 8 8)" />
      </>
    )
  },
  style: {
    className: "text-primary",
    path: <path d="M8 2c2.75 3 4.25 5 4.25 7.25a4.25 4.25 0 0 1-8.5 0C3.75 7 5.25 5 8 2ZM6 9.5A2 2 0 0 0 8 11.5" />
  },
  typescript: {
    className: "text-primary",
    path: (
      <>
        <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="1.5" />
        <path d="M4 7h3.6M5.8 7v5M12 7.5c-.6-.8-2.9-.7-2.9.6 0 1.5 3 .9 3 2.5 0 1.5-2.5 1.5-3.1.4" />
      </>
    )
  }
} satisfies Record<string, { readonly className: string; readonly path: ReactNode }>;

type FileType = keyof typeof FILE_TYPES;

const FILE_TYPE_BY_EXTENSION: Readonly<Record<string, FileType>> = {
  avif: "image",
  cjs: "javascript",
  css: "style",
  cts: "typescript",
  gif: "image",
  html: "html",
  ico: "image",
  ini: "config",
  jpeg: "image",
  jpg: "image",
  js: "javascript",
  json: "json",
  jsonc: "json",
  jsx: "react",
  less: "style",
  lock: "lock",
  md: "markdown",
  mdx: "markdown",
  mjs: "javascript",
  mts: "typescript",
  png: "image",
  scss: "style",
  svg: "image",
  toml: "config",
  ts: "typescript",
  tsx: "react",
  webp: "image",
  yaml: "config",
  yml: "config"
};
const LOCK_FILE_NAMES = new Set(["npm-shrinkwrap.json", "package-lock.json", "pnpm-lock.yaml"]);

function fileTypeForPath(path: string): FileType {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  if (LOCK_FILE_NAMES.has(name)) return "lock";
  if (name.startsWith(".")) return "config";
  return FILE_TYPE_BY_EXTENSION[name.split(".").at(-1) ?? ""] ?? "file";
}

function IconFrame({ children, className }: Readonly<{ children: ReactNode; className: string }>) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.3"
      viewBox="0 0 16 16"
    >
      {children}
    </svg>
  );
}

export function StudioIcon({
  className = "size-4 shrink-0",
  name
}: Readonly<{ className?: string; name: StudioIconName }>) {
  return <IconFrame className={className}>{STROKE_PATHS[name]}</IconFrame>;
}

export function StudioFileIcon({ path }: Readonly<{ path: string }>) {
  const type = FILE_TYPES[fileTypeForPath(path)];
  return <IconFrame className={`size-4 shrink-0 ${type.className}`}>{type.path}</IconFrame>;
}
