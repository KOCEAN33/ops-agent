# Evidence for memory kills

Status: doing

Make the agent explain why a process grew when a container's memory limit kills it, and recommend a fix that holds when it cannot. The case passes 6 of 6 trials with the `ContainerOOMKill` runbook, and the metrics store holds a test process's growth in `guest_cgroup_process_anon_bytes{id,process}`.

Stop: a push of the private instructions needs the owner's yes, since the live agent loads it at once.

## 1. Tell the agent about the series

The private instructions repository holds a commit, not pushed, that names the series on the metrics page and in the runbook. Push it, then delete this plan.
