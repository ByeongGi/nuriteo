import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { formatMessage } from "../../src/i18n/format.ts";
import {
  DEFAULT_LOCALE,
  localeCookie,
  negotiateLocale,
  parseLocale,
  parseLocaleFallback,
  resolveLocale
} from "../../src/i18n/locale.ts";
import { en } from "../../src/i18n/messages/en.ts";
import { ko } from "../../src/i18n/messages/ko.ts";
import { localizeSource } from "./localized-source.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

testDictionaryParity();
testLocaleResolution();
testFormatting();
testLocalizedSource();
testRootLayoutFollowsLocale();
await testRendering();

function testDictionaryParity(): void {
  const koLeaves = leaves(ko);
  const enLeaves = leaves(en);
  assert.deepEqual([...enLeaves.keys()].sort(), [...koLeaves.keys()].sort(), "ko and en have the same keys");
  for (const [key, koText] of koLeaves) {
    const enText = enLeaves.get(key) ?? "";
    assert.ok(koText.trim().length > 0, `ko.${key} is not empty`);
    assert.ok(enText.trim().length > 0, `en.${key} is not empty`);
    assert.deepEqual(placeholders(enText), placeholders(koText), `en.${key} fills the same placeholders as ko.${key}`);
    assert.doesNotMatch(enText, /[\uac00-\ud7a3]/u, `en.${key} has no Korean left in it`);
  }
}

function testLocaleResolution(): void {
  assert.equal(DEFAULT_LOCALE, "ko");
  assert.equal(parseLocale("en"), "en");
  assert.equal(parseLocale("EN"), undefined, "cookie values are written lower-case");
  assert.equal(parseLocale("fr"), undefined);
  assert.equal(parseLocale(undefined), undefined);

  assert.equal(negotiateLocale("en-US,en;q=0.9,ko;q=0.8"), "en");
  assert.equal(negotiateLocale("ko-KR,ko;q=0.9,en-US;q=0.8"), "ko");
  assert.equal(
    negotiateLocale("fr-FR,fr;q=0.9,ko;q=0.5,en;q=0.4"),
    "ko",
    "the first supported language by quality wins"
  );
  assert.equal(negotiateLocale("en;q=0.2, ko;q=0.7"), "ko", "quality outranks order");
  assert.equal(negotiateLocale("ko;q=0, en"), "en", "q=0 means not acceptable");
  assert.equal(negotiateLocale("fr, de"), undefined);
  assert.equal(negotiateLocale("*"), undefined);
  assert.equal(negotiateLocale(""), undefined);
  assert.equal(negotiateLocale(null), undefined);

  assert.equal(parseLocaleFallback(undefined), "ko");
  assert.equal(parseLocaleFallback(" Browser "), "browser");
  assert.equal(parseLocaleFallback("en"), "en");
  assert.equal(parseLocaleFallback("ja"), "ko", "an unknown instance default stays Korean");

  // Without opting in, the browser's language does not switch the UI (headless Chromium sends en-US).
  assert.equal(resolveLocale({ acceptLanguage: "en-US,en;q=0.9" }), "ko");
  assert.equal(resolveLocale({ acceptLanguage: "en-US,en;q=0.9", fallback: "browser" }), "en");
  assert.equal(resolveLocale({ acceptLanguage: "fr", fallback: "browser" }), "ko");
  assert.equal(
    resolveLocale({ acceptLanguage: "ko", fallback: "en" }),
    "en",
    "a fixed instance default ignores the browser"
  );
  // The account's choice beats everything else.
  assert.equal(resolveLocale({ acceptLanguage: "en-US", cookie: "ko", fallback: "browser" }), "ko");
  assert.equal(resolveLocale({ acceptLanguage: "ko-KR", cookie: "en", fallback: "ko" }), "en");
  assert.equal(
    resolveLocale({ acceptLanguage: "en-US", cookie: "xx", fallback: "browser" }),
    "en",
    "a forged cookie is ignored"
  );

  assert.equal(localeCookie("en"), "nuriteo-locale=en; Path=/; Max-Age=31536000; SameSite=Lax");
}

function testFormatting(): void {
  assert.equal(formatMessage(en.shell.unreadNotifications, { count: 3 }), "Unread notifications: 3");
  assert.equal(
    formatMessage(ko.workspaceSwitcher.triggerLabel, { kind: "개인 워크스페이스", name: "나" }),
    "나 개인 워크스페이스, 워크스페이스 전환"
  );
  assert.equal(formatMessage("{a} and {missing}", { a: 1 }), "1 and {missing}", "a missing value stays visible");
}

function testLocalizedSource(): void {
  assert.equal(localizeSource("<p>{t.shell.menu}</p>"), "<p>메뉴</p>");
  assert.equal(localizeSource("label={t.signIn.email}"), 'label="이메일"');
  assert.equal(
    localizeSource("const h = t.studio.header;\n<span>{h.preview}</span>"),
    "const h = t.studio.header;\n<span>미리보기</span>"
  );
  assert.equal(
    localizeSource("formatMessage(t.shell.unreadNotifications, x)"),
    'formatMessage("읽지 않은 알림 {count}개", x)'
  );
  assert.equal(localizeSource("{t.shell.notAKey}"), "{t.shell.notAKey}");
}

function testRootLayoutFollowsLocale(): void {
  const layout = fs.readFileSync(path.join(webRoot, "src/app/layout.tsx"), "utf8");
  assert.match(layout, /<html lang=\{locale\}/u, "<html lang> follows the resolved locale");
  assert.match(
    layout,
    /<Providers locale=\{locale\} messages=\{t\}>/u,
    "the client tree gets only the request's dictionary"
  );
  const provider = fs.readFileSync(path.join(webRoot, "src/i18n/i18n-provider.tsx"), "utf8");
  assert.doesNotMatch(provider, /messages\/en\.ts/u, "client bundles do not import the English dictionary");
}

async function testRendering(): Promise<void> {
  const outdir = path.join(webRoot, "node_modules/.cache/nuriteo-i18n-render");
  const outfile = path.join(outdir, "render.cjs");
  fs.mkdirSync(outdir, { recursive: true });
  await build({
    bundle: true,
    entryPoints: [path.join(webRoot, "test/fixtures/i18n-render.tsx")],
    // Next's subpath imports (next/link) only resolve from CommonJS.
    format: "cjs",
    jsx: "automatic",
    logLevel: "silent",
    outfile,
    packages: "external",
    platform: "node",
    target: "node22",
    tsconfig: path.join(webRoot, "tsconfig.json")
  });
  const result = spawnSync(process.execPath, [outfile], { cwd: webRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const markup = JSON.parse(result.stdout) as Record<"en" | "fallback" | "ko", string>;

  assert.match(markup.en, /This page couldn&#x27;t load/u);
  assert.match(markup.en, />Try again</u);
  assert.match(markup.en, /Share this with your administrator\. Error ID <code>ref-123<\/code>/u);
  assert.match(markup.en, /Page not found/u);
  assert.match(markup.en, /Starter template/u);
  assert.match(markup.en, /Recommended/u);
  assert.match(markup.en, /aria-label="NURITEO home"/u);
  assert.doesNotMatch(markup.en, /[\uac00-\ud7a3]/u, "nothing Korean is left in the English render");

  assert.match(markup.ko, /화면을 불러오지 못했습니다/u);
  assert.match(markup.ko, />다시 시도</u);
  assert.match(markup.ko, /시작 템플릿/u);
  assert.match(markup.fallback, /화면을 불러오지 못했습니다/u, "without a provider the Korean source text shows");
}

function leaves(value: unknown, prefix = ""): Map<string, string> {
  const found = new Map<string, string>();
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const name = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof child === "string") found.set(name, child);
    else for (const [leaf, text] of leaves(child, name)) found.set(leaf, text);
  }
  return found;
}

function placeholders(text: string): readonly string[] {
  return [...text.matchAll(/\{(\w+)\}/gu)].map((match) => match[1] ?? "").sort();
}
