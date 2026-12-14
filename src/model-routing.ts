/**
 * Fail-closed per-stage model router.
 * One attempt per provider. A primary failure permits one receipted DeepSeek fallback.
 * Never log or return keys, rendered prompts, source text, or raw bodies.
 */
import { completeViaPlan, PLAN_MODEL } from './coding-plan';
import { createHash } from 'node:crypto';
import type { ModelAttemptReceipt, ModelErrorClass } from './model-attempt-ledger';

export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

export const STAGES = Object.freeze([
  'filter',
  'extraction',
  'quote_backfill',
  'synthesis',
  'hype_assessment',
  'digest',
] as const);

export type Stage = (typeof STAGES)[number];

export interface StageLane {
  readonly provider: 'deepseek' | 'zai-plan' | 'openrouter';
  readonly model: string;
  readonly credentialClass: 'deepseek_api_key' | 'zai_coding_plan' | 'openrouter_free';
  readonly json: boolean;
}

const DEEPSEEK_JSON_LANE: StageLane = Object.freeze({
  provider: 'deepseek',
  model: 'deepseek-flash',
  credentialClass: 'deepseek_api_key',
  json: true,
});

const GLM: StageLane = Object.freeze({
  provider: 'zai-plan',
  model: PLAN_MODEL,
  credentialClass: 'zai_coding_plan',
  json: true,
});
const MUSE: StageLane = Object.freeze({
  provider: 'openrouter',
  model: 'meta/muse-ember-1.1:free',
  credentialClass: 'openrouter_free',
  json: true,
});

export const STAGE_LANES: Readonly<Record<Stage, StageLane>> = Object.freeze({
  filter: GLM,
  extraction: GLM,
  quote_backfill: DEEPSEEK_JSON_LANE,
  synthesis: MUSE,
  hype_assessment: MUSE,
  digest: Object.freeze({ ...MUSE, json: false }),
});

/**
 * Code-owned abort budgets. No env override.
 * Filter stays short (high-volume classify). Extraction/quote_backfill allow
 * longer JSON generation. Muse synthesis/hype/digest need the longest bounded
 * window. Cap is 120s so a hung provider occupies one attempt, not an unbounded
 * worker slot (per provider).
 */
export const STAGE_TIMEOUT_MS: Readonly<Record<Stage, number>> = Object.freeze({
  filter: 30_000,
  extraction: 90_000,
  quote_backfill: 90_000,
  synthesis: 120_000,
  hype_assessment: 120_000,
  digest: 120_000,
});

export function resolveStageTimeoutMs(stage: Stage, overrideMs?: number): number {
  return overrideMs ?? STAGE_TIMEOUT_MS[stage];
}

export interface ModelRoutingConfig {
  deepseekBaseUrl: string;
  openrouterBaseUrl: string;
}

const configSecrets = new WeakMap<ModelRoutingConfig, Record<StageLane['provider'], string | undefined>>();

export interface ChatMessage {
  role: string;
  content: string;
}

export interface CompleteRequest {
  messages: ChatMessage[];
  promptTemplateId: string;
  promptVersion: string;
  validate?: (text: string) => boolean;
}

export interface CompleteResult {
  content: string;
}

export class ModelRoutingError extends Error {
  readonly errorClass: ModelErrorClass;

  constructor(errorClass: ModelErrorClass) {
    super(errorClass);
    this.name = 'ModelRoutingError';
    this.errorClass = errorClass;
  }
}

export interface StageModelRouterOptions {
  env: Record<string, string | undefined>;
  store: {
    record(receipt: ModelAttemptReceipt): Promise<number>;
  };
  fetch?: typeof fetch;
  plan?: typeof completeViaPlan;
  /** Test/operator abort override for every stage. Production omits this. */
  timeoutMs?: number;
  maxResponseBytes?: number;
  now?: () => Date;
}

function requireKey(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function loadModelRoutingConfig(env: Record<string, string | undefined>): ModelRoutingConfig {
  const deepseekApiKey = requireKey(env, 'DEEPSEEK_API_KEY');
  const cfg: ModelRoutingConfig = {
    deepseekBaseUrl: DEFAULT_DEEPSEEK_BASE_URL,
    openrouterBaseUrl: DEFAULT_OPENROUTER_BASE_URL,
  };
  configSecrets.set(cfg, {
    deepseek: deepseekApiKey,
    'zai-plan': env.HYPEDELTA_ZAI_PLAN_TOKEN?.trim(),
    openrouter: env.HYPEDELTA_OPENROUTER_API_KEY?.trim(),
  });
  return cfg;
}

export function hashPromptTemplate(templateId: string, version: string): string {
  return createHash('sha256').update(`${templateId}\n${version}`).digest('hex');
}

function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

function isJsonObjectText(text: string): boolean {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

function classifyHttpStatus(status: number): ModelErrorClass {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'http_5xx';
  if (status >= 400) return 'http_4xx';
  return 'unknown';
}

function classifyFetchFailure(err: unknown): ModelErrorClass {
  const shape = err as { name?: string; code?: string; cause?: { code?: string } };
  const name = shape?.name;
  const code = shape?.code ?? shape?.cause?.code;
  if (
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return 'timeout';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME' || code === 'ENETUNREACH') {
    return 'dns';
  }
  return 'provider';
}

function readUsage(payload: Record<string, unknown>): {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
} {
  const usage = payload.usage;
  if (usage == null || typeof usage !== 'object' || Array.isArray(usage)) {
    return { promptTokens: null, completionTokens: null, totalTokens: null };
  }
  const u = usage as Record<string, unknown>;
  const asInt = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
  return {
    promptTokens: asInt(u.prompt_tokens),
    completionTokens: asInt(u.completion_tokens),
    totalTokens: asInt(u.total_tokens),
  };
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ oversize: boolean; text: string }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) return { oversize: true, text: '' };
    return { oversize: false, text: new TextDecoder().decode(buf) };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { oversize: true, text: '' };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { oversize: false, text: new TextDecoder().decode(buf) };
}

export class StageModelRouter {
  private readonly config: ModelRoutingConfig;
  private readonly store: { record(receipt: ModelAttemptReceipt): Promise<number> };
  private readonly plan: typeof completeViaPlan;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutOverrideMs: number | undefined;
  private readonly maxResponseBytes: number;
  private readonly now: () => Date;

  constructor(opts: StageModelRouterOptions) {
    this.config = loadModelRoutingConfig(opts.env);
    this.store = opts.store;
    this.plan = opts.plan ?? completeViaPlan;
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutOverrideMs = opts.timeoutMs;
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.now = opts.now ?? (() => new Date());
  }

  async complete(stage: Stage, request: CompleteRequest): Promise<CompleteResult> {
    const lane = STAGE_LANES[stage];
    if (!lane) {
      throw new ModelRoutingError('internal');
    }
    const primary = await this.attempt(stage, request, lane, null);
    if (primary.ok) return primary.result;
    if (lane.provider === 'deepseek') throw primary.error;
    const fallback = await this.attempt(
      stage,
      request,
      { ...DEEPSEEK_JSON_LANE, json: lane.json },
      primary.id,
    );
    if (!fallback.ok) throw fallback.error;
    return fallback.result;
  }

  private async attempt(stage: Stage, request: CompleteRequest, lane: StageLane, fallbackFor: number | null) {
    const apiKey = configSecrets.get(this.config)?.[lane.provider];
    const body: Record<string, unknown> = {
      model: lane.model,
      messages: request.messages,
    };
    if (lane.provider === 'openrouter') {
      body.provider = { allow_fallbacks: false, max_price: { prompt: 0, completion: 0 } };
      body.reasoning = { effort: 'low' };
    } else if (lane.provider === 'deepseek') {
      body.thinking = { type: 'disabled' };
    }
    if (lane.json) {
      body.response_format = { type: 'json_object' };
    }

    const startedAt = this.now();
    const controller = new AbortController();
    const timeoutMs = resolveStageTimeoutMs(stage, this.timeoutOverrideMs);
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let errorClass: ModelErrorClass | null = null;
    let effectiveProvider: string | null = null;
    let effectiveModel: string | null = null;
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let totalTokens: number | null = null;
    let content: string | null = null;
    let id: number;

    try {
      if (!apiKey) throw new ModelRoutingError('auth');
      let response: Response;
      try {
        if (lane.provider === 'zai-plan') {
          if (request.messages.length !== 1 || request.messages[0].role !== 'user') {
            throw new ModelRoutingError('internal');
          }
          response = await this.plan(apiKey, request.messages[0].content, controller.signal);
        } else {
          const url = chatCompletionsUrl(this.config[`${lane.provider}BaseUrl`]);
          response = await this.fetchImpl(url, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        }
      } catch (err) {
        if (err instanceof ModelRoutingError) throw err;
        errorClass = classifyFetchFailure(err);
        throw new ModelRoutingError(errorClass);
      }

      const bounded = await readBoundedBody(response, this.maxResponseBytes);
      if (response.status >= 400) {
        errorClass = classifyHttpStatus(response.status);
        throw new ModelRoutingError(errorClass);
      }
      if (bounded.oversize) {
        errorClass = 'parse';
        throw new ModelRoutingError(errorClass);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(bounded.text) as unknown;
      } catch {
        errorClass = 'parse';
        throw new ModelRoutingError(errorClass);
      }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        errorClass = 'parse';
        throw new ModelRoutingError(errorClass);
      }
      const obj = payload as Record<string, unknown>;
      const echoedModel = obj.model;
      const choices = obj.choices;
      const message =
        Array.isArray(choices) && choices[0] != null && typeof choices[0] === 'object'
          ? (choices[0] as Record<string, unknown>).message
          : undefined;
      const rawContent =
        message != null && typeof message === 'object'
          ? (message as Record<string, unknown>).content
          : undefined;

      if (typeof echoedModel === 'string') {
        effectiveProvider = lane.provider;
        effectiveModel = echoedModel.slice(0, 64);
      }
      const usage = readUsage(obj);
      promptTokens = usage.promptTokens;
      completionTokens = usage.completionTokens;
      totalTokens = usage.totalTokens;

      if (typeof echoedModel !== 'string' || typeof rawContent !== 'string') {
        errorClass = 'parse';
        throw new ModelRoutingError(errorClass);
      }
      if (echoedModel !== lane.model) {
        errorClass = 'model_mismatch';
        throw new ModelRoutingError(errorClass);
      }
      if (lane.json && !isJsonObjectText(rawContent)) {
        errorClass = 'parse';
        throw new ModelRoutingError(errorClass);
      }
      if (!rawContent.trim() || (request.validate && !request.validate(rawContent))) {
        throw new ModelRoutingError('schema');
      }
      content = rawContent;
    } catch (err) {
      errorClass = err instanceof ModelRoutingError ? err.errorClass : classifyFetchFailure(err);
    } finally {
      clearTimeout(timer);
      if (content == null && errorClass == null) {
        errorClass = 'internal';
      }
      const finishedAt = this.now();
      const receipt: ModelAttemptReceipt = {
        stage,
        fallbackFor,
        requestedProvider: lane.provider,
        requestedModel: lane.model,
        effectiveProvider,
        effectiveModel,
        credentialClass: lane.credentialClass,
        promptVersion: request.promptVersion,
        promptHash: hashPromptTemplate(request.promptTemplateId, request.promptVersion),
        startedAt,
        finishedAt,
        latencyMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
        ok: errorClass == null && content != null,
        errorClass,
        promptTokens,
        completionTokens,
        totalTokens,
      };
      id = await this.store.record(receipt);
    }

    if (content == null) {
      return { ok: false as const, id, error: new ModelRoutingError(errorClass ?? 'internal') };
    }
    return { ok: true as const, result: { content } };
  }
}
