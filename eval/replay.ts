import { $ } from "bun";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Case } from "./case";
import type { GitHubApp } from "../src/github";
import { redactedJson, ToolError, type ReadTool } from "../src/tools/contract";
import { at } from "../src/tools/query";

type Input = Record<string, unknown>;
export type Miss = { tool: string; input: Input };

const iso = (s: number) => new Date(s * 1000).toISOString();

// The query tools a recording can grow from, since their stores keep the past:
// the Kubernetes API and the loaded alert rules only know the present. Each
// has a query that finds something at any time its store still holds, from the
// oldest time a call reads, in Unix seconds.
const PROBES: Record<string, (oldest: number, now: number) => Miss> = {
  promql: (oldest) => ({ tool: "promql", input: { query: "count(up)", time: iso(oldest) } }),
  promql_range: (oldest) => ({ tool: "promql", input: { query: "count(up)", time: iso(oldest) } }),
  logql: (oldest, now) => ({ tool: "logql", input: { query: '{job=~".+"}', start: iso(oldest), end: iso(Math.min(oldest + 3_600, now)), limit: 1 } }),
};

const key = (tool: string, input: Input) => JSON.stringify([tool, Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1))]);

// Answers each tool from the case's recording. With live, a query the recording
// lacks runs against the store as of the case's time and joins the recording.
// misses collects what neither could answer.
export function replayTools(defs: Record<string, ReadTool>, c: Case, { live = false, misses = [] as Miss[] } = {}): Record<string, ReadTool> {
  const now = new Date(c.at);
  const nowS = now.getTime() / 1000;
  const recorded = new Map(c.results.map((r) => [key(r.tool, r.input), r.output]));
  // A store answers a time past its retention with nothing, which reads as
  // evidence of absence, so the probe must find something there. A range
  // selector inside the query can still reach further back.
  const holds = async (tool: string, input: Input, signal: AbortSignal) => {
    const oldest = at((input.start ?? input.time) as string | undefined, now, tool === "promql" ? 0 : 3_600);
    const probe = PROBES[tool]!(oldest, nowS);
    const { result } = (await defs[probe.tool]!.run(probe.input, signal)) as { result: unknown[] };
    return result.length > 0;
  };
  // An offset below zero and PromQL's @ move a query's time from inside it. An
  // @ in a label's value is refused with them.
  const future = (tool: string, input: Input) =>
    [input.time, input.start, input.end].some((t) => typeof t === "string" && at(t, now, 0) > nowS) ||
    /\boffset\s*-/.test(String(input.query)) ||
    (tool !== "logql" && String(input.query).includes("@"));

  return Object.fromEntries(
    Object.entries(defs).map(([tool, def]) => [
      tool,
      {
        ...def,
        run: async (raw: unknown, signal: AbortSignal) => {
          const input = raw as Input;
          const k = key(tool, input);
          if (recorded.has(k)) return recorded.get(k);
          try {
            if (live && tool in PROBES && !future(tool, input) && (await holds(tool, input, signal))) {
              const output = JSON.parse(redactedJson(await def.run(input, signal)).replace(/(?<!\\)":\[redacted\]/g, '":"[redacted]"'));
              recorded.set(k, output);
              c.results.push({ tool, input, output });
              return output;
            }
          } catch (e) {
            misses.push({ tool, input });
            throw e;
          }
          misses.push({ tool, input });
          const same = c.results.filter((r) => r.tool === tool).map((r) => JSON.stringify(r.input));
          throw new ToolError(
            "this source is no longer reachable for this call",
            same.length > 0 ? `These calls still answer: ${same.join(", ")}` : "Try a different read, or answer with what you have.",
          );
        },
      },
    ]),
  );
}

// Lays out each repository at its commit as the deployment's git-sync does, at
// <dir>/<name>/current. clones holds a full clone of each at <clones>/<name>.
export async function checkout(c: Case, clones: string, dir: string) {
  for (const { repo, sha } of c.repos) {
    const name = repo.split("/")[1]!;
    const to = join(dir, name, "current");
    await mkdir(to, { recursive: true });
    // A pipe would hide git's failure on a commit the clone lacks.
    const tar = join(dir, `${name}.tar`);
    await $`git -C ${join(clones, name)} archive -o ${tar} ${sha}`.quiet();
    await $`tar -x -f ${tar} -C ${to}`.quiet();
    await rm(tar);
  }
}

const STATUS: Record<string, string> = { A: "added", M: "modified", D: "removed", T: "changed" };

// Answers the GitHub calls of the commit history tools from the clones, with
// each repository's main ending at the case's commit.
export function localHistory(c: Case, clones: string): GitHubApp {
  const tips = new Map(c.repos.map((r) => [r.repo, r.sha]));
  return {
    call: async (repo, _permissions, _method, path) => {
      const tip = tips.get(repo)!;
      const git = (...args: string[]) => $`git --literal-pathspecs -C ${join(clones, repo.split("/")[1]!)} ${args}`.quiet().nothrow();
      const commits = async (...args: string[]) =>
        (await git("log", "--format=%H%x00%P%x00%cI%x00%B%x1e", ...args))
          .text()
          .split("\x1e\n")
          .filter(Boolean)
          .map((r) => {
            const [sha, parents, date, message] = r.split("\0") as [string, string, string, string];
            // GitHub gives the time in UTC, without a fraction.
            const utc = new Date(date).toISOString().replace(".000Z", "Z");
            return { sha, parents: parents.split(" ").filter(Boolean).map((p) => ({ sha: p })), commit: { message: message.trimEnd(), committer: { date: utc } } };
          });
      const { pathname, searchParams: q } = new URL(path, "http://history.invalid");
      if (pathname === "/commits") {
        const window = (["since", "until"] as const).flatMap((k) => (q.has(k) ? [`--${k}=${q.get(k)}`] : []));
        return Response.json(await commits("-n", q.get("per_page")!, ...window, tip, "--", ...(q.has("path") ? [q.get("path")!] : [])));
      }
      const file = /^\/contents\/(.+)$/.exec(pathname)?.[1];
      const sha = file ? q.get("ref")! : pathname.split("/")[2]!;
      if ((await git("merge-base", "--is-ancestor", sha, tip)).exitCode !== 0) return new Response(null, { status: 404 });
      if (file) {
        const blob = await git("cat-file", "blob", `${sha}:${decodeURIComponent(file)}`);
        if (blob.exitCode !== 0) return new Response(null, { status: 404 });
        return Response.json({ type: "file", encoding: "base64", content: blob.stdout.toString("base64") });
      }
      const [commit] = await commits("-n", "1", sha);
      const rows = async (format: string) =>
        (await git("diff-tree", "--no-commit-id", "--root", "-r", "-m", "--first-parent", format, sha)).text().split("\n").filter(Boolean).map((l) => l.split("\t"));
      const [status, lines] = await Promise.all([rows("--name-status"), rows("--numstat")]);
      const files = status.map(([s, filename], i) => ({
        filename,
        status: STATUS[s!],
        // Git counts no lines in a binary file.
        additions: Number(lines[i]![0]) || 0,
        deletions: Number(lines[i]![1]) || 0,
      }));
      return Response.json({ ...commit, files });
    },
  };
}
