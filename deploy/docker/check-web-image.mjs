import assert from "node:assert/strict";
import fs from "node:fs";

const dockerfilePath = "deploy/docker/web.Dockerfile";
const ignorePath = `${dockerfilePath}.dockerignore`;
const dockerfile = fs.readFileSync(dockerfilePath, "utf8");

validateDockerfile(dockerfile);
validateBuildContext();
verifyDriftDetection();

console.log("web image contract ok (pinned standalone build, non-root distroless runtime, allowlisted context)");

function validateDockerfile(source) {
  const instructions = source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const fromInstructions = instructions.filter((line) => line.startsWith("FROM "));

  assert.deepEqual(fromInstructions, [
    "FROM docker.io/library/node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS dependencies",
    "FROM dependencies AS builder",
    "FROM docker.io/library/rust:1.97.1-slim-bookworm@sha256:2775a09d208ff0d7c1f50490c45b62db929e87ba1dcbc3f2132ac71a704bcdd3 AS kernel-wasm",
    "FROM dependencies AS builder-virtual-kernel",
    "FROM builder AS web-build-0",
    "FROM builder-virtual-kernel AS web-build-1",
    "FROM web-build-${NURITEO_VIRTUAL_KERNEL} AS web-build",
    "FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661 AS runtime"
  ]);
  // The kernel build is opt-in: the default build argument selects the plain builder unchanged.
  assert(instructions.includes("ARG NURITEO_VIRTUAL_KERNEL=0"), "the virtual kernel build argument must default to 0");
  assert.equal(
    instructions.indexOf("ARG NURITEO_VIRTUAL_KERNEL=0"),
    0,
    "the virtual kernel build argument must be declared before the first stage so FROM can use it"
  );
  const builderStart = instructions.indexOf(fromInstructions[1]);
  assert.deepEqual(
    instructions
      .slice(builderStart + 1, instructions.indexOf(fromInstructions[2]))
      .filter((line) => line.includes("NURITEO_VIRTUAL_KERNEL")),
    [],
    "the default builder must not see the virtual kernel flag"
  );
  assert.match(
    source,
    /RUN NURITEO_VIRTUAL_KERNEL=1 NURITEO_KERNEL_WASM_PREBUILT=1 pnpm --filter @nuriteo\/web build\s*\\/u,
    "the virtual kernel builder must build Web with the kernel's runtime assets from the compiled wasm"
  );
  assert(
    instructions.includes("RUN pnpm install --frozen-lockfile --filter @nuriteo/web..."),
    "web dependencies must use the frozen root lockfile"
  );
  assert.match(source, /RUN pnpm --filter @nuriteo\/web build\s*\\/u, "builder must run the Web production build");
  assert(
    instructions.includes("COPY packages/api-client/package.json packages/api-client/package.json") &&
      instructions.includes("COPY packages/api-client packages/api-client"),
    "the Web image must include its workspace API client dependency"
  );
  const webPackage = JSON.parse(fs.readFileSync("apps/web/package.json", "utf8"));
  // Every workspace package the Web build reads, by dependency or by path, in both builders.
  const workspacePackages = Object.entries(webPackage.dependencies)
    .filter(([, range]) => range.startsWith("workspace:"))
    .map(([name]) => `packages/${name.replace("@nuriteo/", "")}`);
  for (const [stage, next] of [
    [1, 2],
    [3, 4]
  ]) {
    const copies = instructions.slice(
      instructions.indexOf(fromInstructions[stage]),
      instructions.indexOf(fromInstructions[next])
    );
    for (const directory of [
      ...workspacePackages,
      "packages/node-layer",
      "packages/module-loader",
      "packages/process-runtime"
    ]) {
      assert(copies.includes(`COPY ${directory} ${directory}`), `${fromInstructions[stage]} must copy ${directory}`);
    }
  }
  assert.equal(webPackage.dependencies["qrcode-generator"], "2.0.4", "MFA QR encoding must use qrcode-generator");

  const runtimeStart = instructions.indexOf(fromInstructions[7]);
  const runtimeInstructions = instructions.slice(runtimeStart + 1);
  const requiredRuntimeInstructions = [
    "ARG BUILD_VERSION=dev",
    "ARG BUILD_REVISION=unknown",
    "ARG BUILD_CREATED=1970-01-01T00:00:00Z",
    'LABEL org.opencontainers.image.title="NURITEO Web" \\',
    'org.opencontainers.image.version="${BUILD_VERSION}" \\',
    'org.opencontainers.image.revision="${BUILD_REVISION}" \\',
    'org.opencontainers.image.created="${BUILD_CREATED}" \\',
    'org.opencontainers.image.licenses="Apache-2.0"',
    "WORKDIR /app",
    "ENV NODE_ENV=production",
    "ENV HOSTNAME=0.0.0.0",
    "ENV PORT=3000",
    "ENV NEXT_TELEMETRY_DISABLED=1",
    "COPY --from=web-build --chown=65532:65532 /workspace/apps/web/.next/standalone ./",
    "COPY --from=web-build --chown=65532:65532 /workspace/apps/web/.next/static ./apps/web/.next/static",
    "COPY --from=web-build --chown=65532:65532 /workspace/apps/web/public ./apps/web/public",
    "USER 65532:65532",
    "EXPOSE 3000",
    'ENTRYPOINT ["/nodejs/bin/node", "apps/web/server.js"]'
  ];
  assert.deepEqual(runtimeInstructions, requiredRuntimeInstructions);

  assert(!instructions.some((line) => line.startsWith("ADD ")), "ADD is not allowed");
  assert(!instructions.some((line) => /^COPY\s+\.\s/u.test(line)), "the repository root must not be copied wholesale");
  assert.doesNotMatch(
    source,
    /(?:ARG|ENV)\s+(?:NEXT_PUBLIC_|NURITEO_INTERNAL_API_URL)/u,
    "internal runtime configuration must not become a build argument or public bundle value"
  );
}

function validateBuildContext() {
  const ignoreRules = fs
    .readFileSync(ignorePath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const expectedIgnoreRules = [
    "**",
    "!package.json",
    "!pnpm-lock.yaml",
    "!pnpm-workspace.yaml",
    "!tsconfig.base.json",
    "!apps/",
    "!apps/web/",
    "!apps/web/package.json",
    "!apps/web/next.config.ts",
    "!apps/web/next-env.d.ts",
    "!apps/web/postcss.config.mjs",
    "!apps/web/tsconfig.json",
    "!apps/web/public/",
    "!apps/web/public/**",
    "!apps/web/src/",
    "!apps/web/src/**",
    "!apps/web/tooling/",
    "!apps/web/tooling/**",
    "!packages/workspace-runtime/assets/",
    "!packages/workspace-runtime/assets/preview-sw.js",
    "!packages/workspace-runtime/assets/runtime/",
    "!packages/workspace-runtime/assets/runtime/**",
    "!packages/workspace-runtime/assets/vendor/",
    "!packages/workspace-runtime/assets/vendor/next-cli-15.5.26.mjs",
    "!packages/workspace-runtime/assets/vendor/vite-8.2.0/",
    "!packages/workspace-runtime/assets/vendor/vite-8.2.0/**",
    "!packages/",
    "!packages/api-client/",
    "!packages/api-client/package.json",
    "!packages/api-client/tsconfig.json",
    "!packages/api-client/src/",
    "!packages/api-client/src/**",
    "!packages/browser-host/",
    "!packages/browser-host/**",
    "!packages/embed-sdk/",
    "!packages/embed-sdk/**",
    "!packages/node-runtime/",
    "!packages/node-runtime/**",
    "!packages/preview/",
    "!packages/preview/**",
    "!packages/workspace-runtime/",
    "!packages/workspace-runtime/**",
    "!packages/protocol/",
    "!packages/protocol/**",
    "!packages/workers/",
    "!packages/workers/**",
    "!Cargo.toml",
    "!Cargo.lock",
    "!rust-toolchain.toml",
    "!crates/",
    "!crates/**",
    "!packages/node-layer/",
    "!packages/node-layer/**",
    "packages/node-layer/dist/",
    "!packages/module-loader/",
    "!packages/module-loader/**",
    "!packages/process-runtime/",
    "!packages/process-runtime/**"
  ];
  assert.deepEqual(ignoreRules, expectedIgnoreRules);

  for (const requiredPath of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "apps/web/package.json",
    "apps/web/next.config.ts",
    "apps/web/src",
    "packages/api-client/package.json",
    "packages/api-client/src"
  ]) {
    assert(fs.existsSync(requiredPath), `missing build input: ${requiredPath}`);
  }
  assert(
    !fs.existsSync("apps/web/public") || dockerfile.includes("/workspace/apps/web/public"),
    "a Web public directory must be copied explicitly into the standalone application"
  );
}

function verifyDriftDetection() {
  const mutations = [
    dockerfile.replace("@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214", ""),
    dockerfile.replace("/workspace/apps/web/.next/static", "/workspace/apps/web/.next/cache"),
    dockerfile.replace("USER 65532:65532", "USER root"),
    dockerfile.replace("COPY packages/embed-sdk packages/embed-sdk\n", ""),
    dockerfile.replace("COPY packages/process-runtime packages/process-runtime\n", ""),
    dockerfile.replace("ARG NURITEO_VIRTUAL_KERNEL=0", "ARG NURITEO_VIRTUAL_KERNEL=1"),
    dockerfile.replace('ENTRYPOINT ["/nodejs/bin/node", "apps/web/server.js"]', 'ENTRYPOINT ["npm", "start"]')
  ];

  for (const [index, mutation] of mutations.entries()) {
    assert.throws(() => validateDockerfile(mutation), `drift mutation ${index + 1} was not rejected`);
  }
}
