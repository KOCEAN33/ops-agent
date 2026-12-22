import { APICallError, type LanguageModel, type LanguageModelMiddleware, type LanguageModelUsage } from "ai";
import type { Price } from "../config";
import type { Metrics } from "../metrics";
import type { Store } from "../store";

// Bounds one call. Adaptive thinking counts against it too.
export const MAX_OUTPUT_TOKENS = 16_000;

export interface SpendDeps {
  model: Exclude<LanguageModel, string>;
  price: Price;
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
  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate, params }) => {
      const inputTokens = Buffer.byteLength(JSON.stringify([params.prompt, params.tools])) + INPUT_ALLOWANCE_TOKENS;
      const outputTokens = params.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
      const worst = (inputTokens * Math.max(d.price.input, d.price.cacheWrite) + outputTokens * d.price.output) / 1e6;
      lastWorst = worst;
      const reserved = d.store.reserve(month, turnId, worst, d.turnCapUsd, d.monthlyCapUsd);
      if (reserved !== "ok") throw new OverBudget(reserved);
      d.metrics.spendReserved.inc({ model: d.model.modelId }, worst);
      let actual = worst;
      try {
        const result = await doGenerate();
        actual = cost(providerUsage(result.usage), d.price);
        tokens.input += result.usage.inputTokens.total ?? 0;
        tokens.cacheRead += result.usage.inputTokens.cacheRead ?? 0;
        tokens.output += result.usage.outputTokens.total ?? 0;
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
