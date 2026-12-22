import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Handoff } from "../src/owner/issues";
import { Store } from "../src/store";
import { sessionTools } from "../src/tools/sessions";

const signal = new AbortController().signal;

interface Listed {
  sessions: { alertname: string; cause: string | null }[];
  more?: string;
}
const list = async (store: Store, input: { alertname?: string; namespace?: string } = {}) =>
  (await sessionTools(store).sessions!.run(input, signal)) as Listed;

// A store whose clock the test sets.
function clocked() {
  const clock = { now: "2026-10-27T03:00:00.000Z" };
  return { clock, store: new Store(":memory:", () => new Date(clock.now)) };
}

function open(store: Store, alertname: string, namespace: string | null, h?: Partial<Handoff>) {
  const { sessionId, turnId } = store.noteFiring({ alertname, namespace }, [crypto.randomUUID()], "alert");
  if (h) store.endTurn(turnId!, "done", [], "answer", { symptom: "it fired", cause: "unknown", ...h });
  return sessionId;
}

function close(store: Store, sessionId: number) {
  for (let w = store.nextIssueWrite(); w; w = store.nextIssueWrite()) store.issueWriteEnded(w.id, "sent");
  expect(store.closeSession(sessionId)).toBe(true);
}

test("without a filter it lists the open sessions newest first, each with its latest title, cause and issue", async () => {
  const { store, clock } = clocked();
  const node = open(store, "NodeNotReady", null, { title: "host rebooted", cause: "The host lost power." });
  store.fixIssueRepo(node, "example-owner/example-platform");
  store.setIssue(node, 7);
  close(store, open(store, "Watchdog", "monitoring", { title: "old", cause: "fixed" }));
  clock.now = "2026-10-27T03:05:00.000Z";
  open(store, "KubeJobFailed", "example-app");
  clock.now = "2026-10-27T03:10:00.000Z";
  store.endTurn(store.addTurn(node, "reply"), "done", [], "answer", { title: "host lost power", symptom: "it fired", cause: "The UPS failed." });

  expect(await list(store)).toEqual({
    sessions: [
      {
        alertname: "NodeNotReady",
        namespace: null,
        open: true,
        openedAt: "2026-10-27T03:00:00.000Z",
        issue: "example-platform#7",
        handedOffAt: "2026-10-27T03:10:00.000Z",
        title: "host lost power",
        cause: "The UPS failed.",
      },
      {
        alertname: "KubeJobFailed",
        namespace: "example-app",
        open: true,
        openedAt: "2026-10-27T03:05:00.000Z",
        issue: null,
        handedOffAt: null,
        title: null,
        cause: null,
      },
    ],
  } as unknown as Listed);
});

test("an alert name or a namespace finds closed sessions too, and both together narrow", async () => {
  const { store } = clocked();
  close(store, open(store, "KubeJobFailed", "example-app", { cause: "first" }));
  open(store, "KubeJobFailed", "example-db", { cause: "second" });
  open(store, "KubePodCrashLooping", "example-app", { cause: "third" });
  const causes = async (input: Parameters<typeof list>[1]) => (await list(store, input)).sessions.map((s) => s.cause).sort();

  expect(await causes({ alertname: "KubeJobFailed" })).toEqual(["first", "second"]);
  expect(await causes({ namespace: "example-app" })).toEqual(["first", "third"]);
  expect(await causes({ alertname: "KubeJobFailed", namespace: "example-app" })).toEqual(["first"]);
  expect(await causes({ alertname: "Watchdog" })).toEqual([]);
});

test("a turn that recorded no summary leaves the session's diagnosis in the list", async () => {
  const { store } = clocked();
  const id = open(store, "NodeNotReady", null, { title: "host rebooted", cause: "The host lost power." });
  store.endTurn(store.addTurn(id, "thanks"), "done", [], "answer", { symptom: "it fired", cause: "You are welcome." });

  expect((await list(store)).sessions).toMatchObject([{ title: "host rebooted", cause: "The host lost power." }]);
});

test("a secret that the cut would split is redacted, and the cut says how to see the rest", async () => {
  const { store } = clocked();
  const token = `ghp_${"a1B2".repeat(9)}`;
  // Two sessions share 12,000 characters, so the cut falls inside the token.
  open(store, "KubeJobFailed", "example-app", { cause: `${"x ".repeat(2_990)}${token} ${"y ".repeat(500)}` });
  open(store, "KubeJobFailed", "example-db", { cause: "short" });

  const long = (await list(store)).sessions.find((s) => s.cause !== "short")!.cause!;
  expect(long).not.toContain("ghp_");
  expect(long).toContain("filter by alertname and namespace");
  expect((await list(store, { namespace: "example-app" })).sessions[0]!.cause).toEndWith("y ");
});

test("past the limit it keeps the newest sessions and counts the rest", async () => {
  const { store, clock } = clocked();
  for (let i = 0; i < 23; i++) {
    clock.now = new Date(Date.UTC(2026, 9, 27, 3, i)).toISOString();
    open(store, `Alert${i}`, null);
  }
  const { sessions, more } = await list(store);
  expect(sessions).toHaveLength(20);
  expect(sessions[0]!.alertname).toBe("Alert22");
  expect(more).toStartWith("3 older sessions");
});

test("a file made before the times were kept opens, and its sessions list without them", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ops-agent-store-")), "agent.sqlite");
  const old = new Database(path);
  old.run("CREATE TABLE sessions (id INTEGER PRIMARY KEY, group_key TEXT NOT NULL, firing TEXT NOT NULL, closed INTEGER NOT NULL DEFAULT 0)");
  old.run("CREATE TABLE issue_writes (id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id), handoff TEXT NOT NULL, tried INTEGER NOT NULL DEFAULT 0, state TEXT)");
  old.run(`INSERT INTO sessions (id, group_key, firing) VALUES (5, '["KubeJobFailed","example-app"]', '["a"]')`);
  // The hand-off's shape before the issue held sections.
  old.run(`INSERT INTO issue_writes (session_id, handoff, state) VALUES (5, '{"input":"alert","answer":"out of memory","queries":[]}', 'sent')`);
  old.close();

  expect((await list(new Store(path))).sessions).toEqual([
    { alertname: "KubeJobFailed", namespace: "example-app", open: true, openedAt: null, issue: null, handedOffAt: null, title: null, cause: "out of memory" },
  ] as unknown as Listed["sessions"]);
});
