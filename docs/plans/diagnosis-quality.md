# Diagnosis quality

Status: doing

Make the agent trace causes further, offer the owner alternatives for the fix, and stay easy to maintain. The numbers come from the 76 turns in the production store, whose diagnoses matched the recorded fix on all 8 closed issues that have one. What limits it is evidence it cannot reach and hand-offs without a shape, not reasoning depth: the costliest turn spent 0.66 USD and the longest took 11 of 25 steps, so raising a cap changes nothing.

Order: 10, then 8, which measures every change since its baseline. 9 waits for a real alert, and 12 depends on nothing.

Done when the eval cases of step 8 pass at least as often as before the first change, and a real alert's issue shows a recommended fix with an alternative, on the repository its cause names.

Stops, each a question for the owner:

- Every eval run and the rest of the standards audit cost money or tokens.
- A push to main deploys to production, and each one needs the owner's yes. The one approved push is used (owner 5a50df08 2026-12-23 01:04).
- Three proposals wait for the owner's answer: extend the private instructions' Korean rule from the issue's symptom and cause to the fix; switch this clone's `origin` to SSH, a git config write; name `src/agent/spend.ts` for the spend middleware in `CLAUDE.md`.

## Upkeep and cost

### 10. Handle a refusal

A safety refusal arrives as HTTP 200 with finish reason `content-filter`, and today it looks like a turn without an answer. Set the server-side fallback, count refusals as a metric, and log the SDK's warnings and the model that served the call.

- Name the fallback model, never `"default"`, whose routing Anthropic can change to a model without a known price. Claude Sonnet 5.6 permits `claude-sonnet-5-5` and `claude-sonnet-5`. For the category an ops agent is likeliest to hit, `cyber`, Anthropic's own routing goes to `claude-sonnet-5`: 2 USD input, 10 output, 0.20 cache read and 2.50 cache write per million tokens.
- Spend escapes the caps without a change to `src/agent/spend.ts`. Each attempt is billed at its own model's price, and once a fallback served the call the SDK's `usage` holds the fallback's attempt alone. Sum every entry of `providerMetadata.anthropic.iterations`, each at its model's price, and keep the whole reservation for a model without a price. An entry leaves out its cache counts when they are zero.
- Reserve the worst case of both attempts, and refuse a start whose fallback has no price.
- A declined attempt reports its tokens whether or not it is billed, so charging all of them errs high.
- The SDK sends a fallback list with the `server-side-fallback-2026-06-01` beta, which answers 400 when the fallback model lacks the request's thinking or effort setting. Set both on the list's entry. The API checks the list before the first attempt, so any call shows whether it accepts the request.
- A refused step's text is partial: drop it and the message holding it, skip the call that asks again for an answer, and tell the owner the model refused. A `fallback` block stays in the stored messages where it stood, and the check for a last step of thinking alone must count it as holding no answer.

Sources: https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/pricing, and `requests` and `responses` beside it.

### 8. Compare with the eval baseline

The baseline, before any change to a prompt, tool or model, is 22 of 24 passed at commit 6dd8c5e: 3 trials of each of the 8 cases, `runs/2026-12-22T145916.542Z.json` in the evals repository. One case passed 1 of 3 and the other seven 3 of 3. Its two failures recommend raising a limit instead of fixing what reaches it, and both grades are checked by hand. Two of the 8 cases come from one incident.

Ask the owner before the run: the approval for the baseline covered that run alone (owner 5a50df08 2026-12-22 23:58). The owner's standards also ask for an eval run on each model a fallback can reach, about as much again, so ask for both at once. After step 10, run the same cases, trials and instructions commit (`docs/guides/evals.md`) without `--record` and compare the pass counts. It costs about 12 USD. Runs use the API key in the `.env` for local runs, never the production key.

### 9. Confirm on a real alert

The hand-off changes and prompt caching are deployed, and no real turn has run with them. On the first real alert, check that the API takes the strict `issue_summary`, that the issue shows the fix section on the repository its cause names, and that `ops_agent_turn_cache_read_tokens` of a multi-step turn is above zero. Expect cache hits within a turn, not between turns, since the system prompt ends with the issue's state. Before caching, 89% of spend over 9 turns was input, resent at full price on each step.

### 12. Close the standards gaps

- The tool, loop and model-provider pages of the owner's standards are audited. Open from them, beyond the steps above: a turn cut by a limit is stored as `done` and its post does not say so, failed calls are capped only when identical, and tool descriptions leave out their limits and when not to use them.
- About 30 other pages are not audited, at roughly 100,000 tokens a page.
