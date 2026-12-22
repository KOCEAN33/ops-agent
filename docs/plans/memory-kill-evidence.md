# Evidence for memory kills

Status: queued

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

## 1. A runbook for the alert

Add `runbooks/<alertname>.md` for the case's alert to the private instructions repository. It loads on that alert group alone, so no other case's prompt changes, and the eval run needs this case alone.

- When the evidence does not settle why the process grew, recommend first the change that cuts or bounds that process's own memory, and give a higher limit as an alternative.
- State what grew with the process as the likely cause and mark it as a guess, with the read that speaks against it.
- Write general rules. Naming the case's program or its answer would teach the test.

Run the case before the runbook is pushed, from a checkout of it as `INSTRUCTIONS_DIR`. How to run is in the evals repository's README. A trial starts only with 6 USD left under the cap.

## 2. Memory per process

Have the host's guest exporter write the memory of each guest's largest processes, labeled by process name and capped in number, so the series count stays bounded. The host's repository holds the exporter, in the role that writes the `guest_cgroup_*` series every 15 seconds. A process that lives less than one interval can still be missed, so check whether the kernel's process table at a kill reaches the log store, which holds what the interval misses.

Then name the new series in the instructions' metrics page, beside the other guest series.
