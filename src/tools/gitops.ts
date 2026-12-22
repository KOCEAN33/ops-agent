import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import type { GitHubApp } from "../github";
import { redact } from "../redact";
import { MAX_RESULT_CHARS, readTool, ToolError, wrap, type ReadTool } from "./contract";
import { at, iso, time } from "./query";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 500;
const MAX_MATCHES = 100;
const MAX_LINE = 300;
const MAX_COMMITS = 50;
const MAX_FILES = 100;
const MAX_MESSAGE = 2_000;
const SHORT_SHA = 10;

// Values under data and stringData in a Secret manifest. Pattern redaction in
// src/redact.ts catches a value only under a secret-sounding key, and a
// Secret's keys are often plain, such as host or tls.key.
export function redactSecrets(text: string): string {
  return text
    .split(/^(?=---)/m)
    .map((doc) => {
      if (!/^kind:\s*Secret\s*$/m.test(doc)) return doc;
      // The indent of the data or stringData line, and of its keys. Lines below
      // a key, such as a block scalar's, are value too.
      let indent = -1;
      let keyIndent = -1;
      return doc
        .split("\n")
        .map((line) => {
          const lead = line.length - line.trimStart().length;
          if (indent >= 0 && line.trim() && lead > indent) {
            if (keyIndent < 0) keyIndent = lead;
            const key = lead === keyIndent ? /^\s*([^:\s]+:)/.exec(line)?.[1] : undefined;
            return `${line.slice(0, lead)}${key ? `${key} ` : ""}[redacted]`;
          }
          const section = /^(\s*)(data|stringData):\s*$/.exec(line);
          if (section) [indent, keyIndent] = [section[1]!.length, -1];
          else if (line.trim()) indent = -1;
          return line;
        })
        .join("\n");
    })
    .join("");
}

// The clone's root is resolved on each call, since a sync sidecar such as
// git-sync swaps a symlink to the new worktree on each update.
async function resolve(root: string, path: string) {
  const top = await realpath(root);
  const real = await realpath(join(top, path)).catch(() => {
    throw new ToolError(`${path} does not exist in the repository`, "Read its parent directory to see what exists.");
  });
  const rel = relative(top, real);
  if (rel.startsWith("..") || rel.split(sep).includes(".git")) {
    throw new ToolError(`${path} is outside the repository`, "Use a path inside the repository, outside .git.");
  }
  return { top, real, rel };
}

// Every regular file under dir, outside .git. A symlink is neither a file nor
// a directory to a Dirent, so the walk never follows one out of the clone.
async function walk(top: string, dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(top, p)));
    else if (e.isFile()) out.push(relative(top, p));
  }
  return out;
}

async function text(file: string, path: string) {
  if ((await stat(file)).size > MAX_FILE_BYTES) {
    throw new ToolError(`${path} is over ${MAX_FILE_BYTES} bytes`, "No tool reads or searches a file this large. Read another file, or say this one was not checked.");
  }
  return textOnly(await readFile(file, "utf8"), path);
}

function textOnly(t: string, path: string): string {
  if (t.includes("\0")) throw new ToolError(`${path} is a binary file`, "Read a text file instead.");
  return redactSecrets(t);
}

// The lines of a file from offset on, as many as limit and one result allow.
// Redaction runs on the whole file, since a line taken from inside a secret
// does not show that it is one.
function lines(path: string, whole: string, offset: number, limit = Infinity) {
  const all = redact(whole).split(/(?<=\n)/);
  if (offset > all.length) throw new ToolError(`${path} has ${all.length} lines`, "Call again with an offset inside the file.");
  const part = (end: number) => ({
    path,
    ...(offset > 1 || end < all.length ? { lines: `${offset}-${end} of ${all.length}` } : {}),
    ...(end < all.length ? { more: `Call again with offset ${end + 1} for the next lines.` } : {}),
    content: all.slice(offset - 1, end).join(""),
  });
  let end = Math.min(all.length, offset - 1 + limit);
  // Halving finds a fit in few tries, and a result down to one line stands: the
  // contract cuts a line too long for it.
  while (end > offset && wrap(part(end)).length > MAX_RESULT_CHARS) end = offset + Math.floor((end - offset) / 2);
  return part(end);
}

const offset = z.number().int().min(1).optional().describe("The first line to return, counted from 1. Defaults to 1.");
const limit = z.number().int().min(1).optional().describe("Lines to return. Defaults to as many as fit.");

// dir holds one clone per repository, at <dir>/<name>/current. names are the
// repository names without their owner, so the model never sees an owner.
export function gitopsTools(dir: string, names: [string, ...string[]]): Record<string, ReadTool> {
  const repo = z.enum(names).describe("The repository to use.");
  const root = (name: string) => join(dir, name, "current");
  const listed = names.join(", ");
  return {
    gitops_read: readTool({
      description: `Read a file or list a directory in a GitOps repository at main. The repositories: ${listed}. Paths are relative to the repository root, and an empty path lists the root. A file too long for one result stops at a line and says which offset to read next. For the lines around a gitops_search match, give an offset and a limit. It shows what is declared, not what runs: read the live object with kube_get. For the file as it was before a change, use gitops_read_at. Values in a Secret manifest come back redacted, and a file over 1 MB or a binary one is refused.`,
      input: z.object({
        repo,
        path: z.string().max(500),
        offset,
        limit,
      }),
      run: async ({ repo, path, offset = 1, limit }) => {
        const { real, rel } = await resolve(root(repo), path);
        if (!(await stat(real)).isDirectory()) return lines(rel, await text(real, rel), offset, limit);
        const all = (await readdir(real, { withFileTypes: true }))
          .filter((e) => e.name !== ".git")
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort();
        return {
          path: rel,
          entries: all.slice(0, MAX_ENTRIES),
          ...(all.length > MAX_ENTRIES ? { more: `${all.length - MAX_ENTRIES} more entries` } : {}),
        };
      },
    }),
    gitops_search: readTool({
      description: `Find lines containing a text in a GitOps repository, ignoring case. The repositories: ${listed}. The text is matched as written, not as a pattern, within one line. Returns up to ${MAX_MATCHES} matches with their path and line number, each line cut at ${MAX_LINE} characters. Use it to find where a name or setting is declared, and gitops_read once you know the file. It sees main as it is now, so use gitops_commits for what changed. Files over 1 MB are skipped, so no match does not prove the text is absent.`,
      input: z.object({
        repo,
        text: z.string().min(2).max(200),
        path: z.string().max(500).optional().describe("A directory to search under. Defaults to the whole repository."),
      }),
      run: async ({ repo, text: needle, path = "" }, signal) => {
        const { top, real } = await resolve(root(repo), path);
        const want = needle.toLowerCase();
        const matches: { path: string; line: number; text: string }[] = [];
        for (const file of (await walk(top, real)).sort()) {
          if (signal.aborted) break;
          const whole = await text(join(top, file), file).catch(() => "");
          if (!whole.toLowerCase().includes(want)) continue;
          // The match runs on the line before pattern redaction, which hides the
          // name in a line such as `existingSecret: name`. A line inside a
          // private key is blank after it and stays out.
          const shown = redact(whole).split("\n");
          for (const [i, line] of whole.split("\n").entries()) {
            if (!line.toLowerCase().includes(want) || !shown[i]) continue;
            if (matches.length === MAX_MATCHES) {
              return { matches, more: `Stopped at ${MAX_MATCHES} matches. Search a narrower path or a longer text.` };
            }
            matches.push({ path: file, line: i + 1, text: shown[i].slice(0, MAX_LINE) });
          }
        }
        return { matches };
      },
    }),
  };
}

interface Commit {
  sha: string;
  parents?: { sha: string }[];
  commit: { message: string; committer: { date: string } | null };
  files?: { filename: string; previous_filename?: string; status: string; additions: number; deletions: number }[];
}

// GitHub's answer for one path. A directory comes as an array instead.
interface Content {
  type: string;
  encoding: string;
  content: string;
}

// The clones hold main's tip alone, so history comes from GitHub. repos are
// owner/name, and the model names one without its owner, as for the clones.
export function gitopsHistoryTools(app: GitHubApp, repos: string[], now: () => Date): Record<string, ReadTool> {
  const full = new Map(repos.map((r) => [r.split("/")[1]!, r]));
  const repo = z.enum([...full.keys()] as [string, ...string[]]).describe("The repository to use.");
  const listed = [...full.keys()].join(", ");
  const get = async (name: string, path: string, missing: string) => {
    const res = await app.call(full.get(name)!, { contents: "read" }, "GET", path);
    if (res.ok) return res.json();
    if (res.status === 404 || res.status === 422) throw new ToolError(`GitHub does not know it: ${res.status}`, missing);
    throw new ToolError(`GitHub answered ${res.status}`, "Try once more, or answer with what you have and say the history was not read.");
  };
  const sha = z.string().regex(/^[0-9a-f]{7,40}$/).describe("From gitops_commits.");
  return {
    gitops_commits: readTool({
      description: `List the commits on main of a GitOps repository, newest first, as a short sha, the commit time and the subject. The repositories: ${listed}. A change that landed just before a failure began, or just before it cleared, is its likely cause or fix. The repository also holds upgrades of the platform's own components, so list it whole before narrowing to a path. A commit's time is not when the cluster took it, so check that the change is live before you call it the cause. Returns at most ${MAX_COMMITS} commits and no file names: use gitops_commit for those.`,
      input: z.object({
        repo,
        path: z.string().max(500).optional().describe("Only commits that touch this file or directory."),
        since: time.optional(),
        until: time.optional(),
        limit: z.number().int().min(1).max(MAX_COMMITS).optional().describe("Commits to return. Defaults to 20."),
      }),
      run: async ({ repo, path, since, until, limit = 20 }) => {
        // One more than asked for tells whether older commits exist.
        const query = new URLSearchParams({ sha: "main", per_page: String(limit + 1) });
        if (path) query.set("path", path);
        if (since) query.set("since", iso(at(since, now(), 0)));
        if (until) query.set("until", iso(at(until, now(), 0)));
        const all = (await get(repo, `/commits?${query}`, "Check the path with gitops_read.")) as Commit[];
        return {
          commits: all.slice(0, limit).map((c) => ({ sha: c.sha.slice(0, SHORT_SHA), date: c.commit.committer?.date, subject: c.commit.message.split("\n", 1)[0]!.slice(0, MAX_LINE) })),
          ...(all.length > limit ? { more: "Older commits exist past the limit. Narrow the window or the path." } : {}),
        };
      },
    }),
    gitops_commit: readTool({
      description: `Read one commit of a GitOps repository: its message, its parent and the files it changed, without their diffs. The repositories: ${listed}. To see what it changed in a file, read the file with gitops_read_at at the commit and at its parent, where a renamed file has its \`from\` path. Use it on a commit gitops_commits listed, not to look for one. It lists at most ${MAX_FILES} files and cuts the message at ${MAX_MESSAGE} characters.`,
      input: z.object({ repo, sha }),
      run: async ({ repo, sha }) => {
        const c = (await get(repo, `/commits/${sha}`, "List the commits with gitops_commits to find the sha.")) as Commit;
        const files = c.files ?? [];
        const { message } = c.commit;
        return {
          sha: c.sha.slice(0, SHORT_SHA),
          ...(c.parents?.[0] && { parent: c.parents[0].sha.slice(0, SHORT_SHA) }),
          date: c.commit.committer?.date,
          message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}\n[cut ${message.length - MAX_MESSAGE} more characters]` : message,
          files: files.slice(0, MAX_FILES).map((f) => ({ path: f.filename, ...(f.previous_filename && { from: f.previous_filename }), status: f.status, additions: f.additions, deletions: f.deletions })),
          ...(files.length > MAX_FILES ? { more: `${files.length - MAX_FILES} more files` } : {}),
        };
      },
    }),
    gitops_read_at: readTool({
      description: `Read a file in a GitOps repository as it was at a commit. The repositories: ${listed}. Confirm that a suspected commit made a change by reading the file at the commit and at its parent, which gitops_commit names. Use gitops_read for the file as it is now, and for directories. A file too long for one result stops at a line and says which offset to read next, and one over 1 MB or a binary one is refused.`,
      input: z.object({ repo, sha, path: z.string().max(500).describe("The file, relative to the repository root."), offset, limit }),
      run: async ({ repo, sha, path, offset = 1, limit }) => {
        const parts = path.split("/");
        // fetch resolves dot segments, which would reach other API paths.
        if (parts.some((p) => p === "" || p === "." || p === "..")) {
          throw new ToolError(`${path} is not a path inside the repository`, "Give the file's path from the repository root, such as one gitops_commit lists.");
        }
        const missing = "Check the path and the sha with gitops_commit. A file the commit removed is still there at its parent, one it renamed is there under its old path, and one it added is not.";
        const c = (await get(repo, `/contents/${parts.map(encodeURIComponent).join("/")}?ref=${sha}`, missing)) as Content | unknown[];
        if (Array.isArray(c) || c.type !== "file") throw new ToolError(`${path} is not a file at ${sha}`, "Read one of the files gitops_commit lists.");
        // GitHub leaves the content out of an answer for a larger file.
        if (c.encoding !== "base64") throw new ToolError(`${path} is over ${MAX_FILE_BYTES} bytes`, "No tool reads or searches a file this large. Read another file, or say this one was not checked.");
        return lines(path, textOnly(Buffer.from(c.content, "base64").toString("utf8"), path), offset, limit);
      },
    }),
  };
}
