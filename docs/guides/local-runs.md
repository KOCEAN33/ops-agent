# Local runs

`.env` is closed to agents, but `bun` reads it on a real run. `config.yaml` holds the prod values from the GitOps repository's `ops-agent/envs/prod.yaml`, the Discord IDs included.

## Real run

`bun start` with `DB_PATH` and `WEBHOOK_TOKEN` on the command line, so it stays off the configured database, then POST `test/payloads/kube-job-failed.json` with the bearer token. Point `PROMETHEUS_URL` and `LOKI_URL` at a local `Bun.serve` fake for a tool loop. A second POST with a changed `fingerprint` edits the same issue. The run opens a real issue.

## Smoke test against the cluster

Needs `pods/portforward` in the monitoring namespace. Port-forward the Alertmanager Service, POST a `severity: warning` alert with a 5-minute `endsAt` to `/api/v2/alerts`, and watch the agent's log for `alert group`. It posts to Discord and opens a real issue. Alertmanager keeps a posted alert in memory only, so a restart before `endsAt` loses it and its resolve never reaches the agent.

## Tests that hang

A queue or outbox test whose loop never ends can keep `bun test` from exiting. Run such a test under `perl -e 'alarm 20; exec @ARGV' bun test ...`, since macOS has no `timeout`.

## Admission policy

The chart tests check the policy's structure, not its CEL. After a change to `chart/templates/admissionpolicy.yaml` or to a write in `src/tools/stopgap.ts`, run both against a throwaway API server:

- `setup-envtest` (`sigs.k8s.io/controller-runtime/tools/setup-envtest`) downloads `etcd` and `kube-apiserver` for macOS. Start the API server with `--authorization-mode=RBAC`, a `--token-auth-file` for an admin, and `--disable-admission-plugins=ServiceAccount`.
- Apply the chart's `rbac.yaml` and `admissionpolicy.yaml` as rendered with `stoppable.enabled`, and act with a `kubectl create token` of the agent's ServiceAccount. No controller-manager runs, so ClusterRole `view` stays empty: bind a read role by hand.
- Send a scale as a raw PATCH to the `scale` subresource. `kubectl patch --subresource=scale` reads it first, which the Role refuses, so the policy is never asked.
