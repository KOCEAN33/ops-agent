import type { StopTarget } from "../store";
import { request, type KubeConn } from "./kube";
import { wholeQuery } from "./query";

// The autonomous stop's threat test and target choice (docs/design/chosen.md,
// Stopgap autonomy and Autonomous targets). Code asks every question here, so
// no text the model read can start a stop or steer it.

// Storage that several applications fill together, as the deployment lists it.
export interface SharedStorage {
  name: string;
  // PromQL, each one series of bytes from node-exporter or the kubelet.
  used: string;
  size: string;
  // The StorageClasses whose volumes fill it, "" for volumes without one.
  storageClasses: string[];
}

export interface ThreatDeps {
  // The PromQL endpoint, without a trailing slash.
  url: string;
  now: () => Date;
  storage: SharedStorage[];
}

export interface Threat {
  // The node or storage under threat, which gets one autonomous stop at a time.
  key: string;
  what: string;
  on: { node: string; condition: string } | { storage: SharedStorage };
}

export interface Workload extends StopTarget {
  // Carries the stoppable label, read from the live object.
  labeled: boolean;
  // Not yet at zero or suspended.
  running: boolean;
  pods: Set<string>;
  // The volume claims its pods can write to.
  claims: Set<string>;
}

// The jobs kube-prometheus-stack names. Without them, a series an application
// exports under the same metric name would count too.
const STATE = 'job="kube-state-metrics"';
const KUBELET = 'job="kubelet"';

const HOUR_S = 3_600;
const FULL = 0.9;
const FILLING = 0.8;

type Series = { metric: Record<string, string>; value: number };

async function vector(d: ThreatDeps, query: string, signal: AbortSignal): Promise<Series[]> {
  const data = await wholeQuery(d.url, query, d.now(), signal);
  if (data.resultType !== "vector") throw new Error("the metrics store sent no vector");
  return (data.result as { metric: Record<string, string>; value: [number, string] }[])
    .map((s) => ({ metric: s.metric, value: Number(s.value[1]) }))
    .filter((s) => Number.isFinite(s.value));
}

async function single(d: ThreatDeps, query: string, signal: AbortSignal): Promise<number | null> {
  const all = await vector(d, query, signal);
  if (all.length > 1) throw new Error(`a shared storage query answered ${all.length} series instead of one`);
  return all[0]?.value ?? null;
}

// The offset term asks that the series is as old as the hold, since a window
// over a series that has just appeared holds one sample and proves no duration.
// The last term drops a series that has since ended, which a window still holds.
const PRESSURE = `kube_node_status_condition{${STATE},condition=~"MemoryPressure|DiskPressure|PIDPressure",status="true"}`;
const READY = `kube_node_status_condition{${STATE},condition="Ready",status="true"}`;
const HELD_PRESSURE = `max by (node, condition) ((min_over_time(${PRESSURE}[2m]) == 1) and (${PRESSURE} offset 2m == 1) and (${PRESSURE} == 1))`;
const HELD_NOT_READY = `max by (node) ((max_over_time(${READY}[5m]) == 0) and (${READY} offset 5m == 0) and (${READY} == 0))`;

async function storageThreat(d: ThreatDeps, s: SharedStorage, signal: AbortSignal): Promise<Threat | null> {
  const [used, size] = await Promise.all([single(d, `(${s.used})`, signal), single(d, `(${s.size})`, signal)]);
  // An absent answer is a wrong query or a dead exporter, not an empty volume.
  if (used === null || size === null || size <= 0) throw new Error(`the queries of shared storage ${s.name} answered no size or use`);
  const threat = (what: string): Threat => ({ key: `storage/${s.name}`, what: `${(100 * used / size).toFixed(1)}% used${what}`, on: { storage: s } });
  if (used / size >= FULL) return threat("");
  if (used / size < FILLING) return null;
  // The window holds 72 steps. A series with a much shorter past has no 6-hour
  // trend yet.
  const window = `(${s.used})[6h:5m]`;
  const slope = await single(d, `deriv(${window}) and (count_over_time(${window}) >= 66)`, signal);
  return slope !== null && used + slope * 6 * HOUR_S >= size ? threat(", full within 6 hours on its 6-hour trend") : null;
}

// untested names each storage whose queries failed, which holds back no other
// threat: the pressure that qualifies on its own can be what took them down.
export async function findThreats(d: ThreatDeps, signal: AbortSignal): Promise<{ threats: Threat[]; untested: string[] }> {
  const [pressure, notReady, storage] = await Promise.all([
    vector(d, HELD_PRESSURE, signal),
    vector(d, HELD_NOT_READY, signal),
    Promise.allSettled(d.storage.map((s) => storageThreat(d, s, signal))),
  ]);
  const threats = [
    ...pressure.map(({ metric: { node, condition } }) => ({ key: `node/${node}`, what: `${condition} for 2 minutes`, on: { node: node!, condition: condition! } })),
    ...notReady.map(({ metric: { node } }) => ({ key: `node/${node}`, what: "NotReady for 5 minutes", on: { node: node!, condition: "Ready" } })),
    ...storage.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : [])),
  ];
  return { threats, untested: storage.flatMap((r, i) => (r.status === "rejected" ? [`storage/${d.storage[i]!.name}: ${String(r.reason)}`] : [])) };
}

interface KubeObject {
  metadata: { name: string; labels?: Record<string, string>; ownerReferences?: { kind: string; name: string; controller?: boolean }[] };
  spec?: {
    replicas?: number;
    suspend?: boolean;
    storageClassName?: string;
    volumes?: { name: string; persistentVolumeClaim?: { claimName: string; readOnly?: boolean } }[];
    containers?: Container[];
    initContainers?: Container[];
  };
  status?: { phase?: string };
}

interface Container {
  volumeMounts?: { name: string; readOnly?: boolean }[];
}

// The claims some container of the pod can write to.
function writable(p: KubeObject): string[] {
  const mounts = [...(p.spec?.containers ?? []), ...(p.spec?.initContainers ?? [])].flatMap((c) => c.volumeMounts ?? []);
  return (p.spec?.volumes ?? []).flatMap(({ name, persistentVolumeClaim: c }) =>
    c && !c.readOnly && mounts.some((m) => m.name === name && !m.readOnly) ? [c.claimName] : [],
  );
}

export const controller = (o: Pick<KubeObject, "metadata">) => o.metadata.ownerReferences?.find((r) => r.controller);

const list = async (c: KubeConn, api: string, ns: string, resource: string, signal: AbortSignal) =>
  ((await request(c, `${api}/namespaces/${ns}/${resource}`, signal)) as { items: KubeObject[] }).items;

// Every Deployment, StatefulSet and CronJob in the namespaces, with the pods
// each runs, found through the pods' live owner references.
export async function workloads(c: KubeConn, namespaces: string[], label: string | null, signal: AbortSignal): Promise<Workload[]> {
  const perNamespace = await Promise.all(
    namespaces.map(async (ns) => {
      const [deployments, statefulsets, cronjobs, pods, replicasets, jobs] = await Promise.all([
        list(c, "apis/apps/v1", ns, "deployments", signal),
        list(c, "apis/apps/v1", ns, "statefulsets", signal),
        list(c, "apis/batch/v1", ns, "cronjobs", signal),
        list(c, "api/v1", ns, "pods", signal),
        list(c, "apis/apps/v1", ns, "replicasets", signal),
        list(c, "apis/batch/v1", ns, "jobs", signal),
      ]);
      const found = new Map<string, Workload>();
      const add = (kind: "deployments" | "statefulsets" | "cronjobs", owner: string, objects: KubeObject[]) => {
        for (const o of objects) {
          found.set(`${owner}/${o.metadata.name}`, {
            kind,
            namespace: ns,
            name: o.metadata.name,
            labeled: label !== null && o.metadata.labels?.[label] === "true",
            running: kind === "cronjobs" ? !o.spec?.suspend : (o.spec?.replicas ?? 1) > 0,
            pods: new Set(),
            claims: new Set(),
          });
        }
      };
      add("deployments", "Deployment", deployments);
      add("statefulsets", "StatefulSet", statefulsets);
      add("cronjobs", "CronJob", cronjobs);
      const parents = new Map<string, ReturnType<typeof controller>>([
        ...replicasets.map((o) => [`ReplicaSet/${o.metadata.name}`, controller(o)] as const),
        ...jobs.map((o) => [`Job/${o.metadata.name}`, controller(o)] as const),
      ]);
      for (const p of pods) {
        // A finished Job's pods stay listed and hold nothing.
        if (p.status?.phase === "Succeeded" || p.status?.phase === "Failed") continue;
        const owner = controller(p);
        const top = owner && (parents.get(`${owner.kind}/${owner.name}`) ?? owner);
        const w = top && found.get(`${top.kind}/${top.name}`);
        if (!w) continue;
        w.pods.add(p.metadata.name);
        for (const claim of writable(p)) w.claims.add(claim);
      }
      return [...found.values()];
    }),
  );
  return perNamespace.flat();
}

// What a node runs short of under each condition. A node that is not ready is
// most often out of memory, and its last samples soon go stale, which leaves no
// share to act on. DiskPressure has no entry, so its stop waits for approval
// (docs/design/chosen.md, Autonomous targets).
const CONSUMED: Partial<Record<string, string>> = {
  MemoryPressure: "container_memory_working_set_bytes",
  Ready: "container_memory_working_set_bytes",
  PIDPressure: "container_processes",
};

// Each workload's share of the threat, between 0 and 1: of what the node's
// containers consume, or of the storage's growth over the last hour. A volume
// two workloads can write to counts for both, since the kubelet does not say who
// wrote. Empty when nothing measures it.
export async function shares(d: ThreatDeps, c: KubeConn, t: Threat, all: Workload[], signal: AbortSignal): Promise<Map<Workload, number>> {
  let total: number;
  let of: (w: Workload) => number;
  if ("node" in t.on) {
    const { node, condition } = t.on;
    const consumed = CONSUMED[condition];
    if (!consumed) return new Map();
    const pods = await vector(d, `sum by (namespace, pod) (${consumed}{${KUBELET},container!="",node=${JSON.stringify(node)}})`, signal);
    total = pods.reduce((n, s) => n + s.value, 0);
    of = (w) => pods.reduce((n, { metric, value }) => (metric.namespace === w.namespace && w.pods.has(metric.pod!) ? n + value : n), 0);
  } else {
    const { storage } = t.on;
    const namespaces = [...new Set(all.map((w) => w.namespace))];
    const [grown, volumes, claims] = await Promise.all([
      single(d, `delta((${storage.used})[1h:5m])`, signal),
      vector(d, `max by (namespace, persistentvolumeclaim) (delta(kubelet_volume_stats_used_bytes{${KUBELET}}[1h]))`, signal),
      Promise.all(namespaces.map(async (ns) => (await list(c, "api/v1", ns, "persistentvolumeclaims", signal)).map((o) => ({ ns, o })))),
    ]);
    const onStorage = new Set(claims.flat().filter(({ o }) => storage.storageClasses.includes(o.spec?.storageClassName ?? "")).map(({ ns, o }) => `${ns}/${o.metadata.name}`));
    total = grown ?? 0;
    of = (w) =>
      volumes.reduce((n, { metric, value }) => {
        const claim = metric.persistentvolumeclaim!;
        return metric.namespace === w.namespace && w.claims.has(claim) && onStorage.has(`${w.namespace}/${claim}`) ? n + Math.max(0, value) : n;
      }, 0);
  }
  if (total <= 0) return new Map();
  return new Map(all.map((w) => [w, Math.min(1, of(w) / total)]));
}
