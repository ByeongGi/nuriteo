# Project environment PostgreSQL HTTP fixture

Runs the project environment variable and secret routes against pinned
PostgreSQL 17.6 with an ephemeral custom CA: role-bound visibility (readers see
names only), write-only secrets sealed at rest, the writer-only runtime
environment for Studio injection, import limits, cascade on project delete and
a value-free audit trail.

```sh
crates/nuriteo-server/tests/fixtures/postgres-project-environment/run.sh
```
