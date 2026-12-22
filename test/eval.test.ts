import { $ } from "bun";
import { expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Case } from "../eval/case";
import { grade } from "../eval/grade";
import { checkout, localHistory, replayTools, type Miss } from "../eval/replay";
import { Metrics } from "../src/metrics";
import { Store } from "../src/store";
import { readTool, ToolError } from "../src/tools/contract";
import { gitopsHistoryTools } from "../src/tools/gitops";

const signal = new AbortController().signal;

function example(over: Partial<Case> = {}): Case {
  return {
    alertname: "KubeJobFailed",
    namespace: "example-app",
    text: "alert",
    firing: 1,
    at: "2026-10-26T03:00:00Z",
    repos: [{ repo: "example/gitops", sha: "main" }],
    results: [],
    expected: { cause: "the backup job runs out of memory", fixes: ["raise its memory limit"], repos: ["gitops"], source: "https://example.com/1" },
    ...over,
  };
}

// Stands in for the stores and the API server, and hears every call that
// reaches them.
function sources(result: unknown[] = [{ value: "1" }]) {
  const calls: unknown[] = [];
  const def = (tool: string) =>
    readTool({
      description: tool,
      input: z.any(),
      run: async (input) => {
        calls.push([tool, input]);
        return { result };
      },
    });
  return { calls, defs: { promql: def("promql"), logql: def("logql"), kube_get: def("kube_get") } };
}

const failure = (run: Promise<unknown>) => run.then(() => null, (e: unknown) => e);

test("a recorded call answers from the recording, whatever the order of its arguments", async () => {
  const { calls, defs } = sources();
  const c = example({ results: [{ tool: "kube_get", input: { kind: "jobs", name: "backup" }, output: { status: "failed" } }] });

  expect(await replayTools(defs, c).kube_get!.run({ name: "backup", kind: "jobs" }, signal)).toEqual({ status: "failed" });
  expect(calls).toEqual([]);
});

test("a call the recording lacks fails, names the tool's recorded calls and counts as a miss", async () => {
  const { calls, defs } = sources();
  const c = example({
    results: [
      { tool: "promql", input: { query: "up" }, output: {} },
      { tool: "logql", input: { query: "{}" }, output: {} },
    ],
  });
  const misses: Miss[] = [];

  const e = await failure(replayTools(defs, c, { misses }).promql!.run({ query: "down" }, signal));

  expect(e).toBeInstanceOf(ToolError);
  expect((e as ToolError).next).toBe('These calls still answer: {"query":"up"}');
  expect(misses).toEqual([{ tool: "promql", input: { query: "down" } }]);
  expect(calls).toEqual([]);
});

test("live, a missing query runs on the store and joins the recording", async () => {
  const c = example();
  const input = { query: "down", time: "1h" };

  await replayTools(sources().defs, c, { live: true }).promql!.run(input, signal);

  expect(c.results).toEqual([{ tool: "promql", input, output: { result: [{ value: "1" }] } }]);
  expect(await replayTools(sources([]).defs, c).promql!.run(input, signal)).toEqual({ result: [{ value: "1" }] });
});

test("live, the cluster's present state never stands in for the past", async () => {
  const { calls, defs } = sources();
  const run = replayTools(defs, example(), { live: true }).kube_get!.run({ kind: "jobs", name: "backup" }, signal);
  expect(await failure(run)).toBeInstanceOf(ToolError);
  expect(calls).toEqual([]);
});

test("live, a query past the case's time is refused, since it would show the fix", async () => {
  const { calls, defs } = sources();
  const run = replayTools(defs, example(), { live: true }).promql!.run({ query: "up", time: "2026-10-26T03:00:01Z" }, signal);
  expect(await failure(run)).toBeInstanceOf(ToolError);
  expect(calls).toEqual([]);
});

test("live, a query whose text looks past the case's time is refused", async () => {
  const { calls, defs } = sources();
  const { promql } = replayTools(defs, example(), { live: true });
  expect(await failure(promql!.run({ query: "up offset -1h" }, signal))).toBeInstanceOf(ToolError);
  expect(await failure(promql!.run({ query: "up @ 1800000000" }, signal))).toBeInstanceOf(ToolError);
  expect(calls).toEqual([]);
});

// Holds what the store kept: nothing from before the case's day.
function shortRetention() {
  const { calls, defs } = sources();
  const run = async (input: { start?: string }) => {
    calls.push(input);
    return { result: input.start !== undefined && Date.parse(input.start) < Date.parse("2026-10-26T00:00:00Z") ? [] : [{ value: "1" }] };
  };
  return { ...defs, logql: { ...defs.logql, run: run as never } };
}

test("live, a query that reaches past the store's retention records nothing", async () => {
  const c = example();
  const { logql } = replayTools(shortRetention(), c, { live: true });

  expect(await failure(logql!.run({ query: '{app="web"}', start: "720h" }, signal))).toBeInstanceOf(ToolError);
  expect(c.results).toEqual([]);

  await logql!.run({ query: '{app="web"}', start: "2h" }, signal);
  expect(c.results).toHaveLength(1);
});

test("live, a store that fails once counts a miss and is asked again", async () => {
  const { defs } = sources();
  const c = example();
  let down = true;
  const promql = { ...defs.promql, run: (async (...args: Parameters<typeof defs.promql.run>) => {
    if (down) throw new Error("timed out");
    return defs.promql.run(...args);
  }) as never };
  const misses: Miss[] = [];
  const tools = replayTools({ ...defs, promql }, c, { live: true, misses });

  expect(await failure(tools.promql!.run({ query: "up" }, signal))).toBeInstanceOf(Error);
  expect(misses).toHaveLength(1);
  down = false;
  await tools.promql!.run({ query: "up" }, signal);
  expect(c.results).toHaveLength(1);
});

test("live, a secret in a result is redacted before it joins the recording", async () => {
  const c = example();
  const line = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789";
  const { defs } = sources([{ labels: { password: "hunter2hunter2" }, lines: [["2026-10-26T02:00:00Z", line]] }]);

  await replayTools(defs, c, { live: true }).logql!.run({ query: "{}" }, signal);

  expect(c.results).toHaveLength(1);
  expect(JSON.stringify(c.results)).not.toContain("hunter2");
  expect(JSON.stringify(c.results)).not.toContain("abcdefghijklmnop");
});

// A repository with one commit before the alert and the fix after it.
async function history() {
  const clones = mkdtempSync(join(tmpdir(), "eval-clones-"));
  const dir = join(clones, "gitops");
  const git = async (date: string, ...args: string[]) =>
    (
      await $`git -C ${dir} -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null ${args}`
        .env({ ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date })
        .quiet()
    )
      .text()
      .trim();
  await $`git init -q -b main ${dir}`;
  await Bun.write(join(dir, "app/job.yaml"), "memory: 64Mi\n");
  await git("2026-10-25T00:00:00Z", "add", ".");
  await git("2026-10-25T09:00:00+09:00", "commit", "-qm", "feat: add the job\n\nIt backs up the data.");
  const before = await git("", "rev-parse", "HEAD");
  await Bun.write(join(dir, "app/job.yaml"), "memory: 1Gi\n");
  await git("2026-10-27T00:00:00Z", "commit", "-qam", "fix: raise the memory limit");
  const fix = await git("", "rev-parse", "HEAD");
  const c = example({ repos: [{ repo: "example/gitops", sha: before }] });
  return { c, clones, before, fix, tools: gitopsHistoryTools(localHistory(c, clones), ["example/gitops"], () => new Date(c.at)) };
}

test("the commit history ends at the case's commit", async () => {
  const { before, fix, tools } = await history();

  expect(await tools.gitops_commits!.run({ repo: "gitops", path: "app" }, signal)).toMatchObject({
    commits: [{ sha: before.slice(0, 10), date: "2026-10-25T00:00:00Z", subject: "feat: add the job" }],
  });
  expect(await failure(tools.gitops_commit!.run({ repo: "gitops", sha: fix }, signal))).toBeInstanceOf(ToolError);
});

test("one commit shows its message and the files it changed", async () => {
  const { before, tools } = await history();

  expect(await tools.gitops_commit!.run({ repo: "gitops", sha: before.slice(0, 10) }, signal)).toMatchObject({
    sha: before.slice(0, 10),
    message: "feat: add the job\n\nIt backs up the data.",
    files: [{ path: "app/job.yaml", status: "added", additions: 1, deletions: 0 }],
  });
});

test("a file reads as it was at a commit, up to the case's commit", async () => {
  const { before, fix, tools } = await history();
  const read = (sha: string, path = "app/job.yaml") => tools.gitops_read_at!.run({ repo: "gitops", sha, path }, signal);

  expect(await read(before.slice(0, 10))).toMatchObject({ content: "memory: 64Mi\n" });
  expect(await failure(read(fix))).toBeInstanceOf(ToolError);
  expect(await failure(read(before, "app/missing.yaml"))).toBeInstanceOf(ToolError);
});

test("the checkout holds each repository at the case's commit, without the fix", async () => {
  const { c, clones } = await history();
  const dir = mkdtempSync(join(tmpdir(), "eval-checkout-"));

  await checkout(c, clones, dir);

  expect(readFileSync(join(dir, "gitops/current/app/job.yaml"), "utf8")).toBe("memory: 64Mi\n");
  expect(existsSync(join(dir, "gitops/current/.git"))).toBe(false);
});

test("a commit the clone lacks fails the checkout", async () => {
  const { clones } = await history();
  const c = example({ repos: [{ repo: "example/gitops", sha: "0123456789012345678901234567890123456789" }] });
  expect(await failure(checkout(c, clones, mkdtempSync(join(tmpdir(), "eval-checkout-"))))).toBeInstanceOf(Error);
});

function judge(verdict: { cause: boolean; fix: boolean }) {
  const store = new Store(":memory:");
  const { turnId } = store.noteFiring({ alertname: "KubeJobFailed", namespace: "example-app" }, ["1"], "alert");
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify({ reason: "r", ...verdict }) }],
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: { inputTokens: { total: 1_000_000, noCache: 1_000_000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } },
      warnings: [],
    }),
  });
  const deps = { model, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, fallback: null, turnCapUsd: 5, monthlyCapUsd: 50, store, metrics: new Metrics() };
  return { store, run: (repo: string) => grade(deps, "2026-10", turnId!, example().expected, { repo, body: "body" }) };
}

test("a hand-off passes only with the cause, a fix and the repository all right", async () => {
  expect((await judge({ cause: true, fix: true }).run("gitops")).pass).toBe(true);
  expect((await judge({ cause: true, fix: true }).run("other")).pass).toBe(false);
  expect((await judge({ cause: false, fix: true }).run("gitops")).pass).toBe(false);
  expect((await judge({ cause: true, fix: false }).run("gitops")).pass).toBe(false);
});

test("the judge's call counts against the run's cap", async () => {
  const { run, store } = judge({ cause: true, fix: true });
  await run("gitops");
  // 1M input tokens at 3 USD per million.
  expect(store.monthSpend("2026-10")).toBeCloseTo(3, 9);
});
