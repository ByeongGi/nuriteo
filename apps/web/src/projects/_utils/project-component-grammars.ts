/**
 * Monarch grammars for single-file components: Vue, Svelte and Astro. Markup is tokenized like
 * HTML; `<script>` blocks embed JavaScript or TypeScript (by `lang`), `<style>` blocks CSS, SCSS
 * or Less, and template expressions (`{{ }}` in Vue, `{ }` and `{#if}` blocks in Svelte and
 * Astro) embed JavaScript. Astro's `---` frontmatter is TypeScript. Loaded the first time such a
 * file opens (project-component-languages.ts).
 */
import type * as Monaco from "monaco-editor";

export type ComponentLanguage = "astro" | "svelte" | "vue";

type Rule = Monaco.languages.IMonarchLanguageRule;

const SCRIPT_LANG = /(lang)(\s*=\s*)(["'])(ts|typescript|tsx)(["'])/u;
const STYLE_LANGS = [
  [/(lang)(\s*=\s*)(["'])(scss|sass)(["'])/u, "scss"],
  [/(lang)(\s*=\s*)(["'])(less)(["'])/u, "less"]
] as const;

export function componentGrammar(language: ComponentLanguage): Monaco.languages.IMonarchLanguage {
  const singleBraceExpressions = language !== "vue";
  const expressionStart: Rule[] =
    language === "vue"
      ? [[/\{\{/u, { next: "@expression", nextEmbedded: "javascript", token: "delimiter.bracket" }]]
      : [
          [
            /(\{)([#:/@][\w-]*)/u,
            ["delimiter.bracket", { next: "@expression", nextEmbedded: "javascript", token: "keyword" }]
          ],
          [/\{/u, { next: "@expression", nextEmbedded: "javascript", token: "delimiter.bracket" }]
        ];
  const expressionEnd = language === "vue" ? /\}\}/u : /\}/u;
  const frontmatter: Rule[] =
    language === "astro"
      ? [[/^---\s*$/u, { next: "@frontmatter", nextEmbedded: "typescript", token: "delimiter" }]]
      : [];

  return {
    defaultToken: "",
    ignoreCase: true,
    tokenPostfix: `.${language}`,
    unicode: true,
    tokenizer: {
      root: [
        ...frontmatter,
        [/<!--/u, "comment", "@comment"],
        [/(<)(script)\b/u, ["delimiter", { next: "@scriptTag.javascript", token: "tag" }]],
        [/(<)(style)\b/u, ["delimiter", { next: "@styleTag.css", token: "tag" }]],
        [/(<)((?:[\w-]+:)?[\w.-]+)/u, ["delimiter", { next: "@tag", token: "tag" }]],
        [/(<\/)((?:[\w-]+:)?[\w.-]+)/u, ["delimiter", { next: "@tag", token: "tag" }]],
        ...expressionStart,
        [expressionEnd, "delimiter.bracket"],
        [/</u, "delimiter"],
        [singleBraceExpressions ? /[^<{}]+/u : /[^<{}]+|[{}]/u, ""]
      ],
      comment: [
        [/-->/u, "comment", "@pop"],
        [/[^-]+/u, "comment.content"],
        [/./u, "comment.content"]
      ],
      expression: [[expressionEnd, { next: "@pop", nextEmbedded: "@pop", token: "@rematch" }]],
      frontmatter: [[/^---\s*$/u, { next: "@pop", nextEmbedded: "@pop", token: "delimiter" }]],
      tag: [
        [/\/?>/u, "delimiter", "@pop"],
        ...(singleBraceExpressions
          ? [
              [/\{/u, { next: "@expression", nextEmbedded: "javascript", token: "delimiter.bracket" }] satisfies Rule,
              [/\}/u, "delimiter.bracket"] satisfies Rule
            ]
          : []),
        [/"[^"]*"/u, "attribute.value"],
        [/'[^']*'/u, "attribute.value"],
        [/[\w:@#.-]+/u, "attribute.name"],
        [/=/u, "delimiter"],
        [/[ \t\r\n]+/u, ""]
      ],
      scriptTag: [
        [
          SCRIPT_LANG,
          [
            "attribute.name",
            "delimiter",
            "attribute.value",
            "attribute.value",
            { switchTo: "@scriptTag.typescript", token: "attribute.value" }
          ]
        ],
        [/"[^"]*"/u, "attribute.value"],
        [/'[^']*'/u, "attribute.value"],
        [/[\w:-]+/u, "attribute.name"],
        [/=/u, "delimiter"],
        [/>/u, { next: "@scriptBody.$S2", nextEmbedded: "$S2", token: "delimiter" }],
        [/[ \t\r\n]+/u, ""],
        [/(<\/)(script\s*)(>)/u, ["delimiter", "tag", { next: "@pop", token: "delimiter" }]]
      ],
      scriptBody: [[/<\/script/u, { next: "@pop", nextEmbedded: "@pop", token: "@rematch" }]],
      styleTag: [
        ...STYLE_LANGS.map(([pattern, embedded]): Rule => [
          pattern,
          [
            "attribute.name",
            "delimiter",
            "attribute.value",
            "attribute.value",
            { switchTo: `@styleTag.${embedded}`, token: "attribute.value" }
          ]
        ]),
        [/"[^"]*"/u, "attribute.value"],
        [/'[^']*'/u, "attribute.value"],
        [/[\w:-]+/u, "attribute.name"],
        [/=/u, "delimiter"],
        [/>/u, { next: "@styleBody.$S2", nextEmbedded: "$S2", token: "delimiter" }],
        [/[ \t\r\n]+/u, ""],
        [/(<\/)(style\s*)(>)/u, ["delimiter", "tag", { next: "@pop", token: "delimiter" }]]
      ],
      styleBody: [[/<\/style/u, { next: "@pop", nextEmbedded: "@pop", token: "@rematch" }]]
    }
  };
}
