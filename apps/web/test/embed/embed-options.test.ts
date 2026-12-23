import assert from "node:assert/strict";

import { parseEmbedUrlOptions } from "@nuriteo/embed-sdk/options";

import {
  embedPolicy,
  embedSourceKind,
  frameHeaders,
  parseEmbedOriginSetting,
  previewFrameAncestors
} from "../../src/embed/embed-policy.ts";
import { embedIframeSnippet, embedSdkSnippet } from "../../src/embed/embed-snippet.ts";
import { embedThemeMode } from "../../src/embed/embed-theme.ts";
import { workbenchLayoutClass } from "../../src/projects/studio/_utils/studio-shell-labels.ts";

const ENV = "NURITEO_EMBED_ALLOWED_ORIGINS";

testOriginSetting();
testFrameHeaders();
testStudioUrlOptions();
testSnippets();

function testOriginSetting(): void {
  assert.deepEqual(parseEmbedOriginSetting(undefined), { kind: "any" });
  assert.deepEqual(parseEmbedOriginSetting(" * "), { kind: "any" });
  assert.deepEqual(parseEmbedOriginSetting("none"), { kind: "none" });
  assert.deepEqual(parseEmbedOriginSetting("https://docs.example.com, https://blog.example.com/"), {
    kind: "list",
    origins: ["https://docs.example.com", "https://blog.example.com"]
  });
  for (const bad of [
    "docs.example.com",
    "https://docs.example.com/path",
    "javascript:alert(1)",
    "https://a.example.com,,",
    "ftp://x.example.com"
  ]) {
    assert.deepEqual(parseEmbedOriginSetting(bad), { kind: "none" }, `${bad} fails closed`);
  }
}

function testFrameHeaders(): void {
  assert.equal(embedSourceKind("/embed/examples/abc"), "public");
  assert.equal(embedSourceKind("/embed/share/nrt_share_x"), "public");
  assert.equal(embedSourceKind("/embed/workspaces/w/projects/p"), "private");
  assert.equal(embedSourceKind("/embedded"), undefined);
  assert.equal(embedSourceKind("/workspaces/w/projects/p/studio"), undefined);

  // Every other page refuses to be framed by other sites.
  assert.deepEqual(frameHeaders("/workspaces", {}), {
    "Content-Security-Policy": "frame-ancestors 'self'",
    "X-Frame-Options": "SAMEORIGIN"
  });
  assert.deepEqual(frameHeaders("/embedded/x", {}), {
    "Content-Security-Policy": "frame-ancestors 'self'",
    "X-Frame-Options": "SAMEORIGIN"
  });

  // Default: public sources anywhere, signed-in projects only here.
  assert.equal(frameHeaders("/embed/examples/abc", {})["Content-Security-Policy"], "frame-ancestors *");
  assert.equal(frameHeaders("/embed/examples/abc", {})["Cross-Origin-Resource-Policy"], "cross-origin");
  assert.equal(frameHeaders("/embed/examples/abc", {})["X-Frame-Options"], undefined);
  assert.equal(frameHeaders("/embed/workspaces/w/projects/p", {})["Content-Security-Policy"], "frame-ancestors 'self'");
  assert.deepEqual(
    embedPolicy("private", { [ENV]: "*" }),
    { frameAncestors: "'self'", allowlist: [] },
    "a signed-in project never allows every site"
  );

  const listed = { [ENV]: "https://docs.example.com" };
  assert.equal(
    frameHeaders("/embed/examples/abc", listed)["Content-Security-Policy"],
    "frame-ancestors 'self' https://docs.example.com"
  );
  assert.equal(
    frameHeaders("/embed/workspaces/w/projects/p", listed)["Content-Security-Policy"],
    "frame-ancestors 'self' https://docs.example.com"
  );
  assert.deepEqual(embedPolicy("private", listed).allowlist, ["https://docs.example.com"]);
  assert.equal(
    frameHeaders("/embed/examples/abc", { [ENV]: "none" })["Content-Security-Policy"],
    "frame-ancestors 'self'"
  );
  assert.equal(
    frameHeaders("/embed/examples/abc", { [ENV]: "not an origin" })["Content-Security-Policy"],
    "frame-ancestors 'self'",
    "a typo fails closed"
  );

  assert.equal(previewFrameAncestors("https://app.example.com", {}), "*");
  assert.equal(previewFrameAncestors("https://app.example.com", { [ENV]: "none" }), "https://app.example.com");
  assert.equal(
    previewFrameAncestors("https://app.example.com", listed),
    "https://app.example.com https://docs.example.com"
  );
}

function testStudioUrlOptions(): void {
  assert.equal(embedThemeMode("/embed/examples/abc?theme=dark"), "dark");
  assert.equal(embedThemeMode("/embed/examples/abc?theme=purple"), undefined);
  assert.equal(embedThemeMode("/workspaces?theme=dark"), undefined, "only embeds take a theme from the URL");
  assert.equal(embedThemeMode(null), undefined);

  // The Studio route reads the same options.
  const options = parseEmbedUrlOptions(
    new URLSearchParams("file=src/App.tsx,index.html&view=preview&terminal=dev&hideExplorer=1")
  );
  assert.deepEqual(options.files, ["src/App.tsx", "index.html"]);
  assert.equal(options.terminal, true);
  assert.equal(
    workbenchLayoutClass({ editorOpen: false, focusMode: false, previewOpen: true, sidebarOpen: true }),
    "grid-cols-[minmax(0,1fr)]",
    "preview-only fills the workbench"
  );
  assert.notEqual(
    workbenchLayoutClass({ focusMode: false, previewOpen: true, sidebarOpen: true }),
    "grid-cols-[minmax(0,1fr)]"
  );
}

function testSnippets(): void {
  const iframe = embedIframeSnippet({
    origin: "https://nuriteo.example.com",
    source: { example: "abc" },
    title: '"Hello" <demo>',
    options: { openFile: ["src/a.ts", "b.ts"], view: "editor", terminal: false, clickToLoad: true }
  });
  assert.match(
    iframe,
    /^<iframe src="https:\/\/nuriteo\.example\.com\/embed\/examples\/abc\?file=src%2Fa\.ts%2Cb\.ts&amp;view=editor&amp;terminal=0&amp;ctl=1"/u
  );
  assert.match(iframe, /title="&quot;Hello&quot; &lt;demo&gt;"/u, "the title cannot break out of the attribute");
  assert.match(iframe, /height:500px/u);

  const sdk = embedSdkSnippet({
    origin: "https://nuriteo.example.com/x",
    source: { share: "nrt_share_t" },
    title: "t",
    options: { view: "both", hideExplorer: false, terminal: false }
  });
  assert.match(sdk, /import \{ embedProject \} from "@nuriteo\/embed-sdk";/u);
  assert.match(sdk, /"origin": "https:\/\/nuriteo\.example\.com"/u);
  assert.match(sdk, /"terminal": false/u, "hiding the terminal is a choice worth writing down");
  assert.doesNotMatch(sdk, /hideExplorer|"view"/u, "defaults stay out");
}

console.log("embed options ok");
