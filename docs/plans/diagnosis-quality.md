# Diagnosis quality

Status: doing

Make the agent trace causes further, offer the owner alternatives for the fix, and stay easy to maintain. The numbers come from the 76 turns in the production store, whose diagnoses matched the recorded fix on all 8 closed issues that have one. What limits it is evidence it cannot reach and hand-offs without a shape, not reasoning depth: the costliest turn spent 0.66 USD and the longest took 11 of 25 steps, so raising a cap changes nothing.

Order: 8 first, since it measures the rest. Then 1, 2, 5, 6 and 7, then 9, then 3, 4, 10 and 11. 12 depends on nothing.

Done when the eval cases of step 8 pass at least as often as before the first change, and a real alert's issue shows a recommended fix with an alternative, on the repository its cause names.

Stops, each a question for the owner:

- Step 5 changes the three-section issue body in `docs/design/chosen.md`, Hand-off.
- Step 8 needs a home for its cases. Recorded turns hold cluster data, which the threat model keeps out of this repository.
- Every eval run and the rest of the standards audit cost money or tokens.

## Tracing the cause

### 1. Read other sessions

A session sees neither the other open sessions nor its group's earlier diagnoses, so one host reboot became three unrelated issues. Add a read tool over the store: the open sessions, and past hand-offs by alert name or namespace, each with its title, cause and issue. Hand-offs are model text written from stranger text, so they come back wrapped and redacted like any tool output.

### 2. Read a file by line range

`gitops_read` returns a file up to the contract's 30,000-character cut and takes no range, so the model cannot reach the rest. 6 of 67 reads were cut, two of them by more than 30,000 characters. Add an offset and a limit, and make the cut say which lines to ask for next.

### 3. Read a file at a commit

`gitops_commit` names the changed files and not what changed, so a turn that suspects a commit cannot confirm it. Let a read take a commit sha and return the whole file through `redactSecrets`, so before and after can be compared. A diff stays out for the reason in `docs/design/shape.md`, Tools: a hunk can carry a Secret's values without the `kind` line the redaction needs.

### 4. State how to investigate

`BASE_INSTRUCTIONS` in `src/agent/turn.ts` gives the role and the outputs and no method. Ask for rival causes, the read that would tell them apart, what changed just before the start, and a confidence with what was not checked. Check the private instructions repository first, so no rule lives in both.

## Alternatives and issue quality

### 5. Give the fix its own section

Fix options sit inside the cause text, in a different form each time. Add a field to `issue_summary` and a section to the issue body: the recommended fix, at least one alternative with its trade-off, and how to confirm the fix worked. Its heading goes in `src/owner/notices.ts`.

### 6. Open the issue where the fix lands

A session that never calls `issue_repository` files on the default repository, and the first write fixes the choice for good. Four open issues sit there while their own text places the fix on another listed repository. Make the repository a required field of `issue_summary` and drop the separate tool.

### 7. Stop malformed summaries

11 of 76 `issue_summary` calls were refused because the model wrote the cause inside the symptom as markup, and 16 of 75 hand-offs show a literal `\n` in the issue. Set `strict` on the tool, and turn a literal `\n` into a line break where the hand-off is built. Under `strict`, Claude Sonnet 5.6 can end a call with `schema_enforcement_failed`, which the AI SDK reports as finish reason `error` with the tool call dropped.

## Upkeep and cost

### 8. Build an eval set

Nothing measures whether a change of prompt, tool or model makes diagnoses better or worse. Start with the 8 closed issues that record their fix: replay each alert against recorded tool results, and grade the cause, the repository and the options against the recorded fix. Run it on demand before a change of prompt, tool or model.

The store holds the first turn of all 8. `gitops_read` and `gitops_search` give the recorded results byte for byte when run on the GitOps repositories at the last commit before the alert, so they need no recording and also answer calls the recorded turn never made. Metrics, logs and cluster state come from the recording alone. Keep the cases out of the GitOps repositories: the agent searches those and would find the answers.

### 9. Cache the prompt

89% of spend over the last 9 turns on Claude Sonnet 5.5 was input, resent at full price on each step. Add `cacheControl` to `MODEL_OPTIONS`. The system prompt ends with the issue's state, which changes between turns, so expect hits within a turn. The spend math already prices cache reads and 5-minute writes. Confirm with the cache-read tokens of a real turn, which no metric shows yet.

### 10. Handle a refusal

A safety refusal arrives as HTTP 200 with finish reason `content-filter`, and today it looks like a turn without an answer. Set the server-side fallback, count refusals as a metric, and log the SDK's warnings and the model that served the call. Check first how a fallback reports its usage, since spend that escapes the caps is a defect.

### 11. Split `attempt()`

`attempt()` in `src/agent/turn.ts` holds the spend middleware, the history, the loop, the final answer and the hand-off. Move the spend middleware out before the stopgap tools (`docs/plans/stopgaps.md`) add the Write record to the same function. Behavior stays the same, and the existing tests guard it.

### 12. Close the standards gaps

- The tool, loop and model-provider pages of the owner's standards are audited. Open from them, beyond the steps above: a turn cut by a limit is stored as `done` and its post does not say so, failed calls are capped only when identical, and tool descriptions leave out their limits and when not to use them.
- About 30 other pages are not audited, at roughly 100,000 tokens a page.
