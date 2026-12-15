import { packageNamesFromManifest } from "@/projects/_utils/project-typescript-options.ts";

/**
 * Untyped stand-ins: any JSX element until React's types are there, and each dependency as `any`
 * unless its declarations are. An exact `declare module "x"` wins over the file resolution finds,
 * so a typed package keeps only `x/*`, which applies just where resolution finds nothing.
 */
export function workspaceDeclarations(manifestText: string | undefined, typed: ReadonlySet<string>): string {
  const moduleNames = packageNamesFromManifest(manifestText);
  const declarations = [
    ...(typed.has("react") ? [] : ["declare namespace JSX {", "  interface IntrinsicElements { [elementName: string]: any; }", "}"]),
    ...["css", "less", "scss", "sass", "svg", "png", "jpg", "jpeg", "gif", "webp"].map((extension) => `declare module \"*.${extension}\";`)
  ];
  for (const moduleName of moduleNames) {
    if (!typed.has(moduleName)) declarations.push(`declare module ${JSON.stringify(moduleName)};`);
    declarations.push(`declare module ${JSON.stringify(`${moduleName}/*`)};`);
  }
  return `${declarations.join("\n")}\n`;
}
