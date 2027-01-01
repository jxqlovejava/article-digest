import axios, { AxiosRequestConfig } from 'axios';
import { Readable } from 'stream';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { writeLlmUsage, type LlmTokenUsage } from './llm-usage';

const LLM_BASE_URL = process.env.LLM_BASE_URL || 'https://api.deepseek.com';
const LLM_API_KEY = process.env.LLM_API_KEY || '';
/** Default / short-context model (DeepSeek API currently: deepseek-v4-flash | deepseek-v4-pro) */
const LLM_MODEL = process.env.LLM_MODEL || 'deepseek-v4-flash';
/** Long-context / QA model */
const LLM_MODEL_PRO = process.env.LLM_MODEL_PRO || process.env.LLM_MODEL_QA || 'deepseek-v4-pro';
/** Switch to Pro when estimated prompt chars exceed this */
const LLM_PRO_CONTEXT_CHARS = parseInt(process.env.LLM_PRO_CONTEXT_CHARS || '6000', 10);

/** Non-stream request timeout (ms). */
const LLM_TIMEOUT = parseInt(process.env.LLM_TIMEOUT || '90000', 10);
/**
 * Stream wall-clock timeout (ms). Must cover full RAG generation.
 * (Old 60s default aborted mid-answer.)
 */
// 0 = disable axios total timeout (recommended for streams through proxy).
// Set LLM_STREAM_TIMEOUT=300000 only if you need a hard wall-clock cap.
const LLM_STREAM_TIMEOUT = parseInt(process.env.LLM_STREAM_TIMEOUT || '0', 10);
const LLM_MAX_RETRIES = 3;
/**
 * DeepSeek V4 thinking defaults to ON and streams CoT via reasoning_content.
 * We only surface delta.content — long silent reasoning → proxy/idle aborts
 * and "empty/partial answers". Default OFF for QA reliability.
 * Set LLM_THINKING=1 to enable.
 */
const LLM_THINKING_ENABLED =
  process.env.LLM_THINKING === '1' ||
  process.env.LLM_THINKING === 'true' ||
  process.env.LLM_THINKING === 'enabled';

const PROXY_URL = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json_object';
  /** Force a model id; otherwise auto-pick flash/pro by context size */
  model?: string;
  /** Prefer pro for this call (QA with RAG) */
  preferPro?: boolean;
  /** Logical caller recorded in data/llm-usage.jsonl (required, non-empty). */
  source: string;
}

let enabled = !!LLM_API_KEY;
const LLM_BILLING_COOLDOWN_MS = 24 * 60 * 60 * 1000;
let billingCooldownUntil = 0;

export function isInsufficientBalanceError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as {
    response?: { status?: number; data?: { error?: { code?: string; message?: string } } };
    error?: { code?: string; message?: string };
    code?: string;
    message?: string;
  };
  if (candidate.response?.status === 402 || candidate.code === 'insufficient_balance') return true;
  const code = candidate.response?.data?.error?.code || candidate.error?.code || '';
  const message = candidate.response?.data?.error?.message || candidate.error?.message || candidate.message || '';
  return code === 'insufficient_balance' || /insufficient[ _-]?balance|status code 402/i.test(message);
}

function activateBillingCooldown(err: unknown): boolean {
  if (!isInsufficientBalanceError(err)) return false;
  billingCooldownUntil = Date.now() + LLM_BILLING_COOLDOWN_MS;
  return true;
}

function throwIfBillingCoolingDown(): void {
  if (Date.now() < billingCooldownUntil) {
    throw new Error('LLM insufficient balance; requests paused for 24h');
  }
}

/**
 * Fresh agent per request — shared HttpsProxyAgent across concurrent streams
 * was observed to mid-abort sibling SSE reads through mihomo.
 */
function createProxyAgent(): HttpsProxyAgent | undefined {
  if (!PROXY_URL) return undefined;
  try {
    return new HttpsProxyAgent(PROXY_URL);
  } catch {
    return undefined;
  }
}

/** Explicit proxy for Docker→mihomo; axios env proxy alone is unreliable for streams. */
function axiosConfig(extra: AxiosRequestConfig = {}): AxiosRequestConfig {
  const agent = createProxyAgent();
  return {
    ...extra,
    // When using custom agent, disable axios's own proxy parsing
    proxy: agent ? false : extra.proxy,
    httpAgent: agent || extra.httpAgent,
    httpsAgent: agent || extra.httpsAgent,
  };
}

export function isLlmEnabled(): boolean {
  return enabled && Date.now() >= billingCooldownUntil;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function assertSource(options: ChatOptions | undefined): asserts options is ChatOptions {
  if (!options || typeof options.source !== 'string' || !options.source.trim()) {
    throw new Error('LLM source is required for usage tracking');
  }
}

function recordUsage(model: string, usage: LlmTokenUsage | undefined, source: string): void {
  if (!usage || typeof usage !== 'object') return;
  void writeLlmUsage({ model, usage, source }).catch(err => {
    console.warn('[llm] usage log failed:', err instanceof Error ? err.message : err);
  });
}

/** Map axios/node abort noise → stable operator-facing messages. */
export function friendlyLlmError(err: unknown): string {
  const raw = getErrorMessage(err);
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: string }).code || '')
      : '';
  const lower = raw.toLowerCase();
  if (
    code === 'ECONNABORTED' ||
    code === 'ERR_CANCELED' ||
    lower === 'aborted' ||
    lower === 'canceled' ||
    lower === 'cancelled' ||
    lower.includes('timeout') ||
    lower.includes('aborted') ||
    lower.includes('socket hang up') ||
    lower.includes('econnreset')
  ) {
    return '回答生成超时或连接中断，请重试（可缩短问题或稍后再试）';
  }
  if (lower.includes('enotfound') || lower.includes('econnrefused') || lower.includes('network')) {
    return '无法连接模型服务，请检查网络或代理后重试';
  }
  if (lower.includes('402') || lower.includes('insufficient balance')) {
    return '模型余额不足，已暂停请求 24 小时；充值后可重启服务恢复';
  }
  if (lower.includes('401') || lower.includes('unauthorized') || lower.includes('api key')) {
    return '模型鉴权失败，请检查 LLM_API_KEY';
  }
  if (lower.includes('429') || lower.includes('rate limit')) {
    return '模型请求过于频繁，请稍后再试';
  }
  return raw || '模型请求失败';
}

function estimateMessagesChars(messages: ChatMessage[]): number {
  let n = 0;
  for (const m of messages) n += (m.content || '').length;
  return n;
}

/** Pick model: Pro for long RAG context, Flash otherwise. */
export function pickLlmModel(
  messages: ChatMessage[],
  options: { model?: string; preferPro?: boolean } = {}
): string {
  if (options.model) return options.model;
  const chars = estimateMessagesChars(messages);
  if (options.preferPro || chars >= LLM_PRO_CONTEXT_CHARS) {
    return LLM_MODEL_PRO;
  }
  return LLM_MODEL;
}

/** Kimi/DeepSeek accept `thinking`; OpenAI-compatible gateways (e.g. vllm-sr) reject it with HTTP 400. */
function supportsThinkingParam(model: string): boolean {
  return model === 'k3.2-flash' || /^(kimi|moonshot|deepseek)/i.test(model);
}

export function isThinkingEnabledFor(model: string): boolean {
  return supportsThinkingParam(model) && (model === 'k3.2-flash' || LLM_THINKING_ENABLED);
}

/** CoT reasoning_tokens count toward max_tokens; reserve headroom on top of caller's visible-output budget. */
const THINKING_TOKEN_RESERVE = parseInt(process.env.LLM_THINKING_TOKEN_RESERVE || '4096', 10);
const THINKING_MAX_TOKENS_CAP = 32768;

function effectiveMaxTokens(model: string, requested: number | undefined, escalation = 0): number {
  const base = requested ?? 4096;
  if (!isThinkingEnabledFor(model)) return base;
  return Math.min(THINKING_MAX_TOKENS_CAP, (base + THINKING_TOKEN_RESERVE) * Math.pow(2, escalation));
}

function modelRequestParams(model: string, temperature?: number) {
  const isKimi32Flash = model === 'k3.2-flash';
  return {
    // k3.2-flash rejects any other temperature and requires thinking enabled.
    temperature: isKimi32Flash ? 1 : (temperature ?? 0.3),
    // DeepSeek V4 otherwise defaults to thinking on; keep it off unless requested.
    ...(supportsThinkingParam(model)
      ? { thinking: { type: isThinkingEnabledFor(model) ? 'enabled' : 'disabled' } }
      : {}),
  };
}

function extractMessageText(choice: {
  message?: { content?: string | null; reasoning_content?: string | null };
}, model: string): string {
  const msg = choice?.message;
  if (!msg) return '';
  const content = typeof msg.content === 'string' ? msg.content : '';
  if (content.trim()) return content;
  // Kimi can exhaust max_tokens on reasoning alone; never archive that as content.
  if (model === 'k3.2-flash') return '';
  // Some v4 responses put interim text only in reasoning_content
  const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
  return reasoning;
}

export async function chat(
  messages: ChatMessage[],
  options: ChatOptions
): Promise<string> {
  assertSource(options);
  if (!LLM_API_KEY) {
    throw new Error('LLM_API_KEY not configured');
  }
  throwIfBillingCoolingDown();

  const model = pickLlmModel(messages, options);
  const url = `${LLM_BASE_URL}/v1/chat/completions`;
  const body: Record<string, unknown> = {
    model,
    messages,
    max_tokens: effectiveMaxTokens(model, options.maxTokens),
    ...modelRequestParams(model, options.temperature),
  };

  if (options.responseFormat === 'json_object') {
    body.response_format = { type: 'json_object' };
  }

  let lastError: Error | null = null;
  let tokenEscalation = 0;
  for (let attempt = 0; attempt < LLM_MAX_RETRIES; attempt++) {
    // Escalate max_tokens only after empty/truncated completions, never on network errors.
    body.max_tokens = effectiveMaxTokens(model, options.maxTokens, tokenEscalation);
    try {
      const res = await axios.post(
        url,
        body,
        axiosConfig({
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${LLM_API_KEY}`,
          },
          timeout: LLM_TIMEOUT,
        })
      );
      recordUsage(model, res.data?.usage, options.source);
      const choice = res.data?.choices?.[0] || {};
      const content = extractMessageText(choice, model);
      // Thinking models also fail partial translations when output is cut off by length.
      const thinkingTruncated = isThinkingEnabledFor(model) && choice.finish_reason === 'length';
      if (content.length > 0 && !thinkingTruncated) {
        return content;
      }
      tokenEscalation++;
      throw new Error(content.length > 0 ? 'Truncated response from LLM' : 'Empty response from LLM');
    } catch (err) {
      const billingCooldown = activateBillingCooldown(err);
      lastError = new Error(friendlyLlmError(err));
      if (billingCooldown) break;
      if (attempt < LLM_MAX_RETRIES - 1) {
        const delay = Math.pow(2, attempt) * 1000;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError || new Error('LLM request failed');
}

interface StreamRunMeta {
  sawDone: boolean;
  finishReason: string | null;
  yielded: number;
  abortedMidway: boolean;
}

async function* chatStreamOnce(
  messages: ChatMessage[],
  options: ChatOptions,
  model: string,
  meta: StreamRunMeta
): AsyncIterable<string> {
  const url = `${LLM_BASE_URL}/v1/chat/completions`;
  const body: Record<string, unknown> = {
    model,
    messages,
    max_tokens: effectiveMaxTokens(model, options.maxTokens),
    stream: true,
    stream_options: { include_usage: true },
    ...modelRequestParams(model, options.temperature),
  };

  let res;
  try {
    res = await axios.post(
      url,
      body,
      axiosConfig({
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LLM_API_KEY}`,
        },
        // 0 = no total-time kill. Wall-clock aborts mid-answer on flaky proxy even with data flowing.
        // Idle safety is handled by Node socket; LLM_STREAM_TIMEOUT kept for non-zero override.
        timeout: LLM_STREAM_TIMEOUT > 0 ? LLM_STREAM_TIMEOUT : 0,
        responseType: 'stream',
        validateStatus: status => status >= 200 && status < 300,
        // Avoid axios cancelling an active stream too aggressively through proxy
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      })
    );
  } catch (err) {
    activateBillingCooldown(err);
    throw new Error(friendlyLlmError(err));
  }

  const stream = res.data as Readable;
  // Prevent idle proxy sockets from sitting forever without progress logs
  try {
    stream.setMaxListeners?.(20);
  } catch { /* ignore */ }

  let buffer = '';
  let usageRecorded = false;
  meta.yielded = 0;
  meta.sawDone = false;
  meta.finishReason = null;
  meta.abortedMidway = false;

  try {
    for await (const chunk of stream) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') {
          meta.sawDone = true;
          return;
        }
        try {
          const parsed = JSON.parse(data);
          if (parsed?.error) {
            activateBillingCooldown(parsed);
            const msg =
              typeof parsed.error === 'string'
                ? parsed.error
                : parsed.error?.message || JSON.stringify(parsed.error);
            throw new Error(String(msg));
          }
          if (parsed?.usage && !usageRecorded) {
            usageRecorded = true;
            recordUsage(model, parsed.usage, options.source);
          }
          const choice = parsed?.choices?.[0] || {};
          if (choice.finish_reason) {
            meta.finishReason = String(choice.finish_reason);
          }
          const delta = choice.delta || {};
          // Only stream visible answer content (not reasoning_content).
          const piece = typeof delta.content === 'string' ? delta.content : '';
          if (piece) {
            meta.yielded += piece.length;
            yield piece;
          }
        } catch (parseErr) {
          if (parseErr instanceof SyntaxError) continue;
          throw parseErr;
        }
      }
    }
  } catch (err) {
    if (meta.yielded >= 40) {
      meta.abortedMidway = true;
      console.error(
        '[llm] stream ended after partial output:',
        friendlyLlmError(err),
        `yielded=${meta.yielded}`
      );
      return;
    }
    throw new Error(friendlyLlmError(err));
  }

  if (!meta.sawDone && meta.yielded > 0) {
    meta.abortedMidway = true;
    console.error(
      `[llm] stream closed without [DONE] yielded=${meta.yielded} finish_reason=${meta.finishReason || '-'} aborted=true`
    );
  }
}

export async function* chatStream(
  messages: ChatMessage[],
  options: ChatOptions
): AsyncIterable<string> {
  assertSource(options);
  if (!LLM_API_KEY) {
    throw new Error('LLM_API_KEY not configured');
  }
  throwIfBillingCoolingDown();

  // Streaming defaults to Flash: Pro + large RAG was frequently mid-cut by proxy.
  // Caller can still force a model via options.model.
  const model = options.model || LLM_MODEL;
  console.error(
    `[llm] stream model=${model} chars≈${estimateMessagesChars(messages)} forcedModel=${!!options.model}`
  );

  let lastErr: Error | null = null;
  let assembled = '';

  const runOnce = async function* (
    runMessages: ChatMessage[]
  ): AsyncGenerator<string, StreamRunMeta, void> {
    const meta: StreamRunMeta = {
      sawDone: false,
      finishReason: null,
      yielded: 0,
      abortedMidway: false,
    };
    for await (const delta of chatStreamOnce(runMessages, options, model, meta)) {
      assembled += delta;
      yield delta;
    }
    return meta;
  };

  // 1) Primary stream
  try {
    const gen = runOnce(messages);
    let step = await gen.next();
    while (!step.done) {
      yield step.value;
      step = await gen.next();
    }
    const meta = step.value;

    if (meta.finishReason === 'length') {
      yield '\n\n> ⚠️ 回答达到长度上限，可回复「请继续」让我接着写。';
      return;
    }
    if (meta.sawDone) return;

    // 2) Partial → finish via non-stream (proxy often kills long SSE; one-shot is stable)
    if (meta.abortedMidway && assembled.length >= 40) {
      console.error(`[llm] stream partial → non-stream continue yielded=${assembled.length}`);
      await new Promise(r => setTimeout(r, 300));
      try {
        const contMessages: ChatMessage[] = [
          ...messages,
          { role: 'assistant', content: assembled },
          {
            role: 'user',
            content:
              '请从上文中断处无缝继续写完剩余内容。不要重复已输出文字，不要提及中断或续写，直接接着写。',
          },
        ];
        const rest = await chat(contMessages, {
          ...options,
          model,
          maxTokens: options.maxTokens ?? 4096,
          temperature: options.temperature ?? 0.3,
        });
        if (rest && rest.trim()) {
          // Avoid exact overlap if model repeated a trailing sentence
          let add = rest;
          const tail = assembled.slice(-80);
          const idx = rest.indexOf(tail);
          if (idx >= 0 && tail.length >= 20) {
            add = rest.slice(idx + tail.length);
          }
          if (add.trim()) {
            assembled += add;
            yield add;
          }
          return;
        }
      } catch (contErr) {
        console.error(
          '[llm] non-stream continue failed:',
          contErr instanceof Error ? contErr.message : contErr
        );
      }
      yield '\n\n> ⚠️ 连接中断，以上回答可能不完整，可重试或追问「请继续」。';
      return;
    }

    // Empty primary — cold retry once
    if (assembled.length === 0) {
      console.error('[llm] stream retry after empty');
      await new Promise(r => setTimeout(r, 800));
      const gen3 = runOnce(messages);
      let step3 = await gen3.next();
      while (!step3.done) {
        yield step3.value;
        step3 = await gen3.next();
      }
      const meta3 = step3.value;
      if (meta3.sawDone || assembled.length > 0) {
        if (!meta3.sawDone && assembled.length >= 40 && meta3.abortedMidway) {
          yield '\n\n> ⚠️ 连接中断，以上回答可能不完整，可重试或追问「请继续」。';
        }
        return;
      }
      throw new Error('Empty stream from LLM');
    }

    if (!meta.sawDone && assembled.length >= 40) {
      yield '\n\n> ⚠️ 连接中断，以上回答可能不完整，可重试或追问「请继续」。';
    }
    return;
  } catch (err) {
    lastErr = err instanceof Error ? err : new Error(String(err));
    const msg = lastErr.message.toLowerCase();
    const retryable =
      msg.includes('超时') ||
      msg.includes('中断') ||
      msg.includes('abort') ||
      msg.includes('timeout') ||
      msg.includes('hang up') ||
      msg.includes('empty stream');

    if (assembled.length >= 40) {
      // Already showed useful text — soft notice instead of hard fail
      yield '\n\n> ⚠️ 连接中断，以上回答可能不完整，可重试或追问「请继续」。';
      return;
    }

    if (retryable) {
      console.error('[llm] stream retry after:', lastErr.message);
      await new Promise(r => setTimeout(r, 800));
      try {
        const gen = runOnce(messages);
        let step = await gen.next();
        while (!step.done) {
          yield step.value;
          step = await gen.next();
        }
        const meta = step.value;
        if (meta.sawDone || assembled.length > 0) {
          if (!meta.sawDone && assembled.length >= 40) {
            yield '\n\n> ⚠️ 连接中断，以上回答可能不完整，可重试或追问「请继续」。';
          }
          return;
        }
      } catch (err2) {
        throw err2 instanceof Error ? err2 : new Error(String(err2));
      }
    }
    throw lastErr;
  }
}

export async function chatWithJson<T>(
  messages: ChatMessage[],
  options: ChatOptions
): Promise<T> {
  assertSource(options);
  const text = await chat(messages, { ...options, responseFormat: 'json_object' });
  // Strip markdown code fences if present
  const jsonText = text.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
  try {
    return JSON.parse(jsonText) as T;
  } catch {
    // If JSON parse fails, try extracting the first JSON object from the text
    const match = jsonText.match(/\{[\s\S]*\}/);
    if (match) {
      return JSON.parse(match[0]) as T;
    }
    throw new Error(`Failed to parse LLM JSON response: ${text.substring(0, 200)}`);
  }
}
