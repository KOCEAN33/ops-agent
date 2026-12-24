import type { AnthropicUsageIteration } from "@ai-sdk/anthropic";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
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

// Models that count a text as the same tokens:
// https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide
const SHARED_TOKENIZER = new Set(["claude-sonnet-5", "claude-sonnet-5-5", "claude-sonnet-5-6"]);

// A call the API answered, and what bounds the next one that extends its prompt.
interface Counted {
  request: string;
  // The input tokens each model that ran it reported.
  inputTokens: Map<string, number>;
  outputTokens: number;
  thinkingBytes: number;
}

// The tools and the prompt, left open at the end, so a request that only adds
// messages to another starts with it.
const openRequest = (tools: unknown, prompt: unknown) => JSON.stringify([tools, prompt]).slice(0, -2);

const thinkingBytes = (prompt: LanguageModelV4Prompt) =>
  prompt
    .flatMap((m) => (m.role === "assistant" ? m.content.filter((p) => p.type === "reasoning") : []))
    .reduce((n, p) => n + Buffer.byteLength(JSON.stringify(p)), 0);

// The most input tokens the model can count for the request. Its bytes always
// bound them. When the request extends the last counted call, so do the tokens
// reported there, that call's output, and the bytes added since. The output
// counts because hidden thinking comes back as input at its full length:
// https://platform.claude.com/docs/en/build-with-claude/thinking/reference/context-and-caching
function maxInputTokens(model: string, request: string, last: Counted | null): number {
  const byBytes = Buffer.byteLength(request) + INPUT_ALLOWANCE_TOKENS;
  if (!last || !request.startsWith(last.request)) return byBytes;
  const added = last.outputTokens + Buffer.byteLength(request) - Buffer.byteLength(last.request) + INPUT_ALLOWANCE_TOKENS;
  const byCount = [...last.inputTokens].map(([ran, tokens]) => {
    if (ran === model) return tokens + added;
    // Each model drops the thinking it cannot read, so one can count blocks that
    // the other left out.
    if (SHARED_TOKENIZER.has(ran) && SHARED_TOKENIZER.has(model)) return tokens + last.thinkingBytes + added;
    return Infinity;
  });
  return Math.min(byBytes, ...byCount);
}

export class OverBudget extends Error {
  constructor(readonly cap: "turn-cap" | "monthly-cap") {
    super(cap);
  }
}

// Every call reserves its worst case against both caps before it runs and
// settles to the reported cost after. Turns on other sessions run in
// parallel, and the reservation is what keeps them under the monthly cap.
export function spendGuard(d: SpendDeps, month: string, turnId: number, tokens = { input: 0, cacheRead: 0, output: 0 }) {
  let last: Counted | null = null;
  let nextWorst = 0;
  const prices = new Map([[d.model.modelId, d.price]]);
  if (d.fallback) prices.set(d.fallback.model, d.fallback.price);
  // A declined attempt can bill all its output before the fallback runs.
  const worstCase = (request: string, outputTokens: number) =>
    [...prices].reduce((usd, [model, p]) => usd + (maxInputTokens(model, request, last) * Math.max(p.input, p.cacheWrite) + outputTokens * p.output) / 1e6, 0);
  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate, params }) => {
      const request = openRequest(params.tools, params.prompt);
      const outputTokens = params.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
      const worst = worstCase(request, outputTokens);
      nextWorst = worst;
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
        // An attempt that reports no input tokens bounds nothing.
        const counted = ran.filter((a) => a.usage.inputTokens);
        if (counted.length > 0) {
          last = {
            request,
            inputTokens: new Map(counted.map((a) => [a.model, a.usage.inputTokens!])),
            outputTokens: ran.reduce((n, a) => n + (a.usage.outputTokens ?? 0), 0),
            thinkingBytes: thinkingBytes(params.prompt),
          };
          nextWorst = worstCase(request, outputTokens);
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
  // at least the last one's by the tokens the API counted. Stopping here keeps
  // the turn's messages without a refused call. A call can still be refused when
  // another session spends the month in between, or a large tool result grows the
  // next prompt.
  const overBudget = (calls: number) =>
    d.store.turnSpend(turnId) + calls * nextWorst > d.turnCapUsd ||
    d.store.monthSpend(month) + calls * nextWorst > d.monthlyCapUsd;
  return { middleware, overBudget };
}
