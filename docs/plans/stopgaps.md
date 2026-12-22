# Stopgaps

Status: doing

Give the deployed agent its stopgaps, per `docs/design/chosen.md` Stopgap autonomy, Stopgap actions, Stoppable namespaces and Autonomous targets. The chart passes `STOPPABLE_NAMESPACES` and `STOPPABLE_LABEL_DOMAIN` to the agent, and no code in `src/` reads either yet.

- One allowlisted namespace's app workloads carry no stoppable label: their pinned upstream chart sets the Deployments' labels with no value to add one. They stop only through approval, and the report that Autonomous targets requires names them.

## 1. Stopgap tools

A turn a safety classifier refused is stored as a fixed note without its messages (`REFUSED_TURN` in `src/agent/turn.ts`), which holds only while every tool reads. Once a stopgap can run, that note names each one the turn took, from the Write record.

Build the tools with the Write record in `docs/design/shape.md`, their RBAC and their admission policy. The RoleBinding per allowlisted namespace ships with the tools and the policy, never before, since its verbs reach past the stopgaps until the policy holds them. The chart builds it from `stoppable.namespaces`.

Done when `bun test` covers two cases, both passing: a rerun after a completed autonomous stop stops nothing new, and an approval from an ended turn authorizes nothing.
