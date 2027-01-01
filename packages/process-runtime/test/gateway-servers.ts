/** Servers of this process for the guest to reach through the network gateway, and a certificate authority of their own. */
import { spawn as spawnHost, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import os from "node:os";
import path from "node:path";

/** Runs a program of the host and returns what it printed; it must succeed. */
export function host(command: string, args: readonly string[], cwd?: string): string {
  const ran = spawnSync(command, [...args], { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${ran.stderr || String(ran.error)}`);
  return ran.stdout;
}

/** git as it is anywhere: no configuration of the machine or its user. */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z"
};

export type Authority = { readonly ca: Buffer; readonly key: Buffer; readonly cert: Buffer };

/** A certificate authority made for this run, and a certificate of its for `name`. */
export function authority(dir: string, name: string): Authority {
  const file = (leaf: string): string => path.join(dir, leaf);
  const config = file("openssl.cnf");
  fs.writeFileSync(
    config,
    `[req]\ndistinguished_name=dn\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n[leaf]\nbasicConstraints=CA:FALSE\nsubjectAltName=DNS:${name}\n`
  );
  const key = ["-newkey", "rsa:2048", "-nodes", "-config", config];
  host("openssl", [
    "req",
    "-x509",
    ...key,
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.pem"),
    "-days",
    "2",
    "-subj",
    "/CN=Test CA",
    "-extensions",
    "ca"
  ]);
  host("openssl", [
    "req",
    "-new",
    ...key,
    "-keyout",
    file("leaf.key"),
    "-out",
    file("leaf.csr"),
    "-subj",
    `/CN=${name}`
  ]);
  host("openssl", [
    "x509",
    "-req",
    "-in",
    file("leaf.csr"),
    "-CA",
    file("ca.pem"),
    "-CAkey",
    file("ca.key"),
    "-set_serial",
    "1",
    "-days",
    "2",
    "-extfile",
    config,
    "-extensions",
    "leaf",
    "-out",
    file("leaf.pem")
  ]);
  return {
    ca: fs.readFileSync(file("ca.pem")),
    key: fs.readFileSync(file("leaf.key")),
    cert: fs.readFileSync(file("leaf.pem"))
  };
}

/** A bare repository at `dir` with two commits on `main`; returns the last one's hash. */
export function repository(dir: string): string {
  const work = `${dir}.work`;
  fs.mkdirSync(work, { recursive: true });
  const git = (...args: string[]): string => host("git", args, work);
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(work, "README"), "first\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  fs.writeFileSync(path.join(work, "README"), "second\n");
  fs.writeFileSync(path.join(work, "data"), Buffer.alloc(300_000, "some bytes to pack "));
  git("add", ".");
  git("commit", "-q", "-m", "second");
  host("git", ["clone", "-q", "--bare", work, dir]);
  host("git", ["-C", dir, "config", "http.receivepack", "true"]);
  return git("rev-parse", "HEAD").trim();
}

/** git's own CGI program behind `/git/`, over the repositories in `root`. */
function gitBackend(root: string, request: http.IncomingMessage, response: http.ServerResponse): void {
  const url = new URL(request.url ?? "/", "http://host");
  const backend = spawnHost("git", ["http-backend"], {
    env: {
      ...process.env,
      ...GIT_ENV,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname.slice("/git".length),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method ?? "GET",
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      HTTP_GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
      REMOTE_USER: "test",
      REMOTE_ADDR: "127.0.0.1"
    },
    stdio: ["pipe", "pipe", "inherit"]
  });
  request.pipe(backend.stdin);
  let head = Buffer.alloc(0);
  const onHead = (chunk: Buffer): void => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    backend.stdout.off("data", onHead);
    for (const line of head.subarray(0, end).toString().split("\r\n")) {
      const [name = "", ...value] = line.split(": ");
      if (name === "Status") response.statusCode = Number.parseInt(value.join(": "), 10);
      else response.setHeader(name, value.join(": "));
    }
    response.write(head.subarray(end + 4));
    backend.stdout.pipe(response);
  };
  backend.stdout.on("data", onHead);
}

export type Files = ReadonlyMap<string, Buffer | string>;

/**
 * `files` by path, repositories under `/git/`, `/slow` whose answer never comes, and for a `POST`
 * the SHA-256 of what was sent.
 */
export function handler(files: Files, repositories: string): http.RequestListener {
  return (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://host");
    if (pathname.startsWith("/git/")) return gitBackend(repositories, request, response);
    if (pathname === "/slow") return;
    if (request.method === "POST") {
      const hash = createHash("sha256");
      request.on("data", (chunk: Buffer) => hash.update(chunk));
      request.on("end", () => response.end(`${hash.digest("hex")}\n`));
      return;
    }
    const file = files.get(decodeURIComponent(pathname));
    if (file === undefined) {
      response.statusCode = 404;
      response.end("no such file\n");
      return;
    }
    if (pathname.endsWith("/")) response.setHeader("content-type", "text/html");
    response.end(file);
  };
}

export type Served = { readonly port: number; readonly close: () => void };

export async function serve(listener: http.RequestListener, tls?: Authority): Promise<Served> {
  const server = tls === undefined ? http.createServer(listener) : https.createServer(tls, listener);
  await once(server.listen(0, "127.0.0.1"), "listening");
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      server.closeAllConnections();
      server.close();
    }
  };
}

export function temporary(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-gateway-"));
}
