/**
 * A stand-in for registry.npmjs.org over HTTPS: real tarballs from tests/fixtures/npm-registry,
 * packuments made from their package.json files, and the registry's CORS behaviour (simple
 * requests get `access-control-allow-origin: *`, preflights get 404). It records every request's
 * headers so a test can see what left the browser.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const TARBALLS = path.resolve(import.meta.dirname, "../../../../tests/fixtures/npm-registry/tarballs");

/** The files of an npm tarball, by path inside `package/`. */
export function untar(tgz: Uint8Array): Map<string, { readonly mode: number; readonly bytes: Buffer }> {
  const tar = zlib.gunzipSync(tgz);
  const files = new Map<string, { readonly mode: number; readonly bytes: Buffer }>();
  for (let at = 0; at + 512 <= tar.byteLength;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number): string =>
      header
        .subarray(start, start + length)
        .toString("latin1")
        .replace(/\0.*$/s, "");
    const name = `${field(345, 155) === "" ? "" : `${field(345, 155)}/`}${field(0, 100)}`;
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    if (type === "0" || type === "")
      files.set(name.replace(/^[^/]+\//, ""), {
        mode: Number.parseInt(field(100, 8).trim() || "0", 8),
        bytes: tar.subarray(at + 512, at + 512 + size)
      });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** `path` is the tarball on disk, by default `file` under tests/fixtures/npm-registry; a package without one is listed but has no tarball. */
export type FixturePackage = {
  readonly name: string;
  readonly version: string;
  readonly file: string;
  readonly integrity: string;
  readonly manifest: Record<string, unknown>;
  readonly path?: string;
};

export function fixturePackages(): FixturePackage[] {
  return fs.readdirSync(TARBALLS).map((file) => {
    const bytes = fs.readFileSync(path.join(TARBALLS, file));
    const manifest = JSON.parse(untar(bytes).get("package.json")?.bytes.toString("utf8") ?? "{}") as Record<
      string,
      unknown
    >;
    return {
      name: String(manifest["name"]),
      version: String(manifest["version"]),
      file,
      path: path.join(TARBALLS, file),
      integrity: `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`,
      manifest
    };
  });
}

export type FakeRegistry = {
  /** `https://<host>:<port>/`. */
  readonly url: string;
  readonly packages: readonly FixturePackage[];
  /** Headers of every request, in order, lower-cased names. */
  readonly requests: {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string | string[] | undefined>;
  }[];
  close(): Promise<void>;
};

/** A self-signed certificate for `host`, made with the openssl command line. */
function certificate(host: string): { readonly key: Buffer; readonly cert: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-registry-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-subj",
        `/CN=${host}`,
        "-keyout",
        path.join(dir, "key.pem"),
        "-out",
        path.join(dir, "cert.pem")
      ],
      { stdio: "ignore" }
    );
    return { key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Serves on 127.0.0.1; Chrome resolves every `*.localhost` name there, so `host` must be one. */
export async function startFakeRegistry(
  host: string,
  packages: readonly FixturePackage[] = fixturePackages()
): Promise<FakeRegistry> {
  const requests: FakeRegistry["requests"] = [];
  let origin = "";
  const server = https.createServer(certificate(host), (request, response) => {
    const url = new URL(request.url ?? "/", "https://registry");
    requests.push({ method: request.method ?? "", path: url.pathname, headers: { ...request.headers } });
    if (request.method === "OPTIONS")
      return void response.writeHead(404, { "content-type": "application/json" }).end('{"error":"Not found"}');
    const cors = { "access-control-allow-origin": "*" };
    const tarball = /^\/(.+)\/-\/([^/]+\.tgz)$/.exec(decodeURIComponent(url.pathname));
    if (tarball !== null) {
      const found = packages.find((pkg) => pkg.name === tarball[1] && pkg.file === tarball[2]);
      if (found?.path === undefined) return void response.writeHead(404, cors).end();
      return void response
        .writeHead(200, {
          ...cors,
          "content-type": "application/octet-stream",
          "cache-control": "public, immutable, max-age=31557600"
        })
        .end(fs.readFileSync(found.path));
    }
    const name = decodeURIComponent(url.pathname.slice(1));
    const versions = packages.filter((pkg) => pkg.name === name);
    if (versions.length === 0)
      return void response.writeHead(404, { ...cors, "content-type": "application/json" }).end('{"error":"Not found"}');
    const packument = {
      name,
      "dist-tags": { latest: versions.at(-1)?.version },
      versions: Object.fromEntries(
        versions.map((pkg) => {
          const {
            dependencies,
            bin,
            engines,
            optionalDependencies,
            peerDependencies,
            peerDependenciesMeta,
            os: platforms,
            cpu,
            libc,
            scripts
          } = pkg.manifest;
          // As the registry's abbreviated packument: without it npm fetches bundled dependencies as ordinary ones.
          const bundleDependencies = pkg.manifest["bundleDependencies"] ?? pkg.manifest["bundledDependencies"];
          const hasInstallScript =
            ["preinstall", "install", "postinstall"].some(
              (event) => typeof Reflect.get(Object(scripts), event) === "string"
            ) || undefined;
          return [
            pkg.version,
            {
              name,
              version: pkg.version,
              dependencies,
              optionalDependencies,
              bundleDependencies,
              peerDependencies,
              peerDependenciesMeta,
              os: platforms,
              cpu,
              libc,
              bin,
              engines,
              hasInstallScript,
              dist: { tarball: `${origin}${name}/-/${pkg.file}`, integrity: pkg.integrity }
            }
          ];
        })
      )
    };
    response
      .writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "public, max-age=300" })
      .end(JSON.stringify(packument));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the fake registry did not bind a TCP port");
  origin = `https://${host}:${address.port}/`;
  return {
    url: origin,
    packages,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}
