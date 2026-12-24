# 1 builds the virtual kernel's runtime assets into the image, for NURITEO_VIRTUAL_KERNEL=1 at run
# time (deploy/compose/README.md, "Virtual kernel runtime origin"). The default 0 builds exactly the
# image it always built: the kernel stages below are skipped.
ARG NURITEO_VIRTUAL_KERNEL=0

FROM docker.io/library/node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS dependencies

ARG NURITEO_SOURCE_DATE_EPOCH=0
ARG BUILD_REVISION=unknown

WORKDIR /workspace

ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
ENV NEXT_TELEMETRY_DISABLED=1
ENV SOURCE_DATE_EPOCH=${NURITEO_SOURCE_DATE_EPOCH}
ENV NURITEO_BUILD_REVISION=${BUILD_REVISION}

RUN npm install --global --no-fund --no-audit pnpm@12.30.1 && rm -rf /root/.npm

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/api-client/package.json packages/api-client/package.json
COPY packages/browser-host/package.json packages/browser-host/package.json
COPY packages/embed-sdk/package.json packages/embed-sdk/package.json
COPY packages/node-runtime/package.json packages/node-runtime/package.json
COPY packages/preview/package.json packages/preview/package.json
COPY packages/workspace-runtime/package.json packages/workspace-runtime/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/workers/package.json packages/workers/package.json

RUN pnpm install --frozen-lockfile --filter @nuriteo/web...

FROM dependencies AS builder

COPY apps/web apps/web
COPY packages/api-client packages/api-client
COPY packages/browser-host packages/browser-host
COPY packages/embed-sdk packages/embed-sdk
COPY packages/node-runtime packages/node-runtime
COPY packages/preview packages/preview
COPY packages/workspace-runtime packages/workspace-runtime
COPY packages/protocol packages/protocol
COPY packages/workers packages/workers
# browser-host and the Web build's asset script import these by path, with the kernel off too.
COPY packages/node-layer packages/node-layer
COPY packages/module-loader packages/module-loader
COPY packages/process-runtime packages/process-runtime
COPY packages/workspace-runtime/assets/preview-sw.js packages/workspace-runtime/assets/preview-sw.js
COPY packages/workspace-runtime/assets/runtime packages/workspace-runtime/assets/runtime
COPY packages/workspace-runtime/assets/vendor/next-cli-15.5.26.mjs packages/workspace-runtime/assets/vendor/next-cli-15.5.26.mjs
COPY packages/workspace-runtime/assets/vendor/vite-8.2.0 packages/workspace-runtime/assets/vendor/vite-8.2.0

RUN pnpm --filter @nuriteo/web build \
    && find apps/web/.next -exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} +

# The kernel, compiled to wasm with the toolchain rust-toolchain.toml pins.
FROM docker.io/library/rust:1.97.1-slim-bookworm@sha256:2775a09d208ff0d7c1f50490c45b62db929e87ba1dcbc3f2132ac71a704bcdd3 AS kernel-wasm

WORKDIR /workspace

COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates crates

RUN cargo build --locked -p kernel-wasm --release --target wasm32-unknown-unknown
# The CPU emulator that runs riscv64 Linux binaries, with the flags of its own cargo configuration.
RUN cd crates/rv64-emu && cargo build --locked --release --lib

# The Web build with the kernel's runtime assets: Node's lib table, npm, the process worker and the
# kernel's workers, around the wasm the stage above compiled.
FROM dependencies AS builder-virtual-kernel

COPY packages/node-layer/package.json packages/node-layer/package.json

RUN pnpm install --frozen-lockfile --filter nuriteo --filter @nuriteo/web... --filter @nuriteo/node-layer...

COPY apps/web apps/web
COPY packages/api-client packages/api-client
COPY packages/browser-host packages/browser-host
COPY packages/embed-sdk packages/embed-sdk
COPY packages/node-runtime packages/node-runtime
COPY packages/preview packages/preview
COPY packages/workspace-runtime packages/workspace-runtime
COPY packages/protocol packages/protocol
COPY packages/workers packages/workers
COPY packages/node-layer packages/node-layer
COPY packages/module-loader packages/module-loader
COPY packages/process-runtime packages/process-runtime
COPY --from=kernel-wasm /workspace/target/wasm32-unknown-unknown/release/kernel_wasm.wasm target/wasm32-unknown-unknown/release/kernel_wasm.wasm
COPY --from=kernel-wasm /workspace/target/rv64-emu/wasm32-unknown-unknown/release/rv64_emu.wasm target/rv64-emu/wasm32-unknown-unknown/release/rv64_emu.wasm

RUN NURITEO_VIRTUAL_KERNEL=1 NURITEO_KERNEL_WASM_PREBUILT=1 pnpm --filter @nuriteo/web build \
    && find apps/web/.next apps/web/public -exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} +

FROM builder AS web-build-0
FROM builder-virtual-kernel AS web-build-1
FROM web-build-${NURITEO_VIRTUAL_KERNEL} AS web-build

FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661 AS runtime

ARG BUILD_VERSION=dev
ARG BUILD_REVISION=unknown
ARG BUILD_CREATED=1970-01-01T00:00:00Z

LABEL org.opencontainers.image.title="NURITEO Web" \
      org.opencontainers.image.version="${BUILD_VERSION}" \
      org.opencontainers.image.revision="${BUILD_REVISION}" \
      org.opencontainers.image.created="${BUILD_CREATED}" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=web-build --chown=65532:65532 /workspace/apps/web/.next/standalone ./
COPY --from=web-build --chown=65532:65532 /workspace/apps/web/.next/static ./apps/web/.next/static
COPY --from=web-build --chown=65532:65532 /workspace/apps/web/public ./apps/web/public

USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["/nodejs/bin/node", "apps/web/server.js"]
