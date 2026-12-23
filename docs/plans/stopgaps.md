# Stopgaps

Status: doing

Give the deployed agent its stopgaps, per `docs/design/chosen.md` Stopgap autonomy, Stopgap actions, Stoppable namespaces and Autonomous targets. The tools, their RBAC and their admission policy are in the code and the chart, off by default (`stoppable.enabled`).

- One allowlisted namespace's app workloads carry no stoppable label: their pinned upstream chart sets the Deployments' labels with no value to add one. They stop only through approval, and the report that Autonomous targets requires names them.

Done when a stop the owner approves in Discord holds in the cluster until the owner undoes it.

Stops, each a question for the owner: every push to main and every commit to a GitOps repository, since each deploys, and turning `stoppable.enabled` or `stoppable.autonomous` on.

## 2. Keep a stop from being reverted

Argo CD's self-heal puts a stopped workload back within its next sync. Build the pause of GitOps self-heal in `docs/design/shape.md`: every ApplicationSet that generates an Application over a stoppable workload first lists the pause field under `ignoreApplicationDifferences`, in the GitOps repositories. Then the stop pauses the Application that tracks its target before it writes, the undo resumes it, and an admission policy limits the agent's ServiceAccount to that field.

Done when an approved stop of a workload an ApplicationSet manages is still at zero after a sync, and the policy refuses any other change to the Application.

## 3. Turn approved stops on

The release runs with `clusterRbac` off, so its admission policy and binding go into the repository that holds the cluster-scoped objects before the chart's bindings exist. Render them from the chart with `clusterRbac.enabled` and the release's own name and namespace. Once the API server holds both, set `stoppable.policyInstalled` and `stoppable.enabled` in the deployment's values.

Done when the agent's ServiceAccount is refused a scale above zero in an allowlisted namespace, and one approved stop and its undo work from the Discord thread.

## 4. Turn autonomous stops on

Set `stoppable.storage` for the shared storage, then set the minimum share from the shares the tool reports under real pressure (`docs/candidates.md`, Minimum share measurement). Set `stoppable.autonomous` after the check of the metrics store's write paths in `docs/design/threat-model.md`.
