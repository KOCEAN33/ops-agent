# Local runs

`.env` is closed to agents, but `bun` reads it on a real run. `config.yaml` holds the prod values from the GitOps repository's `ops-agent/envs/prod.yaml`, the Discord IDs included.

## Real run

`bun start` with `DB_PATH` and `WEBHOOK_TOKEN` on the command line, so it stays off the configured database, then POST `test/payloads/kube-job-failed.json` with the bearer token. Point `PROMETHEUS_URL` and `LOKI_URL` at a local `Bun.serve` fake for a tool loop. A second POST with a changed `fingerprint` edits the same issue. The run opens a real issue.

## Smoke test against the cluster

Needs `pods/portforward` in the monitoring namespace. Port-forward the Alertmanager Service, POST a `severity: warning` alert with a 5-minute `endsAt` to `/api/v2/alerts`, and watch the agent's log for `alert group`. It posts to Discord and opens a real issue. Alertmanager keeps a posted alert in memory only, so a restart before `endsAt` loses it and its resolve never reaches the agent.

## Tests that hang

A queue or outbox test whose loop never ends can keep `bun test` from exiting. Run such a test under `perl -e 'alarm 20; exec @ARGV' bun test ...`, since macOS has no `timeout`.
