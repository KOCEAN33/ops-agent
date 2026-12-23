import { z } from "zod";
import { MAX_RESULT_CHARS, readTool, ToolError, type ReadTool } from "./contract";

export interface QueryDeps {
  // The base URL, without a trailing slash.
  url: string;
  now: () => Date;
}

const SECONDS = { s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800 } as const;
const DURATION = /^(\d+)([smhdw])$/;
const seconds = (d: string) => {
  const [, n, unit] = DURATION.exec(d)!;
  return Number(n) * SECONDS[unit as keyof typeof SECONDS];
};

export const time = z
  .string()
  .refine((s) => DURATION.test(s) || !Number.isNaN(Date.parse(s)), "a duration such as 30m, or an RFC 3339 timestamp")
  .describe("A duration before now, such as 30m or 2d, or an RFC 3339 timestamp.");

// Unix seconds.
export const at = (t: string | undefined, now: Date, otherwise: number) =>
  t === undefined ? now.getTime() / 1000 - otherwise : DURATION.test(t) ? now.getTime() / 1000 - seconds(t) : Date.parse(t) / 1000;

export const iso = (s: number) => new Date(s * 1000).toISOString();

function range(start: string | undefined, end: string | undefined, now: Date) {
  const r = { start: at(start, now, 3_600), end: at(end, now, 0) };
  if (r.start >= r.end) throw new ToolError(`start ${iso(r.start)} is not before end ${iso(r.end)}`, "Call again with start before end.");
  return r;
}

const MAX_SERIES = 50;
const MAX_POINTS = 250;
const MAX_LINE = 500;
// What a longer line keeps. An error line often opens with the command that
// failed and ends with the reason.
const LINE_HEAD = 200;
const LINE_TAIL = 300;

const cutLine = (line: string) =>
  line.length <= MAX_LINE ? line : `${line.slice(0, LINE_HEAD)} [${line.length - LINE_HEAD - LINE_TAIL} characters left out] ${line.slice(-LINE_TAIL)}`;

async function get(base: string, path: string, params: Record<string, string>, signal: AbortSignal, what: string, headers?: Record<string, string>) {
  const res = await fetch(`${base}${path}?${new URLSearchParams(params)}`, { signal, headers });
  const body = await res.text();
  if (res.ok) return JSON.parse(body).data;
  // Prometheus answers in JSON, Loki in plain text.
  let message = body;
  try {
    message = JSON.parse(body).error ?? body;
  } catch {}
  message = message.slice(0, 2_000);
  if (res.status === 400 || res.status === 422) {
    throw new ToolError(`${what} rejected the query: ${message}`, "Fix or narrow the query and call again.");
  }
  throw new ToolError(`${what} answered ${res.status}: ${message}`, "Try a narrower query, or answer with what you have.");
}

const READY_TIMEOUT_MS = 5_000;

// Whether each configured store answers a read with data: Prometheus holds a
// scraped series, and Loki's read path answers. A store that is still
// starting fails this, and so does one that cannot be reached.
export async function sourcesReady(d: { prometheusUrl: string | null; lokiUrl: string | null }): Promise<boolean> {
  const signal = AbortSignal.timeout(READY_TIMEOUT_MS);
  try {
    const [prom] = await Promise.all([
      d.prometheusUrl ? get(d.prometheusUrl, "/api/v1/query", { query: "count(up)" }, signal, "PromQL") : null,
      d.lokiUrl ? get(d.lokiUrl, "/loki/api/v1/labels", {}, signal, "Loki") : null,
    ]);
    return prom === null || prom.result.length > 0;
  } catch (e) {
    console.error(JSON.stringify({ msg: "read sources not ready", error: String(e) }));
    return false;
  }
}

// Runs an instant query that code, not the model, decides on. Thanos Query
// answers with what it has when a store behind it is down unless told not to,
// so a partial answer is an error here.
export async function wholeQuery(url: string, query: string, now: Date, signal: AbortSignal): Promise<{ resultType: string; result: unknown }> {
  const params = new URLSearchParams({ query, time: String(now.getTime() / 1000), partial_response: "false" });
  const res = await fetch(`${url}/api/v1/query?${params}`, { signal });
  if (!res.ok) throw new Error(`the metrics store answered ${res.status}`);
  const body = (await res.json()) as { status: string; data?: { resultType: string; result: unknown }; warnings?: string[] };
  if (body.status !== "success" || !body.data) throw new Error("the metrics store sent no result");
  if (body.warnings?.length) throw new Error(`the metrics store answered in part: ${body.warnings[0]}`);
  return body.data;
}

type Sample = [number | string, string, { structuredMetadata?: Record<string, string> }?];
interface Series {
  metric?: Record<string, string>;
  stream?: Record<string, string>;
  value?: Sample;
  values?: Sample[];
}

// Loki reports nanoseconds as a string.
const nsToIso = (ns: string) => new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();

function series(data: { resultType: string; result: unknown }) {
  if (data.resultType === "scalar" || data.resultType === "string") {
    return { resultType: data.resultType, result: (data.result as Sample)[1] };
  }
  const all = data.result as Series[];
  const result = all.slice(0, MAX_SERIES).map((s) => {
    if (data.resultType === "streams") {
      return {
        labels: s.stream,
        lines: s.values!.map(([ns, line, meta]) => {
          const out = [nsToIso(String(ns)), cutLine(line)];
          return meta?.structuredMetadata ? [...out, meta.structuredMetadata] : out;
        }),
      };
    }
    return s.value ? { labels: s.metric, value: s.value[1] } : { labels: s.metric, values: s.values };
  });
  return { resultType: data.resultType, result, ...(all.length > MAX_SERIES ? { omittedSeries: all.length - MAX_SERIES } : {}) };
}

interface RuleGroup {
  name: string;
  rules: { name: string; query: string; duration: number; labels: Record<string, string>; state: string; health: string; lastError?: string }[];
}

export function promTools(d: QueryDeps): Record<string, ReadTool> {
  return {
    promql: readTool({
      description: `Run a PromQL instant query. Returns each series' labels and value at one time, for at most ${MAX_SERIES} series, so aggregate or use topk on a wide query. Use it for a state now or at a given moment, and promql_range to see when something changed. An empty result can mean the metric or label does not exist, not that the value is zero.`,
      input: z.object({ query: z.string().max(2_000), time: time.optional().describe("Defaults to now.") }),
      run: async ({ query, time: t }, signal) => {
        const s = at(t, d.now(), 0);
        const data = await get(d.url, "/api/v1/query", { query, time: String(s) }, signal, "PromQL");
        return { query, time: iso(s), ...series(data) };
      },
    }),
    promql_range: readTool({
      description: `Run a PromQL range query. Returns each series' [unix seconds, value] samples, at most ${MAX_POINTS} per series and ${MAX_SERIES} series. The whole result is also cut at ${MAX_RESULT_CHARS} characters, which about ten series fill at the default step, so aggregate, use topk or widen the step. Use it to place when a change began, and promql for one value. A change shorter than the step can fall between two samples, so narrow the range around it before you date it.`,
      input: z.object({
        query: z.string().max(2_000),
        start: time.optional().describe("Defaults to 1h."),
        end: time.optional().describe("Defaults to now."),
        step: z.string().regex(DURATION).optional().describe("Such as 30s or 5m. Defaults to about 120 points over the range."),
      }),
      run: async ({ query, start, end, step }, signal) => {
        const r = range(start, end, d.now());
        const span = r.end - r.start;
        const stepS = step ? seconds(step) : Math.max(15, Math.ceil(span / 120));
        const points = Math.floor(span / stepS) + 1;
        if (points > MAX_POINTS) {
          throw new ToolError(
            `a ${stepS}s step returns ${points} points per series, over the limit of ${MAX_POINTS}`,
            `Use a step of at least ${Math.ceil(span / (MAX_POINTS - 1))}s, or a shorter range.`,
          );
        }
        const params = { query, start: String(r.start), end: String(r.end), step: String(stepS) };
        const data = await get(d.url, "/api/v1/query_range", params, signal, "PromQL");
        return { query, start: iso(r.start), end: iso(r.end), step: `${stepS}s`, ...series(data) };
      },
    }),
    alert_rule: readTool({
      description:
        "Read the alerting rules with an exact alert name: each one's expression, for duration, labels and state. Use it to see what an alert tests before reading its series. It takes one exact name, not a pattern, and does not list the rules. It shows the rule and its state now: for when the alert fired, query its series with promql_range. The labels are the rule's own, not those of one firing alert.",
      input: z.object({ name: z.string().max(200).describe("The alertname, such as KubeJobFailed.") }),
      run: async ({ name }, signal) => {
        // The filter is asked for and applied here too, since an older server ignores it.
        const data = (await get(d.url, "/api/v1/rules", { type: "alert", "rule_name[]": name }, signal, "Prometheus")) as { groups: RuleGroup[] };
        const rules = data.groups.flatMap((g) =>
          g.rules
            .filter((r) => r.name === name)
            .map((r) => ({
              group: g.name,
              name,
              expr: r.query,
              for: `${r.duration}s`,
              labels: r.labels,
              state: r.state,
              health: r.health,
              ...(r.lastError ? { lastError: r.lastError } : {}),
            })),
        );
        if (rules.length === 0) throw new ToolError(`no alerting rule is named ${name}`, "Check the name against the alert's alertname label, or answer with what you have.");
        return { rules };
      },
    }),
  };
}

const ns = (s: number) => String(BigInt(Math.round(s * 1000)) * 1_000_000n);

export function lokiTools(d: QueryDeps): Record<string, ReadTool> {
  return {
    logql: readTool({
      description: `Run a LogQL query against Loki. A log query returns the newest lines first, under the streams' indexed labels. A line over ${MAX_LINE} characters keeps its first ${LINE_HEAD} and last ${LINE_TAIL} and says how many it left out: read the rest with a line_format stage such as | line_format "{{ __line__ | substr ${LINE_HEAD} 700 }}". Fields a parser stage extracts stay in the line, not in labels. A metric query returns series. Use it for logs over a time range, for a pod that is gone, or across pods, and kube_logs for the last lines of one running pod. Returns at most 200 lines and ${MAX_SERIES} streams or series, and the streams left out can hold newer lines, so filter by labels and text first, and count with a metric query instead of reading lines. No lines can mean a label that does not match, not that nothing was logged.`,
      input: z.object({
        query: z.string().max(2_000),
        start: time.optional().describe("Defaults to 1h."),
        end: time.optional().describe("Defaults to now."),
        limit: z.number().int().min(1).max(200).optional().describe("Lines to return. Defaults to 50."),
      }),
      run: async ({ query, start, end, limit = 50 }, signal) => {
        const r = range(start, end, d.now());
        const params = { query, start: ns(r.start), end: ns(r.end), limit: String(limit), direction: "backward" };
        // Without this flag a parser stage such as `| logfmt` turns every field
        // into a stream label, so each line comes back as its own stream with
        // its fields repeated. With it the streams keep their indexed labels,
        // and the parsed fields, which the line already holds, are dropped.
        const data = await get(d.url, "/loki/api/v1/query_range", params, signal, "Loki", { "X-Loki-Response-Encoding-Flags": "categorize-labels" });
        const out = series(data);
        const lines = data.resultType === "streams" ? (data.result as Series[]).reduce((n, s) => n + s.values!.length, 0) : 0;
        return {
          query,
          start: iso(r.start),
          end: iso(r.end),
          ...out,
          ...(lines >= limit ? { more: "The limit was reached, so older lines exist. Narrow the query or the range." } : {}),
        };
      },
    }),
  };
}
