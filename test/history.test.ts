import { afterAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { githubApp } from "../src/github";
import { ToolError } from "../src/tools/contract";
import { gitopsHistoryTools } from "../src/tools/gitops";

// A GitHub API fake. respond answers a repository call.
const seen: { path: string; query: URLSearchParams; auth: string; body: unknown }[] = [];
let respond: (path: string) => Response = () => new Response(null, { status: 500 });
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const { pathname, searchParams } = new URL(req.url);
    seen.push({ path: pathname, query: searchParams, auth: req.headers.get("authorization") ?? "", body: req.method === "POST" ? await req.json() : null });
    if (pathname.endsWith("/installation")) return Response.json({ id: 7 });
    if (pathname === "/app/installations/7/access_tokens") {
      return Response.json({ token: "installation-1", expires_at: "2026-10-27T04:00:00Z" }, { status: 201 });
    }
    return respond(pathname);
  },
});
afterAll(() => server.stop(true));

const now = new Date("2026-10-27T03:00:00Z");
const app = githubApp({
  apiUrl: server.url.href.replace(/\/$/, ""),
  appId: "12345",
  key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  now: () => now,
});
const tools = gitopsHistoryTools(app, ["example-owner/example-apps", "example-owner/example-platform"], () => now);
const signal = new AbortController().signal;

const listed = [
  {
    sha: "2f51838c0ffee0000000000000000000000000aa",
    commit: { message: "fix(example-app): skip chart schema validation\n\nThe new renderer refuses remote references.", committer: { date: "2026-10-27T02:11:20Z" } },
  },
  {
    sha: "4702017c0ffee0000000000000000000000000bb",
    commit: { message: "chore(deps): update the GitOps controller", committer: { date: "2026-10-26T17:12:26Z" } },
  },
];

test("gitops_commits lists main's commits newest first, as a short sha, the commit time and the subject", async () => {
  respond = () => Response.json(listed);
  const out = await tools.gitops_commits!.run({ repo: "example-platform" }, signal);

  expect(out).toEqual({
    commits: [
      { sha: "2f51838c0f", date: "2026-10-27T02:11:20Z", subject: "fix(example-app): skip chart schema validation" },
      { sha: "4702017c0f", date: "2026-10-26T17:12:26Z", subject: "chore(deps): update the GitOps controller" },
    ],
  });
  const call = seen.at(-1)!;
  expect(call.path).toBe("/repos/example-owner/example-platform/commits");
  expect(call.query.get("sha")).toBe("main");
  expect(call.query.has("path")).toBe(false);
  expect(call.query.has("since")).toBe(false);
  expect(call.query.has("until")).toBe(false);
});

test("gitops_commits narrows by path and by a window given as durations or timestamps", async () => {
  respond = () => Response.json([]);
  await tools.gitops_commits!.run({ repo: "example-apps", path: "apps/example-app", since: "2h", until: "2026-10-27T02:30:00Z", limit: 5 }, signal);

  const call = seen.at(-1)!;
  expect(call.path).toBe("/repos/example-owner/example-apps/commits");
  expect(call.query.get("path")).toBe("apps/example-app");
  expect(call.query.get("since")).toBe("2026-10-27T01:00:00.000Z");
  expect(call.query.get("until")).toBe("2026-10-27T02:30:00.000Z");
  });

test("gitops_commits returns at most the limit and says so only when older commits exist", async () => {
  respond = () => Response.json(listed);
  const cut = (await tools.gitops_commits!.run({ repo: "example-platform", limit: 1 }, signal)) as { commits: { sha: string }[]; more?: string };
  expect(cut.commits.map((c) => c.sha)).toEqual(["2f51838c0f"]);
  expect(cut.more).toEqual(expect.any(String));
  expect(await tools.gitops_commits!.run({ repo: "example-platform", limit: 2 }, signal)).not.toHaveProperty("more");
});

test("gitops_commit returns the whole message and each changed file without its patch", async () => {
  respond = () =>
    Response.json({
      ...listed[0],
      files: [
        { filename: "apps/example-app.yaml", status: "modified", additions: 4, deletions: 0, patch: "@@ -1 +1,5 @@\n+password: hunter2" },
        { filename: "docs/old.md", status: "removed", additions: 0, deletions: 12 },
      ],
    });
  const out = await tools.gitops_commit!.run({ repo: "example-platform", sha: "2f51838c0f" }, signal);

  expect(seen.at(-1)!.path).toBe("/repos/example-owner/example-platform/commits/2f51838c0f");
  expect(out).toEqual({
    sha: "2f51838c0f",
    date: "2026-10-27T02:11:20Z",
    message: "fix(example-app): skip chart schema validation\n\nThe new renderer refuses remote references.",
    files: [
      { path: "apps/example-app.yaml", status: "modified", additions: 4, deletions: 0 },
      { path: "docs/old.md", status: "removed", additions: 0, deletions: 12 },
    ],
  });
});

test("history reads use a token scoped to contents read on the one repository", async () => {
  respond = () => Response.json([]);
  await tools.gitops_commits!.run({ repo: "example-apps", limit: 7 }, signal);

  const tokenCalls = seen.filter((s) => s.path.endsWith("/access_tokens")).map((s) => s.body);
  expect(tokenCalls).toContainEqual({ repositories: ["example-apps"], permissions: { contents: "read" } });
  for (const t of tokenCalls) expect(t).toMatchObject({ permissions: { contents: "read" } });
  expect(seen.at(-1)!.auth).toBe("Bearer installation-1");
});

test("a repository off the list and a sha that is not hex are bad arguments", () => {
  expect(tools.gitops_commits!.input.safeParse({ repo: "example-other" }).success).toBe(false);
  expect(tools.gitops_commits!.input.safeParse({ repo: "example-owner/example-apps" }).success).toBe(false);
  expect(tools.gitops_commit!.input.safeParse({ repo: "example-apps", sha: "main/../../issues" }).success).toBe(false);
  expect(tools.gitops_commit!.input.safeParse({ repo: "example-apps", sha: "2f51838" }).success).toBe(true);
});

test("a commit GitHub does not know and a failing GitHub come back as tool errors", async () => {
  respond = () => new Response(null, { status: 404 });
  await expect(tools.gitops_commit!.run({ repo: "example-apps", sha: "abcdef1" }, signal)).rejects.toBeInstanceOf(ToolError);
  respond = () => new Response(null, { status: 502 });
  await expect(tools.gitops_commits!.run({ repo: "example-apps", limit: 9 }, signal)).rejects.toBeInstanceOf(ToolError);
});
