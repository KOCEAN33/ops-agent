# Diagnosis quality

Status: doing

Make the agent trace causes further, offer the owner alternatives for the fix, and stay easy to maintain. The numbers come from the 76 turns in the production store, whose diagnoses matched the recorded fix on all 8 closed issues that have one. What limits it is evidence it cannot reach and hand-offs without a shape, not reasoning depth: the costliest turn spent 0.66 USD and the longest took 11 of 25 steps, so raising a cap changes nothing.

Order: look for the real alert of 9, then do the open code gaps of 12, which depend on nothing. 8 has a run open that needs the owner.

Done when the eval cases of step 8 pass at least as often as before the first change, and a real alert's issue shows a recommended fix with an alternative, on the repository its cause names.

Stops, each a question for the owner:

- Every eval run and the rest of the standards audit cost money or tokens.
- A push to main deploys to production, and each one needs the owner's yes. The approved pushes are used, the last for v0.12.0 (owner b02488bd 2026-12-23 03:02).
- Three proposals wait for the owner's answer: extend the private instructions' Korean rule from the issue's symptom and cause to the fix; switch this clone's `origin` to SSH, a git config write; name `src/agent/spend.ts` for the spend middleware in `CLAUDE.md`.

## Upkeep and cost

### 8. Compare with the eval baseline

Each run is 3 trials of the same 8 cases on `claude-sonnet-5-6`, in the evals repository's `runs/`:

| Commit | Passed | USD | Run |
|---|---|---|---|
| 6dd8c5e, the baseline | 22 of 24 | 12.02 | `2026-12-22T145916.542Z.json` |
| f266263 | 22 of 24 | 6.09 | `2026-12-22T163502.669Z.json` |
| e3a8432 | 21 of 23 | 6.07 | `2026-12-22T172716.167Z.json` |

The last run's cap of 12 left no room for its last trial, the third of a case that passed all 8 times it ran. All 23 of its issues hold a fix with an alternative. No turn of it had its reads cut, so the step that lets a cut turn record its summary is covered by tests alone. A run needs a cap of 14.

One case fails most, 5 of its 9 trials: its issue leaves open why the killed process grew, or recommends a higher limit.

Open: `claude-sonnet-5`, the fallback of both listed Sonnet models, has no eval run. The owner's standards ask for one on each model a fallback can reach, and the owner chose to run `claude-sonnet-5-6` alone (owner b02488bd 2026-12-23 01:34).

### 9. Confirm on a real alert

Every change here is deployed with v0.12.0, live since 2026-12-22 18:06 UTC, and no real turn has run on it. Look for one with `gh issue list --author app/kocean-ops-agent --search 'updated:>2026-12-22T18:06:00Z'` on each repository of `gitopsRepos` in homelab-workloads `ops-agent/envs/prod.yaml`. On the first, check that the issue shows the fix section with an alternative on the repository its cause names, and that `ops_agent_turn_cache_read_tokens` of a multi-step turn is above zero. Expect cache hits within a turn, not between turns, since the system prompt ends with the issue's state.

### 12. Close the standards gaps

- The tool, loop and model-provider pages of the owner's standards are audited. Open from them, beyond the steps above: a turn cut by a limit is stored as `done` and its post does not say so, failed calls are capped only when identical, and tool descriptions leave out their limits and when not to use them. The first two need only tests. A changed description changes the prompt, so an eval run follows it.
- About 30 other pages are not audited, at roughly 100,000 tokens a page.
