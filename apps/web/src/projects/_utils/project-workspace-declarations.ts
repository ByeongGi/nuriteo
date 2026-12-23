import { packageNamesFromManifest, typePackagesFromManifest } from "@/projects/_utils/project-typescript-options.ts";

/** Stands in for a listed @types/node until it is installed: the globals and `node:` modules it brings. */
const NODE_STAND_INS = [
  'declare module "node:*";',
  "declare var process: any;",
  "declare var Buffer: any;",
  "declare var __dirname: string;",
  "declare var __filename: string;",
  "declare namespace NodeJS { type ErrnoException = any; type ProcessEnv = any; type Timeout = any; }"
];
/** The same for the global `React` namespace a listed @types/react brings. */
const REACT_STAND_IN =
  "declare namespace React { type CSSProperties = any; type ReactElement = any; type ReactNode = any; }";

/**
 * next/navigation before Next is installed: every export as `any`, except the ones that end a
 * render (`never`), so code after `notFound()` or `redirect()` is narrowed as it will be.
 */
const NEXT_NAVIGATION_STAND_IN = [
  'declare module "next/navigation" {',
  "  export function notFound(): never;",
  "  export function forbidden(): never;",
  "  export function unauthorized(): never;",
  "  export function redirect(url: string, type?: any): never;",
  "  export function permanentRedirect(url: string, type?: any): never;",
  ...[
    "useRouter",
    "usePathname",
    "useSearchParams",
    "useParams",
    "useSelectedLayoutSegment",
    "useSelectedLayoutSegments",
    "useServerInsertedHTML",
    "unstable_rethrow",
    "unstable_isUnrecognizedActionError"
  ].map((name) => `  export const ${name}: any;`),
  "  export const RedirectType: any;",
  "  export const ReadonlyURLSearchParams: any;",
  "  export type ReadonlyURLSearchParams = any;",
  "  export const ServerInsertedHTMLContext: any;",
  "}"
];

/**
 * Untyped stand-ins: any JSX element until React's types are there, and each dependency as `any`
 * unless its declarations are. An exact `declare module "x"` wins over the file resolution finds,
 * so a typed package keeps only `x/*`, which applies just where resolution finds nothing.
 * `typed` is undefined until packages are installed.
 */
export function workspaceDeclarations(
  manifestText: string | undefined,
  installed: ReadonlySet<string> | undefined
): string {
  const typed = installed ?? new Set<string>();
  const missingTypes = installed === undefined ? typePackagesFromManifest(manifestText) : [];
  const moduleNames = packageNamesFromManifest(manifestText);
  const declarations = [
    ...(missingTypes.includes("@types/node") ? NODE_STAND_INS : []),
    ...(missingTypes.includes("@types/react") ? [REACT_STAND_IN] : []),
    ...(typed.has("react")
      ? []
      : [
          "declare namespace JSX {",
          "  interface IntrinsicAttributes { key?: any; }",
          "  interface IntrinsicElements { [elementName: string]: any; }",
          "}"
        ]),
    ...["css", "less", "scss", "sass", "svg", "png", "jpg", "jpeg", "gif", "webp"].map(
      (extension) => `declare module "*.${extension}";`
    )
  ];
  if (installed === undefined && moduleNames.includes("svelte")) declarations.push('declare module "*.svelte";');
  if (installed === undefined && moduleNames.includes("next")) declarations.push(...NEXT_NAVIGATION_STAND_IN);
  for (const moduleName of moduleNames) {
    if (!typed.has(moduleName)) declarations.push(`declare module ${JSON.stringify(moduleName)};`);
    declarations.push(`declare module ${JSON.stringify(`${moduleName}/*`)};`);
  }
  return `${declarations.join("\n")}\n`;
}
