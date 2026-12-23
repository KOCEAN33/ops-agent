import type { ModelMessage } from "ai";
import { z } from "zod";
import { clean } from "./links";
import { issueText } from "./notices";
import type { GroupKey } from "../alert";
import { githubApp, type GitHubDeps } from "../github";
import type { IssueWrite, Store, Write } from "../store";
import { readTool, unwrap, type ReadTool } from "../tools/contract";

export interface Fix {
  recommended: string;
  // Each with its trade-off.
  alternatives: string[];
  confirm: string;
}

// What one turn hands off to the owner's issue. The store keeps it raw, and the
// queue cleans it when it writes, as the outbox does for posts.
export interface Handoff {
  // Names the alert group's Discord thread when it opens.
  title?: string;
  symptom: string;
  cause: string;
  // Absent when the turn recorded no summary.
  fix?: Fix;
  // The repository name, without its owner, the model last recorded in the
  // turn. The queue checks it against the configured list.
  repo?: string;
}

const ISSUE_SUMMARY = "issue_summary";

type Summary = Required<Omit<Handoff, "repo">> & Pick<Handoff, "repo">;

// Only records the hand-off. Code writes it into the issue whether or not the
// model calls this, so injected text cannot hold back the hand-off, and one that
// steers the call can at most move the issue to another listed repository.
// names is empty when the deployment lists no repository.
export function issueSummaryTool(names: string[]): Record<string, ReadTool> {
  return {
    [ISSUE_SUMMARY]: readTool({
      description:
        "Record this alert group's issue: a title, the symptom, the cause and the fix as you understand them now, and the repository the fix belongs in. Each call replaces the whole issue body, so state everything the owner needs to fix the root cause. Call it once per turn, before your answer and after your last read. It only records: it changes nothing in the cluster and opens no issue at that moment, and it is not your answer to the owner.",
      input: z.object({
        title: z.string().describe("The problem behind the alert in a few words, such as which workload fails and how. It names the alert's Discord thread, so the owner can tell threads apart later."),
        symptom: z.string().describe("What fired and what the owner would see, in markdown."),
        cause: z.string().describe("The root cause you found and the evidence for it, in markdown. The fix goes in its own field."),
        fix: z.object({
          recommended: z.string().describe("The change you recommend, and the file or setting it goes in, in markdown. It removes the cause, not only the alert. While the cause is unknown, the check that would settle it."),
          alternatives: z.array(z.string()).min(1).describe("Other ways to fix it, each with its trade-off against the recommended one, in markdown."),
          confirm: z.string().describe("How the owner sees that the fix worked, such as a query and the value it should show, in markdown."),
        }),
        ...(names.length > 0 && {
          repo: z.enum(names).describe("The GitOps repository whose change fixes the cause. The issue opens there, and one already open stays where it is."),
        }),
      }),
      strict: true,
      records: true,
      run: async () => ({ recorded: true }),
    }),
  };
}

// The input of the last issue_summary call that recorded it. The tool contract
// answers a repeated identical call with an error instead of running it, and
// that call still counts as the last.
function lastSummary(messages: ModelMessage[]): Summary | undefined {
  const recorded = new Set<string>();
  for (const m of messages) {
    if (m.role !== "tool") continue;
    for (const p of m.content) {
      // A call the schema refused returns an error, not a record.
      if (p.type === "tool-result" && p.output.type === "text" && (unwrap(p.output.value) as { recorded?: unknown } | undefined)?.recorded === true) {
        recorded.add(p.toolCallId);
      }
    }
  }
  const byInput = new Map<string, unknown>();
  let last: unknown;
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p.type !== "tool-call" || p.toolName !== ISSUE_SUMMARY) continue;
      const key = JSON.stringify(p.input);
      if (recorded.has(p.toolCallId)) byInput.set(key, p.input);
      last = byInput.get(key) ?? last;
    }
  }
  return last as Summary | undefined;
}

// The model at times writes a line break as a backslash and an n.
const breaks = (s: string) => s.replaceAll("\\n", "\n");

export function fallbackSymptom(group: GroupKey, firing: number): string {
  return issueText.fallbackSymptom(group.alertname, group.namespace, firing);
}

// A turn with no recorded summary still hands off, from facts code holds. With
// neither a summary nor an answer it has nothing to hand off, and null says so.
export function handoff(messages: ModelMessage[], answer: string | null, group: GroupKey, firing: number): Handoff | null {
  const s = lastSummary(messages);
  if (s === undefined) return answer === null ? null : { symptom: fallbackSymptom(group, firing), cause: answer };
  return {
    title: breaks(s.title),
    symptom: breaks(s.symptom),
    cause: breaks(s.cause),
    fix: { recommended: breaks(s.fix.recommended), alternatives: s.fix.alternatives.map(breaks), confirm: breaks(s.fix.confirm) },
    ...(s.repo === undefined ? {} : { repo: s.repo }),
  };
}

// GitHub refuses a body over 65,536 characters.
const MAX_SYMPTOM = 10_000;
const MAX_CAUSE = 32_000;
const MAX_FIX = 20_000;
const MAX_TITLE = 200;
const MAX_ACTIONS = 30;

// The notice stays on the cut line, which could otherwise end as an underline
// that makes the line above it a heading.
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)} [cut ${s.length - max} more characters]` : s);

const allowed = (host: string, hosts: ReadonlySet<string>) => hosts.has(host.toLowerCase());

// Strips the links GitHub would form without a scheme: `www.` autolinks and
// protocol-relative targets.
function stripBare(text: string, hosts: ReadonlySet<string>): string {
  return text.replace(/(^|[\s("'=<*_~])((?:www\.|\/\/)[^\s<>()"']+)/gi, (all, lead: string, link: string) => {
    const host = link.replace(/^\/\//, "").split(/[/?#:]/)[0]!;
    return allowed(host, hosts) ? all : `${lead}[link removed]`;
  });
}

// What can stand before a heading on its line: indents, quotes and list markers.
const OPENING = String.raw`(?:[ \t>]|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))*`;

// Model text can carry injected alert or log text. GitHub's image proxy
// fetches any image in a body, and an agent given the issue may fetch a link,
// so links off the allowlist go, and markdown or HTML that could form a link or
// image from what is left is broken with character references: `](` opens an
// inline link or image, `]:` a link definition, and `<` a tag or autolink.
// Headings are broken too, so model text cannot fake the actions section that
// code writes: `#` opens one, and a line of `=` or `-` underlines the line above.
// References need no backslash, so a backslash in the text cannot undo them.
function cleanMarkdown(text: string, hosts: ReadonlySet<string>): string {
  return stripBare(clean(text, hosts), hosts)
    .replaceAll("](", "]&#40;")
    .replaceAll("]:", "]&#58;")
    .replace(/<(?=[a-z/!?])/gi, "&lt;")
    .replace(new RegExp(`^(${OPENING})#`, "gm"), "$1&#35;")
    .replace(new RegExp(`^(${OPENING})([=-])(?=\\2*[ \\t]*$)`, "gm"), (_, lead: string, c: string) => `${lead}${c === "=" ? "&#61;" : "&#45;"}`);
}

// Ends every code block in text, so the next section renders. A fence left
// open, by the model or by a cut, runs to the end of the issue. Whether a fence
// in a list is closed takes a parser to tell, so one renders the text, and a
// text that swallows what follows it loses all its fences.
function closed(text: string): string {
  if (Bun.markdown.html(`${text}\n\nend`).trimEnd().endsWith("<p>end</p>")) return text;
  return text.replace(/`{3,}/g, "`").replace(/~{3,}/g, "~");
}

// Each part is cleaned on its own, so a heading that opens an alternative is
// broken before the list marker goes in front of it.
function fixSection(f: Fix, hosts: ReadonlySet<string>): string {
  const items = f.alternatives.map((a) => `- ${closed(cleanMarkdown(a, hosts)).replaceAll("\n", "\n  ")}`);
  return [
    `**${issueText.recommended}**`,
    closed(cleanMarkdown(f.recommended, hosts)),
    `**${issueText.alternatives}**`,
    // A blank line between items, since the next marker would underline text
    // that fell out of an item that starts empty.
    items.join("\n\n"),
    `**${issueText.confirm}**`,
    cleanMarkdown(f.confirm, hosts),
  ].join("\n\n");
}

// From the Write record, so the model never claims an action that did not run.
function actionsSection(writes: Write[]): string {
  const ran = writes.filter((w) => w.state !== "refused");
  return ran.length > 0 ? ran.slice(-MAX_ACTIONS).map(issueText.action).join("\n") : issueText.noActions;
}

const markerLine = (marker: string) => `<!-- ops-agent:${marker} -->`;

// earlier, owner/name#number, is the closed issue of the group's session
// before this one, which GitHub links.
export function issueBody(h: Handoff, hosts: ReadonlySet<string>, marker: string, earlier: string | null = null, writes: Write[] = []): string {
  // Cleaning runs on the whole text and the cut after it: cleaning lengthens
  // text, and a token cut in half no longer matches its redaction pattern.
  return [
    ...(earlier === null ? [] : [issueText.earlier(earlier)]),
    `### ${issueText.symptom}\n\n${closed(cut(cleanMarkdown(h.symptom, hosts), MAX_SYMPTOM))}`,
    `### ${issueText.cause}\n\n${closed(cut(cleanMarkdown(h.cause, hosts), MAX_CAUSE))}`,
    `### ${issueText.fix}\n\n${h.fix ? closed(cut(fixSection(h.fix, hosts), MAX_FIX)) : issueText.noFix}`,
    `### ${issueText.actions}\n\n${actionsSection(writes)}`,
    markerLine(marker),
  ].join("\n\n");
}

// Each call takes the repository as owner/name.
export interface IssueApi {
  // Returns the issue's number.
  open(repo: string, title: string, body: string): Promise<number>;
  // Replaces the issue's body. GitHub keeps the old one in the edit history.
  edit(repo: string, issue: number, body: string): Promise<void>;
  // The number of a recent issue whose body holds the marker.
  find(repo: string, marker: string): Promise<number | null>;
  isClosed(repo: string, issue: number): Promise<boolean>;
}

// GitHub refused the write for good, so sending it again changes nothing.
export class Refused extends Error {}

// The issue is gone, such as one the owner deleted.
export class GoneIssue extends Error {}

export interface IssueQueueDeps {
  store: Store;
  api: IssueApi;
  linkHosts: ReadonlySet<string>;
  // owner/name of each GitOps repository, the first being the default.
  repos: readonly string[];
}

// Writes the store's hand-offs in order: a session's first opens its issue and
// later ones replace its body. A write stays queued until GitHub takes or
// refuses it, so an outage delays hand-offs and loses none. An edit whose
// response is lost is written again on the retry, which changes nothing.
export class IssueQueue {
  private busy = false;

  constructor(private d: IssueQueueDeps) {}

  async flush() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let w = this.d.store.nextIssueWrite(); w; w = this.d.store.nextIssueWrite()) {
        try {
          await this.deliver(w);
          this.d.store.issueWriteEnded(w.id, "sent");
        } catch (e) {
          console.error(JSON.stringify({ msg: "issue write failed", writeId: w.id, error: String(e) }));
          // The next pass opens a new issue for the same write.
          if (e instanceof GoneIssue) this.d.store.forgetIssue(w.sessionId);
          else if (e instanceof Refused) this.d.store.issueWriteEnded(w.id, "dropped");
          // The next flush tries again, so writes keep their order.
          else return;
        }
      }
    } finally {
      this.busy = false;
    }
  }

  // Ends each open session whose issue the owner closed. A failed check is
  // logged, and the next one tries again. Each check reads every open issue,
  // one request each: past a few hundred open issues, read each repository's
  // recently closed issues instead.
  async watch() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const s of this.d.store.openIssues()) {
        try {
          if (await this.d.api.isClosed(s.repo, s.number)) this.d.store.closeSession(s.sessionId);
        } catch (e) {
          console.error(JSON.stringify({ msg: "issue state check failed", sessionId: s.sessionId, error: String(e) }));
          // As on a write, the next write opens a new issue.
          if (e instanceof GoneIssue) this.d.store.forgetIssue(s.sessionId);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  // The session's first write fixes its repository: the one the hand-off
  // names if it is listed, else the default. Later names are ignored, so the
  // issue stays where it opened.
  private repo(w: IssueWrite): string {
    const named = this.d.repos.find((r) => r.split("/")[1] === w.handoff.repo);
    return this.d.store.fixIssueRepo(w.sessionId, named ?? this.d.repos[0]!);
  }

  // A hand-off queued before the issue held sections carries the answer alone.
  // Without this it would throw on every flush and hold back every write after it.
  private current(w: IssueWrite): Handoff {
    const h = w.handoff as Partial<Handoff> & { answer?: string };
    if (typeof h.symptom === "string") return w.handoff;
    return {
      symptom: fallbackSymptom(this.d.store.groupKey(w.sessionId), this.d.store.firingCount(w.sessionId)),
      cause: h.answer ?? "",
      ...(h.repo === undefined ? {} : { repo: h.repo }),
    };
  }

  private async deliver(w: IssueWrite) {
    const issue = this.d.store.issue(w.sessionId);
    const repo = this.repo(w);
    const body = issueBody(this.current(w), this.d.linkHosts, issue.marker, this.d.store.earlierIssue(w.sessionId), this.d.store.sessionWrites(w.sessionId));
    if (issue.number !== null) return this.d.api.edit(repo, issue.number, body);
    // An earlier open may have run and lost its response. Its issue carries
    // the session's marker.
    if (w.tried) {
      const found = await this.d.api.find(repo, issue.marker);
      if (found !== null) return this.d.store.setIssue(w.sessionId, found);
    }
    this.d.store.issueWriteTried(w.id);
    const { alertname, namespace } = this.d.store.groupKey(w.sessionId);
    // GitHub renders no link or image in a title.
    const title = stripBare(clean(`${alertname} / ${namespace ?? "cluster"}`, this.d.linkHosts), this.d.linkHosts).replace(/\s+/g, " ").slice(0, MAX_TITLE);
    this.d.store.setIssue(w.sessionId, await this.d.api.open(repo, title, body));
  }
}

// A lost response is retried within a minute, so the issue is among the newest.
const FIND_RECENT = 30;

// Files issues as the App, with tokens scoped to issues write.
export function githubApi(d: GitHubDeps): IssueApi {
  const app = githubApp(d);

  const call = async (repo: string, method: string, path: string, body: unknown, onIssue: boolean) => {
    const res = await app.call(repo, { issues: "write" }, method, path, body);
    if (res.ok) return res.json();
    const text = `GitHub ${method} /repos/${repo}${path} answered ${res.status}: ${(await res.text()).slice(0, 500)}`;
    // GitHub answers a rate limit with 403 as well as 429.
    const limited = res.status === 429 || (res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")));
    if (res.status === 401 || limited || res.status >= 500) throw new Error(text);
    if (onIssue && (res.status === 404 || res.status === 410)) throw new GoneIssue(text);
    throw new Refused(text);
  };

  return {
    open: async (repo, title, body) => ((await call(repo, "POST", "/issues", { title, body }, false)) as { number: number }).number,
    edit: async (repo, issue, body) => {
      await call(repo, "PATCH", `/issues/${issue}`, { body }, true);
    },
    find: async (repo, marker) => {
      const path = `/issues?state=all&sort=created&direction=desc&per_page=${FIND_RECENT}`;
      const issues = (await call(repo, "GET", path, undefined, false)) as { number: number; body: string | null }[];
      return issues.find((i) => i.body?.includes(markerLine(marker)))?.number ?? null;
    },
    isClosed: async (repo, issue) => ((await call(repo, "GET", `/issues/${issue}`, undefined, true)) as { state: string }).state === "closed",
  };
}
