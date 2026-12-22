# Evals

`eval/run.ts` replays recorded alerts through the agent's own turn and grades each issue it would open: the cause and the fix by a judge model against the owner's record, the repository by code. Run it before and after a change of prompt, tool or model, on the same cases, trials and instructions commit, and compare the pass counts.

The cases hold cluster data, so they live in a private repository, which `EVAL_DIR` points at. Its README says how to add one.

## Run

Each run costs money, so ask the owner first. Use the key for local runs, never the production key, whose rate limit the live agent needs. `--cap-usd` bounds the whole run, the judge included. A trial starts only while the cap holds its worst case, the turn cap plus 1 USD, and a run that reports trials not run does not compare with another.

```
EVAL_DIR=<cases checkout> EVAL_CLONES=<parent of the GitOps clones> INSTRUCTIONS_DIR=<instructions checkout> \
  bun --env-file=.env eval/run.ts --cap-usd <usd> [--trials <n>] [--record] [case...]
```

The model, its price, the turn cap and `KUBE_EXTRA_KINDS` come from `config.yaml` or the environment, as on a real run. The clones need full history and the commits the cases name. Nothing is posted or filed: the Discord and GitHub settings are dropped.

The run writes its grades and transcripts to `<EVAL_DIR>/runs/`. Read the transcripts of the failures before trusting a score.

## What the replay answers

- GitOps files and commit history come from the clones, at the last commit before the alert.
- Metrics, logs and cluster state come from the recording. A call it lacks fails, names the calls that still answer, and counts under `misses`.
- With `--record`, a missing PromQL or LogQL query runs on `PROMETHEUS_URL` and `LOKI_URL` as of the alert and joins the case, unless it reaches past the alert or the store's retention. Record while both stores still hold the alert's hour, read what joined for a secret the redaction misses, commit the grown cases, then compare runs without the flag.
