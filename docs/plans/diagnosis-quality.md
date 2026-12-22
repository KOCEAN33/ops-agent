# Diagnosis quality

Status: doing

Make the agent trace causes further, offer the owner alternatives for the fix, and stay easy to maintain. The numbers come from the 76 turns in the production store, whose diagnoses matched the recorded fix on all 8 closed issues that have one. What limits it is evidence it cannot reach and hand-offs without a shape, not reasoning depth: the costliest turn spent 0.66 USD and the longest took 11 of 25 steps, so raising a cap changes nothing.

Order: 3, 4 and 10, then 8, which measures every change since its baseline. 9 waits for a real alert, and 12 depends on nothing.

Done when the eval cases of step 8 pass at least as often as before the first change, and a real alert's issue shows a recommended fix with an alternative, on the repository its cause names.

Stops, each a question for the owner:

- Every eval run and the rest of the standards audit cost money or tokens.

## Tracing the cause

### 3. Read a file at a commit

`gitops_commit` names the changed files and not what changed, so a turn that suspects a commit cannot confirm it. Let a read take a commit sha and return the whole file through `redactSecrets`, so before and after can be compared. A diff stays out for the reason in `docs/design/shape.md`, Tools: a hunk can carry a Secret's values without the `kind` line the redaction needs.

### 4. State how to investigate

`BASE_INSTRUCTIONS` in `src/agent/turn.ts` gives the role and the outputs and no method. Ask for rival causes, the read that would tell them apart, what changed just before the start, and a confidence with what was not checked. Check the private instructions repository first, so no rule lives in both, and ask the owner to extend its rule on the issue's language to the fix, which it does not name.

## Upkeep and cost

### 8. Compare with the eval baseline

The baseline, before any change to a prompt, tool or model, is 22 of 24 passed at commit 6dd8c5e: 3 trials of each of the 8 cases, `runs/2026-12-22T145916.542Z.json` in the evals repository. One case passed 1 of 3 and the other seven 3 of 3. Its two failures recommend raising a limit instead of fixing what reaches it, and both grades are checked by hand. Two of the 8 cases come from one incident.

After the steps above, run the same cases, trials and instructions commit (`docs/guides/evals.md`) without `--record` and compare the pass counts. It costs about 12 USD. Runs use the API key in the `.env` for local runs, never the production key.

### 9. Confirm on a real alert

The hand-off changes and prompt caching are deployed, and no real turn has run with them. On the first real alert, check that the API takes the strict `issue_summary`, that the issue shows the fix section on the repository its cause names, and that `ops_agent_turn_cache_read_tokens` of a multi-step turn is above zero. Expect cache hits within a turn, not between turns, since the system prompt ends with the issue's state. Before caching, 89% of spend over 9 turns was input, resent at full price on each step.

### 10. Handle a refusal

A safety refusal arrives as HTTP 200 with finish reason `content-filter`, and today it looks like a turn without an answer. Set the server-side fallback, count refusals as a metric, and log the SDK's warnings and the model that served the call. Check first how a fallback reports its usage, since spend that escapes the caps is a defect.

### 12. Close the standards gaps

- The tool, loop and model-provider pages of the owner's standards are audited. Open from them, beyond the steps above: a turn cut by a limit is stored as `done` and its post does not say so, failed calls are capped only when identical, and tool descriptions leave out their limits and when not to use them.
- About 30 other pages are not audited, at roughly 100,000 tokens a page.
