import { z } from "zod";
import { notices } from "../owner/notices";
import type { StopTarget, Store, Write } from "../store";
import { readTool, ToolError, type ReadTool } from "./contract";
import { kubeWrite, name, namespace, RefusedWrite, request, type KubeConn } from "./kube";
import { controller, findThreats, shares, workloads, type Threat, type ThreatDeps, type Workload } from "./threat";

export interface StopgapDeps {
  store: Store;
  kube: KubeConn;
  // The namespaces the owner allowlisted.
  namespaces: string[];
  // The label key that opts a workload into an autonomous stop, or null when
  // the deployment sets no domain.
  label: string | null;
  // Null without a metrics store, which leaves only the approved stopgaps.
  threat: ThreatDeps | null;
  // Off, stop_for_threat measures and stops nothing.
  autonomous: boolean;
  // Whether an owner can press a button, so without Discord every request fails
  // at once.
  approvals: boolean;
  waitMs: number;
  pollMs: number;
}

const WRITE_TIMEOUT_MS = 20_000;
// Unmeasured (docs/candidates.md, Minimum share measurement).
const MIN_SHARE = 0.2;
const MAX_CANDIDATES = 10;

const API = { deployments: "apis/apps/v1", statefulsets: "apis/apps/v1", cronjobs: "apis/batch/v1", pods: "api/v1" } as const;

const READ_BACK = "Read the object again before you report it: a GitOps controller that heals drift can put a stopped workload back.";

const label = (t: StopTarget) => `${t.kind} ${t.namespace}/${t.name}`;

// What the write needs from the live object, and refuses a target that a write
// would not help.
async function resolve(c: KubeConn, t: StopTarget, signal: AbortSignal): Promise<{ undo: string | null; uid?: string }> {
  const o = (await request(c, `${API[t.kind]}/namespaces/${t.namespace}/${t.kind}/${t.name}`, signal)) as {
    metadata: { name: string; uid: string; ownerReferences?: { kind: string; name: string; controller?: boolean }[] };
    spec?: { replicas?: number; suspend?: boolean };
  };
  const already = (state: string) => new ToolError(`${label(t)} is already ${state}`, "Nothing to stop here. Look for what else holds the resource.");
  if (t.kind === "pods") {
    if (!controller(o)) throw new ToolError(`${label(t)} has no controller that would restart it`, "Do not delete it. Hand it to the owner.");
    return { undo: null, uid: o.metadata.uid };
  }
  if (t.kind === "cronjobs") {
    if (o.spec?.suspend) throw already("suspended");
    return { undo: `kubectl -n ${t.namespace} patch cronjob/${t.name} --type merge -p '{"spec":{"suspend":false}}'` };
  }
  const replicas = o.spec?.replicas ?? 1;
  if (replicas === 0) throw already("at zero replicas");
  return { undo: `kubectl -n ${t.namespace} scale ${t.kind.slice(0, -1)}/${t.name} --replicas=${replicas}` };
}

// The write itself, the same reach the chart's admission policy leaves.
function send(c: KubeConn, t: StopTarget, uid: string | undefined): Promise<void> {
  const path = `${API[t.kind]}/namespaces/${t.namespace}/${t.kind}/${t.name}`;
  const signal = AbortSignal.timeout(WRITE_TIMEOUT_MS);
  if (t.kind === "pods") return kubeWrite(c, "DELETE", path, { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }, signal);
  if (t.kind === "cronjobs") return kubeWrite(c, "PATCH", path, { spec: { suspend: true } }, signal);
  return kubeWrite(c, "PATCH", `${path}/scale`, { spec: { replicas: 0 } }, signal);
}

// The result of a write the record holds, for the call that made it and for
// any later one in the turn, a rerun after a crash included.
function recorded(w: Pick<Write, "kind" | "namespace" | "name" | "undo" | "state">) {
  if (w.state === "refused") throw new ToolError(`the API server refused to stop ${label(w)}`, "Do not try it again in this turn. Report it to the owner.");
  if (w.state === null) {
    throw new ToolError(`the stop of ${label(w)} got no answer, so it may have run`, "Do not try it again in this turn. Read the object and report its state to the owner.");
  }
  return { stopped: label(w), undo: w.undo ?? "none needed: its controller starts a new pod", next: READ_BACK };
}

async function execute(d: StopgapDeps, id: number, t: StopTarget, r: { undo: string | null; uid?: string }) {
  let state: Write["state"] = null;
  try {
    await send(d.kube, t, r.uid);
    state = "done";
  } catch (e) {
    console.error(JSON.stringify({ msg: "stopgap write failed", writeId: id, target: label(t), error: String(e) }));
    if (e instanceof RefusedWrite) state = "refused";
  }
  if (state) d.store.endWrite(id, state);
  console.log(JSON.stringify({ msg: "stopgap", writeId: id, target: label(t), state: state ?? "unknown" }));
  return recorded({ ...t, undo: r.undo, state });
}

// Waits in the turn for the owner's button, which holds one of the queue's turn
// slots. If waits hold back other alerts' turns, suspend the turn instead.
async function answered(d: StopgapDeps, id: number, signal: AbortSignal) {
  const until = performance.now() + d.waitMs;
  while (d.store.approval(id) === "pending" && performance.now() < until && !signal.aborted) await Bun.sleep(d.pollMs);
  return d.store.expireApproval(id);
}

async function approvedStop(d: StopgapDeps, turnId: number, t: StopTarget, signal: AbortSignal) {
  const prior = d.store.turnWrites(turnId).find((w) => w.kind === t.kind && w.namespace === t.namespace && w.name === t.name);
  if (prior) return recorded(prior);
  if (!d.namespaces.includes(t.namespace)) {
    throw new ToolError(`namespace ${t.namespace} is not on the owner's allowlist`, "Do not look for another way to stop it. Tell the owner what you would stop and why.");
  }
  if (!d.approvals) throw new ToolError("no owner can approve here, since Discord is off", "Answer with the stop you recommend.");
  const { undo } = await resolve(d.kube, t, signal);
  const id = d.store.requestApproval(turnId, t, notices.approvalRequest(t, undo, d.waitMs / 60_000));
  const state = await answered(d, id, signal);
  if (state === "denied") return { stopped: null, reason: "The owner denied this stop.", next: "Do not ask for it again or stop the same thing another way. Answer with what you found." };
  if (state !== "approved") {
    return { stopped: null, reason: "The owner did not answer in time, and the request is void.", next: "Answer with the stop you recommend, and say that a reply in the thread starts a new request." };
  }
  // The object can have changed while the owner decided.
  const now = await resolve(d.kube, t, signal);
  const writeId = d.store.beginApprovedWrite(turnId, t, now.undo, id);
  if (writeId === null) throw new ToolError("the approval no longer covers this stop", "Answer with the stop you recommend.");
  return execute(d, writeId, t, now);
}

async function threatStop(d: StopgapDeps, threatDeps: ThreatDeps, turnId: number, signal: AbortSignal) {
  // A rerun returns the stop it made and never picks a target again.
  const made = d.store.turnWrites(turnId);
  const prior = made.find((w) => w.threat !== null);
  if (prior) return recorded(prior);
  const { threats, untested } = await findThreats(threatDeps, signal);
  if (threats.length === 0) {
    const next = untested.length > 0 ? "No threat was found, but part of the test failed. Say so to the owner." : "The metrics show no threat to the whole cluster.";
    return { stopped: null, threats: [], untested, next: `${next} Any stop needs the owner's approval.` };
  }
  const all = await workloads(d.kube, d.namespaces, d.label, signal);
  const unlabeled = all.filter((w) => !w.labeled).map(label);
  // The record holds one write per target and turn.
  const tried = new Set(made.map(label));
  const report = [];
  for (const t of threats) {
    let share: Map<Workload, number>;
    try {
      share = await shares(threatDeps, d.kube, t, all, signal);
    } catch (e) {
      report.push({ threat: t.key, state: t.what, notStopped: `its shares could not be measured: ${String(e)}`, largest: [] });
      continue;
    }
    const ranked = all.filter((w) => w.running && share.has(w)).sort((a, b) => share.get(b)! - share.get(a)!);
    const target = ranked.find((w) => w.labeled && !tried.has(label(w)) && share.get(w)! >= MIN_SHARE);
    const stop = await stopFor(d, turnId, t, target, unlabeled, signal);
    if (stop.writeId !== null) return execute(d, stop.writeId, stop.target, stop.resolved);
    report.push({
      threat: t.key,
      state: t.what,
      notStopped: stop.reason,
      largest: ranked.slice(0, MAX_CANDIDATES).map((w) => ({ workload: label(w), share: `${(100 * share.get(w)!).toFixed(1)}%`, labeled: w.labeled })),
    });
  }
  return { stopped: null, threats: report, untested, unlabeled, next: "Ask for the owner's approval of the stop you judge right, and name the unlabeled workloads in your answer." };
}

async function stopFor(d: StopgapDeps, turnId: number, t: Threat, w: Workload | undefined, unlabeled: string[], signal: AbortSignal) {
  const none = (reason: string) => ({ writeId: null, reason });
  if (!w) return none(`no labeled workload this turn has not already tried holds at least ${100 * MIN_SHARE}% of it`);
  if (!d.autonomous) return none("autonomous stops are off in this deployment");
  const target: StopTarget = { kind: w.kind, namespace: w.namespace, name: w.name };
  const resolved = await resolve(d.kube, target, signal);
  const writeId = d.store.beginAutonomousWrite(turnId, target, resolved.undo, t.key, notices.autonomousStop(t.key, t.what, target, resolved.undo, unlabeled));
  if (writeId === null) return none("an earlier autonomous stop for this threat waits for the owner's reply in its thread");
  return { writeId, target, resolved };
}

const APPROVAL = (minutes: number) =>
  `Only namespaces the owner allowlisted can be stopped. The call posts a request with buttons in the alert's Discord thread and waits up to ${minutes} minutes for the owner, so investigate first and call it once you know the target. An approval covers this exact target once and ends with the turn. You cannot undo a stop: the owner does, with the command the result names.`;

// The stopgap tools of one turn. Their names and inputs are the same on every
// turn, so a session's tool list stays fixed.
export function stopgapTools(d: StopgapDeps): (turnId: number) => Record<string, ReadTool> {
  const minutes = d.waitMs / 60_000;
  // Beyond the wait: the reads around it and the write.
  const timeoutMs = d.waitMs + 60_000;
  const { threat } = d;
  return (turnId) => ({
    stop_scale_to_zero: readTool({
      description: `Stop a Deployment or StatefulSet by scaling it to zero. Its volumes stay. Use it when that service threatens the cluster or its own data, never for a database or a backup. ${APPROVAL(minutes)}`,
      input: z.object({ kind: z.enum(["deployments", "statefulsets"]), namespace, name }),
      run: (t, signal) => approvedStop(d, turnId, t, signal),
      timeoutMs,
    }),
    stop_suspend_cronjob: readTool({
      description: `Suspend a CronJob, so it starts no new Job. A Job already running goes on: delete its pod only if its controller should start it over. Use it when each run does harm. ${APPROVAL(minutes)}`,
      input: z.object({ namespace, name }),
      run: (t, signal) => approvedStop(d, turnId, { kind: "cronjobs", ...t }, signal),
      timeoutMs,
    }),
    stop_delete_pod: readTool({
      description: `Delete one pod, so its controller starts a new one. Use it for a pod that is stuck and a restart would free, not to stop a service: the new pod starts at once. A pod without a controller is refused. ${APPROVAL(minutes)}`,
      input: z.object({ namespace, name }),
      run: (t, signal) => approvedStop(d, turnId, { kind: "pods", ...t }, signal),
      timeoutMs,
    }),
    ...(threat && {
      stop_for_threat: readTool({
        description: `Protect the cluster without waiting for the owner. Code, not you, tests the metrics for a threat to the whole cluster: node pressure held for 2 minutes, a node not ready for 5, or shared storage full or about to fill. It then stops the opted-in workload with the largest share of that threat, at most one per threat until the owner replies. Call it when an alert points at a node or at shared storage. It takes no target. Without a threat or a clear target it stops nothing and says why, with each workload's measured share, so you can ask for an approved stop instead.`,
        input: z.object({}),
        run: (_, signal) => threatStop(d, threat, turnId, signal),
        timeoutMs: 60_000,
      }),
    }),
  });
}
