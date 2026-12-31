import fs from 'fs';
import path from 'path';

export interface LlmTokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
}

type BillingPeriod = 'off-peak' | 'peak';
type PriceKind = 'CACHE_HIT' | 'CACHE_MISS' | 'OUTPUT';
type ModelTier = 'PRO' | 'FLASH';

const PRICES: Record<ModelTier, Record<BillingPeriod, Record<PriceKind, number>>> = {
  PRO: {
    'off-peak': { CACHE_HIT: 0.022, CACHE_MISS: 0.66, OUTPUT: 1.98 },
    peak: { CACHE_HIT: 0.044, CACHE_MISS: 1.32, OUTPUT: 3.96 },
  },
  FLASH: {
    'off-peak': { CACHE_HIT: 0.003, CACHE_MISS: 0.15, OUTPUT: 0.60 },
    peak: { CACHE_HIT: 0.006, CACHE_MISS: 0.30, OUTPUT: 1.20 },
  },
};

function tokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function getDeepSeekBillingPeriod(now: Date): BillingPeriod {
  const hour = now.getUTCHours();
  return hour >= 0 && hour < 16 ? 'off-peak' : 'peak';
}

function price(
  tier: ModelTier,
  period: BillingPeriod,
  kind: PriceKind,
  env: NodeJS.ProcessEnv,
): number {
  const key = `LLM_PRICE_${tier}_${kind}_${period === 'off-peak' ? 'OFF_PEAK' : 'PEAK'}`;
  const override = Number(env[key]);
  return env[key] !== undefined && Number.isFinite(override) && override >= 0
    ? override
    : PRICES[tier][period][kind];
}

export function calculateEstimatedCostUsd(
  model: string,
  usage: LlmTokenUsage,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const normalized = model.toLowerCase();
  const tier: ModelTier | null = normalized === 'deepseek-v4-pro'
    ? 'PRO'
    : normalized === 'deepseek-v4-flash' ? 'FLASH' : null;
  if (!tier) return null;
  const period = getDeepSeekBillingPeriod(now);
  const promptTokens = tokenCount(usage.prompt_tokens);
  const cacheHitTokens = tokenCount(usage.prompt_cache_hit_tokens);
  const cacheMissTokens = usage.prompt_cache_miss_tokens === undefined
    ? Math.max(0, promptTokens - cacheHitTokens)
    : tokenCount(usage.prompt_cache_miss_tokens);
  const completionTokens = tokenCount(usage.completion_tokens);
  return (cacheHitTokens * price(tier, period, 'CACHE_HIT', env)
    + cacheMissTokens * price(tier, period, 'CACHE_MISS', env)
    + completionTokens * price(tier, period, 'OUTPUT', env)) / 1_000_000;
}

export interface WriteLlmUsageOptions {
  filePath?: string;
  model: string;
  source: string;
  usage: LlmTokenUsage;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}

export async function writeLlmUsage(options: WriteLlmUsageOptions): Promise<void> {
  if (!options || typeof options.source !== 'string' || !options.source.trim()) {
    throw new Error('LLM usage source is required');
  }
  const now = options.now || new Date();
  const env = options.env || process.env;
  const promptTokens = tokenCount(options.usage.prompt_tokens);
  const cacheHitTokens = tokenCount(options.usage.prompt_cache_hit_tokens);
  const cacheMissTokens = options.usage.prompt_cache_miss_tokens === undefined
    ? Math.max(0, promptTokens - cacheHitTokens)
    : tokenCount(options.usage.prompt_cache_miss_tokens);
  const record = {
    timestamp: now.toISOString(),
    model: options.model,
    source: options.source,
    promptTokens,
    cacheHitTokens,
    cacheMissTokens,
    completionTokens: tokenCount(options.usage.completion_tokens),
    totalTokens: tokenCount(options.usage.total_tokens),
    billingPeriod: getDeepSeekBillingPeriod(now),
    estimatedCostUsd: calculateEstimatedCostUsd(options.model, options.usage, now, env),
  };
  const filePath = options.filePath || process.env.LLM_USAGE_FILE
    || path.join(process.cwd(), 'data', 'llm-usage.jsonl');
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.appendFile(filePath, JSON.stringify(record) + '\n', 'utf-8');
}
