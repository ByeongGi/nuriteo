/**
 * Where a link written in docs/user/*.md goes in the app. Links between help pages stay inside
 * /help; links to other repository files open them on GitHub, where the repository is published.
 */

export const REPOSITORY_BLOB_URL = "https://github.com/ByeongGi/nuriteo/blob/main";
const DOCS_USER_PATH = ["docs", "user"];

export function helpPageHref(slug: string): string {
  return `/help/${encodeURIComponent(slug)}`;
}

export function resolveHelpHref(href: string): { readonly external: boolean; readonly href: string } {
  if (/^[a-z][a-z0-9+.-]*:/iu.test(href)) return { external: true, href };
  if (href.startsWith("#") || href.startsWith("/")) return { external: false, href };
  const [path = "", anchor] = href.split("#", 2);
  const hash = anchor === undefined ? "" : `#${anchor}`;
  const page = /^\.\/([A-Za-z0-9-]+)\.md$/u.exec(path);
  if (page)
    return { external: false, href: page[1] === "README" ? `/help${hash}` : `${helpPageHref(page[1] ?? "")}${hash}` };

  const segments = [...DOCS_USER_PATH];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return { external: true, href: `${REPOSITORY_BLOB_URL}/${segments.join("/")}${hash}` };
}
