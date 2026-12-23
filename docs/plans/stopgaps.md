# Stopgaps

Status: doing

Give the deployed agent its stopgaps, per `docs/design/chosen.md` Stopgap autonomy, Stopgap actions, Stoppable namespaces and Autonomous targets. The tools, their RBAC and their admission policy are in the code and the chart, off by default (`stoppable.enabled`). Approved stops are on in the deployment, and one held through Argo CD's self-heal until its undo. Autonomous stops are off.

- One allowlisted namespace's app workloads carry no stoppable label: their pinned upstream chart sets the Deployments' labels with no value to add one. They stop only through approval, and the report that Autonomous targets requires names them.

Done when autonomous stops are on, or the owner decides to leave them off.

Stops, each a question for the owner: every push to main and every commit to a GitOps repository, since each deploys, and turning `stoppable.autonomous` on. The two items in Open of `docs/design.md` are the owner's. One proposal waits for the owner's answer: in `CLAUDE.md`, describe `tools/` as the tool contract, the read tools and the stopgap tools.

## 4. Turn autonomous stops on

In this order. The read-only survey of the metrics store is done, and its cluster facts are in the owner's notes on observability.

1. **Set the minimum share** from the shares the tool reports under real pressure (`docs/candidates.md`, Minimum share measurement). At rest the largest stoppable namespace holds under 9% of the node's container memory, so 20% picks nothing then. On a storage whose free space others draw on too, their growth shrinks the size and not the use, so a workload that writes little can hold most of the measured growth. Decide with the minimum whether such a storage needs a floor in bytes.
2. **Set `stoppable.autonomous`** after the owner's yes.
