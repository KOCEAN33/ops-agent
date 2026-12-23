import { afterAll, beforeEach, expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { runTurn, type AgentDeps } from "../src/agent/turn";
import { Metrics } from "../src/metrics";
import { issueBody } from "../src/owner/issues";
import { Store, type StopTarget } from "../src/store";
import { stopgapTools, type StopgapDeps } from "../src/tools/stopgap";

// One fake server stands for the API server and the metrics store.
type Req = { method: string; path: string; body: any };
let writes: Req[] = [];
let objects: Record<string, any> = {};
let answerWrite: () => Response = () => Response.json({});
// Answers a PromQL query with a value per series.
let promql: (query: string) => [Record<string, string>, number][] = () => [];

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    if (pathname === "/api/v1/query") {
      const result = promql(searchParams.get("query")!).map(([metric, v]) => ({ metric, value: [0, String(v)] }));
      return Response.json({ status: "success", data: { resultType: "vector", result } });
    }
    if (req.method !== "GET") {
      writes.push({ method: req.method, path: pathname, body: await req.json() });
      return answerWrite();
    }
    const found = objects[pathname];
    return found ? Response.json(found) : Response.json({ message: "not found" }, { status: 404 });
  },
});
afterAll(() => server.stop());

const url = server.url.href.replace(/\/$/, "");
const signal = new AbortController().signal;
const NS = "example-app";
const deployment = (name: string, over: object = {}) => ({ metadata: { name, uid: `uid-${name}`, ...over }, spec: { replicas: 3 } });
const web: StopTarget = { kind: "deployments", namespace: NS, name: "web" };

beforeEach(() => {
  writes = [];
  answerWrite = () => Response.json({});
  promql = () => [];
  objects = { [`/apis/apps/v1/namespaces/${NS}/deployments/web`]: deployment("web") };
});

function setup(over: Partial<StopgapDeps> = {}) {
  const store = new Store(":memory:");
  const tools = stopgapTools({
    store,
    kube: { url, token: async () => null },
    namespaces: [NS],
    applicationNamespaces: ["example-gitops", "example-gitops-apps"],
    label: "example.com/stoppable",
    threat: { url, now: () => new Date(), storage: [] },
    autonomous: true,
    approvals: true,
    waitMs: 200,
    pollMs: 5,
    ...over,
  });
  return { store, tools };
}

let fingerprint = 0;
function newTurn(store: Store, alertname = "KubePodCrashLooping") {
  const { sessionId, turnId } = store.noteFiring({ alertname, namespace: NS }, [String(fingerprint++)], "alert");
  return { sessionId, turnId: turnId! };
}

// The approval request waiting in the outbox.
async function requested(store: Store): Promise<number> {
  for (;;) {
    const p = store.nextPost();
    if (p?.approvalId) return p.approvalId;
    if (p) store.postSent(p.id);
    await Bun.sleep(2);
  }
}

const scale = (tools: ReturnType<typeof stopgapTools>, turnId: number, t: { namespace?: string; name?: string } = {}) =>
  tools(turnId).stop_scale_to_zero!.run({ kind: "deployments", namespace: NS, name: "web", ...t }, signal) as Promise<any>;
const threatStop = (tools: ReturnType<typeof stopgapTools>, turnId: number) => tools(turnId).stop_for_threat!.run({}, signal) as Promise<any>;

test("a stop runs only after the owner approves it, and its result names the undo with the replicas from before", async () => {
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  const call = scale(tools, turnId);
  const id = await requested(store);
  expect(writes).toEqual([]);
  store.decideApproval(id, true);
  expect(await call).toMatchObject({ stopped: "deployments example-app/web", undo: "kubectl -n example-app scale deployment/web --replicas=3" });
  expect(writes).toEqual([{ method: "PATCH", path: `/apis/apps/v1/namespaces/${NS}/deployments/web/scale`, body: { spec: { replicas: 0 } } }]);
});

test("a denied stop and one nobody answers change nothing", async () => {
  const { store, tools } = setup();
  const denied = scale(tools, newTurn(store).turnId);
  store.decideApproval(await requested(store), false);
  expect((await denied).stopped).toBeNull();

  const late = newTurn(store, "Other");
  expect((await scale(tools, late.turnId)).stopped).toBeNull();
  // A press after the wait finds the request void.
  expect(store.decideApproval(2, true)).toBe(false);
  expect(writes).toEqual([]);
});

test("a namespace off the allowlist is refused before the owner is asked", async () => {
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  await expect(scale(tools, turnId, { namespace: "example-database" })).rejects.toThrow("allowlist");
  expect(store.nextPost()).toBeNull();
});

test("without Discord a stop fails at once instead of waiting for a button nobody sees", async () => {
  const { store, tools } = setup({ approvals: false });
  await expect(scale(tools, newTurn(store).turnId)).rejects.toThrow("Discord is off");
});

test("an approval from an ended turn authorizes nothing", async () => {
  const { store, tools } = setup();
  const first = newTurn(store);
  const id = store.requestApproval(first.turnId, web, "request");
  expect(store.decideApproval(id, true)).toBe(true);
  store.endTurn(first.turnId, "done", [], "answer");

  expect(store.beginApprovedWrite(first.turnId, web, null, id)).toBeNull();
  const next = newTurn(store);
  expect(store.beginApprovedWrite(next.turnId, web, null, id)).toBeNull();
  // The same stop in the next turn asks again and, unanswered, does nothing.
  expect((await scale(tools, next.turnId)).stopped).toBeNull();
  expect(writes).toEqual([]);
});

test("a button pressed after its turn ended does not count", () => {
  const { store } = setup();
  const { turnId } = newTurn(store);
  const id = store.requestApproval(turnId, web, "request");
  store.endTurn(turnId, "done", [], "answer");
  expect(store.approvalOpen(id)).toBe(false);
  expect(store.decideApproval(id, true)).toBe(false);
});

test("an approval covers its exact target and one write", () => {
  const { store } = setup();
  const { turnId } = newTurn(store);
  const id = store.requestApproval(turnId, web, "request");
  store.decideApproval(id, true);
  expect(store.beginApprovedWrite(turnId, { ...web, name: "other" }, null, id)).toBeNull();
  expect(store.beginApprovedWrite(turnId, { ...web, kind: "statefulsets" }, null, id)).toBeNull();
  expect(store.beginApprovedWrite(turnId, web, null, id)).not.toBeNull();
  expect(store.beginApprovedWrite(turnId, web, null, id)).toBeNull();
});

test("an approval given while the process was down still lets the rerun stop, without a second request", async () => {
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  const id = store.requestApproval(turnId, web, "request");
  store.decideApproval(id, true);
  store.postSent(store.nextPost()!.id);
  expect((await scale(tools, turnId)).stopped).toBe("deployments example-app/web");
  expect(store.nextPost()).toBeNull();
});

test("a rerun of an approved stop returns the recorded result and writes nothing", async () => {
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  const call = scale(tools, turnId);
  store.decideApproval(await requested(store), true);
  const first = await call;
  expect(await scale(tools, turnId)).toEqual(first);
  expect(writes).toHaveLength(1);
});

test("a write without an answer may have run, so it is not sent again and the issue says it is unknown", async () => {
  const { store, tools } = setup();
  const { turnId, sessionId } = newTurn(store);
  answerWrite = () => new Response(null, { status: 504 });
  const call = scale(tools, turnId);
  call.catch(() => {});
  store.decideApproval(await requested(store), true);
  await expect(call).rejects.toThrow("may have run");
  await expect(scale(tools, turnId)).rejects.toThrow("may have run");
  expect(writes).toHaveLength(1);
  const body = issueBody({ symptom: "s", cause: "c" }, new Set(), "m", null, store.sessionWrites(sessionId));
  expect(body).toContain("알 수 없습니다");
});

test("a write the API server refused is reported as refused and left out of the issue's actions", async () => {
  const { store, tools } = setup();
  const { turnId, sessionId } = newTurn(store);
  answerWrite = () => Response.json({ message: "denied by policy" }, { status: 422 });
  const call = scale(tools, turnId);
  call.catch(() => {});
  store.decideApproval(await requested(store), true);
  await expect(call).rejects.toThrow("refused");
  const body = issueBody({ symptom: "s", cause: "c" }, new Set(), "m", null, store.sessionWrites(sessionId));
  expect(body).toContain("임시 조치 없음");
});

test("a CronJob is suspended, and a pod is deleted only with a controller and only the one that was read", async () => {
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  objects[`/apis/batch/v1/namespaces/${NS}/cronjobs/backup`] = { metadata: { name: "backup", uid: "1" }, spec: {} };
  objects[`/api/v1/namespaces/${NS}/pods/bare`] = { metadata: { name: "bare", uid: "2" } };
  objects[`/api/v1/namespaces/${NS}/pods/web-1`] = { metadata: { name: "web-1", uid: "3", ownerReferences: [{ kind: "ReplicaSet", name: "web", controller: true }] } };
  const run = async (tool: string, name: string) => {
    const call = tools(turnId)[tool]!.run({ namespace: NS, name }, signal);
    call.catch(() => {});
    const id = await requested(store);
    store.decideApproval(id, true);
    store.postSent(store.nextPost()!.id);
    return call;
  };
  await expect(tools(turnId).stop_delete_pod!.run({ namespace: NS, name: "bare" }, signal)).rejects.toThrow("no controller");
  await run("stop_suspend_cronjob", "backup");
  await run("stop_delete_pod", "web-1");
  expect(writes).toEqual([
    { method: "PATCH", path: `/apis/batch/v1/namespaces/${NS}/cronjobs/backup`, body: { spec: { suspend: true } } },
    { method: "DELETE", path: `/api/v1/namespaces/${NS}/pods/web-1`, body: expect.objectContaining({ preconditions: { uid: "3" } }) },
  ]);
});

// web as Argo CD tracks it, by an Application with this automated sync policy.
function tracked(id: string, path: string, automated: object | undefined) {
  objects[`/apis/apps/v1/namespaces/${NS}/deployments/web`] = deployment("web", { annotations: { "argocd.argoproj.io/tracking-id": `${id}:apps/Deployment:${NS}/web` } });
  objects[path] = { spec: { syncPolicy: { automated } } };
}
const APP = "/apis/argoproj.io/v1alpha1/namespaces/example-gitops-apps/applications/web-prod";
const PAUSE = { method: "PATCH", path: APP, body: { spec: { syncPolicy: { automated: { enabled: false } } } } };
const SCALE = { method: "PATCH", path: `/apis/apps/v1/namespaces/${NS}/deployments/web/scale`, body: { spec: { replicas: 0 } } };
const undoScale = "kubectl -n example-app scale deployment/web --replicas=3";
const resume = (ns: string, app: string, enabled: string) =>
  `kubectl -n ${ns} patch applications.argoproj.io/${app} --type merge -p '{"spec":{"syncPolicy":{"automated":{"enabled":${enabled}}}}}'`;

async function approved(tools: ReturnType<typeof stopgapTools>, store: Store, turnId: number) {
  const call = scale(tools, turnId);
  call.catch(() => {});
  const id = await requested(store);
  const { text } = store.nextPost()!;
  store.decideApproval(id, true);
  return { call, text };
}

test("a stop first pauses the Application that tracks its target, the owner approves both, and the undo resumes it last", async () => {
  tracked("example-gitops-apps_web-prod", APP, { prune: true, selfHeal: true });
  const { store, tools } = setup();
  const { call, text } = await approved(tools, store, newTurn(store).turnId);
  expect((await call).undo).toBe(`${undoScale} && ${resume("example-gitops-apps", "web-prod", "null")}`);
  expect(writes).toEqual([PAUSE, SCALE]);
  expect(text).toContain("Application `example-gitops-apps/web-prod`");
  // The owner tells a request from a report by its first line.
  expect(text).toStartWith("**승인 필요: 아래 버튼을 눌러 주세요.**");
});

test("a tracking ID without a namespace names an Application in Argo CD's own, and an explicit enabled comes back as it was", async () => {
  const path = "/apis/argoproj.io/v1alpha1/namespaces/example-gitops/applications/web";
  tracked("web", path, { enabled: true });
  const { store, tools } = setup();
  const { call } = await approved(tools, store, newTurn(store).turnId);
  expect((await call).undo).toBe(`${undoScale} && ${resume("example-gitops", "web", "true")}`);
  expect(writes).toEqual([{ ...PAUSE, path }, SCALE]);
});

test("an Application whose automated sync is already off stays as it is, and the undo leaves it off", async () => {
  for (const automated of [undefined, { selfHeal: true, enabled: false }]) {
    writes = [];
    tracked("example-gitops-apps_web-prod", APP, automated);
    const { store, tools } = setup();
    const { call, text } = await approved(tools, store, newTurn(store).turnId);
    expect((await call).undo).toBe(undoScale);
    expect(writes).toEqual([SCALE]);
    expect(text).toContain("이미 꺼져");
  }
});

test("a workload whose Application the agent may not pause is refused before the owner is asked", async () => {
  tracked("example-other_web-prod", APP, { selfHeal: true });
  const { store, tools } = setup();
  await expect(scale(tools, newTurn(store).turnId)).rejects.toThrow("example-other");
  expect(store.nextPost()).toBeNull();
});

test("a tracking ID copied from another object is no Application's, as Argo CD reads it", async () => {
  tracked("example-gitops-apps_web-prod", APP, { selfHeal: true });
  objects[`/apis/apps/v1/namespaces/${NS}/deployments/web`].metadata.annotations["argocd.argoproj.io/tracking-id"] = `example-gitops-apps_web-prod:apps/Deployment:${NS}/other`;
  const { store, tools } = setup();
  const { call } = await approved(tools, store, newTurn(store).turnId);
  expect((await call).undo).toBe(undoScale);
  expect(writes).toEqual([SCALE]);
});

test("a workload whose Application is gone is stopped without a pause, since nothing syncs it", async () => {
  tracked("example-gitops-apps_web-prod", APP, { selfHeal: true });
  delete objects[APP];
  const { store, tools } = setup();
  const { call } = await approved(tools, store, newTurn(store).turnId);
  expect((await call).undo).toBe(undoScale);
  expect(writes).toEqual([SCALE]);
});

test("an approval covers only the pause its request named", async () => {
  tracked("example-gitops-apps_web-prod", APP, { selfHeal: true, enabled: false });
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  const call = scale(tools, turnId);
  call.catch(() => {});
  const id = await requested(store);
  // Someone turns the sync on while the owner reads that it stays off.
  objects[APP] = { spec: { syncPolicy: { automated: { selfHeal: true } } } };
  store.decideApproval(id, true);
  await expect(call).rejects.toThrow("no longer covers");
  expect(writes).toEqual([]);
});

test("a sync turned off while the owner decided is not paused again, and the result warns that its resume can revert the stop", async () => {
  tracked("example-gitops-apps_web-prod", APP, { selfHeal: true });
  const { store, tools } = setup();
  const call = scale(tools, newTurn(store).turnId);
  const id = await requested(store);
  objects[APP] = { spec: { syncPolicy: { automated: { selfHeal: true, enabled: false } } } };
  store.decideApproval(id, true);
  const r = await call;
  expect(writes).toEqual([SCALE]);
  expect(r.undo).toBe(undoScale);
  expect(r.warning).toContain("example-gitops-apps/web-prod");
});

test("a pod delete pauses nothing, since its controller restores it", async () => {
  objects[`/api/v1/namespaces/${NS}/pods/web-1`] = {
    metadata: { name: "web-1", uid: "3", annotations: { "argocd.argoproj.io/tracking-id": `web:/Pod:${NS}/web-1` }, ownerReferences: [{ kind: "ReplicaSet", name: "web", controller: true }] },
  };
  const { store, tools } = setup();
  const call = tools(newTurn(store).turnId).stop_delete_pod!.run({ namespace: NS, name: "web-1" }, signal);
  store.decideApproval(await requested(store), true);
  await call;
  expect(writes.map((w) => w.method)).toEqual(["DELETE"]);
});

test("a refused pause stops nothing", async () => {
  tracked("example-gitops-apps_web-prod", APP, { selfHeal: true });
  const { store, tools } = setup();
  const { turnId, sessionId } = newTurn(store);
  answerWrite = () => Response.json({ message: "denied by policy" }, { status: 422 });
  const { call } = await approved(tools, store, turnId);
  await expect(call).rejects.toThrow("refused");
  expect(writes).toEqual([PAUSE]);
  expect(issueBody({ symptom: "s", cause: "c" }, new Set(), "m", null, store.sessionWrites(sessionId))).toContain("임시 조치 없음");
});

test("a stop refused after its pause leaves the paused Application and its undo in the issue, and frees the threat", async () => {
  tracked("example-gitops-apps_web-prod", APP, { selfHeal: true });
  const { store, tools } = setup();
  const { turnId, sessionId } = newTurn(store);
  answerWrite = () => (writes.length === 1 ? Response.json({}) : Response.json({ message: "denied" }, { status: 403 }));
  const { call } = await approved(tools, store, turnId);
  await expect(call).rejects.toThrow("sync stays paused");
  expect(writes).toEqual([PAUSE, SCALE]);
  const body = issueBody({ symptom: "s", cause: "c" }, new Set(), "m", null, store.sessionWrites(sessionId));
  expect(body).toContain("자동 sync만 멈췄습니다");
  expect(body).toContain(resume("example-gitops-apps", "web-prod", "null"));

  const threat = "node/node-1";
  const id = store.beginAutonomousWrite(turnId, { ...web, name: "big" }, null, threat, "post")!;
  store.endWrite(id, "paused");
  expect(store.beginAutonomousWrite(newTurn(store, "Other").turnId, web, null, threat, "post")).not.toBeNull();
});

// A node under memory pressure whose containers hold 100 units: hog 60 without
// the label, big 30 and small 10 with it.
function pressure(big = 30) {
  const label = { labels: { "example.com/stoppable": "true" } };
  const apps = { hog: {}, big: label, small: label };
  const base = `/apis/apps/v1/namespaces/${NS}`;
  const pods = Object.keys(apps).map((n) => ({ metadata: { name: `${n}-pod`, ownerReferences: [{ kind: "ReplicaSet", name: `${n}-rs`, controller: true }] } }));
  const sets = Object.keys(apps).map((n) => ({ metadata: { name: `${n}-rs`, ownerReferences: [{ kind: "Deployment", name: n, controller: true }] } }));
  const all = Object.entries(apps).map(([n, l]) => deployment(n, l));
  objects = {
    ...Object.fromEntries(all.map((d) => [`${base}/deployments/${d.metadata.name}`, d])),
    [`${base}/deployments`]: { items: all },
    [`${base}/statefulsets`]: { items: [] },
    [`${base}/replicasets`]: { items: sets },
    [`/apis/batch/v1/namespaces/${NS}/cronjobs`]: { items: [] },
    [`/apis/batch/v1/namespaces/${NS}/jobs`]: { items: [] },
    [`/api/v1/namespaces/${NS}/pods`]: { items: pods },
  };
  promql = (q) => {
    if (q.includes("MemoryPressure")) return [[{ node: "node-1", condition: "MemoryPressure" }, 1]];
    if (!q.includes("container_memory_working_set_bytes")) return [];
    return [
      [{ namespace: NS, pod: "hog-pod" }, 60],
      [{ namespace: NS, pod: "big-pod" }, big],
      [{ namespace: NS, pod: "small-pod" }, 40 - big],
    ];
  };
}

test("under a node threat the labeled workload with the largest share is stopped without approval, and the owner is told", async () => {
  pressure();
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  expect((await threatStop(tools, turnId)).stopped).toBe("deployments example-app/big");
  expect(writes.map((w) => w.path)).toEqual([`/apis/apps/v1/namespaces/${NS}/deployments/big/scale`]);
  const post = store.nextPost()!;
  expect(post.approvalId).toBeNull();
  expect(post.text).toContain("example-app/big");
  expect(post.text).toContain("node/node-1");
  // The workload the missing label kept out.
  expect(post.text).toContain("deployments example-app/hog");
});

test("an autonomous stop pauses the target's Application too, and its post says so", async () => {
  pressure();
  const big = objects[`/apis/apps/v1/namespaces/${NS}/deployments/big`];
  big.metadata.annotations = { "argocd.argoproj.io/tracking-id": `example-gitops-apps_web-prod:apps/Deployment:${NS}/big` };
  objects[APP] = { spec: { syncPolicy: { automated: { selfHeal: true } } } };
  const { store, tools } = setup();
  await threatStop(tools, newTurn(store).turnId);
  expect(writes.map((w) => w.path)).toEqual([APP, `/apis/apps/v1/namespaces/${NS}/deployments/big/scale`]);
  expect(store.nextPost()!.text).toContain("Application `example-gitops-apps/web-prod`");
});

test("a candidate whose Application cannot be paused is passed over for the next one, and reported", async () => {
  pressure();
  objects[`/apis/apps/v1/namespaces/${NS}/deployments/big`].metadata.annotations = { "argocd.argoproj.io/tracking-id": `example-other_big:apps/Deployment:${NS}/big` };
  // Of 100 units, big holds 40 and small 30.
  promql = (q) => {
    if (q.includes("MemoryPressure")) return [[{ node: "node-1", condition: "MemoryPressure" }, 1]];
    if (!q.includes("container_memory_working_set_bytes")) return [];
    return [
      [{ namespace: NS, pod: "hog-pod" }, 30],
      [{ namespace: NS, pod: "big-pod" }, 40],
      [{ namespace: NS, pod: "small-pod" }, 30],
    ];
  };
  const { store, tools } = setup();
  expect((await threatStop(tools, newTurn(store).turnId)).stopped).toBe("deployments example-app/small");

  // Alone above the minimum, it leaves the shares and the reason in the report.
  pressure();
  objects[`/apis/apps/v1/namespaces/${NS}/deployments/big`].metadata.annotations = { "argocd.argoproj.io/tracking-id": `example-other_big:apps/Deployment:${NS}/big` };
  const other = setup();
  const r = await threatStop(other.tools, newTurn(other.store).turnId);
  expect(r.stopped).toBeNull();
  expect(r.threats[0].notStopped).toContain("example-other_big");
  expect(r.threats[0].largest).toHaveLength(3);
});

test("a rerun after a completed autonomous stop stops nothing new", async () => {
  pressure();
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  const first = await threatStop(tools, turnId);
  // The first target is gone by the rerun, so a fresh pick would take the next.
  objects[`/apis/apps/v1/namespaces/${NS}/deployments`].items[1].spec.replicas = 0;
  promql = ((now) => (q: string) => now(q).map(([m, v]) => [m, m.pod === "small-pod" ? 90 : v] as [Record<string, string>, number]))(promql);
  expect(await threatStop(tools, turnId)).toEqual(first);
  expect(writes).toHaveLength(1);
});

test("one threat gets one autonomous stop across sessions until the owner replies in the stop's thread", async () => {
  pressure();
  const { store, tools } = setup();
  const first = newTurn(store);
  await threatStop(tools, first.turnId);
  const other = newTurn(store, "NodeMemoryHigh");
  const held = await threatStop(tools, other.turnId);
  expect(held.stopped).toBeNull();
  // A reply elsewhere is not one in the stop's thread.
  store.releaseThreats(other.sessionId);
  expect((await threatStop(tools, newTurn(store, "Third").turnId)).stopped).toBeNull();
  store.releaseThreats(first.sessionId);
  expect((await threatStop(tools, newTurn(store, "Fourth").turnId)).stopped).not.toBeNull();
  expect(writes).toHaveLength(2);
});

test("with no labeled workload at a fifth of the threat, nothing is stopped and the shares come back", async () => {
  // Of 98 units, big and small hold 19 each, 19.4%.
  pressure(19);
  const answer = promql;
  promql = (q) => answer(q).map(([m, v]) => [m, m.pod === "small-pod" ? 19 : v]);
  const { store, tools } = setup();
  const r = await threatStop(tools, newTurn(store).turnId);
  expect(r.stopped).toBeNull();
  expect(r.unlabeled).toEqual(["deployments example-app/hog"]);
  expect(r.threats[0].largest[0]).toMatchObject({ workload: "deployments example-app/hog", labeled: false });
  expect(writes).toEqual([]);
});

test("with autonomous stops off, a threat is measured and nothing is stopped", async () => {
  pressure();
  const { store, tools } = setup({ autonomous: false });
  const r = await threatStop(tools, newTurn(store).turnId);
  expect(r.stopped).toBeNull();
  expect(r.threats[0].threat).toBe("node/node-1");
  expect(writes).toEqual([]);
});

test("without a threat in the metrics nothing is stopped", async () => {
  pressure();
  promql = () => [];
  const { store, tools } = setup();
  expect(await threatStop(tools, newTurn(store).turnId)).toMatchObject({ stopped: null, threats: [] });
  expect(writes).toEqual([]);
});

// Decision table from docs/design/chosen.md, Stopgap autonomy: 90% used, or 80%
// used and full within 6 hours at the 6-hour trend.
test.each([
  [90, 0, true],
  [89, 0, false],
  [80, 20 / 6, true],
  [80, 19 / 6, false],
  [79, 100, false],
])("shared storage at %d%% used and growing %d points an hour is a threat: %p", async (used, perHour, threatened) => {
  pressure();
  promql = (q) => {
    if (q === "(pool_used)") return [[{}, used]];
    if (q === "(pool_size)") return [[{}, 100]];
    if (q.startsWith("deriv(")) return [[{}, perHour / 3600]];
    return [];
  };
  const { store, tools } = setup({ threat: { url, now: () => new Date(), storage: [{ name: "pool", used: "pool_used", size: "pool_size", storageClasses: ["ssd"] }] } });
  objects[`/api/v1/namespaces/${NS}/persistentvolumeclaims`] = { items: [] };
  const r = await threatStop(tools, newTurn(store).turnId);
  expect(r.threats.map((t: any) => t.threat)).toEqual(threatened ? ["storage/pool"] : []);
});

// A pod spec that mounts one claim.
const mounting = (claimName: string, mount: object = {}, claim: object = {}) => ({
  volumes: [{ name: "data", persistentVolumeClaim: { claimName, ...claim } }],
  containers: [{ name: "c", volumeMounts: [{ name: "data", ...mount }] }],
});

const pool = { name: "pool", used: "pool_used", size: "pool_size", storageClasses: ["ssd"] };
const withPool = { threat: { url, now: () => new Date(), storage: [pool] } };

test("a storage whose queries answer nothing is reported and does not hold back a stop for a node", async () => {
  pressure();
  const { store, tools } = setup(withPool);
  expect((await threatStop(tools, newTurn(store).turnId)).stopped).toBe("deployments example-app/big");

  const quiet = setup(withPool);
  promql = () => [];
  const r = await threatStop(quiet.tools, newTurn(quiet.store).turnId);
  expect(r.stopped).toBeNull();
  expect(r.untested[0]).toContain("pool");
  expect(r.next).not.toContain("show no threat");
});

test("a pod that cannot have written to a volume gets no share of its growth", async () => {
  for (const [spec, phase] of [
    [mounting("data"), "Succeeded"],
    [mounting("data", { readOnly: true }), "Running"],
    [mounting("data", {}, { readOnly: true }), "Running"],
  ] as const) {
    pressure();
    const pods = objects[`/api/v1/namespaces/${NS}/pods`].items;
    pods[0].spec = mounting("data");
    pods[1].spec = spec;
    pods[1].status = { phase };
    objects[`/api/v1/namespaces/${NS}/persistentvolumeclaims`] = { items: [{ metadata: { name: "data" }, spec: { storageClassName: "ssd" } }] };
    promql = (q) => {
      if (q === "(pool_used)") return [[{}, 95]];
      if (q === "(pool_size)") return [[{}, 100]];
      if (q.includes("kubelet_volume_stats_used_bytes")) return [[{ namespace: NS, persistentvolumeclaim: "data" }, 9]];
      return q.startsWith("delta((pool_used)") ? [[{}, 10]] : [];
    };
    const { store, tools } = setup(withPool);
    const r = await threatStop(tools, newTurn(store).turnId);
    expect(r.stopped).toBeNull();
    expect(r.threats[0].largest[0]).toMatchObject({ workload: "deployments example-app/hog", share: "90.0%" });
  }
});

test("a workload this turn already tried to stop is passed over for the next one", async () => {
  // Of 100 units, big and small hold 20 each.
  pressure(20);
  const { store, tools } = setup();
  const { turnId } = newTurn(store);
  answerWrite = () => Response.json({ message: "conflict" }, { status: 409 });
  const call = scale(tools, turnId, { name: "big" });
  call.catch(() => {});
  store.decideApproval(await requested(store), true);
  await expect(call).rejects.toThrow("refused");
  answerWrite = () => Response.json({});
  expect((await threatStop(tools, turnId)).stopped).toBe("deployments example-app/small");
});

test("on filling storage the workload whose volumes there grew most is stopped, not one that fills another class", async () => {
  pressure();
  const pods = objects[`/api/v1/namespaces/${NS}/pods`].items;
  pods[1].spec = mounting("big-other");
  pods[2].spec = mounting("small-data");
  objects[`/api/v1/namespaces/${NS}/persistentvolumeclaims`] = {
    items: [
      { metadata: { name: "big-other" }, spec: { storageClassName: "hdd" } },
      { metadata: { name: "small-data" }, spec: { storageClassName: "ssd" } },
    ],
  };
  promql = (q) => {
    if (q === "(pool_used)") return [[{}, 95]];
    if (q === "(pool_size)") return [[{}, 100]];
    if (q.includes("kubelet_volume_stats_used_bytes")) {
      return [
        [{ namespace: NS, persistentvolumeclaim: "big-other" }, 9],
        [{ namespace: NS, persistentvolumeclaim: "small-data" }, 5],
      ];
    }
    return q.startsWith("delta((pool_used)") ? [[{}, 10]] : [];
  };
  const { store, tools } = setup(withPool);
  expect((await threatStop(tools, newTurn(store).turnId)).stopped).toBe("deployments example-app/small");
});

test("an empty class names the volumes that have no StorageClass", async () => {
  pressure();
  const pods = objects[`/api/v1/namespaces/${NS}/pods`].items;
  pods[1].spec = mounting("big-classed");
  pods[2].spec = mounting("small-static");
  objects[`/api/v1/namespaces/${NS}/persistentvolumeclaims`] = {
    items: [{ metadata: { name: "big-classed" }, spec: { storageClassName: "ssd" } }, { metadata: { name: "small-static" }, spec: {} }],
  };
  promql = (q) => {
    if (q === "(pool_used)") return [[{}, 95]];
    if (q === "(pool_size)") return [[{}, 100]];
    if (q.includes("kubelet_volume_stats_used_bytes")) {
      return [
        [{ namespace: NS, persistentvolumeclaim: "big-classed" }, 9],
        [{ namespace: NS, persistentvolumeclaim: "small-static" }, 5],
      ];
    }
    return q.startsWith("delta((pool_used)") ? [[{}, 10]] : [];
  };
  const { store, tools } = setup({ threat: { url, now: () => new Date(), storage: [{ ...pool, storageClasses: [""] }] } });
  expect((await threatStop(tools, newTurn(store).turnId)).stopped).toBe("deployments example-app/small");
});

test("disk pressure stops nothing without approval, whatever the store holds", async () => {
  pressure();
  promql = (q) => {
    if (q.includes("DiskPressure")) return [[{ node: "node-1", condition: "DiskPressure" }, 1]];
    return q.startsWith("sum by (namespace, pod)") ? [[{ namespace: NS, pod: "big-pod" }, 100]] : [];
  };
  const { store, tools } = setup();
  const r = await threatStop(tools, newTurn(store).turnId);
  expect(r.stopped).toBeNull();
  expect(r.threats[0]).toMatchObject({ threat: "node/node-1", largest: [] });
  expect(writes).toEqual([]);
});

function agent(store: Store, tools: ReturnType<typeof stopgapTools>, m: MockLanguageModelV4): AgentDeps {
  return {
    model: m,
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    fallback: null,
    turnCapUsd: 5,
    monthlyCapUsd: 50,
    store,
    instructions: async () => "",
    now: () => new Date("2026-10-26T03:00:00Z"),
    tools: {},
    stopgaps: tools,
    stepTimeoutMs: 60_000,
    compaction: { maskBytes: Infinity, summaryBytes: Infinity },
    metrics: new Metrics(),
  };
}

const usage = { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } };
const callThreat = {
  content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: "stop_for_threat", input: "{}" }],
  finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
  usage,
  warnings: [],
};

test("a turn that crashes after an autonomous stop runs again, stops nothing new and hands the stop to the issue", async () => {
  pressure();
  const { store, tools } = setup();
  const { turnId, sessionId } = newTurn(store);
  let step = 0;
  const m = new MockLanguageModelV4({
    doGenerate: async () => {
      step++;
      if (step === 1 || step === 3) return callThreat;
      if (step === 2) throw new Error("model unavailable");
      return { content: [{ type: "text", text: "stopped big" }], finishReason: { unified: "stop", raw: "end_turn" }, usage, warnings: [] };
    },
  });
  const d = agent(store, tools, m);
  await expect(runTurn(d, { id: turnId, sessionId, text: "alert" })).rejects.toThrow();
  expect(await runTurn(d, { id: turnId, sessionId, text: "alert" })).toEqual({ text: "stopped big" });
  expect(writes).toHaveLength(1);
  const w = store.nextIssueWrite()!;
  const body = issueBody(w.handoff, new Set(), "m", null, store.sessionWrites(w.sessionId));
  expect(body).toContain("kubectl -n example-app scale deployment/big --replicas=3");
});

test("the note for a refused turn names the stop it took", async () => {
  pressure();
  const { store, tools } = setup();
  const { turnId, sessionId } = newTurn(store);
  let step = 0;
  const m = new MockLanguageModelV4({
    doGenerate: async () => (step++ === 0 ? callThreat : { content: [], finishReason: { unified: "content-filter", raw: "refusal" }, usage, warnings: [] }),
  });
  await runTurn(agent(store, tools, m), { id: turnId, sessionId, text: "alert" });
  const [note] = store.messages(sessionId);
  expect(JSON.stringify(note!.message)).toContain("deployments example-app/big (done)");
});

test("a turn dropped after its last attempt still puts its stop in the issue", async () => {
  pressure();
  const { store, tools } = setup();
  const { turnId, sessionId } = newTurn(store);
  store.claim(turnId, 0, 0, 1);
  await threatStop(tools, turnId);
  expect(store.claim(turnId, 0, 0, 1)).toBeNull();
  const w = store.nextIssueWrite()!;
  expect(w.sessionId).toBe(sessionId);
  expect(store.sessionWrites(sessionId)).toHaveLength(1);
});
