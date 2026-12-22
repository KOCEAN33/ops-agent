import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitopsTools } from "../src/tools/gitops";
import { ToolError, unwrap, wrap } from "../src/tools/contract";

const outside = await mkdtemp(join(tmpdir(), "gitops-outside-"));
// Two clones laid out as the sync sidecars leave them: <dir>/<name>/current.
const dir = await mkdtemp(join(tmpdir(), "gitops-"));
const root = join(dir, "example-apps", "current");
const platform = join(dir, "example-platform", "current");
afterAll(() => Promise.all([rm(dir, { recursive: true }), rm(outside, { recursive: true })]));

await mkdir(platform, { recursive: true });
await writeFile(join(platform, "hosts.yaml"), "memoryLimit: platform\n");

await mkdir(join(root, "apps/example-app"), { recursive: true });
await mkdir(join(root, ".git"));
await writeFile(join(root, ".git/config"), "[core]\nmemoryLimit = 512Mi\n");
await writeFile(join(root, "apps/example-app/deployment.yaml"), "kind: Deployment\nspec:\n  resources:\n    limits:\n      memory: 512Mi\n");
await writeFile(join(root, "README.md"), "Cluster manifests.\n");
await writeFile(join(outside, "private.txt"), "memoryLimit outside\n");
await symlink(join(outside, "private.txt"), join(root, "apps/link.txt"));
await symlink(outside, join(root, "apps/linkdir"));
await symlink(join(root, ".git"), join(root, "apps/gitdir"));
await symlink(root, join(root, "apps/loop"));
await writeFile(
  join(root, "apps/example-app/secret.yaml"),
  [
    "apiVersion: v1",
    "kind: ConfigMap",
    "data:",
    "  mode: memoryLimit-normal",
    "---",
    "apiVersion: v1",
    "kind: Secret",
    "metadata:",
    "  name: example-db",
    "data:",
    "  host: ZGIuZXhhbXBsZS5jb20=",
    "stringData:",
    "  config.yaml: |",
    "    memoryLimit: hunter2",
    "type: Opaque",
    "",
  ].join("\n"),
);

const tools = gitopsTools(dir, ["example-apps", "example-platform"]);
const signal = new AbortController().signal;
const read = (path: string, repo = "example-apps") => tools.gitops_read!.run({ repo, path }, signal);
const search = (text: string, repo = "example-apps") =>
  tools.gitops_search!.run({ repo, text }, signal) as Promise<{ matches: { path: string; line: number; text: string }[]; more?: string }>;

test("each call reads the clone of the repository it names", async () => {
  expect(await read("")).toMatchObject({ entries: ["README.md", "apps/"] });
  expect(await read("", "example-platform")).toMatchObject({ entries: ["hosts.yaml"] });
  expect(await search("memorylimit", "example-platform")).toEqual({ matches: [{ path: "hosts.yaml", line: 1, text: "memoryLimit: platform" }] });
});

test("a repository off the configured list is a bad argument", () => {
  for (const t of [tools.gitops_read!, tools.gitops_search!]) {
    expect(t.input.safeParse({ repo: "example-other", path: "", text: "needle" }).success).toBe(false);
    expect(t.input.safeParse({ path: "", text: "needle" }).success).toBe(false);
    expect(t.input.safeParse({ repo: "example-platform", path: "", text: "needle" }).success).toBe(true);
  }
});

test("gitops_read returns a file's content", async () => {
  expect(await read("apps/example-app/deployment.yaml")).toMatchObject({ content: expect.stringContaining("memory: 512Mi") });
});

interface Part {
  content: string;
  lines?: string;
  more?: string;
}
const part = async (path: string, range: { offset?: number; limit?: number }) =>
  (await tools.gitops_read!.run({ repo: "example-apps", path, ...range }, signal)) as Part;

test("gitops_read returns the lines asked for and says which file lines they are", async () => {
  const path = "apps/example-app/deployment.yaml";
  expect(await part(path, { offset: 2, limit: 2 })).toMatchObject({ content: "spec:\n  resources:\n", lines: "2-3 of 5", more: expect.stringContaining("offset 4") });
  const end = await part(path, { offset: 4 });
  expect(end).toMatchObject({ content: "    limits:\n      memory: 512Mi\n", lines: "4-5 of 5" });
  expect(end.more).toBeUndefined();
  const err = (await part(path, { offset: 6 }).catch((e: ToolError) => e)) as ToolError;
  expect(err).toBeInstanceOf(ToolError);
  expect(err.message).toContain("5 lines");
});

test("a file over the result limit comes in parts that reach the model whole and join back into the file", async () => {
  // Escaping makes this file far longer as JSON than on disk.
  const file = Array.from({ length: 2_000 }, (_, i) => `- "<${i}>": "value"\n`).join("");
  await writeFile(join(root, "apps/large.yaml"), file);
  let joined = "";
  let offset: number | undefined = 1;
  while (offset !== undefined) {
    // A result the contract cut holds no JSON.
    const p = unwrap(wrap(await part("apps/large.yaml", { offset }))) as Part;
    expect(p).toBeDefined();
    joined += p.content;
    const next: string | undefined = p.more && /offset (\d+)/.exec(p.more)![1];
    offset = next === undefined ? undefined : Number(next);
  }
  expect(joined).toBe(file);
});

test("a range that starts inside a secret shows none of it", async () => {
  expect((await part("apps/example-app/secret.yaml", { offset: 14, limit: 1 })).content).toBe("    [redacted]\n");
  const key = ["-----BEGIN PRIVATE KEY-----", ...Array.from({ length: 9 }, () => "c2VjcmV0a2V5"), "-----END PRIVATE KEY-----"].join("\n");
  await writeFile(join(root, "apps/key.txt"), `${key}\nafter\n`);
  for (let offset = 1; offset <= 2; offset++) expect((await part("apps/key.txt", { offset })).content).not.toContain("c2VjcmV0a2V5");
  expect((await search("c2VjcmV0a2V5")).matches).toEqual([]);
});

test("redaction keeps a file's lines, and a key under a secret's name stays searchable", async () => {
  const key = ["-----BEGIN PRIVATE KEY-----", "c2VjcmV0a2V5", "c2VjcmV0a2V5", "-----END PRIVATE KEY-----"];
  await writeFile(join(root, "apps/volume.yaml"), [...key, "type: basic", "username: app", "secret:", "  secretName: web-tls", ""].join("\n"));

  expect((await search("secretName")).matches).toEqual([{ path: "apps/volume.yaml", line: 8, text: "  secretName: web-tls" }]);
  expect((await search("username")).matches).toEqual([{ path: "apps/volume.yaml", line: 6, text: "username: app" }]);
  await writeFile(join(root, "apps/values.yaml"), "existingSecret: example-admin\n");
  expect((await search("example-admin")).matches).toEqual([{ path: "apps/values.yaml", line: 1, text: "existingSecret: [redacted]" }]);
  expect(await part("apps/volume.yaml", { offset: 7 })).toMatchObject({ lines: "7-8 of 8", content: "secret:\n  secretName: web-tls\n" });
});

test("gitops_read lists a directory, marking subdirectories and hiding .git", async () => {
  expect(await read("")).toMatchObject({ entries: ["README.md", "apps/"] });
  expect(await read("apps/example-app")).toMatchObject({ entries: ["deployment.yaml", "secret.yaml"] });
});

test("gitops_read refuses paths outside the clone or inside .git", async () => {
  for (const p of ["../", "apps/../../", "apps/link.txt", ".git/config", "/etc/hosts"]) {
    const err = await read(p).catch((e: ToolError) => e) as ToolError;
    expect(err).toBeInstanceOf(ToolError);
  }
});

test("gitops_read of a missing path fails with a next step", async () => {
  const err = await read("apps/missing.yaml").catch((e: ToolError) => e) as ToolError;
  expect(err).toBeInstanceOf(ToolError);
  expect(err.next).toBeString();
});

test("values in a Secret manifest are redacted, and other documents in the file are not", async () => {
  const { content } = (await read("apps/example-app/secret.yaml")) as { content: string };
  expect(content).not.toContain("ZGIuZXhhbXBsZS5jb20=");
  expect(content).not.toContain("hunter2");
  expect(content).toContain("  host: [redacted]");
  expect(content).toContain("mode: memoryLimit-normal");
  expect(content).toContain("name: example-db");
  expect(content).toContain("type: Opaque");
});

test("gitops_search finds text case-insensitively, outside .git, symlinks and Secret values", async () => {
  const { matches } = await search("MEMORYLIMIT");
  expect(matches).toEqual([{ path: "apps/example-app/secret.yaml", line: 4, text: "  mode: memoryLimit-normal" }]);
});

test("gitops_search says when it stopped at its match cap", async () => {
  await writeFile(join(root, "many.txt"), "needle\n".repeat(500));
  const out = await search("needle");
  expect(out.matches.length).toBeLessThan(500);
  expect(out.more).toBeString();
});
