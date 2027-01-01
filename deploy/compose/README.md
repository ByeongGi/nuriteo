# Single-host Compose topology

This directory contains the official single-host topology for NURITEO. Only the Web service publishes a host port. Browser Save traffic stays on the application origin and follows `Browser -> Web -> Core -> RustFS`; Web proxies the authenticated request and Core streams the bounded body to the private bucket. Core API, PostgreSQL, and RustFS communicate through Compose DNS; the PostgreSQL and RustFS data plane uses an internal network. Bundled RustFS has no browser-facing endpoint and does not require bucket CORS.

## Required files

Set these variables to absolute paths before rendering or starting the stack:

- `NURITEO_POSTGRES_PASSWORD_FILE`: PostgreSQL application password
- `NURITEO_POSTGRES_SERVER_CERT_FILE`: PostgreSQL server certificate with `DNS:postgres`
- `NURITEO_POSTGRES_SERVER_KEY_FILE`: matching PostgreSQL private key
- `NURITEO_DATABASE_URL_FILE`: complete `postgres://` URL for Core
- `NURITEO_DATABASE_CA_FILE`: CA certificate that verifies the PostgreSQL service identity
- `NURITEO_RUSTFS_ACCESS_KEY_FILE`: non-default RustFS access key
- `NURITEO_RUSTFS_SECRET_KEY_FILE`: non-default RustFS secret key
- `NURITEO_RUSTFS_CA_FILE`: CA certificate trusted by Core
- `NURITEO_RUSTFS_TLS_DIR`: directory containing `ca.crt`, `rustfs_cert.pem`, and `rustfs_key.pem`
- `NURITEO_BOOTSTRAP_ADMIN_EMAIL`: normalized email for the first Instance Administrator
- `NURITEO_BOOTSTRAP_ADMIN_NAME`: display name for the first Instance Administrator
- `NURITEO_BOOTSTRAP_ADMIN_PASSWORD_FILE`: password file for the first Instance Administrator
- `NURITEO_EXTERNAL_URL`: canonical browser origin
- `NURITEO_PREVIEW_BASE_DOMAIN`: dedicated wildcard Preview base domain (for example `preview.example.com`)
- `NURITEO_PREVIEW_SIGNING_KEY_FILE`: file containing an independently generated 32-byte base64url key shared only by Core and Web for short-lived Preview host capabilities and privacy-preserving Preview admission proofs
- `NURITEO_MASTER_KEY_FILE`: file containing the persistent base64-encoded 32-byte Integration credential envelope key
- `NURITEO_MASTER_KEY_VERSION`: positive version of that envelope key (defaults to `1` for a new installation)

The Compose file has no credential defaults. Protect every credential and private-key file with owner-only permissions. A minimal PostgreSQL derivative copies its mounted certificate and key into a private runtime path before delegating to the upstream entrypoint with TLS enabled. The Dockerfile build context allowlists only that wrapper. The database URL, database CA, PostgreSQL identity, and RustFS credentials are mounted as Compose secrets; RustFS TLS material is mounted read-only. Core always verifies the PostgreSQL hostname and CA; this topology does not claim that PostgreSQL rejects every non-TLS client.

`NURITEO_EMBED_ALLOWED_ORIGINS` controls which sites may put `/embed/...` pages in an iframe: empty (default) lets any site embed public sources (published examples, share links, GitHub cards) while signed-in projects embed only on this instance; `none` refuses every other site; a comma-separated list of exact origins (`https://docs.example.com,https://blog.example.com`) allows exactly those sites for every source. A malformed value fails closed to `none`. Every page outside `/embed/` answers `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`. See `docs/user/sharing.md`.

Optional settings are `NURITEO_WEB_BIND_IP` (default `127.0.0.1`), `NURITEO_WEB_PORT` (default `3000`), `NURITEO_POSTGRES_IMAGE`, `NURITEO_SERVER_IMAGE`, and `NURITEO_WEB_IMAGE`.

`NURITEO_DEFAULT_LOCALE` sets the interface language for people who have not picked one in account settings: `ko` (default), `en`, or `browser` to follow each browser's `Accept-Language` header. A language picked under 계정 설정 → 언어 is kept in a cookie and always wins.

## Persistent local development

For edit-and-refresh development, run `pnpm dev` from the repository root. PostgreSQL and RustFS run in containers and publish development-only loopback ports through `compose.dev.yaml`; Core runs natively and restarts after Rust, migration, or Cargo input changes; Web runs with Next.js HMR. The local TLS certificates include both Compose DNS identities and the loopback identity. Ctrl-C stops Core and Web while preserving the infrastructure and data for the next run. Run `pnpm dev:stack:down` when the infrastructure should also stop.

Both `pnpm dev` and `pnpm dev:stack` run the Studio on the virtual kernel (Node, npm, Vite and Next.js in the browser; see "Virtual kernel runtime origin" below). Nothing needs configuring: runtime origins live under `runtime.localhost`, which Chrome resolves to the loopback address itself and treats as another site than `127.0.0.1`, so no DNS, TLS or wildcard flag is involved, and `dev-stack.sh init` writes the runtime signing key (`runtime-signing-key`) beside the other development secrets. `pnpm dev` builds the kernel's assets before `next dev`; `pnpm dev:stack` adds `compose.virtual-kernel.yaml` and tags the Web image `localhost/nuriteo-web:dev-virtual-kernel`. Set `NURITEO_VIRTUAL_KERNEL=0` to run the shipped runtime instead (the path a deployment without the kernel uses), and `NURITEO_RUNTIME_BASE_DOMAIN` to choose another `.localhost` runtime domain. The kernel needs desktop Chrome.

The repository provides a local wrapper that keeps production Compose service boundaries while generating development-only credentials and TLS material under the ignored `.local/nuriteo-compose` directory:

```sh
pnpm dev:stack
pnpm dev:stack:status
pnpm dev:stack:credentials
pnpm dev:stack:logs
pnpm dev:stack:down
```

`dev:stack` selects Docker Compose v2 first, then Podman Compose, and finally the pinned `uvx` Podman Compose provider. It manually gates PostgreSQL, RustFS, storage initialization, migrations, administrator bootstrap, Core health, and Web readiness so failed one-shots cannot be hidden by a later service start. The default URL is `http://127.0.0.1:3000`; use `NURITEO_DEV_WEB_PORT` to select another port before initialization or startup.

Credentials and CA material are stable across `down`/`up`, as are the named PostgreSQL and RustFS volumes. View the generated administrator login with `pnpm dev:stack:credentials`. Never reuse these development secrets outside the local stack.

Reset is intentionally destructive and explicit:

```sh
pnpm dev:stack:reset
```

The underlying command refuses to remove data without `reset --yes` and removes the state directory only when its NURITEO marker is present. Use `NURITEO_DEV_STATE_DIR`, `NURITEO_DEV_PROJECT`, `NURITEO_DEV_ADMIN_EMAIL`, and `NURITEO_DEV_ADMIN_NAME` only when an isolated second local stack is required.

## Isolated Preview origin

Production Preview requires wildcard DNS and TLS for `*.${NURITEO_PREVIEW_BASE_DOMAIN}` at the reverse proxy. The proxy must preserve the original `Host` header and route both the application origin and the wildcard Preview hosts to Web. Set `NURITEO_PREVIEW_WILDCARD_READY=true` only after independently verifying that DNS, the wildcard certificate, and proxy routing work end to end. This flag is an explicit operator acknowledgement; Nuriteo does not infer or provision those external resources.

Generate the content of `NURITEO_PREVIEW_SIGNING_KEY_FILE` from 32 random bytes encoded as unpadded base64url, mount it as the Compose secret, and keep it private. Preview host capabilities expire within five seconds and bind the opaque runtime token to the internal dev-server port; tampered, expired, or wrong-port hosts are rejected. Rotating the file and restarting Web immediately invalidates outstanding Preview hosts and requires users to run Preview again.

The default is `false`. Missing acknowledgement, non-HTTPS application URLs, invalid hostnames, or unmatched Preview hosts fail closed: the product does not fall back to a same-origin Preview. Local qualification may use `app.localhost` with a `preview.localhost` base domain over loopback HTTP; this exception is not a production readiness claim.

An example reverse-proxy shape is provided in `Caddyfile.preview.example`. Replace both example domains and mount a certificate covering the application host and wildcard Preview host. Automated wildcard certificate issuance requires a DNS provider integration and remains operator-owned.

## Virtual kernel runtime origin

With `NURITEO_VIRTUAL_KERNEL=1`, the Studio runs guest code (npm packages, dev servers, build tools) in an invisible iframe on a per-project runtime origin, `k-<label>.${NURITEO_RUNTIME_BASE_DOMAIN}`, and shows guest pages on the signed Preview origins `r-<id>-p<port>.${NURITEO_PREVIEW_BASE_DOMAIN}`. Web signs each runtime label with a key used for nothing else, so a page cannot name the runtime origin of another user or project. The kernel is the Studio's default runtime in local development (`pnpm dev`, `pnpm dev:stack`) and the recommended one for deployments. In `compose.yaml` alone it stays off, and `compose.virtual-kernel.yaml` turns it on, because it needs what only the operator can provide: a second registrable domain with wildcard DNS, a wildcard TLS certificate and proxy routing (below). Turning it on without those would make Web refuse to start, so a fresh single-host install keeps working on the shipped runtime until the operator adds the overlay. With the flag off the Studio runs projects on the shipped runtime (`packages/workspace-runtime`) as before, and new projects start from the product templates' shipped variant. None of this section applies then and nothing below changes Web's behavior.

### Why the runtime domain must be a separate registrable domain

A browser groups origins into sites by registrable domain (the public suffix plus one label, for example `example-run.net`). Origins on one site send each other `SameSite=Lax` and `SameSite=Strict` cookies, count as same-site in `Sec-Fetch-Site` checks, can set cookies with `Domain=` on their shared parent domain, and may share a renderer process, where a timing side channel can read memory across origins. If the runtime domain were `runtime.example.com` beside an application at `studio.example.com`, guest code that escaped the Node layer would run same-site with the application. It could send credentialed same-site requests to the application, toss cookies such as the theme or Preview client cookie onto `example.com` for the application to read, and share a process with the application's pages. The session and CSRF cookies keep their `__Host-` prefix, which blocks a `Domain=` overwrite, but the other same-site privileges remain. On a separate registrable domain (for example the application on `example.com` and the runtime on `example-run.net`), the runtime frame is cross-site. It gets no application cookies, its storage is partitioned under the application's site, and Chrome's site isolation puts it in another process. Preview origins with the flag on serve guest pages, so the same rule applies to `NURITEO_PREVIEW_BASE_DOMAIN`.

### What Web enforces

When the flag is on and the application URL is not a loopback URL, the Web process logs the problem and exits with status 1 at startup if any of these is true:

- `NURITEO_RUNTIME_BASE_DOMAIN` is unset, is not a DNS name with at least two labels, or `NURITEO_EXTERNAL_URL` is not an `https` origin.
- The runtime domain equals the application host, contains it, sits under it, or shares its last two DNS labels. The last rule is a stand-in for the registrable domain that needs no Public Suffix List. It never accepts two names on one registrable domain, but it also refuses separate sites under a multi-label suffix (for example `studio.example.co.uk` with `run.other.co.uk`). Choose a runtime domain whose last two labels differ from the application's.
- `NURITEO_PREVIEW_BASE_DOMAIN` fails the same site check against the application host, or equals, contains, or sits under the runtime domain.
- `NURITEO_RUNTIME_WILDCARD_READY` is not `true`.
- `NURITEO_RUNTIME_SIGNING_KEY_FILE` is unset, unreadable, not a 43-character unpadded base64url key, or holds the same key as `NURITEO_PREVIEW_SIGNING_KEY_FILE`. Web never falls back to the Preview key.

If the configuration changes after startup, the Studio shows an error instead of a terminal, and runtime hosts and kernel previews answer `503`. Local development with a loopback application URL and a `.localhost` runtime domain (for example `runtime.localhost`) needs no wildcard acknowledgement, and it may leave the runtime key unset, in which case Web uses the Preview key with a separate purpose string. A loopback application without `NURITEO_RUNTIME_BASE_DOMAIN` runs without a kernel, as before.

The check sees only the host in `NURITEO_EXTERNAL_URL`. It cannot detect these cases, so avoid them yourself:

- The application is also served under another name (an alias domain) that shares a site with the runtime domain.
- Another service runs on the runtime domain's registrable domain and sets cookies for the whole domain, or the runtime domain is used for anything else.

Use the runtime registrable domain only for Nuriteo runtime and Preview hosts.

### Operator steps

1. Register a domain that is separate from the application's registrable domain. This guide uses `example-run.net`, with runtime hosts under `run.example-run.net` and Preview hosts under `preview.example-run.net`. Two separate registrable domains also work. The runtime and Preview base domains must not be equal or nested.
2. Create wildcard DNS records that point to the reverse proxy:

   ```text
   *.run.example-run.net.      300 IN A     203.0.113.10
   *.run.example-run.net.      300 IN AAAA  2001:db8::10
   *.preview.example-run.net.  300 IN A     203.0.113.10
   *.preview.example-run.net.  300 IN AAAA  2001:db8::10
   ```

   A `CNAME` to the proxy's name works as well.
3. Obtain wildcard certificates for `*.run.example-run.net` and `*.preview.example-run.net`. ACME issues wildcard certificates only through the DNS-01 challenge, so the ACME client needs an API token for the DNS provider of `example-run.net`. A wildcard covers one label only, so `*.example-run.net` does not cover `k-<label>.run.example-run.net`.
4. Route the hosts to Web and preserve the `Host` header. Do not strip or rewrite `Content-Security-Policy`, `Cross-Origin-Embedder-Policy`, `Cross-Origin-Opener-Policy`, or `Cross-Origin-Resource-Policy`. For Caddy:

   ```caddyfile
   https://studio.example.com, https://*.run.example-run.net, https://*.preview.example-run.net {
   	tls /run/tls/fullchain.pem /run/tls/private-key.pem
   	reverse_proxy web:3000 {
   		header_up Host {host}
   	}
   }
   ```

   For nginx, use `server_name *.run.example-run.net;` with `proxy_set_header Host $host;`. The Helm chart's Ingress adds the rule and TLS host itself (step 6).
5. Generate the runtime signing key. Use a new key, not the Preview key:

   ```sh
   umask 077
   node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' > runtime-signing-key
   # or: openssl rand 32 | basenc --base64url | tr -d '=\n' > runtime-signing-key
   ```

   The file must contain 43 characters. Step 6 mounts it into Web only. Core does not need it.
6. Add `compose.virtual-kernel.yaml` to every Compose command. It sets `NURITEO_VIRTUAL_KERNEL=1` for Web, passes the runtime variables, mounts the key as the `runtime_signing_key` secret (into Web only, as `preview_signing_key` is mounted), and builds the Web image with the `NURITEO_VIRTUAL_KERNEL=1` build argument, under its own tag `localhost/nuriteo-web:cmp-003-virtual-kernel`. Without the file, Compose runs Web without the kernel, as before. Set these variables in the environment Compose reads:

   ```sh
   NURITEO_EXTERNAL_URL=https://studio.example.com
   NURITEO_RUNTIME_BASE_DOMAIN=run.example-run.net
   NURITEO_RUNTIME_SIGNING_KEY_FILE=/srv/nuriteo/secrets/runtime-signing-key   # the host file from step 5
   NURITEO_RUNTIME_WILDCARD_READY=true          # only after step 7 passes; default false
   NURITEO_PREVIEW_BASE_DOMAIN=preview.example-run.net
   NURITEO_PREVIEW_WILDCARD_READY=true
   ```

   Then build and start:

   ```sh
   docker compose -f compose.yaml -f compose.virtual-kernel.yaml build web
   docker compose -f compose.yaml -f compose.virtual-kernel.yaml up --detach
   ```

   As with the Preview key, `NURITEO_RUNTIME_SIGNING_KEY_FILE` names the file on the host; inside the container Web reads `/run/secrets/runtime_signing_key`. The kernel build compiles the kernel with Rust and bundles Node's library, npm and the kernel's workers, so it needs network access for the Rust toolchain and crates and takes longer than the plain build. To build the image outside Compose, pass the argument yourself: `docker build --build-arg NURITEO_VIRTUAL_KERNEL=1 -f deploy/docker/web.Dockerfile .`. An image built without it has no kernel files, and the Studio reports that the deployment has no kernel.

   For Kubernetes, set the same values in the Helm chart: `virtualKernel.enabled`, `virtualKernel.runtime.baseDomain`, `virtualKernel.runtime.wildcardReady`, and the key `runtime-signing-key` in the application Secret (see `deploy/charts/nuriteo/README.md`, "Virtual kernel runtime origin"). With `ingress.enabled`, `virtualKernel.runtime.wildcardReady=true` also adds the `*.run.example-run.net` host and rule.
7. Verify the deployment:

   | Check | Command | Expected result |
   |---|---|---|
   | Web started | `docker compose -f compose.yaml -f compose.virtual-kernel.yaml ps web` and `... logs web` | Web is running. A misconfiguration makes Web exit with status 1 after it logs `NURITEO_VIRTUAL_KERNEL=1 is misconfigured: <problem>` |
   | Wildcard DNS | `dig +short k-test.run.example-run.net` | The proxy's address |
   | Wildcard TLS | `openssl s_client -connect k-test.run.example-run.net:443 -servername k-test.run.example-run.net </dev/null \| openssl x509 -noout -ext subjectAltName` | `DNS:*.run.example-run.net` |
   | Unsigned label refused | `curl -sI https://k-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.run.example-run.net/kernel-runtime/frame.html` | `404` with `cache-control: no-store` |
   | Signed runtime origin | Open a project's Studio, then find the iframe `src` in the browser's developer tools and request it with `curl -sI` | `200` with `content-security-policy` containing `frame-ancestors https://studio.example.com`, `cross-origin-embedder-policy: require-corp`, and `cross-origin-resource-policy: cross-origin` |
   | No application on runtime hosts | `curl -sI https://k-test.run.example-run.net/` | `404`, not the sign-in page |
   | No kernel files on the application | `curl -sI https://studio.example.com/kernel-runtime/manifest.json` | `404` |
   | Cross-site frame | In the Studio, open the browser's developer tools and inspect the request for the runtime iframe's `frame.html` | `Sec-Fetch-Site: cross-site` and no `Cookie` header |
   | Terminal works | Open a terminal in the Studio and run `echo kernel-ok` | `kernel-ok`, not a message that the deployment has no kernel |

### Rotating the runtime signing key

There is no previous-key ring. The runtime label is derived from the key, so a new key gives every user and project a new runtime origin. Open Studio tabs must reload. Files that exist only in the kernel's browser storage on the old origin (for example `node_modules`, `.git`, and files the workspace cannot store) stay with the old origin and are not visible on the new one. Workspace files sync again from the server. Rotate the key only when you suspect it has leaked.

### Optional: Public Suffix List

All projects share one runtime registrable domain, so two projects' runtime origins are same-site with each other. Their storage is separate, but Chrome may put them in one renderer process, where a timing side channel could read across them. If you add the runtime base domain (for example `run.example-run.net`) to the private section of the [Public Suffix List](https://publicsuffix.org/), each `k-<label>.run.example-run.net` becomes a site of its own. The cost: inclusion takes weeks and reaches users only as browsers update their list, removal is slow, and the domain must then carry only these per-project hosts. Cookies set for the whole runtime domain are refused. Nuriteo does not use such cookies. This choice belongs to the operator. Nuriteo does not require it.

## Static site hosting

Studio users can deploy a Project's build output (the **배포** dialog). Netlify and Vercel deploys work without any setup here, as long as Core can reach `https://api.netlify.com` and `https://api.vercel.com`. Users connect their own personal tokens; Core stores them encrypted with the master key, like Git credentials.

Nuriteo hosting serves deployed sites from this instance. It is off until `NURITEO_SITES_BASE_URL` is set on both Core and Web; without it the dialog offers Netlify and Vercel only. Each site is served on its own host under that domain:

- `https://<project-slug>-<8 random characters>.sites.example-run.net` always shows the Project's current deployment.
- `https://<20 random characters>.sites.example-run.net` shows one immutable deployment.

Sites run arbitrary user HTML and JavaScript, so the sites domain must be a separate registrable domain from the application, for the reasons given in "Why the runtime domain must be a separate registrable domain" below. Core refuses a sites domain that equals, contains or sits under the application host, but cannot check registrable domains; that part is the operator's job. The runtime or Preview domain's registrable domain may be reused (for example `sites.example-run.net` beside `run.example-run.net`), but the three base domains must not be equal or nested.

1. Create a wildcard DNS record for the sites domain that points to the reverse proxy:

   ```text
   *.sites.example-run.net.  300 IN A     203.0.113.10
   *.sites.example-run.net.  300 IN AAAA  2001:db8::10
   ```

2. Obtain a wildcard certificate for `*.sites.example-run.net` (ACME DNS-01, as for the runtime domain). A wildcard covers one label, which is all site hosts use.
3. Route `*.sites.example-run.net` to Web and preserve the `Host` header, as for the Preview hosts:

   ```caddyfile
   https://*.sites.example-run.net {
   	tls /run/tls/fullchain.pem /run/tls/private-key.pem
   	reverse_proxy web:3000 {
   		header_up Host {host}
   	}
   }
   ```

   Do not strip `Content-Security-Policy`, `Cross-Origin-Opener-Policy`, `X-Content-Type-Options` or `X-Frame-Options`. Web adds them to every site response. A CDN in front of the sites domain may cache: site hosts send `Cache-Control: public, max-age=0, must-revalidate` with an `ETag`, deployment hosts send `immutable`, and errors send `no-store`. Requests never carry the application's cookies to Core, and site responses never set cookies.
4. Set the variable and add `compose.sites.yaml` to every Compose command:

   ```sh
   NURITEO_SITES_BASE_URL=https://sites.example-run.net
   docker compose -f compose.yaml -f compose.sites.yaml up --detach
   ```

   The value is an origin only: `https`, a DNS host, an optional port, no path. Plain `http` is accepted only for `.localhost` hosts in local development (for example `http://sites.localhost:3000`).

Deployment files live in the same bucket as Project content, under `site-deployments/<deployment id>/`, and count against the owning Workspace's storage quota. Limits per deployment: 2,000 files, 10 MiB per file, 100 MiB in total; 30 deployments kept per Project. Deleted deployments' objects are removed the next time anyone creates or deletes a deployment.

## Network gateway

Linux programs in the Studio's virtual kernel can reach servers outside the browser through Core. The Studio does not ship `curl`, `git`, `pip` or `apk` itself. It is off until `compose.network-gateway.yaml` is added, and then reaches only what `NURITEO_NETWORK_GATEWAY_ALLOW` names:

```sh
NURITEO_NETWORK_GATEWAY_ALLOW="github.com:443, pypi.org:443, files.pythonhosted.org:443"
docker compose -f compose.yaml -f compose.network-gateway.yaml up --detach
```

Users with the write role on a project then open connections from this server's network position. Every user with the write role on any project can use it; there is no separate permission. Private, loopback, link-local and cloud metadata addresses stay closed unless a rule names their CIDR block, and Core's own addresses unless a rule names that very address. `NURITEO_NETWORK_GATEWAY_DENY`, `NURITEO_NETWORK_GATEWAY_CONNECTIONS` and `NURITEO_NETWORK_GATEWAY_HOURLY_MIB` are passed on when set; leave them out, not empty, otherwise. Core logs the rules in force at startup as `network_gateway.enabled`. Denying a host name does not stop a connection to its address; deny the address block for that. Core must be able to resolve the host of `NURITEO_EXTERNAL_URL`: until it has, only rules that name one exact address open anything.

Keep a firewall in front of anything Core must not reach. Rules, limits, logs and the threat model are in [`docs/design/network.md`](../../docs/design/network.md).

## Startup lifecycle

`compose up` enforces this order:

1. PostgreSQL and bundled RustFS become healthy.
2. `storage-init` idempotently creates the bundled private bucket and enforces the no-CORS upgrade boundary, while `migrate` applies forward-only database migrations.
3. After `storage-init`, bundled `storage-check` uses the literal `relay` transport and proves bucket readiness and the required object-storage capabilities without a browser CORS check or OPTIONS preflight. After `migrate`, `bootstrap-admin` creates the first administrator.
4. Core starts only after every required one-shot succeeds, then Web starts only after Core reports ready.

All operational commands use the same Server image as `serve`. One-shots have no restart policy, and a failed one-shot keeps Core and Web gated. Re-running the stack against the same named volumes is safe: bucket creation, migration, and administrator bootstrap are idempotent. `compose down` preserves data; use `compose down --volumes` only when intentionally deleting this installation.

### Upgrading from the CMP-002 browser-upload topology

CMP-003 changes only the bundled upload data path. Preserve the existing PostgreSQL and RustFS named volumes, TLS material, credentials, and save idempotency secret, then deploy the new Compose definition normally. On the first start, `storage-init` reads the bundled bucket CORS document before Core or Web can start:

- No CORS document is already the desired state and is left unchanged.
- The exact CMP-002 single rule for the current `NURITEO_EXTERNAL_URL` (`nuriteo-browser-upload-v1`, `PUT`, the three documented request headers, the two exposed response headers, and `MaxAgeSeconds=300`) is removed, and its absence is verified.
- Any additional rule, wildcard, changed origin/header/method, or otherwise mixed/drifted document fails closed as `storage-init failed (legacy-cors-drift)`. The initializer does not guess which operator-owned rule is safe to delete, and Core and Web remain gated.

When drift is reported, inspect and reconcile the bucket CORS document deliberately, retaining any independently owned rules as appropriate; do not replace or delete the entire document merely to make startup pass. Then rerun `docker compose up`. This cleanup applies only to the bundled bucket. It does not migrate an external S3 deployment, whose direct browser upload still requires its exact CORS contract.

Core also requires `NURITEO_SAVE_IDEMPOTENCY_SECRET_FILE`, containing exactly 32 non-zero random bytes encoded as standard base64. Preserve this file across restarts; changing it makes earlier save idempotency keys intentionally fail closed. Preserve `NURITEO_MASTER_KEY_FILE` and its version as part of the external Secret Recovery Kit: changing or losing this key makes stored OIDC, SMTP, Git, and Registry credentials intentionally unavailable. Key rotation must retain the old key in the documented previous-key ring until every envelope has been re-encrypted. `NURITEO_SAVE_DEFAULT_QUOTA_BYTES` is the bootstrap Instance default for each Workspace (`10737418240`, 10 GiB, in the bundled Compose file). Set a positive decimal byte count up to the PostgreSQL `bigint` maximum or the explicit value `unlimited`.

The bootstrap password is accepted only through its mounted file. It is not placed in the command, environment, rendered Compose configuration, or image. After the initial install, rotate or remove the host-side bootstrap password file according to local secret-management policy; an already-initialized bootstrap run does not rewrite the credential.

## External S3 preflight

External S3 is an explicit, separate operator-preflight path. Configure `NURITEO_EXTERNAL_URL`, `NURITEO_S3_ENDPOINT`, `NURITEO_S3_REGION`, `NURITEO_S3_BUCKET`, `NURITEO_S3_ACCESS_KEY_FILE`, `NURITEO_S3_SECRET_KEY_FILE`, and `NURITEO_S3_CA_FILE`, then run:

```sh
docker compose -f deploy/compose/compose.external-s3.yaml run --rm storage-check
```

The bucket must already exist. This profile sets the literal `direct` transport. Its default `storage-check` path is read-only with respect to bucket policy: it refuses a missing, wildcard, extra, or drifted CORS document, performs real single/multipart presigned upload and OPTIONS checks, and never falls back to bundled RustFS or the relay. It uses reserved probe objects/uploads and cleans them.

If the external bucket does not yet have the required policy, review the exact contract below and run the separate, explicit mutation once:

```sh
docker compose -f deploy/compose/compose.external-s3.yaml \
  --profile configure-browser-upload-cors \
  run --rm storage-configure-browser-upload-cors
docker compose -f deploy/compose/compose.external-s3.yaml run --rm storage-check
```

The configure command replaces the bucket CORS document with one rule: the canonical application origin only, `PUT` only, request headers `content-type`, `x-amz-checksum-sha256`, and the multipart signer-required `x-amz-sdk-checksum-algorithm`, exposed response headers `etag` and `x-amz-checksum-sha256`, and a 300-second preflight cache. It never enables credentials or wildcard origin/header. Because replacement can remove unrelated rules, operators must use a dedicated NURITEO bucket or explicitly accept that ownership before running it. Core only performs the read-only exact check at startup.

## Validation

Run the source contract without a container engine:

```sh
node deploy/compose/check-compose.mjs
```

Run the destructive local fixture against disposable project-scoped volumes:

```sh
deploy/compose/test-compose.sh
```

The fixture creates temporary credentials and private test CAs, renders the configuration and scans it for secret values, builds the application images, and exercises a clean-volume installation. It verifies ready Core/Web, the administrator/credential/audit transaction, migration readiness, same-origin relay Save, no bundled browser storage exposure or CORS, database and object persistence, exact CMP-002 CORS removal on same-volume restart, fresh-browser-context Resume, and failed-one-shot gating. It removes its project-scoped containers, networks, volumes, and temporary files. Set `NURITEO_COMPOSE_KEEP=1` only for local failure diagnosis.

Local runs may use Docker Compose, a configured Podman Compose provider, or the pinned isolated provider selected with `NURITEO_COMPOSE_PROVIDER=uvx`. Podman results are useful compatibility information, but they are not official release acceptance. The official acceptance boundary is the manual `Docker Compose v2 / Linux qualification` job in `.github/workflows/docker-compose-qualification.yml`, which requires Docker Compose v2 on a Linux Docker Engine and runs the bounded clean-install/restart/persistence/failure journey.

## Release upgrade helper

Create a release-specific plan from `fixtures/upgrade-plan-v1.json`, replace the explicitly non-runnable `example.invalid` fixture references, and pin both the compatibility manifest and the published target release-set manifest by SHA-256. The helper requires the target release-set to name exactly one digest-pinned Server and Web pair for the same release lineage; arbitrary or mixed target images are rejected. With the normal Compose variables and secrets still exported, run:

```sh
node deploy/compose/upgrade.mjs upgrade /absolute/path/to/upgrade-plan.json
```

The helper verifies that the running Core and Web are the plan's supported source release, then runs the target Server image in this strict order: read-only `upgrade-preflight`, object-storage capability check, forward migration, Core replacement/readiness, Web replacement, and a bounded `/sign-in` HTTP readiness probe from inside the Web container. A preflight, object check, or migration failure exits before either workload is changed. A Core or Web readiness failure switches both workloads back to the manifest-compatible source application while preserving the migrated schema and objects, and verifies both source readiness boundaries again.

Application rollback is explicit and never means database downgrade:

```sh
node deploy/compose/upgrade.mjs rollback /absolute/path/to/upgrade-plan.json
```

Rollback first runs the current candidate's preflight, requires the plan to declare that the previous application accepts the current schema and object format, and then replaces only Core and Web. The helper contains no down-migration path. If schema or object data must be reverted, use a coordinated full restore instead. `NURITEO_COMPOSE_COMMAND` defaults to `docker compose`; set it to `podman compose` for a Podman compatibility rehearsal.

The repository-owned qualification creates four distinct OCI images, pushes them to a disposable local registry,
uses digest-only source/target release sets, injects a preflight failure, upgrades migration 46 to 50, and performs an
application-only rollback while asserting that the schema and stored object sentinel remain intact:

```sh
deploy/compose/run-upgrade-rehearsal.sh
```

For the real database boundary, `crates/nuriteo-server/tests/fixtures/postgres-upgrade-preflight/run.sh` builds the
server from the frozen Beta commit, migrates a TLS PostgreSQL instance to version 46, verifies read-only preflight,
then runs the current migration 50 binary and checks that pre-existing domain bytes are unchanged.
