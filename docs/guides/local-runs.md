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
- Against the live policy, send the agent's requests with `?dryRun=All` from its own pod, through `kubectl exec` and its mounted token. A proxy that authenticates by its own identity, such as the Tailscale operator's, drops `kubectl --as`, so every probe passes as the admin.
- Bind the ServiceAccount to `cluster-admin` for a second pass, so that only the policy stands between it and a write. Try every stopgap as well as the refusals, and read each refusal's message: an expression that fails to evaluate refuses the request too, and a stopgap refused that way looks like a policy that works. The API server leaves an empty `subResource` out of the request, which a CEL evaluator fed by hand does not show.
- Stop `kube-apiserver` before `etcd`, or with `kill -9`: without its store it does not exit on SIGTERM.
- The chart's ServiceAccount carries no namespace, so create it in the release namespace by hand, or `kubectl apply` puts it in the context's.

## GitOps self-heal

Whether a pause holds is Argo CD's behavior, so check it against the real controllers after a change to the pause or a new Argo CD minor. The `argocd` CLI binary of a release holds every component: `ARGOCD_BINARY_NAME=argocd-repo-server`, `argocd-application-controller` or `argocd-applicationset-controller` picks one. All three run on macOS against the API server above, with a Redis container and a `file://` git repository.

- Set `ARGOCD_FAKE_IN_CLUSTER=true` with `KUBECONFIG` and `HOME` pointing into the test directory. Without `KUBECONFIG`, the in-cluster destination falls back to `~/.kube/config`, which is the real cluster.
- `--disable-tls` on the repo-server also needs `--client-ca-path=`, and the other two then take `--repo-server-plaintext`.
- Put a `git-verify-wrapper.sh` that exits 0 on the repo-server's `PATH`. Without it, every manifest fails with a bare `permission denied`. Seen on v3.6.6.
- Sync one ApplicationSet with the ignore entry, one without it as the control, and one plain Application, all under a parent Application. Stop each through `stopgapTools`, change the template and the manifests in git, and watch the replicas.
