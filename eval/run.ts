import { anthropic } from "@ai-sdk/anthropic";
import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { Case } from "./case";
import { grade, type Grade } from "./grade";
import { checkout, localHistory, replayTools, type Miss } from "./replay";
import { readInstructions, runTurn, type AgentDeps } from "../src/agent/turn";
import { loadConfig, price, settingsFromYaml } from "../src/config";
import { Metrics } from "../src/metrics";
import { issueBody, issueRepositoryTool, issueSummaryTool } from "../src/owner/issues";
import { Store } from "../src/store";
import { gitopsHistoryTools, gitopsTools } from "../src/tools/gitops";
import { kubeTools } from "../src/tools/kube";
import { lokiTools, promTools } from "../src/tools/query";
import { sessionTools } from "../src/tools/sessions";

// Fixed, so scores from different runs compare. It differs from the agent's
// model, which would share its blind spots.
const JUDGE = "claude-opus-5-5";
const STEP_TIMEOUT_MS = 10 * 60_000;
// Over the judge's worst case: a full issue body in, MAX_OUTPUT_TOKENS out.
const JUDGE_USD = 1;
// Nothing answers here, so a call that escapes the replay fails instead of
// reaching a cluster.
const NOWHERE = "http://replay.invalid";

const { values: args, positionals: only } = parseArgs({
  allowPositionals: true,
  options: {
    "cap-usd": { type: "string" },
    trials: { type: "string", default: "1" },
    // Fills the recordings from the configured metrics and log stores.
    record: { type: "boolean", default: false },
  },
});
const capUsd = Number(args["cap-usd"]);
const trials = Number(args.trials);
if (!(capUsd > 0) || !(trials >= 1)) throw new Error("usage: bun eval/run.ts --cap-usd <usd> [--trials <n>] [--record] [case...]");
const { EVAL_DIR, EVAL_CLONES } = process.env;
if (!EVAL_DIR || !EVAL_CLONES) throw new Error("EVAL_DIR and EVAL_CLONES are not set");

const local = Bun.file("config.yaml");
const env = { ...((await local.exists()) ? settingsFromYaml(await local.text()) : {}), ...process.env };
// Nothing an eval finds goes to the owner's channels.
for (const name of Object.keys(env)) if (/^(DISCORD|GITHUB)_/.test(name)) delete env[name];
const config = loadConfig({ ...env, DB_PATH: ":memory:", WEBHOOK_TOKEN: "unused" });
const instructionsDir = config.instructionsDir;
if (!instructionsDir) throw new Error("INSTRUCTIONS_DIR is not set");
if (args.record && !(config.prometheusUrl && config.lokiUrl)) throw new Error("--record needs PROMETHEUS_URL and LOKI_URL");

// A turn cut by the run's cap would be graded as a worse diagnosis, so a trial
// starts only with room for the turn cap it has in production.
const TRIAL_USD = config.turnCapUsd + JUDGE_USD;
if (capUsd < TRIAL_USD) throw new Error(`--cap-usd must be at least ${TRIAL_USD}, one trial's worst case`);

const names = [...new Bun.Glob("*.json").scanSync(join(EVAL_DIR, "cases"))].map((f) => basename(f, ".json")).sort();
const unknown = only.filter((n) => !names.includes(n));
if (unknown.length > 0 || names.length === 0) throw new Error(`no case ${unknown.join(", ")} under ${EVAL_DIR}/cases`);

interface Trial {
  case: string;
  trial: number;
  // Null when the trial failed before its grade, and error says why.
  grade: Grade | null;
  error?: string;
  usd: number;
  seconds: number;
  misses: Miss[];
  issue?: { repo: string; body: string };
  messages: unknown[];
}

let spent = 0;

async function runTrial(name: string, c: Case, trial: number, dir: string): Promise<Trial> {
  const now = () => new Date(c.at);
  const repos = c.repos.map((r) => r.repo);
  const listed = repos.map((r) => r.split("/")[1]!) as [string, ...string[]];
  const misses: Miss[] = [];
  const store = new Store(":memory:", now);
  const agent: AgentDeps = {
    model: anthropic(config.model),
    price: config.price,
    turnCapUsd: config.turnCapUsd,
    // The store is the trial's own, so its month may hold what the run has left.
    monthlyCapUsd: capUsd - spent,
    store,
    instructions: async (alertname) => (await readInstructions(instructionsDir!, alertname))!,
    now,
    tools: {
      ...replayTools(
        {
          ...kubeTools({ url: NOWHERE, token: async () => null }, config.kubeKinds),
          ...promTools({ url: config.prometheusUrl ?? NOWHERE, now }),
          ...lokiTools({ url: config.lokiUrl ?? NOWHERE, now }),
        },
        c,
        { live: args.record, misses },
      ),
      ...gitopsTools(dir, listed),
      ...gitopsHistoryTools(localHistory(c, EVAL_CLONES!), repos, now),
      // The trial's store holds its own session alone.
      ...sessionTools(store),
      ...issueRepositoryTool(listed),
      ...issueSummaryTool(),
    },
    stepTimeoutMs: STEP_TIMEOUT_MS,
    compaction: { maskBytes: Infinity, summaryBytes: Infinity },
    metrics: new Metrics(),
  };
  const started = performance.now();
  const month = c.at.slice(0, 7);
  const firing = Array.from({ length: c.firing }, (_, i) => String(i));
  const { sessionId, turnId } = store.noteFiring({ alertname: c.alertname, namespace: c.namespace }, firing, c.text);
  let issue: Trial["issue"];
  let graded: Grade | null = null;
  let error: string | undefined;
  try {
    const r = await runTurn(agent, { id: turnId!, sessionId, text: c.text });
    if ("skipped" in r) throw new Error(`turn stopped: ${r.skipped}`);
    const { handoff } = store.nextIssueWrite()!;
    // The repository IssueQueue would open it on.
    issue = { repo: listed.find((n) => n === handoff.repo) ?? listed[0], body: issueBody(handoff, config.linkHosts, "eval") };
    const judge = { ...agent, model: anthropic(JUDGE), price: price({}, JUDGE) };
    graded = await grade(judge, month, store.addTurn(sessionId, "grade"), c.expected, issue);
  } catch (e) {
    error = String(e);
  }
  const usd = store.monthSpend(month);
  spent += usd;
  return { case: name, trial, grade: graded, error, usd, seconds: (performance.now() - started) / 1000, misses, issue, messages: store.messages(sessionId) };
}

const commit = async (dir: string) => (await $`git -C ${dir} describe --always --dirty --abbrev=12 --exclude ${"*"}`.text()).trim();
const report = {
  started: new Date().toISOString(),
  model: config.model,
  judge: JUDGE,
  agent: await commit("."),
  instructions: await commit(instructionsDir),
  trials: [] as Trial[],
  // Trials the cap left no room for. A run with any does not compare.
  notRun: 0,
};
const out = join(EVAL_DIR, "runs", `${report.started.replaceAll(":", "")}.json`);

for (const name of only.length > 0 ? only : names) {
  const file = Bun.file(join(EVAL_DIR, "cases", `${name}.json`));
  const c = Case.parse(await file.json());
  const dir = await mkdtemp(join(tmpdir(), "ops-agent-eval-"));
  try {
    await checkout(c, EVAL_CLONES, dir);
    for (let trial = 1; trial <= trials; trial++) {
      if (capUsd - spent < TRIAL_USD) {
        report.notRun++;
        continue;
      }
      const t = await runTrial(name, c, trial, dir);
      report.trials.push(t);
      // Written after each trial, so a run cut short keeps what it paid for.
      await Bun.write(out, JSON.stringify(report, null, 1));
      if (args.record) await Bun.write(file, `${JSON.stringify(c, null, 1)}\n`);
      const g = t.grade;
      const marks = g ? `cause=${g.cause} fix=${g.fix} repo=${g.repo}` : t.error;
      console.log(`${g?.pass ? "PASS" : "FAIL"} ${name} #${trial} ${marks} misses=${t.misses.length} usd=${t.usd.toFixed(2)} s=${t.seconds.toFixed(0)}`);
    }
  } finally {
    await rm(dir, { recursive: true });
  }
}
await Bun.write(out, JSON.stringify(report, null, 1));
const passed = report.trials.filter((t) => t.grade?.pass).length;
console.log(`${passed}/${report.trials.length} passed, ${report.notRun} not run for the cap, ${spent.toFixed(2)} USD, ${out}`);
