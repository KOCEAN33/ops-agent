import type { AnthropicUsageIteration } from "@ai-sdk/anthropic";
import { APICallError, type LanguageModel, type LanguageModelMiddleware, type LanguageModelUsage } from "ai";
import type { Fallback, Price } from "../config";
import type { Metrics } from "../metrics";
import type { Store } from "../store";

// Bounds one call. Adaptive thinking counts against it too.
export const MAX_OUTPUT_TOKENS = 16_000;

export interface SpendDeps {
  model: Exclude<LanguageModel, string>;
  price: Price;
  // Null when the call names no fallback model.
  fallback: Fallback | null;
  turnCapUsd: number;
  monthlyCapUsd: number;
  store: Store;
  metrics: Metrics;
}

export function cost(u: LanguageModelUsage, p: Price): number {
  const read = u.inputTokenDetails.cacheReadTokens ?? 0;
  const write = u.inputTokenDetails.cacheWriteTokens ?? 0;
  const noCache = u.inputTokenDetails.noCacheTokens ?? (u.inputTokens ?? 0) - read - write;
  return (noCache * p.input + read * p.cacheRead + write * p.cacheWrite + (u.outputTokens ?? 0) * p.output) / 1e6;
}

// A provider reports usage in this shape.
function providerUsage(u: {
  inputTokens: { total?: number; noCache?: number; cacheRead?: number; cacheWrite?: number };
  outputTokens: { total?: number; text?: number; reasoning?: number };
}): LanguageModelUsage {
  return {
    inputTokens: u.inputTokens.total,
    inputTokenDetails: {
      noCacheTokens: u.inputTokens.noCache,
      cacheReadTokens: u.inputTokens.cacheRead,
      cacheWriteTokens: u.inputTokens.cacheWrite,
    },
    outputTokens: u.outputTokens.total,
    outputTokenDetails: { textTokens: u.outputTokens.text, reasoningTokens: u.outputTokens.reasoning },
    totalTokens: undefined,
  };
}

// Each attempt the API made for one call, with the model that ran it. Once a
// fallback model served the call, usage holds that attempt alone. An entry names
// no model when the requested one ran, and leaves out a cache count of zero:
// https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/pricing
function attempts(
  usage: Parameters<typeof providerUsage>[0],
  iterations: AnthropicUsageIteration[] | null | undefined,
  requested: string,
): { model: string; usage: LanguageModelUsage }[] {
  if (!iterations?.length) return [{ model: requested, usage: providerUsage(usage) }];
  return iterations.map((i) => {
    const cacheRead = i.cacheReadInputTokens ?? 0;
    const cacheWrite = i.cacheCreationInputTokens ?? 0;
    return {
      model: i.model ?? requested,
      usage: providerUsage({
        inputTokens: { total: i.inputTokens + cacheRead + cacheWrite, noCache: i.inputTokens, cacheRead, cacheWrite },
        outputTokens: { total: i.outputTokens },
      }),
    };
  });
}

// A byte-level tokenizer never makes more tokens than the prompt has UTF-8
// bytes. The allowance covers what the provider adds outside the prompt, such
// as the tool-use system prompt.
const INPUT_ALLOWANCE_TOKENS = 4_000;

export class OverBudget extends Error {
  constructor(readonly cap: "turn-cap" | "monthly-cap") {
    super(cap);
  }
}

// Every call reserves its worst case against both caps before it runs and
// settles to the reported cost after. Turns on other sessions run in
// parallel, and the reservation is what keeps them under the monthly cap.
export function spendGuard(d: SpendDeps, month: string, turnId: number, tokens = { input: 0, cacheRead: 0, output: 0 }) {
  let lastWorst = 0;
  const prices = new Map([[d.model.modelId, d.price]]);
  if (d.fallback) prices.set(d.fallback.model, d.fallback.price);
  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate, params }) => {
      const inputTokens = Buffer.byteLength(JSON.stringify([params.prompt, params.tools])) + INPUT_ALLOWANCE_TOKENS;
      const outputTokens = params.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
      // A declined attempt can bill all its output before the fallback runs.
      const worst = [...prices.values()].reduce((usd, p) => usd + (inputTokens * Math.max(p.input, p.cacheWrite) + outputTokens * p.output) / 1e6, 0);
      lastWorst = worst;
      const reserved = d.store.reserve(month, turnId, worst, d.turnCapUsd, d.monthlyCapUsd);
      if (reserved !== "ok") throw new OverBudget(reserved);
      d.metrics.spendReserved.inc({ model: d.model.modelId }, worst);
      let actual = worst;
      try {
        const result = await doGenerate();
        const iterations = result.providerMetadata?.anthropic?.iterations as AnthropicUsageIteration[] | null | undefined;
        const ran = attempts(result.usage, iterations, d.model.modelId);
        // The reservation stands for a call that ran a model without a price.
        if (ran.every((a) => prices.has(a.model))) actual = ran.reduce((usd, a) => usd + cost(a.usage, prices.get(a.model)!), 0);
        else console.error(JSON.stringify({ msg: "model without a price, reservation kept", models: ran.map((a) => a.model) }));
        for (const { usage } of ran) {
          tokens.input += usage.inputTokens ?? 0;
          tokens.cacheRead += usage.inputTokenDetails.cacheReadTokens ?? 0;
          tokens.output += usage.outputTokens ?? 0;
        }
        return result;
      } catch (e) {
        // The API answered with an error status, so it billed nothing. Any
        // other failure keeps the reservation, since the call may have run:
        // a 200 whose body fails to parse is an APICallError too.
        if (APICallError.isInstance(e) && (e.statusCode ?? 0) >= 400) actual = 0;
        throw e;
      } finally {
        d.store.settle(month, turnId, actual - worst);
        d.metrics.spendRefunded.inc({ model: d.model.modelId }, worst - actual);
      }
    },
  };
  // The next prompt holds the last one plus the new step, so its worst case is
  // at least the last one's. Stopping here keeps the turn's messages without
  // a refused call. A call can still be refused when another session spends
  // the month in between, or a large tool result grows the next prompt.
  const overBudget = (calls: number) =>
    d.store.turnSpend(turnId) + calls * lastWorst > d.turnCapUsd ||
    d.store.monthSpend(month) + calls * lastWorst > d.monthlyCapUsd;
  return { middleware, overBudget };
}
