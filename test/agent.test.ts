import { createAnthropic } from "@ai-sdk/anthropic";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { APICallError, type LanguageModelUsage } from "ai";
import { z } from "zod";
import { cost, MAX_OUTPUT_TOKENS } from "../src/agent/spend";
import { readInstructions, runTurn, type AgentDeps } from "../src/agent/turn";
import { Metrics } from "../src/metrics";
import { issueSummaryTool } from "../src/owner/issues";
import { notices } from "../src/owner/notices";
import { Store } from "../src/store";
import { readTool } from "../src/tools/contract";
import type { GroupKey } from "../src/alert";

// Queues a turn on the group's session, as a notification with a new set of
// firing alerts does.
let fingerprint = 0;
function notify(store: Store, key: GroupKey, text: string) {
  const { sessionId, turnId } = store.noteFiring(key, [String(fingerprint++)], text);
  return { id: turnId!, sessionId, text };
}

// USD per million tokens.
const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

function usage(u: {
  input?: number;
  noCache?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}): LanguageModelUsage {
  return {
    inputTokens: u.input,
    inputTokenDetails: { noCacheTokens: u.noCache, cacheReadTokens: u.cacheRead, cacheWriteTokens: u.cacheWrite },
    outputTokens: u.output,
    outputTokenDetails: { textTokens: u.output, reasoningTokens: undefined },
    totalTokens: undefined,
  };
}

test("cost prices each token class at its own rate", () => {
  // 1.0 * 3 + 0.2 * 0.3 + 0.1 * 3.75 + 0.5 * 15
  const u = usage({ input: 1_300_000, noCache: 1_000_000, cacheRead: 200_000, cacheWrite: 100_000, output: 500_000 });
  expect(cost(u, price)).toBeCloseTo(10.935, 9);
});

test("cost derives uncached input when the provider omits it", () => {
  // (1.0 - 0.2) * 3 + 0.2 * 0.3
  const u = usage({ input: 1_000_000, cacheRead: 200_000 });
  expect(cost(u, price)).toBeCloseTo(2.46, 9);
});

function model(reply: (n: number) => string, tokens = { noCache: 0, output: 0 }) {
  let n = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: reply(n++) }],
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: {
        inputTokens: { total: tokens.noCache, noCache: tokens.noCache, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: tokens.output, text: tokens.output, reasoning: 0 },
      },
      warnings: [],
    }),
  });
}

function deps(m: MockLanguageModelV4, over: Partial<AgentDeps> = {}): AgentDeps {
  return {
    model: m,
    price,
    fallback: null,
    turnCapUsd: 5,
    monthlyCapUsd: 50,
    store: new Store(":memory:"),
    instructions: async () => "",
    now: () => new Date("2026-10-26T03:00:00Z"),
    tools: {},
    stepTimeoutMs: 60_000,
    compaction: { maskBytes: Infinity, summaryBytes: Infinity },
    metrics: new Metrics(),
    ...over,
  };
}

test("a later turn carries the session's earlier messages", async () => {
  const m = model((n) => `reply ${n}`);
  const d = deps(m);
  const key = { alertname: "KubeJobFailed", namespace: "example-app" };

  await runTurn(d, notify(d.store, key, "first alert"));
  await runTurn(d, notify(d.store, key, "second alert"));

  const prompt = m.doGenerateCalls[1]!.prompt;
  expect(prompt.filter((p) => p.role !== "system")).toEqual([
    { role: "user", content: [{ type: "text", text: "first alert" }] },
    expect.objectContaining({ role: "assistant", content: [expect.objectContaining({ type: "text", text: "reply 0" })] }),
    { role: "user", content: [{ type: "text", text: "second alert" }] },
  ]);
});

test("the system prompt carries the instructions for the session's alertname", async () => {
  const m = model(() => "ok");
  const d = deps(m, { instructions: async (alertname) => `runbook for ${alertname}` });

  await runTurn(d, notify(d.store, { alertname: "KubeJobFailed", namespace: "example-app" }, "alert"));

  const system = m.doGenerateCalls[0]!.prompt.find((p) => p.role === "system");
  expect(system?.content).toContain("runbook for KubeJobFailed");
});

test("once the month's spend reaches the cap, no model call is made", async () => {
  // One turn costs 1.0 * 3 + 0.5 * 15 = 10.5 USD, over a 10 USD monthly cap.
  const m = model(() => "ok", { noCache: 1_000_000, output: 500_000 });
  const d = deps(m, { monthlyCapUsd: 10, turnCapUsd: 20 });
  const key = { alertname: "NodeDiskPressure", namespace: null };

  expect(await runTurn(d, notify(d.store, key, "first"))).toEqual({ text: "ok" });
  expect(await runTurn(d, notify(d.store, key, "second"))).toEqual({ skipped: "monthly-cap" });
  expect(m.doGenerateCalls).toHaveLength(1);
});

// Output priced at 50 USD per million tokens makes the worst case of one call
// at least MAX_OUTPUT_TOKENS * 50 / 1e6 USD before input.
const pricey = { input: 2, output: 50, cacheRead: 0.1, cacheWrite: 2.5 };

test("turns on different sessions cannot together pass the monthly cap", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const m = new MockLanguageModelV4({
    doGenerate: async () => {
      await gate;
      return {
        content: [{ type: "text", text: "ok" }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
  const worstOutput = (MAX_OUTPUT_TOKENS * pricey.output) / 1e6;
  // Room for one call's worst case, not two.
  const d = deps(m, { price: pricey, monthlyCapUsd: worstOutput * 1.5, turnCapUsd: worstOutput * 10 });
  const a = notify(d.store, { alertname: "A", namespace: null }, "first");
  const b = notify(d.store, { alertname: "B", namespace: null }, "second");

  const turns = Promise.all([runTurn(d, a), runTurn(d, b)]);
  await Bun.sleep(0);
  release();
  const results = await turns;

  expect(m.doGenerateCalls).toHaveLength(1);
  expect(results).toContainEqual({ skipped: "monthly-cap" });
});

test("a call whose worst case exceeds the turn cap is never made", async () => {
  const m = model(() => "ok");
  const worstOutput = (MAX_OUTPUT_TOKENS * pricey.output) / 1e6;
  const d = deps(m, { price: pricey, turnCapUsd: worstOutput / 2, monthlyCapUsd: 100 });
  const key = { alertname: "A", namespace: null };

  expect(await runTurn(d, notify(d.store, key, "alert"))).toEqual({ skipped: "budget" });
  expect(m.doGenerateCalls).toHaveLength(0);
});

test("a model call is limited to MAX_OUTPUT_TOKENS", async () => {
  const m = model(() => "ok");
  const d = deps(m);
  const key = { alertname: "A", namespace: null };
  await runTurn(d, notify(d.store, key, "alert"));
  expect(m.doGenerateCalls[0]!.maxOutputTokens).toBe(MAX_OUTPUT_TOKENS);
});

function failing(error: () => Error) {
  return new MockLanguageModelV4({
    doGenerate: async () => {
      throw error();
    },
  });
}

const apiError = (statusCode: number) =>
  new APICallError({ message: "x", url: "https://example.com", requestBodyValues: {}, statusCode, isRetryable: false });

test("a call the API answered with 200 keeps its reservation when its body fails to parse", async () => {
  const worstOutput = (MAX_OUTPUT_TOKENS * pricey.output) / 1e6;
  const store = new Store(":memory:");
  const caps = { price: pricey, monthlyCapUsd: worstOutput * 1.5, turnCapUsd: worstOutput * 10, store };
  const key = { alertname: "A", namespace: null };

  await expect(runTurn(deps(failing(() => apiError(200)), caps), notify(store, key, "first"))).rejects.toThrow();
  const next = model(() => "ok");
  expect(await runTurn(deps(next, caps), notify(store, key, "second"))).toEqual({ skipped: "monthly-cap" });
  expect(next.doGenerateCalls).toHaveLength(0);
});

test("a call the API refused with an error status is not charged", async () => {
  const worstOutput = (MAX_OUTPUT_TOKENS * pricey.output) / 1e6;
  const store = new Store(":memory:");
  const caps = { price: pricey, monthlyCapUsd: worstOutput * 1.5, turnCapUsd: worstOutput * 10, store };
  const key = { alertname: "A", namespace: null };

  await expect(runTurn(deps(failing(() => apiError(400)), caps), notify(store, key, "first"))).rejects.toThrow();
  expect(await runTurn(deps(model(() => "ok"), caps), notify(store, key, "second"))).toEqual({ text: "ok" });
});

test("a reservation refused on a retry is reported, not thrown", async () => {
  const store = new Store(":memory:");
  const d = deps(
    failing(() => {
      // Another session spends the rest of the month while this call fails.
      store.addSpend("2026-10", 1_000);
      return new APICallError({ message: "overloaded", url: "https://example.com", requestBodyValues: {}, statusCode: 529, isRetryable: true });
    }),
    { store },
  );
  const key = { alertname: "A", namespace: null };
  expect(await runTurn(d, notify(store, key, "alert"))).toEqual({ skipped: "monthly-cap" });
}, 15_000);

test("the monthly cap resets when the month turns", async () => {
  const m = model(() => "ok", { noCache: 1_000_000, output: 500_000 });
  let now = new Date("2026-10-31T23:00:00Z");
  const d = deps(m, { monthlyCapUsd: 10, turnCapUsd: 20, now: () => now });
  const key = { alertname: "NodeDiskPressure", namespace: null };

  await runTurn(d, notify(d.store, key, "october"));
  now = new Date("2026-11-01T01:00:00Z");
  expect(await runTurn(d, notify(d.store, key, "november"))).toEqual({ text: "ok" });
});

test("attempts of one turn share its turn cap, across a restart", async () => {
  const worstOutput = (MAX_OUTPUT_TOKENS * pricey.output) / 1e6;
  const file = join(mkdtempSync(join(tmpdir(), "ops-agent-")), "db.sqlite");
  // Room for one call's worst case, not two.
  const caps = { price: pricey, turnCapUsd: worstOutput * 1.5, monthlyCapUsd: 100 };
  const before = new Store(file);
  const turn = notify(before, { alertname: "A", namespace: null }, "alert");

  // A failure that is not an API error status keeps the call's reservation.
  await expect(runTurn(deps(failing(() => new Error("socket closed")), { ...caps, store: before }), turn)).rejects.toThrow();

  const next = model(() => "ok");
  expect(await runTurn(deps(next, { ...caps, store: new Store(file) }), turn)).toEqual({ skipped: "budget" });
  expect(next.doGenerateCalls).toHaveLength(0);
});

test("a model call that stalls fails the attempt instead of holding a turn slot", async () => {
  const m = new MockLanguageModelV4({
    doGenerate: ({ abortSignal }) =>
      new Promise((_, reject) => abortSignal?.addEventListener("abort", () => reject(abortSignal.reason))),
  });
  const d = deps(m, { stepTimeoutMs: 50 });
  await expect(runTurn(d, notify(d.store, { alertname: "A", namespace: null }, "alert"))).rejects.toThrow();
  expect(d.store.pending()).toHaveLength(1);
});

test("a finished turn queues its answer for the owner", async () => {
  const d = deps(model(() => "found the cause"));
  const turn = notify(d.store, { alertname: "A", namespace: null }, "alert");
  await runTurn(d, turn);
  expect(d.store.nextPost()).toMatchObject({ sessionId: turn.sessionId, text: "found the cause" });
});

test("a turn ended by its spend cap still tells the owner", async () => {
  const m = model(() => "ok");
  const worstOutput = (MAX_OUTPUT_TOKENS * pricey.output) / 1e6;
  const d = deps(m, { price: pricey, turnCapUsd: worstOutput / 2 });
  const turn = notify(d.store, { alertname: "A", namespace: null }, "alert");
  await runTurn(d, turn);
  expect(d.store.nextPost()?.text).toContain("비용");
});

test("instructions are every markdown file but the README and the other alerts' runbooks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-agent-instructions-"));
  mkdirSync(join(dir, "core"));
  mkdirSync(join(dir, "runbooks"));
  writeFileSync(join(dir, "README.md"), "readme");
  writeFileSync(join(dir, "core", "a.md"), "core");
  writeFileSync(join(dir, "runbooks", "KubeJobFailed.md"), "job runbook");
  writeFileSync(join(dir, "runbooks", "NodeDown.md"), "node runbook");
  expect(await readInstructions(dir, "KubeJobFailed")).toBe("core\n\njob runbook");
  expect(await readInstructions(dir, "NoRunbook")).toBe("core");
  // An alertname is stranger text, so it never reaches a file by path.
  expect(await readInstructions(dir, "../README")).toBe("core");
  expect(await readInstructions(dir, "../core/a")).toBe("core");
  // git-sync creates its link only after the first sync.
  expect(await readInstructions(join(dir, "current"), "KubeJobFailed")).toBeNull();
});

test("the system prompt ends with where the session's issue is", async () => {
  const m = model(() => "ok");
  const d = deps(m);
  const key = { alertname: "KubeJobFailed", namespace: "example-app" };
  const system = (n: number) => String(m.doGenerateCalls[n]!.prompt.find((p) => p.role === "system")?.content);

  const first = notify(d.store, key, "first alert");
  await runTurn(d, first);
  expect(system(0)).toEndWith("This alert group has no issue yet. Code opens one after this turn.");

  // The first hand-off is queued, and GitHub has not numbered its issue.
  await runTurn(d, notify(d.store, key, "second alert"));
  expect(system(1)).toEndWith("This alert group's issue is being opened and has no number yet.");

  d.store.fixIssueRepo(first.sessionId, "example-owner/example-platform");
  d.store.setIssue(first.sessionId, 13);
  await runTurn(d, notify(d.store, key, "third alert"));
  expect(system(2)).toEndWith("This alert group's issue is example-platform#13. It stays on that repository, whatever repo issue_summary records.");
});

test("an answer that never matched a strict tool's schema is asked for once more, and both calls are charged", async () => {
  // https://platform.claude.com/docs/en/build-with-claude/structured-outputs/output-that-never-matches
  const sent: string[] = [];
  const provider = createAnthropic({
    apiKey: "test",
    fetch: Object.assign(
      async (_: unknown, init?: RequestInit) =>
        Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-6",
          ...(sent.push(String(init!.body)) === 1 ? { content: [], stop_reason: "schema_enforcement_failed" } : { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
          usage: { input_tokens: 1_000_000, output_tokens: 0 },
        }),
      { preconnect: () => {} },
    ),
  });
  const d = deps(model(() => ""), { model: provider("claude-sonnet-5-6"), turnCapUsd: 20, tools: issueSummaryTool(["example-apps"]) });
  expect(await runTurn(d, notify(d.store, { alertname: "A", namespace: null }, "alert"))).toEqual({ text: "ok" });

  // The same request, its tools included, not one that asks for a bare answer.
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]!);
  // Two calls of 1,000,000 input tokens at 3 USD.
  expect(d.store.monthSpend("2026-10")).toBeCloseTo(6, 9);
});

test("a request to Claude Sonnet 5.6 sets its effort, asks for caching and drops thinking whose history changed", async () => {
  const sent: { headers: Headers; body: any }[] = [];
  const provider = createAnthropic({
    apiKey: "test",
    fetch: Object.assign(
      async (_: unknown, init?: RequestInit) => {
        sent.push({ headers: new Headers(init!.headers), body: JSON.parse(String(init!.body)) });
        return Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
      { preconnect: () => {} },
    ),
  });
  const d = deps(model(() => ""), { model: provider("claude-sonnet-5-6"), tools: issueSummaryTool(["example-apps"]) });
  expect(await runTurn(d, notify(d.store, { alertname: "A", namespace: null }, "alert"))).toEqual({ text: "ok" });

  // https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
  expect(sent[0]!.body.thinking).toEqual({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  expect(sent[0]!.headers.get("anthropic-beta")).toContain("thinking-binding-controls-2026-08-01");
  expect(sent[0]!.body.output_config).toEqual({ effort: "high" });
  // https://platform.claude.com/docs/en/build-with-claude/prompt-caching#automatic-caching
  expect(sent[0]!.body.cache_control).toEqual({ type: "ephemeral" });
  expect(sent[0]!.body.tools).toEqual([expect.objectContaining({ name: "issue_summary", strict: true })]);
});

const fallback = { model: "claude-sonnet-5", price: { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 2 } };

// Claude Sonnet 5.6 over a fake API that answers with the given bodies in
// order, and the requests it got.
function claude(...replies: (Record<string, unknown> | ((request: string) => Record<string, unknown>))[]) {
  const sent: { headers: Headers; body: any }[] = [];
  const provider = createAnthropic({
    apiKey: "test",
    fetch: Object.assign(
      async (_: unknown, init?: RequestInit) => {
        sent.push({ headers: new Headers(init!.headers), body: JSON.parse(String(init!.body)) });
        const reply = replies[sent.length - 1];
        return Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 0, output_tokens: 0 },
          ...(typeof reply === "function" ? reply(String(init!.body)) : reply),
        });
      },
      { preconnect: () => {} },
    ),
  });
  return { sent, model: provider("claude-sonnet-5-6") as unknown as MockLanguageModelV4 };
}

const fallbackBlock = { type: "fallback", from: { model: "claude-sonnet-5-6" }, to: { model: "claude-sonnet-5" } };
const alertA = { alertname: "A", namespace: null };

test("a request names its fallback model with the thinking and effort that model takes", async () => {
  const c = claude();
  const d = deps(c.model, { fallback });
  await runTurn(d, notify(d.store, alertA, "alert"));

  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/requests
  expect(c.sent[0]!.body.fallbacks).toEqual([{ model: "claude-sonnet-5", thinking: { type: "adaptive" }, output_config: { effort: "high" } }]);
  expect(c.sent[0]!.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-06-01");
});

test("a call a fallback served is charged for both attempts, each at its model's price", async () => {
  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/pricing
  const c = claude({
    model: "claude-sonnet-5",
    content: [fallbackBlock, { type: "text", text: "from the fallback" }],
    usage: {
      input_tokens: 400_000,
      output_tokens: 100_000,
      cache_read_input_tokens: 500_000,
      iterations: [
        { type: "message", model: "claude-sonnet-5-6", input_tokens: 1_000_000, output_tokens: 0 },
        { type: "fallback_message", model: "claude-sonnet-5", input_tokens: 400_000, output_tokens: 100_000, cache_read_input_tokens: 500_000 },
      ],
    },
  });
  const d = deps(c.model, { fallback, turnCapUsd: 20 });
  expect(await runTurn(d, notify(d.store, alertA, "first"))).toEqual({ text: "from the fallback" });

  // 1.0 * 3, then 0.4 * 1 + 0.5 * 0.2 + 0.1 * 5.
  expect(d.store.monthSpend("2026-10")).toBeCloseTo(4, 9);
  // Input tokens of both attempts, the cached ones included.
  expect(d.metrics.text()).toContain('ops_agent_turn_input_tokens_sum{model="claude-sonnet-5-6"} 1900000');
  expect(d.metrics.text()).toContain('ops_agent_refusals_total{model="claude-sonnet-5-6"} 1');

  // The API checks the thinking around the block by the block's place.
  await runTurn(d, notify(d.store, alertA, "second"));
  expect(c.sent[1]!.body.messages[1].content).toEqual([fallbackBlock, { type: "text", text: "from the fallback" }]);
});

test("a call served by a model without a price keeps its whole reservation", async () => {
  const c = claude({
    usage: { input_tokens: 1, output_tokens: 1, iterations: [{ type: "fallback_message", model: "claude-unknown-1", input_tokens: 1, output_tokens: 1 }] },
  });
  const d = deps(c.model, { fallback });
  await runTurn(d, notify(d.store, alertA, "alert"));
  // At least the output both attempts may write, at 15 and 5 USD.
  expect(d.store.monthSpend("2026-10")).toBeGreaterThan((MAX_OUTPUT_TOKENS * 20) / 1e6);
});

test("a call is not made when the cap holds the first attempt's worst case but not the fallback's too", async () => {
  const c = claude();
  // Output alone is 0.24 USD for the first attempt and 0.32 USD for both.
  const caps = { turnCapUsd: 0.31 };
  const alone = deps(c.model, caps);
  expect(await runTurn(alone, notify(alone.store, alertA, "alert"))).toEqual({ text: "ok" });
  const both = deps(c.model, { ...caps, fallback });
  expect(await runTurn(both, notify(both.store, alertA, "alert"))).toEqual({ skipped: "budget" });
  expect(c.sent).toHaveLength(1);
});

test("a refused step leaves nothing behind, runs no tool and tells the owner", async () => {
  // A refusal can come after a whole tool_use block:
  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/reference/responses
  const ran: string[] = [];
  const probe = readTool({ description: "Reads a thing.", input: z.object({ name: z.string() }), run: async ({ name }) => ran.push(name) });
  const c = claude(
    { content: [{ type: "tool_use", id: "toolu_1", name: "probe", input: { name: "first" } }], stop_reason: "tool_use" },
    {
      content: [{ type: "text", text: "partial" }, { type: "tool_use", id: "toolu_2", name: "probe", input: { name: "refused" } }],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber", explanation: null },
    },
  );
  const d = deps(c.model, { fallback, tools: { probe } });
  const turn = notify(d.store, alertA, "alert");
  expect(await runTurn(d, turn)).toEqual({ text: "" });

  expect(ran).toEqual(["first"]);
  expect(c.sent).toHaveLength(2);
  expect(d.store.nextPost()?.text).toBe(notices.refused);
  expect(d.store.nextIssueWrite()?.handoff.cause).toBe(notices.refused);
  expect(d.metrics.text()).toContain('ops_agent_refusals_total{model="claude-sonnet-5-6"} 1');
});

test("the turn after a refused one sends nothing the classifier declined, and the summary recorded before still reaches the issue", async () => {
  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/reference/responses, Continuing after a refusal
  const summary = { title: "t", symptom: "s", cause: "found before the refusal", fix: { recommended: "r", alternatives: ["a"], confirm: "c" }, repo: "example-apps" };
  const c = claude(
    { content: [{ type: "tool_use", id: "toolu_1", name: "issue_summary", input: summary }], stop_reason: "tool_use" },
    { content: [], stop_reason: "refusal" },
  );
  const d = deps(c.model, { fallback, tools: issueSummaryTool(["example-apps"]) });
  await runTurn(d, notify(d.store, alertA, "declined text"));
  expect(d.store.nextIssueWrite()?.handoff.cause).toBe("found before the refusal");

  expect(await runTurn(d, notify(d.store, alertA, "second alert"))).toEqual({ text: "ok" });
  const messages = JSON.stringify(c.sent[2]!.body.messages);
  expect(messages).toContain("second alert");
  expect(messages).not.toContain("declined text");
  expect(messages).not.toContain("found before the refusal");
  // The next summary replaces the issue's body, so the model hears it holds one.
  expect(messages).toContain("recorded an issue summary");
});

test("a refused request for the missing answer is reported as refused", async () => {
  const c = claude({ content: [{ type: "thinking", thinking: "hm", signature: "s" }] }, { content: [], stop_reason: "refusal" });
  const d = deps(c.model, { fallback });
  const turn = notify(d.store, alertA, "alert");
  await runTurn(d, turn);
  expect(d.store.nextPost()?.text).toBe(notices.refused);
});

test("a last step of a fallback block and thinking alone is dropped before the answer is asked for", async () => {
  const c = claude({ model: "claude-sonnet-5", content: [fallbackBlock, { type: "thinking", thinking: "hm", signature: "s" }] });
  const d = deps(c.model, { fallback });
  expect(await runTurn(d, notify(d.store, alertA, "alert"))).toEqual({ text: "ok" });
  expect(c.sent[1]!.body.messages.map((m: { role: string }) => m.role)).toEqual(["user"]);
});

// List prices, from https://platform.claude.com/docs/en/about-claude/pricing.
const listed = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const listedFallback = { model: "claude-sonnet-5", price: { ...listed, cacheRead: 0.2 } };
const callTool = (name: string, input: unknown) => ({ content: [{ type: "tool_use", id: `toolu_${fingerprint++}`, name, input }], stop_reason: "tool_use" });
const read = () => callTool("probe", { name: String(fingerprint) });

// A session whose first turn made 15 reads of 30,000 characters and was
// answered by the fallback, which left 20,000 bytes of thinking. The next
// turn's prompt is about 450 KB, as in the turns the spend cap cut in production.
async function longSession(replies: Parameters<typeof claude>, over: Partial<AgentDeps> = {}) {
  const probe = readTool({ description: "Reads a thing.", input: z.object({ name: z.string() }), run: async () => "y".repeat(30_000) });
  const thinking = { type: "thinking", thinking: "", signature: "s".repeat(20_000) };
  const first = [...Array.from({ length: 15 }, read), { model: "claude-sonnet-5", content: [thinking, { type: "text", text: "first answer" }] }];
  const c = claude(...first, ...replies);
  const store = new Store(":memory:");
  const base = { store, price: listed, fallback: listedFallback, tools: { probe, ...issueSummaryTool(["example-apps"]) } };
  await runTurn(deps(c.model, { ...base, turnCapUsd: 1000, monthlyCapUsd: 1000 }), notify(store, alertA, "first"));
  store.issueWriteEnded(store.nextIssueWrite()!.id, "sent");
  store.addSpend("2026-10", -store.monthSpend("2026-10"));
  const d = deps(c.model, { ...base, ...over });
  return { d, sent: () => c.sent.slice(first.length), turn: notify(store, alertA, "second") };
}

test("a turn on a 450 KB session reads on to its hand-off and its answer under a 5 USD cap", async () => {
  // As measured on the cut turns: about 0.37 tokens a byte, and each call after
  // the first reads all but its new messages from the cache.
  let cached = 0;
  const sizes: number[] = [];
  const metered = (reply: Record<string, unknown>) => (request: string) => {
    sizes.push(Buffer.byteLength(request));
    const total = Math.round(sizes.at(-1)! * 0.37);
    const usage = { input_tokens: 0, cache_read_input_tokens: cached, cache_creation_input_tokens: total - cached, output_tokens: 1_500 };
    cached = total;
    return { ...reply, usage };
  };
  const summary = { title: "t", symptom: "s", cause: "the cause", fix: { recommended: "the fix", alternatives: ["a"], confirm: "c" }, repo: "example-apps" };
  const replies = [...Array.from({ length: 5 }, read), callTool("issue_summary", summary), { content: [{ type: "text", text: "the answer" }] }];
  const { d, turn } = await longSession(replies.map(metered));
  expect(d.turnCapUsd).toBe(5);
  expect(await runTurn(d, turn)).toEqual({ text: "the answer" });

  expect(sizes[0]).toBeGreaterThan(440_000);
  expect(sizes).toHaveLength(7);
  expect(d.metrics.text()).toContain('ops_agent_turns_total{end="done"} 1');
  expect(d.store.nextIssueWrite()?.handoff.fix?.recommended).toBe("the fix");
  expect(d.store.turnSpend(turn.id)).toBeLessThan(5);
});

// Bills the most the API could after a first call it counts at 0.37 tokens a
// byte: each byte added since is a token, the last output comes back whole as
// input, nothing is read from the cache, and both attempts run and write all
// their output. The fallback also reads the thinking the requested model drops.
test.each([
  ["shares its model's tokenizer", "claude-sonnet-5", (tokens: number, _bytes: number) => tokens + 20_000],
  ["has a tokenizer of its own", "claude-other-1", (_tokens: number, bytes: number) => bytes],
])("no call costs more than its reservation when the fallback %s", async (_, fallbackModel, fallbackTokens) => {
  const calls: { billed: number; reserved: number }[] = [];
  let spent = 0;
  let last = { bytes: 0, tokens: 0 };
  const worst = (request: string) => {
    const bytes = Buffer.byteLength(JSON.stringify(JSON.parse(request).messages));
    const tokens = last.bytes === 0 ? Math.round(bytes * 0.37) : last.tokens + bytes - last.bytes + MAX_OUTPUT_TOKENS;
    last = { bytes, tokens };
    const attempt = (model: string, input: number) => ({ type: "message", model, input_tokens: 0, cache_creation_input_tokens: input, output_tokens: MAX_OUTPUT_TOKENS });
    const iterations = [attempt("claude-sonnet-5-6", tokens), ...(calls.length > 0 ? [attempt(fallbackModel, fallbackTokens(tokens, bytes))] : [])];
    const billed = iterations.reduce((usd, i) => usd + (i.cache_creation_input_tokens * 2.5 + i.output_tokens * 10) / 1e6, 0);
    calls.push({ billed, reserved: d.store.turnSpend(turn.id) - spent });
    spent += billed;
    const reply = JSON.parse(request).tool_choice?.type === "none" ? {} : read();
    return { ...reply, usage: { ...iterations[0], iterations } };
  };
  const { d, turn } = await longSession(Array.from({ length: 30 }, () => worst), { turnCapUsd: 9, fallback: { ...listedFallback, model: fallbackModel } });
  await runTurn(d, turn);

  expect(calls.length).toBeGreaterThan(1);
  for (const { billed, reserved } of calls) expect(billed).toBeLessThanOrEqual(reserved);
  expect(d.store.turnSpend(turn.id)).toBeCloseTo(spent, 6);
  expect(spent).toBeLessThanOrEqual(9);
});

test("a call after the summary call reserves its own bytes, since the summary's count does not cover its prompt", async () => {
  let call = { billed: 0, reserved: 0 };
  const summary = { content: [{ type: "text", text: "summary" }], usage: { input_tokens: 45_000, output_tokens: 0 } };
  const answer = (request: string) => {
    const tokens = Buffer.byteLength(JSON.stringify(JSON.parse(request).messages));
    // The summary call cost 45,000 input tokens at 2 USD.
    call = { billed: (tokens * 2) / 1e6, reserved: d.store.turnSpend(third.id) - 0.09 };
    return { usage: { input_tokens: tokens, output_tokens: 0 } };
  };
  const { d, sent, turn } = await longSession([{}, summary, answer], { compaction: { maskBytes: Infinity, summaryBytes: 400_000 } });
  await runTurn(d, turn);
  const third = notify(d.store, alertA, "third");
  expect(await runTurn(d, third)).toEqual({ text: "ok" });

  expect(sent()).toHaveLength(3);
  expect(call.billed).toBeGreaterThan(0);
  expect(call.reserved).toBeGreaterThanOrEqual(call.billed);
});
