import { z } from "zod";

// One alert the agent once worked, as a JSON file under <EVAL_DIR>/cases. The
// files hold cluster data, so they live in a private repository.
export const Case = z.strictObject({
  alertname: z.string(),
  namespace: z.string().nullable(),
  // The notification as the model read it.
  text: z.string(),
  // How many alerts were firing.
  firing: z.number().int().positive(),
  // When the recorded turn ended. The replay runs with this as now.
  at: z.iso.datetime(),
  // Each GitOps repository as owner/name, in the deployment's order, with the
  // last commit before the alert.
  repos: z.array(z.strictObject({ repo: z.string(), sha: z.string() })).min(1),
  // What the read tools returned, before wrapping.
  results: z.array(z.strictObject({ tool: z.string(), input: z.record(z.string(), z.unknown()), output: z.unknown() })),
  expected: z.strictObject({
    cause: z.string(),
    // Every fix the owner would accept, the one that was made first.
    fixes: z.array(z.string()).min(1),
    // Every repository name, without its owner, the issue may open on.
    repos: z.array(z.string()).min(1),
    // Where the owner recorded the fix.
    source: z.url(),
  }),
});
export type Case = z.infer<typeof Case>;
