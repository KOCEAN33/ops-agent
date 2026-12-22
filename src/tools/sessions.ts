import { z } from "zod";
import { redact } from "../redact";
import type { Store } from "../store";
import { readTool, type ReadTool } from "./contract";

const MAX_SESSIONS = 20;
// Shared evenly by the causes in one result, so a narrower call shows more of
// each.
const MAX_CAUSE_CHARS = 12_000;

const isoMs = (ms: number | null) => ms && new Date(ms).toISOString();

export function sessionTools(store: Store): Record<string, ReadTool> {
  return {
    sessions: readTool({
      description: `Read what this agent found in its other alert sessions. Without arguments, lists every open session, so you can see whether another alert shares this one's cause. With an alert name or a namespace, lists closed sessions too, so you can see what earlier alerts there came to. Returns the newest ${MAX_SESSIONS}, this alert's own session included, each with its latest title, cause and issue. A session that has not handed off yet has none of these. A cause is what the agent believed then, not a verified fact, and the list does not say which fix was made. Use it to connect alerts, not as evidence of the cluster's state: confirm what it says with another read before you rely on it.`,
      input: z.object({
        alertname: z.string().max(200).optional().describe("An exact alertname, such as KubeJobFailed."),
        namespace: z.string().max(200).optional().describe("An exact namespace. A cluster-wide alert has none, so find it by alertname."),
      }),
      run: async ({ alertname, namespace }) => {
        const all = store.sessions(alertname ?? null, namespace ?? null);
        const rows = all.slice(0, MAX_SESSIONS);
        const max = Math.floor(MAX_CAUSE_CHARS / rows.length);
        // Redacted before the cut, since a token cut in half no longer matches
        // its pattern.
        const cut = (cause: string) => {
          const text = redact(cause);
          return text.length > max ? `${text.slice(0, max)} [cut ${text.length - max} more characters: filter by alertname and namespace to see more]` : text;
        };
        return {
          sessions: rows.map((s) => ({
            alertname: s.alertname,
            namespace: s.namespace,
            open: s.open,
            openedAt: isoMs(s.openedAt),
            // Without the owner, as the GitOps tools name a repository.
            issue: s.repo && s.number && `${s.repo.split("/")[1]}#${s.number}`,
            handedOffAt: isoMs(s.handedOffAt),
            title: s.title,
            cause: s.cause && cut(s.cause),
          })),
          ...(all.length > MAX_SESSIONS ? { more: `${all.length - MAX_SESSIONS} older sessions: filter by alertname and namespace to see them` } : {}),
        };
      },
    }),
  };
}
