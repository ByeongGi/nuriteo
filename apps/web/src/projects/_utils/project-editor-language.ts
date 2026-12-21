import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

const WEB_LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  astro: "astro",
  cjs: "javascript",
  css: "css",
  cts: "typescript",
  ctsx: "typescript",
  gql: "graphql",
  graphql: "graphql",
  html: "html",
  ini: "ini",
  js: "javascript",
  json: "json",
  jsonc: "json",
  jsx: "javascript",
  less: "less",
  md: "markdown",
  mdx: "mdx",
  mjs: "javascript",
  mts: "typescript",
  scss: "scss",
  svg: "xml",
  svelte: "svelte",
  ts: "typescript",
  tsx: "typescript",
  vue: "vue",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml"
};

const FRAMEWORK_LABEL_BY_EXTENSION: Readonly<Record<string, string>> = {
  astro: "Astro",
  svelte: "Svelte",
  vue: "Vue"
};

const LANGUAGE_LABEL: Readonly<Record<string, string>> = {
  astro: "Astro",
  css: "CSS",
  graphql: "GraphQL",
  html: "HTML",
  ini: "INI",
  javascript: "JavaScript",
  json: "JSON",
  less: "Less",
  markdown: "Markdown",
  mdx: "MDX",
  scss: "SCSS",
  svelte: "Svelte",
  typescript: "TypeScript",
  vue: "Vue",
  xml: "XML",
  yaml: "YAML"
};

const FILENAME_LANGUAGE: Readonly<Record<string, string>> = {
  ".babelrc": "json",
  ".editorconfig": "ini",
  ".eslintrc": "json",
  ".gitattributes": "ini",
  ".gitconfig": "ini",
  ".prettierrc": "json"
};

export function editorLanguageForPath(path: string): string {
  const fileName = path.split("/").at(-1)?.toLocaleLowerCase() ?? "";
  if (fileName === ".env" || fileName.startsWith(".env.")) return "ini";
  const namedLanguage = FILENAME_LANGUAGE[fileName];
  if (namedLanguage !== undefined) return namedLanguage;
  const extension = fileName.split(".").at(-1);
  if (extension === undefined || extension === fileName) return "plaintext";
  return WEB_LANGUAGE_BY_EXTENSION[extension] ?? "plaintext";
}

export function editorLanguageLabel(path: string | undefined, t: Pick<Messages, "projectPanels"> = ko): string {
  const plainText = t.projectPanels.editor.plainText;
  if (path === undefined) return plainText;
  const fileName = path.split("/").at(-1)?.toLocaleLowerCase() ?? "";
  const extension = fileName.split(".").at(-1);
  if (extension !== undefined && extension !== fileName) {
    const frameworkLabel = FRAMEWORK_LABEL_BY_EXTENSION[extension];
    if (frameworkLabel !== undefined) return frameworkLabel;
  }
  if (fileName === ".env" || fileName.startsWith(".env.")) return t.projectPanels.editor.environment;
  return LANGUAGE_LABEL[editorLanguageForPath(path)] ?? plainText;
}
