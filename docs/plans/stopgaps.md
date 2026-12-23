# Stopgaps

Status: doing

Give the deployed agent its stopgaps, per `docs/design/chosen.md` Stopgap autonomy, Stopgap actions, Stoppable namespaces and Autonomous targets. The tools, their RBAC and their admission policy are in the code and the chart, off by default (`stoppable.enabled`). Approved stops are on in the deployment, and one held through Argo CD's self-heal until its undo. Autonomous stops are off.

- One allowlisted namespace's app workloads carry no stoppable label: their pinned upstream chart sets the Deployments' labels with no value to add one. They stop only through approval, and the report that Autonomous targets requires names them.

Done when autonomous stops are on, or the owner decides to leave them off.

Stops, each a question for the owner: every push to main and every commit to a GitOps repository, since each deploys, and turning `stoppable.autonomous` on. The two items in Open of `docs/design.md` are the owner's. One proposal waits for the owner's answer: in `CLAUDE.md`, describe `tools/` as the tool contract, the read tools and the stopgap tools.

## 4. Turn autonomous stops on

In this order. The read-only survey of the metrics store is done, and its cluster facts are in the owner's notes on observability.

1. **Close the write paths that a scrape definition opens.** No push path is open, and no application's ServiceAccount can create a scrape or rule object, so a pod alone cannot write a series the threat test reads. A definition that arrives through GitOps, such as a chart's, still can, past the policy that denies only `honorLabels`: a target label or metric relabeling that sets `job`, a `jobLabel` or a Service named after a platform job, a ScrapeConfig's `jobName`, a Probe, or a recording rule in a PrometheusRule. Outside the platform namespaces, deny each of these where it yields a platform job or a metric name the test reads. One application renames its own metrics through `__name__` relabeling, which has to stay allowed. The policy lives in a GitOps repository. The owner decides whether to extend it or to accept trust in what GitOps deploys, and `docs/design/threat-model.md` then says which.
2. **Bring back the process share and settle the disk one.** The kubelet scrape's keep list drops both `container_processes` and `container_fs_usage_bytes`, so `DiskPressure` and `PIDPressure` leave no share and every such stop waits for approval. The kubelet reports `container_processes` per container, so adding it to the keep list, in a GitOps repository, brings that share back. Adding `container_fs_usage_bytes` does not: the deployment's cAdvisor reports it for the root cgroup alone, with no container label. Per-pod disk use is in the kubelet's `/stats/summary`, which no scrape collects. Images hold most of the node's used disk and the pods' own writes under a tenth, while a share is of the containers' total, so a disk share could pick a workload whose stop frees almost nothing. The owner decides whether `DiskPressure` stays on approval, or gets a share from another source, measured against the node's used bytes.
3. **Set `stoppable.storage`** for each shared storage, with its use and size as PromQL. Both pools are far below the 80% floor. Volumes without a StorageClass need a check that the class list can name them.
4. **Set the minimum share** from the shares the tool reports under real pressure (`docs/candidates.md`, Minimum share measurement). At rest the largest stoppable namespace holds under 9% of the node's container memory, so 20% picks nothing then.
5. **Set `stoppable.autonomous`** after the owner's yes.
