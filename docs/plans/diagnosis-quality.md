# Diagnosis quality

Status: doing

Make the agent trace causes further, offer the owner alternatives for the fix, and stay easy to maintain. The numbers come from the 76 turns in the production store, whose diagnoses matched the recorded fix on all 8 closed issues that have one. What limits it is evidence it cannot reach and hand-offs without a shape, not reasoning depth: the costliest turn spent 0.66 USD and the longest took 11 of 25 steps, so raising a cap changes nothing.

Order: 11 first. 9 waits for a real alert, and 12 depends on nothing.

Done when the eval cases of step 8 pass at least as often as before the first change, and a real alert's issue shows a recommended fix with an alternative, on the repository its cause names.

Stops, each a question for the owner:

- Every eval run and the rest of the standards audit cost money or tokens.
- A push to main deploys to production, and each one needs the owner's yes. The one approved push is used (owner 5a50df08 2026-12-23 01:04).
- Three proposals wait for the owner's answer: extend the private instructions' Korean rule from the issue's symptom and cause to the fix; switch this clone's `origin` to SSH, a git config write; name `src/agent/spend.ts` for the spend middleware in `CLAUDE.md`.

## Upkeep and cost

### 8. Compare with the eval baseline

The changes pass as often as the baseline: 22 of 24 on `claude-sonnet-5-6` at commit f266263 (`runs/2026-12-22T163502.669Z.json` in the evals repository) against 22 of 24 at 6dd8c5e (`runs/2026-12-22T145916.542Z.json`), each 3 trials of the same 8 cases. The run cost 6.09 USD against 12.02, and its trials took 1,918 seconds in total against 1,368. A run needs a cap of 12.

Open: `claude-sonnet-5`, the fallback of both listed Sonnet models, has no eval run. The owner's standards ask for one on each model a fallback can reach, and the owner chose to run `claude-sonnet-5-6` alone (owner b02488bd 2026-12-23 01:34).

### 11. Keep the summary when repeated calls cut the reads

Both failures of the second run, and one passing trial of the baseline, recorded no `issue_summary`, so the issue had no fix section and opened on the default repository. In the two failures, two repeated identical calls set tool choice `none` for the next step, that step ended without text, and the request for an answer allows no tool either, so the model could no longer record a summary. In one of them both repeats came in one step, before the model could read the first one's error.

Let the model still call `issue_summary` once reads are cut and none is recorded, and count repeats in one step once. Done when tests cover both, and an eval run, which needs the owner's yes, has a fix section in all 24 issues and passes at least 22.

### 9. Confirm on a real alert

The hand-off changes and prompt caching are deployed, and no real turn has run with them. On the first real alert, check that the API takes the strict `issue_summary`, that the issue shows the fix section on the repository its cause names, and that `ops_agent_turn_cache_read_tokens` of a multi-step turn is above zero. Expect cache hits within a turn, not between turns, since the system prompt ends with the issue's state. Before caching, 89% of spend over 9 turns was input, resent at full price on each step.

### 12. Close the standards gaps

- The tool, loop and model-provider pages of the owner's standards are audited. Open from them, beyond the steps above: a turn cut by a limit is stored as `done` and its post does not say so, failed calls are capped only when identical, and tool descriptions leave out their limits and when not to use them.
- About 30 other pages are not audited, at roughly 100,000 tokens a page.
