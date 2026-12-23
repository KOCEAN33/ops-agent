# Evidence for memory kills

Status: doing

Make the agent explain why a process grew when a container's memory limit kills it, and recommend a fix that holds when it cannot. The owner ordered a root fix for the eval case that fails most (owner 91c9a1d1 2026-12-23 04:16). The two parts below are the agent's reading of that order, not a shape the owner chose.

The case is the one the runs table of `docs/plans/diagnosis-quality.md` calls the most failing, a memory kill in a guest of the virtualization host. What its transcripts and the owner's record show:

- The agent names the killed process, what started it and the load that rose with it. It cannot show that the process's memory grows with that load: the recorded cause rests on sizes the owner measured by hand, and the metrics hold memory per guest, not per process.
- One read points the other way. The next run of the same program passed under the same load, so the agent lowers its confidence and recommends a higher limit or a time limit. The grader accepts only a fix that cuts or bounds the process's own memory.
- Five of 12 trials pass on the same tools by stating the link as a guess, so a rule for the fix can help without new evidence.
- The incident itself is fixed in the host's repository. Its logs are past the log store's retention, so the case's recording cannot grow.

Done when the case passes at least 5 of 6 trials with the runbook, and the metrics store holds a guest process's memory from before a kill, or from a test process that stands in for one.

Stops, each a question for the owner:

- Every eval run, every push to main, and a push of the private instructions, which the live agent loads at once.
- Applying the exporter to the virtualization host.

## 1. Run the case with the runbook

`runbooks/ContainerOOMKill.md` is committed in the private instructions repository and not pushed. It loads on that alert group alone, so no other case's prompt changes, and the run needs this case alone. It holds general rules: naming the case's program or its answer would teach the test.

The first run passed 2 of 6 (`runs/2026-12-23T065938.121Z.json` in the evals repository, 1.99 USD). The fix passed in all 6, and the cause failed in 4: those issues name the load but argue against it from the next run, which passed under the same load. The runbook asks for the read that speaks against the cause, which invites this. All 6 also asked for the kernel's process table, which the recording lacks and the host's journal still holds. Before another run, reword the rule so a marked guess stays the conclusion, and ask the owner whether the table may join the case.

Run 6 trials of the case from a checkout of that commit as `INSTRUCTIONS_DIR`, with `--cap-usd 10`. How to run is in the evals repository's README. A trial cost 0.24 to 0.82 USD in earlier runs, and one starts only with 6 USD left under the cap. Push the runbook when at least 5 pass.

## 2. Apply the exporter

The host's repository holds a commit, not pushed, whose guest exporter writes `guest_cgroup_process_anon_bytes{id,process}` every 15 seconds: the anonymous memory of each container's 5 largest process names. Processes of one name are summed, so a daemon that forks can read above its real size, and the series serves as a trend. A VM gets none, since its cgroup holds only QEMU.

- Push it, then apply it with `make exporters` from the Mac mini, whose key the host accepts. Do a check-mode run first: that clone is behind, so other changes of the role can come along.
- Start a test process in a container that grows for over a minute and stays under the container's limit, and read its growth back from the metrics store.
- Name the series in the instructions' metrics page, beside the other guest series, and in the runbook's step on the growth.

A process that lives less than one interval can be missed. The kernel's process table covers it: the host's journal holds every row of the table from the case's kill, and the log agent ships that journal without a filter. Only the table's header is confirmed in the log store, so check for the rows at the next kill.
