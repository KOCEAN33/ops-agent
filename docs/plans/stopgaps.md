# Stopgaps

Status: doing

Give the deployed agent its stopgaps, per `docs/design/chosen.md` Stopgap autonomy, Stopgap actions, Stoppable namespaces and Autonomous targets. The tools, their RBAC and their admission policy are in the code and the chart, off by default (`stoppable.enabled`).

- One allowlisted namespace's app workloads carry no stoppable label: their pinned upstream chart sets the Deployments' labels with no value to add one. They stop only through approval, and the report that Autonomous targets requires names them.

Done when a stop the owner approves in Discord holds in the cluster until the owner undoes it.

Stops, each a question for the owner: every push to main and every commit to a GitOps repository, since each deploys, and turning `stoppable.enabled` or `stoppable.autonomous` on. The two items in Open of `docs/design.md` are the owner's. One proposal waits for the owner's answer: in `CLAUDE.md`, describe `tools/` as the tool contract, the read tools and the stopgap tools.

## 2. Keep a stop from being reverted

The pause of GitOps self-heal in `docs/design/shape.md` is in the code and the chart, with its policy. Against real Argo CD controllers (`docs/guides/local-runs.md`, GitOps self-heal) a stop held for a generated and a plain Application through changes in git, and the policy refused every other change to the Application.

What is left goes live with step 3: every ApplicationSet that generates an Application over a stoppable workload lists the pause field under `ignoreApplicationDifferences`, in the GitOps repositories, each commit after the owner's yes. Until an ApplicationSet has the entry, its workloads' stops are reverted within seconds.

Done when an approved stop of a workload an ApplicationSet manages is still at zero after a sync in the cluster.

## 3. Turn approved stops on

The release runs with `clusterRbac` off, so its admission policy and binding, and the Roles and RoleBindings in the Applications' namespaces, go into the repository that holds the cluster-scoped objects before the chart's bindings exist. The release's own project may not deploy to the Applications' namespaces. Render them from the chart with `clusterRbac.enabled`, the release's own name and namespace, and the deployment's `stoppable.namespaces`, which the policy names, and with `stoppable.applicationNamespaces`, Argo CD's own first. Once the API server holds them, set `stoppable.applicationNamespaces`, `stoppable.policyInstalled` and `stoppable.enabled` in the deployment's values.

Done when the agent's ServiceAccount is refused a scale above zero in an allowlisted namespace and any change but the pause to an Application, and one approved stop and its undo work from the Discord thread.

## 4. Turn autonomous stops on

Set `stoppable.storage` for the shared storage, then set the minimum share from the shares the tool reports under real pressure (`docs/candidates.md`, Minimum share measurement). Set `stoppable.autonomous` after the check of the metrics store's write paths in `docs/design/threat-model.md`.
