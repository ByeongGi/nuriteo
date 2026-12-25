/**
 * Servers of Alpine Linux for riscv64, as Alpine built them, at `/`: Redis and nginx listen on
 * the loopback address and answer clients that are other processes of the same machine, and
 * PostgreSQL, a process for each client over memory they all share, answers `psql` on a
 * socket in the file system.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, SERVER_ROOT } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const ENV = ["PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/home/user", "TMPDIR=/tmp"];

/** Manual pages and the like, which no program here reads. */
const LEFT_OUT = /^usr\/share\/(man|doc|info|licenses)(\/|$)/u;

/** Redis with nothing saved to disk until asked, and a client that talks to it. */
const REDIS = `set -e
redis-server --port 6379 --bind 127.0.0.1 --save '' --appendonly no --dir /tmp > /tmp/redis.log 2>&1 &
for attempt in $(seq 100); do
  redis-cli ping > /dev/null 2>&1 && break
  sleep 0.1
done
redis-cli ping
redis-cli set greeting 'hello from redis'
redis-cli get greeting
redis-cli incr visits
redis-cli incrby visits 41
redis-cli rpush queue a b c
redis-cli lrange queue 0 -1
redis-cli hset user name ada age 36
redis-cli hgetall user
redis-cli eval 'return redis.call("get", KEYS[1]) .. "!"' 1 greeting
redis-cli dbsize
redis-cli save
ls /tmp/dump.rdb
redis-cli shutdown nosave
wait
grep -c 'Ready to accept connections' /tmp/redis.log
`;

const REDIS_OUTPUT = `PONG
OK
hello from redis
1
42
3
a
b
c
2
name
ada
age
36
hello from redis!
4
OK
/tmp/dump.rdb
1
`;

const NGINX_CONF = `pid /tmp/nginx.pid;
error_log /tmp/nginx-error.log;
events {}
http {
  access_log /tmp/nginx-access.log;
  client_body_temp_path /tmp/nginx-body;
  proxy_temp_path /tmp/nginx-proxy;
  fastcgi_temp_path /tmp/nginx-fastcgi;
  uwsgi_temp_path /tmp/nginx-uwsgi;
  scgi_temp_path /tmp/nginx-scgi;
  server {
    listen 127.0.0.1:8080;
    root /workspace/site;
    location /status {
      return 200 "it works\\n";
    }
  }
}
`;

/**
 * As a user nginx cannot open the error log compiled into it, says so before it reads the
 * configuration, and goes on; that line is left out.
 */
/** nginx with a master and a worker, as a user: a file, an answer made in the configuration, a 404. */
const NGINX = `set -e
mkdir -p site
echo '<h1>served by nginx</h1>' > site/index.html
nginx -c /workspace/nginx.conf 2> /dev/null
for attempt in $(seq 100); do
  [ -s /tmp/nginx.pid ] && break
  sleep 0.1
done
wget -q -O - http://127.0.0.1:8080/
wget -q -O - http://127.0.0.1:8080/status
wget -q -O - http://127.0.0.1:8080/missing 2>&1 || echo "no such page"
ps -o comm | grep -c nginx
nginx -c /workspace/nginx.conf -s quit 2> /dev/null
for attempt in $(seq 100); do
  [ -e /tmp/nginx.pid ] || break
  sleep 0.1
done
[ -e /tmp/nginx.pid ] && echo "still running" || echo "stopped"
cut -d ' ' -f 6-9 /tmp/nginx-access.log
`;

const NGINX_OUTPUT = `<h1>served by nginx</h1>
it works
wget: server returned error: HTTP/1.1 404 Not Found
no such page
2
stopped
"GET / HTTP/1.1" 200
"GET /status HTTP/1.1" 200
"GET /missing HTTP/1.1" 404
`;

/**
 * PostgreSQL as a user: a cluster made by `initdb`, clients at the same time, a query that
 * workers share (memory they map for it), and a restart that finds what was committed.
 */
const POSTGRES = `set -e
PATH=/usr/libexec/postgresql16:$PATH
initdb -D /tmp/pg -A trust > /tmp/initdb.log 2>&1
serve() {
  postgres -D /tmp/pg -k /tmp -c listen_addresses='' >> /tmp/pg.log 2>&1 &
  for attempt in $(seq 150); do
    pg_isready -h /tmp -d postgres -q && break
    sleep 0.2
  done
}
sql() { psql -h /tmp -d postgres -At -v ON_ERROR_STOP=1 "$@"; }
serve
sql -c "select 1 + 1"
sql -c "create table account (id int primary key, owner text not null, balance int not null)"
sql -c "insert into account select n, 'owner ' || n, 100 from generate_series(1, 1000) n"
sql -c "select count(*), sum(balance) from account"
clients=""
for client in 1 2 3; do
  sql -c "begin; update account set balance = balance - 10 where id = $client; update account set balance = balance + 10 where id = 500 + $client; commit" > /dev/null &
  clients="$clients $!"
done
wait $clients
sql -c "select sum(balance) from account"
sql -c "select id, balance from account where id in (1, 501) order by id"
sql -c "create index on account (owner)" -c "analyze account" -c "select id from account where owner = 'owner 77'"
sql -c "select a.id, b.id from account a join account b on b.id = a.id + 500 where a.id = 3"
sql -c "set max_parallel_workers_per_gather = 2" -c "set parallel_setup_cost = 0" -c "set parallel_tuple_cost = 0" \
  -c "set min_parallel_table_scan_size = 0" \
  -c "explain (analyze, costs off, timing off, summary off) select count(*) from account" | grep 'Workers Launched'
sql -c "begin; delete from account; rollback" -c "select count(*) from account"
pg_ctl -D /tmp/pg stop -m fast > /dev/null
wait
serve
sql -c "select count(*), sum(balance), max(balance) from account"
pg_ctl -D /tmp/pg stop -m fast > /dev/null
wait
grep -c 'database system is ready to accept connections' /tmp/pg.log
grep -c -E 'PANIC|ERROR' /tmp/pg.log || true
`;

const POSTGRES_OUTPUT = `2
CREATE TABLE
INSERT 0 1000
1000|100000
100000
1|90
501|110
CREATE INDEX
ANALYZE
77
3|503
        Workers Launched: 2
BEGIN
DELETE 1000
ROLLBACK
1000
1000|100000|110
2
0
`;

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs `argv` with the root's PATH and returns what it printed; it must exit 0. */
async function run(as: Machine, argv: readonly string[], path: string): Promise<string> {
  const child = await spawn(as, argv, { path, env: ENV });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, `${argv.join(" ")}\n${output}`);
  return output;
}

try {
  const root = await asRoot(machine);
  const entries = alpineRoot(SERVER_ROOT).filter((entry) => !LEFT_OUT.test(entry.path));
  let started = performance.now();
  await installRoot(root.shell, entries);
  console.log(
    `  ok root unpacked ${entries.length} entries of ${SERVER_ROOT.length} Alpine packages at / (${Math.round(performance.now() - started)} ms)`
  );
  await run(root, ["/bin/busybox", "--install", "-s"], "/bin/busybox");
  const { shell } = machine;
  await shell.chdir("/workspace");
  const fd = await shell.openat(AT.AT_FDCWD, "nginx.conf", O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  await shell.write(fd, encoder.encode(NGINX_CONF));
  await shell.close(fd);

  started = performance.now();
  assert.equal(await run(machine, ["sh", "-c", REDIS], "/bin/sh"), REDIS_OUTPUT);
  console.log(
    `  ok Redis: strings, counters, lists, hashes, a Lua script, a snapshot to disk, a clean shutdown (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["sh", "-c", NGINX], "/bin/sh"), NGINX_OUTPUT);
  console.log(
    `  ok nginx: a master and its worker serve a file, a configured answer and a 404, and quit on a signal (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(await run(machine, ["sh", "-c", POSTGRES], "/bin/sh"), POSTGRES_OUTPUT);
  console.log(
    `  ok PostgreSQL: a new cluster, clients at once, an index, a join, a query by two workers, a rollback, a restart (${Math.round(performance.now() - started)} ms)`
  );
} finally {
  await shutdown(machine);
}
console.log("servers of Alpine Linux as packaged: Redis, nginx, PostgreSQL");
