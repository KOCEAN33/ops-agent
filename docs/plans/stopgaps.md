# Stopgaps

Status: doing

Give the deployed agent its stopgaps, per `docs/design/chosen.md` Stopgap autonomy, Stopgap actions, Stoppable namespaces and Autonomous targets. The tools, their RBAC and their admission policy are in the code and the chart, off by default (`stoppable.enabled`). Approved stops are on in the deployment, and one held through Argo CD's self-heal until its undo. Autonomous stops are off.

- One allowlisted namespace's app workloads carry no stoppable label: their pinned upstream chart sets the Deployments' labels with no value to add one. They stop only through approval, and the report that Autonomous targets requires names them.

Done when autonomous stops are on, or the owner decides to leave them off.

Stops, each a question for the owner: every push to main and every commit to a GitOps repository, since each deploys, and turning `stoppable.autonomous` on. The two items in Open of `docs/design.md` are the owner's. One proposal waits for the owner's answer: in `CLAUDE.md`, describe `tools/` as the tool contract, the read tools and the stopgap tools.

## 4. Turn autonomous stops on

Set `stoppable.storage` for the shared storage, then set the minimum share from the shares the tool reports under real pressure (`docs/candidates.md`, Minimum share measurement). Set `stoppable.autonomous` after the check of the metrics store's write paths in `docs/design/threat-model.md`.
