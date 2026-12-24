# Diagnosis quality

Status: doing

Make the agent trace causes further, offer the owner alternatives for the fix, and stay easy to maintain. The numbers come from the 76 turns in the production store, whose diagnoses matched the recorded fix on all 8 closed issues that have one. What limits it is evidence it cannot reach, hand-offs without a shape, and a spend estimate that cuts long turns (9), not reasoning depth.

Order: 9 is next. The owner deployed on the last run of 8, which stands as meeting its half of the done line (owner 91c9a1d1 2026-12-23 04:16).

Done when the eval cases of step 8 pass at least as often as before the first change, and a real alert's issue shows a recommended fix with an alternative, on the repository its cause names.

Stops, each a question for the owner:

- Every eval run and the rest of the standards audit cost money or tokens.
- A push to main deploys to production, and each one needs the owner's yes. The approved pushes are used, the last for v0.13.0 (owner 91c9a1d1 2026-12-23 04:16).
- Two proposals wait for the owner's answer: extend the private instructions' Korean rule from the issue's symptom and cause to the fix, and name `src/agent/spend.ts` for the spend middleware in `CLAUDE.md`.

## Upkeep and cost

### 8. Compare with the eval baseline

Each run is 3 trials of the same 8 cases on `claude-sonnet-5-6`, in the evals repository's `runs/`:

| Commit | Passed | USD | Run |
|---|---|---|---|
| 6dd8c5e, the baseline | 22 of 24 | 12.02 | `2026-12-22T145916.542Z.json` |
| f266263 | 22 of 24 | 6.09 | `2026-12-22T163502.669Z.json` |
| e3a8432 | 21 of 23 | 6.07 | `2026-12-22T172716.167Z.json` |
| aeb21bd | 21 of 24 | 5.69 | `2026-12-22T183309.771Z.json` |

The run at e3a8432 had a cap of 12, which left no room for its last trial, so a run needs a cap of 14. The run at aeb21bd covers the changed tool descriptions and is one pass under the baseline, a gap of one trial that 24 trials cannot tell from chance. All its issues hold a fix with an alternative, and no limit cut a turn of it, so tests alone cover the cut turns.

One case fails most, 7 of its 12 trials: its issue leaves open why the killed process grew, or recommends a higher limit. With the `ContainerOOMKill` runbook and the kernel's process table in its recording, it passes 6 of 6 (`2026-12-23T072829.419Z.json`), so its later counts do not compare with this table. The third failure at aeb21bd is the first of its case in the 12 trials of these runs: the issue names the retry loop but not why the program keeps retrying.

Open: `claude-sonnet-5`, the fallback of both listed Sonnet models, has no eval run. The owner's standards ask for one on each model a fallback can reach, and the owner chose to run `claude-sonnet-5-6` alone (owner b02488bd 2026-12-23 01:34).

### 9. Watch the tighter spend bound on a real long session

One incident raised seven alert groups at once, and the spend cap cut seven of its turns after 0.50 to 0.73 USD, with the turn cap at 5 USD. Four of the seven issues hold no fix. The bound that fixes this, and the closing step that records a cut turn's summary, are built and reviewed (Spend enforcement and Tool contract in `docs/design/shape.md`). The caps keep their values: the owner chose this over a higher turn cap (owner e278545e 2026-12-24 16:43).

The check left is a real one: find a later turn of a session that already holds a long turn, by its `model call` and `turn cut by a limit` lines in Loki.

Done when the deployed agent has taken such a turn past its first step, with no cut while its spend is far below the cap.

### 12. Close the standards gaps

- The tool, loop and model-provider pages of the owner's standards are audited, and what they found is built. About 30 other pages are not audited, at roughly 100,000 tokens a page.
