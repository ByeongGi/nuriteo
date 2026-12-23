/**
 * Vue, Svelte and Astro as their own editor languages: their grammar (project-component-grammars.ts)
 * is loaded the first time such a file opens, and Monaco's HTML worker serves tag and attribute
 * completion, hover, symbols and folding in their markup. Formatting is left to Prettier, since
 * the HTML formatter would reflow `<script>` and template syntax it does not know.
 */
import type * as Monaco from "monaco-editor";

import type { ComponentLanguage } from "@/projects/_utils/project-component-grammars.ts";

export const COMPONENT_LANGUAGES: readonly {
  readonly alias: string;
  readonly extension: string;
  readonly id: ComponentLanguage;
}[] = [
  { alias: "Vue", extension: ".vue", id: "vue" },
  { alias: "Svelte", extension: ".svelte", id: "svelte" },
  { alias: "Astro", extension: ".astro", id: "astro" }
];

let installed = false;

export function installComponentLanguages(monaco: typeof Monaco): void {
  if (installed) return;
  installed = true;
  for (const language of COMPONENT_LANGUAGES) {
    monaco.languages.register({ aliases: [language.alias], extensions: [language.extension], id: language.id });
    monaco.languages.setLanguageConfiguration(language.id, {
      autoClosingPairs: [
        { close: "}", open: "{" },
        { close: "]", open: "[" },
        { close: ")", open: "(" },
        { close: '"', open: '"' },
        { close: "'", open: "'" },
        { close: "-->", notIn: ["comment", "string"], open: "<!--" }
      ],
      brackets: [
        ["<!--", "-->"],
        ["{", "}"],
        ["(", ")"],
        ["[", "]"]
      ],
      comments: { blockComment: ["<!--", "-->"] },
      surroundingPairs: [
        { close: '"', open: '"' },
        { close: "'", open: "'" },
        { close: "}", open: "{" },
        { close: ">", open: "<" }
      ],
      wordPattern: /(-?\d*\.\d\w*)|([^`~!@$^&*()=+[{\]}\\|;:'",.<>/\s]+)/gu
    });
    monaco.languages.registerTokensProviderFactory(language.id, {
      create: async () =>
        (await import("@/projects/_utils/project-component-grammars.ts")).componentGrammar(language.id)
    });
    monaco.html.registerHTMLLanguageService(
      language.id,
      {},
      {
        colors: true,
        completionItems: true,
        diagnostics: false,
        documentFormattingEdits: false,
        documentHighlights: true,
        documentRangeFormattingEdits: false,
        documentSymbols: true,
        foldingRanges: true,
        hovers: true,
        links: true,
        rename: true,
        selectionRanges: true
      }
    );
  }
}
