import path from "node:path";

import type { NextConfig } from "next";

/**
 * The editor's ESLint worker bundles @typescript-eslint/parser, whose type-aware code paths (never
 * taken there: it parses without a project) import Node's file system. In the browser bundle those
 * imports get an empty module and `node:` names the polyfills Next already provides.
 */
const NODE_ONLY_PACKAGES = /[\\/]node_modules[\\/](?:@typescript-eslint[\\/][^\\/]+|fdir|tinyglobby)[\\/]/u;
const NODE_FILE_SYSTEM = /^(?:node:)?fs(?:\/promises)?$/u;
const NODE_SCHEME = /^node:/u;
const EMPTY_MODULE = "data:text/javascript,export default {};";

/**
 * Editor packages that resolve badly in the browser build: monaco-vim imports Monaco by file paths
 * that monaco-editor's `exports` map does not list and monaco-emacs `require`s Monaco (whose
 * `require` entry is the separate AMD build): both get the ESM files the editor itself uses. The
 * language server packages export their browser entries only under the `browser` condition, which
 * the YAML language server's worker and those packages resolve with.
 * The YAML language server's Prettier formatter is off (the editor's Prettier formats YAML), so its
 * worker gets a stub instead of another copy of Prettier.
 */
const EDITOR_FILE_ALIASES = {
  "monaco-editor$": "node_modules/monaco-editor/esm/vs/index.js",
  "monaco-editor/esm/vs/editor/common/commands/shiftCommand$":
    "node_modules/monaco-editor/esm/vs/editor/common/commands/shiftCommand.js",
  "monaco-editor/esm/vs/editor/editor.api$": "node_modules/monaco-editor/esm/vs/editor/editor.api.js"
};
const LANGUAGE_SERVER_MODULES =
  /(?:[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?vscode-(?:jsonrpc|languageserver(?:-protocol)?)[\\/]|[\\/]project-yaml\.worker\.ts$)/u;
const YAML_SERVER_PRETTIER = /^prettier\/(?:standalone|plugins\/(?:estree|yaml))$/u;
const YAML_SERVER_PACKAGE = /[\\/]yaml-language-server[\\/]/u;
const YAML_SERVER_PRETTIER_STUB = "src/projects/_utils/project-yaml-prettier-stub.ts";

/**
 * Digits in a production module id. With webpack's own five, two of the app's modules hash to the
 * same id, and which one keeps it follows the order they were built in: the same source then gives
 * different chunks, and the reproducible image check fails.
 */
const MODULE_ID_DIGITS = 9;

const nextConfig: NextConfig = {
  distDir: process.env.NURITEO_NEXT_DIST_DIR ?? ".next",
  experimental: {
    cpus: 1,
    parallelServerBuildTraces: false,
    parallelServerCompiles: false,
    webpackBuildWorker: false
  },
  generateBuildId: async () => process.env.NURITEO_BUILD_REVISION ?? "development",
  async headers() {
    const isolationHeaders = [
      { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
      { key: "Cross-Origin-Opener-Policy", value: "same-origin" }
    ];
    return [
      { source: "/:path*", headers: isolationHeaders },
      {
        source: "/runtime/manifest.json",
        headers: [{ key: "Cache-Control", value: "no-store" }]
      },
      {
        source: "/runtime/:revision([0-9a-f]{64})/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }]
      },
      {
        source: "/runtime/:revision([0-9a-f]{64})/preview-sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache" },
          { key: "Service-Worker-Allowed", value: "/" }
        ]
      }
    ];
  },
  output: "standalone",
  poweredByHeader: false,
  reactStrictMode: true,
  // Bundle styling recipes into the server output. Leaving these ESM-only
  // packages external produces missing vendor chunks in Next standalone mode.
  transpilePackages: ["tailwind-merge", "tailwind-variants"],
  webpack(
    config: {
      context: string;
      ignoreWarnings?: unknown[];
      module: { rules: unknown[] };
      optimization: { moduleIds?: unknown };
      plugins: unknown[];
      resolve: { alias?: Record<string, unknown> };
    },
    { dev, isServer, webpack }
  ) {
    // Both compilations: the server one also bundles the client components the editor sits in.
    config.resolve.alias = {
      ...config.resolve.alias,
      ...Object.fromEntries(
        Object.entries(EDITOR_FILE_ALIASES).map(([request, file]) => [request, path.join(config.context, file)])
      )
    };
    config.module.rules.push({ resolve: { conditionNames: ["browser", "..."] }, test: LANGUAGE_SERVER_MODULES });
    const prettierStub = path.join(config.context, YAML_SERVER_PRETTIER_STUB);
    config.plugins.push(
      new webpack.NormalModuleReplacementPlugin(
        YAML_SERVER_PRETTIER,
        (resource: { context?: string; request: string }) => {
          if (YAML_SERVER_PACKAGE.test(resource.context ?? "")) resource.request = prettierStub;
        }
      )
    );
    if (!dev) {
      config.optimization.moduleIds = false;
      config.plugins.push(new webpack.ids.DeterministicModuleIdsPlugin({ maxLength: MODULE_ID_DIGITS }));
    }
    if (isServer) return config;
    // Its native-parser loader requires a computed path, which only Node's experimental backend takes.
    config.ignoreWarnings = [
      ...(config.ignoreWarnings ?? []),
      { module: /@typescript-eslint[\\/]typescript-estree[\\/]dist[\\/]nativeParserRegistry/u }
    ];
    config.plugins.push(
      new webpack.NormalModuleReplacementPlugin(
        /^(?:node:|fs$)/u,
        (resource: { context?: string; request: string }) => {
          if (!NODE_ONLY_PACKAGES.test(resource.context ?? "")) return;
          resource.request = NODE_FILE_SYSTEM.test(resource.request)
            ? EMPTY_MODULE
            : resource.request.replace(NODE_SCHEME, "");
        }
      )
    );
    return config;
  }
};

export default nextConfig;
