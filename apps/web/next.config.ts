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
  webpack(config: { ignoreWarnings?: unknown[]; plugins: unknown[] }, { isServer, webpack }) {
    if (isServer) return config;
    // Its native-parser loader requires a computed path, which only Node's experimental backend takes.
    config.ignoreWarnings = [...(config.ignoreWarnings ?? []), { module: /@typescript-eslint[\\/]typescript-estree[\\/]dist[\\/]nativeParserRegistry/u }];
    config.plugins.push(new webpack.NormalModuleReplacementPlugin(/^(?:node:|fs$)/u, (resource: { context?: string; request: string }) => {
      if (!NODE_ONLY_PACKAGES.test(resource.context ?? "")) return;
      resource.request = NODE_FILE_SYSTEM.test(resource.request)
        ? EMPTY_MODULE
        : resource.request.replace(NODE_SCHEME, "");
    }));
    return config;
  }
};

export default nextConfig;
