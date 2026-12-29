import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { Logger } from "../logger.js";
import { modelOutputSchema, type ModelOutput } from "./schema.js";

export interface GenerationInput {
  system: string;
  user: string;
}

export interface GenerationResult {
  output: ModelOutput;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
  stopReason: string | null;
  attempts: number;
}

export type GenerationErrorKind = "not_configured" | "api_error" | "timeout" | "refusal" | "truncated" | "invalid_output";

export class GenerationError extends Error {
  constructor(
    readonly kind: GenerationErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GenerationError";
  }
}

/** Anything that turns a prompt into model output. Tests and the e2e server use fakes. */
export interface ThreadGenerator {
  readonly model: string | null;
  readonly effort: string | null;
  generate(input: GenerationInput, log: Logger): Promise<GenerationResult>;
}

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export class AnthropicGenerator implements ThreadGenerator {
  private readonly client: Anthropic | null;
  readonly model: string;
  readonly effort: Effort;

  constructor(opts: { apiKey?: string; model?: string; effort?: string; timeoutMs?: number } = {}) {
    const apiKey = opts.apiKey !== undefined ? opts.apiKey : process.env.ANTHROPIC_API_KEY;
    this.model = opts.model ?? process.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5";
    const effort = (opts.effort ?? process.env.ANTHROPIC_EFFORT ?? "medium") as Effort;
    this.effort = ["low", "medium", "high", "xhigh", "max"].includes(effort) ? effort : "medium";
    this.client = apiKey ? new Anthropic({ apiKey, timeout: opts.timeoutMs ?? 150_000, maxRetries: 2 }) : null;
  }

  async generate(input: GenerationInput, log: Logger): Promise<GenerationResult> {
    if (!this.client) throw new GenerationError("not_configured", "ANTHROPIC_API_KEY is not set");
    const started = Date.now();
    let lastError: GenerationError | null = null;
    // One extra attempt when the output fails validation; transport retries are the SDK's job.
    for (let attempt = 1; attempt <= 2; attempt++) {
      log.info({ event: "llm.request", model: this.model, effort: this.effort, attempt }, "model request");
      const t0 = Date.now();
      try {
        const stream = this.client.messages.stream({
          model: this.model,
          max_tokens: 32_000,
          system: input.system,
          messages: [{ role: "user", content: input.user }],
          output_config: { effort: this.effort, format: zodOutputFormat(modelOutputSchema) },
        });
        const message = await stream.finalMessage();
        const usage = { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens };
        log.info(
          { event: "llm.response", model: this.model, effort: this.effort, latencyMs: Date.now() - t0, ...usage, stopReason: message.stop_reason, attempt },
          "model response",
        );
        if (message.stop_reason === "refusal") throw new GenerationError("refusal", "model refused the request");
        if (message.stop_reason === "max_tokens" || message.stop_reason === "model_context_window_exceeded") {
          throw new GenerationError("truncated", `model output truncated (${message.stop_reason})`);
        }
        const parsed = modelOutputSchema.safeParse(message.parsed_output);
        if (!parsed.success) throw new GenerationError("invalid_output", "model output did not match the schema");
        return { output: parsed.data, model: this.model, usage, latencyMs: Date.now() - started, stopReason: message.stop_reason, attempts: attempt };
      } catch (err) {
        const ge = toGenerationError(err);
        log.warn({ event: "llm.error", kind: ge.kind, status: ge.status, attempt }, "model call failed");
        lastError = ge;
        if (ge.kind !== "invalid_output") break;
      }
    }
    throw lastError ?? new GenerationError("api_error", "unknown generation failure");
  }
}

function toGenerationError(err: unknown): GenerationError {
  if (err instanceof GenerationError) return err;
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new GenerationError("timeout", "model request timed out");
  if (err instanceof Anthropic.APIError) return new GenerationError("api_error", `model API error ${err.status ?? ""}`.trim(), err.status);
  // The SDK's parse helper throws a plain error when the JSON does not parse.
  return new GenerationError("invalid_output", "model output could not be parsed");
}
