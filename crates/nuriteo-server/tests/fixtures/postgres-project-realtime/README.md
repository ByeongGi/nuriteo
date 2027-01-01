# Project realtime PostgreSQL WebSocket fixture

Runs the project realtime room (`/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/realtime`)
against pinned PostgreSQL 17.6 with an ephemeral custom CA: the handshake's
401/403/404/429 answers (no Session, wrong or missing Origin, outsider, too
many tabs), writers seeding and editing a shared file while readers only
watch, role and Session changes closing or downgrading open connections at
the next check, and the size, rate and protocol limits.

```sh
crates/nuriteo-server/tests/fixtures/postgres-project-realtime/run.sh
```

The network gateway's WebSocket (`docs/design/network.md`) shares the fixture:

```sh
NURITEO_PROJECT_REALTIME_TEST_NAME=network_gateway_needs_a_writer_and_keeps_to_its_policy \
  crates/nuriteo-server/tests/fixtures/postgres-project-realtime/run.sh
```

`network_gateway_sessions_end_with_access_and_are_recorded` is the other test of
it: what ends its sessions from outside, and what the audit log has of them.

`run.sh browser` serves the same Core router for the two-browser Playwright
test (`apps/web/test/studio/realtime-collaboration-browser.test.ts`).
