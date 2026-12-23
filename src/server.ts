import { anthropic } from "@ai-sdk/anthropic";
import { timingSafeEqual } from "node:crypto";
import { readInstructions, runTurn, type AgentDeps } from "./agent/turn";
import { parseWebhook } from "./alert";
import { Metrics } from "./metrics";
import { connect, onMessage, onPress, Outbox, whileTyping } from "./owner/discord";
import { loadConfig, settingsFromYaml, type Config } from "./config";
import { githubApp } from "./github";
import { gitopsHistoryTools, gitopsTools } from "./tools/gitops";
import { githubApi, IssueQueue, issueSummaryTool } from "./owner/issues";
import { kubeTools, type KubeConn } from "./tools/kube";
import { lokiTools, promTools, sourcesReady } from "./tools/query";
import { sessionTools } from "./tools/sessions";
import { stopgapTools } from "./tools/stopgap";
import { TurnQueue } from "./queue";
import { seedSpend } from "./seed";
import { Store } from "./store";
import type { ReadTool } from "./tools/contract";
import { notices } from "./owner/notices";

export interface ServerDeps {
  store: Store;
  token: string;
  // Starts the turns the store holds, a new one included.
  kick: () => void;
}

// Alertmanager sends the token through webhook_config.http_config.authorization.
// Any pod that reaches the Service can POST here, and a forged notification
// both spends credit and writes into a session's history.
function authorized(req: Request, token: string): boolean {
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function createHandler(d: ServerDeps) {
  return async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (req.method !== "POST" || pathname !== "/alertmanager") {
      return new Response(null, { status: 404 });
    }
    if (!authorized(req, d.token)) return new Response(null, { status: 401 });
    const n = parseWebhook(await req.json().catch(() => null));
    if (!n) return new Response(null, { status: 400 });
    const { sessionId, turnId } = d.store.noteFiring(n.key, n.firing, n.text);
    console.log(JSON.stringify({ msg: "alert group", ...n.key, sessionId, changed: turnId !== null }));
    if (turnId !== null) d.kick();
    // Alertmanager only needs to know the notification arrived. The turn is
    // stored before the response and runs after it, so a slow model never
    // times out the webhook and a crash never loses the turn.
    return Response.json(n.key, { status: 202 });
  };
}

// Serves the metrics on their own port, so the scraper the NetworkPolicy
// admits there never reaches the webhook.
export function metricsHandler(metrics: Metrics) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "GET" || new URL(req.url).pathname !== "/metrics") return new Response(null, { status: 404 });
    return new Response(metrics.text(), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } });
  };
}

// One threat raises alerts in many groups at once. The limit keeps their turns
// from all reserving the month's spend in the same minute.
const PARALLEL_TURNS = 4;
// The SDK already retries a failed call twice within seconds, so a turn that
// still fails waits for an outage to pass.
const RETRY_MS = 60_000;
const MAX_ATTEMPTS = 3;
// The stores answer within a few minutes of a node reboot. A turn that waited
// this long runs anyway, since a store may be the thing that is down.
const SOURCES_WAIT_MS = 5 * 60_000;
// A call that writes MAX_OUTPUT_TOKENS takes a few minutes.
const STEP_TIMEOUT_MS = 10 * 60_000;
// Each step resends the history, and the spend middleware reserves a call at
// one input token per prompt byte. At Claude Sonnet 5.6's price, 100 KB of
// history reserves about 0.26 USD of input on every step, and as much again for
// its fallback model.
const COMPACTION = { maskBytes: 50_000, summaryBytes: 100_000 };
// Every producer of a post, a restart included, is covered by one poll.
const OUTBOX_POLL_MS = 2_000;

// GitHub allows 5,000 requests an hour to an installation, and a failing write
// is retried on each poll.
const ISSUE_POLL_MS = 10_000;
// An issue the owner closed ends its session within this long. Each check
// reads every open session's issue.
const ISSUE_WATCH_MS = 5 * 60_000;

// The owner's time to press a button. The turn holds its slot meanwhile, and
// the wait shares STEP_TIMEOUT_MS with the model call before it.
const APPROVAL_WAIT_MS = 5 * 60_000;
const APPROVAL_POLL_MS = 500;

const GITHUB_API = "https://api.github.com";

const SERVICE_ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount";

async function kubeConn(k: NonNullable<Config["kube"]>): Promise<KubeConn> {
  return {
    url: k.url,
    token: async () => (k.serviceAccount ? (await Bun.file(`${SERVICE_ACCOUNT}/token`).text()).trim() : null),
    ca: k.serviceAccount ? await Bun.file(`${SERVICE_ACCOUNT}/ca.crt`).text() : undefined,
  };
}

async function readTools(c: Config, store: Store, now: () => Date): Promise<Record<string, ReadTool>> {
  const k = c.kube;
  // Config fails the start when reads or issues are on without a repository.
  // The summary names a repository whenever repositories are listed, so a
  // hand-off queued while issues are off keeps the model's choice.
  const names = c.gitopsRepos.map((r) => r.split("/")[1]!) as [string, ...string[]];
  return {
    ...(k && kubeTools(await kubeConn(k), c.kubeKinds)),
    ...(c.prometheusUrl && promTools({ url: c.prometheusUrl, now })),
    ...(c.lokiUrl && lokiTools({ url: c.lokiUrl, now })),
    ...(c.gitopsDir && gitopsTools(c.gitopsDir, names)),
    ...(c.github && gitopsHistoryTools(githubApp({ apiUrl: GITHUB_API, ...c.github, now }), c.gitopsRepos, now)),
    ...sessionTools(store),
    ...issueSummaryTool(names),
  };
}

if (import.meta.main) {
  // A variable set in the environment, such as on the command line, wins over
  // the local file.
  const local = Bun.file("config.yaml");
  const config = loadConfig({ ...((await local.exists()) ? settingsFromYaml(await local.text()) : {}), ...process.env });
  const store = new Store(config.dbPath);
  const now = () => new Date();
  const s = config.stopgaps;
  const agent: AgentDeps = {
    model: anthropic(config.model),
    price: config.price,
    fallback: config.fallback,
    turnCapUsd: config.turnCapUsd,
    monthlyCapUsd: config.monthlyCapUsd,
    store,
    instructions: async (alertname) => {
      if (!config.instructionsDir) return "";
      const text = await readInstructions(config.instructionsDir, alertname);
      if (text !== null) return text;
      // A missing clone would otherwise fail every turn. The turn runs on the
      // base instructions, and the owner hears of it once a day.
      console.error(JSON.stringify({ msg: "instructions clone missing", dir: config.instructionsDir }));
      store.noticeOnce(`instructions-missing ${now().toISOString().slice(0, 10)}`, notices.instructionsMissing);
      return "";
    },
    now,
    tools: await readTools(config, store, now),
    ...(s && {
      stopgaps: stopgapTools({
        store,
        // Config fails the start when the stopgaps are on without it.
        kube: await kubeConn(config.kube!),
        namespaces: s.namespaces,
        applicationNamespaces: s.applicationNamespaces,
        label: s.label,
        threat: config.prometheusUrl ? { url: config.prometheusUrl, now, storage: s.storage } : null,
        autonomous: s.autonomous,
        approvals: config.discord !== null,
        waitMs: APPROVAL_WAIT_MS,
        pollMs: APPROVAL_POLL_MS,
      }),
    }),
    stepTimeoutMs: STEP_TIMEOUT_MS,
    compaction: COMPACTION,
    metrics: new Metrics(),
  };
  const toolNames = Object.keys({ ...agent.tools, ...agent.stopgaps?.(0) });
  console.log(JSON.stringify({ msg: "tools", tools: toolNames }));

  const d = config.discord;
  // The gateway queues replies through the queue made below.
  const api =
    d &&
    connect(
      d.token,
      (m) => onMessage({ store, ownerId: d.ownerId, kick: () => queue.kick() }, m),
      (p) => onPress({ store, ownerId: d.ownerId }, p),
    );
  const queue = new TurnQueue({
    store,
    // A session's first turn has no thread yet to show typing in. A turn the
    // monthly cap refuses, by the same test runTurn makes first, does no work
    // and retries each minute, so it shows no typing either.
    run: async (turn) => {
      const thread = api && store.thread(turn.sessionId)?.threadId;
      const capped = store.monthSpend(now().toISOString().slice(0, 7)) >= agent.monthlyCapUsd;
      return thread && !capped ? whileTyping(api, thread, () => runTurn(agent, turn)) : runTurn(agent, turn);
    },
    now,
    limit: PARALLEL_TURNS,
    retryMs: RETRY_MS,
    maxAttempts: MAX_ATTEMPTS,
    ready: { check: () => sourcesReady(config), waitMs: SOURCES_WAIT_MS },
  });
  // Before any turn runs, so none spends against a month restarted at zero. A
  // new file holds no session, so a reply the gateway passes on meanwhile
  // queues nothing.
  // Litestream's restore runs before the agent, so the store marks a file
  // missing at start as waiting for the seed.
  if (store.seedPending() && config.prometheusUrl && config.spendSeedJob) {
    await seedSpend({ store, url: config.prometheusUrl, job: config.spendSeedJob, now: now() });
  }
  // Turns a crash or a restart cut short run again.
  queue.kick();

  if (d && api) {
    const outbox = new Outbox({ store, api, channelId: d.channelId, linkHosts: config.linkHosts });
    setInterval(() => void outbox.flush(), OUTBOX_POLL_MS);
  } else {
    console.log(JSON.stringify({ msg: "discord off: posts wait in the store" }));
  }

  const g = config.github;
  if (g) {
    // A key that does not parse stops the start here.
    const api = githubApi({ apiUrl: GITHUB_API, ...g, now });
    const issues = new IssueQueue({ store, api, linkHosts: config.linkHosts, repos: config.gitopsRepos });
    setInterval(() => void issues.flush(), ISSUE_POLL_MS);
    setInterval(() => void issues.watch(), ISSUE_WATCH_MS);
  } else {
    console.log(JSON.stringify({ msg: "issues off: hand-offs wait in the store" }));
  }

  const server = Bun.serve({
    port: config.port,
    // A notification is a few kilobytes. Bun's default allows 128 MB.
    maxRequestBodySize: 1024 * 1024,
    fetch: createHandler({ store, token: config.webhookToken, kick: () => queue.kick() }),
  });
  console.log(`listening on ${server.url}`);
  if (config.metricsPort !== null) {
    // Every known series shows from the first scrape, so a dashboard's rate()
    // sees its first change. A turn can still settle before that scrape.
    const model = { model: agent.model.modelId };
    agent.metrics.spendReserved.inc(model, 0);
    agent.metrics.spendRefunded.inc(model, 0);
    for (const end of ["done", "steps", "budget", "repeated-calls", "failed-calls", "monthly-cap", "failed"] as const) agent.metrics.turns.inc({ end }, 0);
    for (const m of [model, ...(agent.fallback ? [{ model: agent.fallback.model }] : [])]) agent.metrics.refusals.inc(m, 0);
    for (const tool of toolNames) agent.metrics.toolCalls.inc({ tool }, 0);
    const m = Bun.serve({ port: config.metricsPort, fetch: metricsHandler(agent.metrics) });
    console.log(`metrics on ${m.url}`);
  }
}
