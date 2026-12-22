# Diagnosis quality

Status: doing

Make the agent trace causes further, offer the owner alternatives for the fix, and stay easy to maintain. The numbers come from the 76 turns in the production store, whose diagnoses matched the recorded fix on all 8 closed issues that have one. What limits it is evidence it cannot reach and hand-offs without a shape, not reasoning depth: the costliest turn spent 0.66 USD and the longest took 11 of 25 steps, so raising a cap changes nothing.

Order: 8 first, which measures every change since its baseline. 9 waits for a real alert, and 12 depends on nothing.

Done when the eval cases of step 8 pass at least as often as before the first change, and a real alert's issue shows a recommended fix with an alternative, on the repository its cause names.

Stops, each a question for the owner:

- Every eval run and the rest of the standards audit cost money or tokens.
- A push to main deploys to production, and each one needs the owner's yes. The one approved push is used (owner 5a50df08 2026-12-23 01:04).
- Three proposals wait for the owner's answer: extend the private instructions' Korean rule from the issue's symptom and cause to the fix; switch this clone's `origin` to SSH, a git config write; name `src/agent/spend.ts` for the spend middleware in `CLAUDE.md`.

## Upkeep and cost

### 8. Compare with the eval baseline

The baseline, before any change to a prompt, tool or model, is 22 of 24 passed at commit 6dd8c5e: 3 trials of each of the 8 cases, `runs/2026-12-22T145916.542Z.json` in the evals repository. One case passed 1 of 3 and the other seven 3 of 3. Its two failures recommend raising a limit instead of fixing what reaches it, and both grades are checked by hand. Two of the 8 cases come from one incident.

Ask the owner before the run: the approval for the baseline covered that run alone (owner 5a50df08 2026-12-22 23:58). The owner's standards also ask for an eval run on each model a fallback can reach, about as much again, so ask for both at once: one run on `claude-sonnet-5-6` and one with `MODEL=claude-sonnet-5`, the fallback of both listed Sonnet models. The API takes this agent's requests on both. Run the same cases, trials and instructions commit (`docs/guides/evals.md`) without `--record` and compare the pass counts. Each run costs about 12 USD and needs a cap of 18, since a trial starts only with 6 USD left. Runs use the API key in the `.env` for local runs, never the production key.

### 9. Confirm on a real alert

The hand-off changes and prompt caching are deployed, and no real turn has run with them. On the first real alert, check that the API takes the strict `issue_summary`, that the issue shows the fix section on the repository its cause names, and that `ops_agent_turn_cache_read_tokens` of a multi-step turn is above zero. Expect cache hits within a turn, not between turns, since the system prompt ends with the issue's state. Before caching, 89% of spend over 9 turns was input, resent at full price on each step.

### 12. Close the standards gaps

- The tool, loop and model-provider pages of the owner's standards are audited. Open from them, beyond the steps above: a turn cut by a limit is stored as `done` and its post does not say so, failed calls are capped only when identical, and tool descriptions leave out their limits and when not to use them.
- About 30 other pages are not audited, at roughly 100,000 tokens a page.
