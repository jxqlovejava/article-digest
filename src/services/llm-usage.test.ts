import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { Readable } from 'stream';
import {
  calculateEstimatedCostUsd,
  writeLlmUsage,
  type LlmTokenUsage,
} from './llm-usage';

const proUsage: LlmTokenUsage = {
  prompt_tokens: 1000,
  completion_tokens: 500,
  total_tokens: 1500,
  prompt_cache_hit_tokens: 600,
  prompt_cache_miss_tokens: 400,
};

describe('DeepSeek V4 usage pricing', () => {
  it('calculates pro off-peak cost from cache hit, cache miss and output tokens', () => {
    const cost = calculateEstimatedCostUsd('deepseek-v4-pro', proUsage, new Date('2026-12-29T08:00:00Z'), {});
    assert.ok(cost !== null);
    assert.ok(Math.abs(cost - 0.0012672) < 1e-12, String(cost));
  });

  it('uses peak prices outside UTC 00:00-16:00 and supports flash', () => {
    const peak = calculateEstimatedCostUsd('deepseek-v4-pro', proUsage, new Date('2026-12-29T16:00:00Z'), {});
    assert.ok(peak !== null);
    assert.ok(Math.abs(peak - 0.0025344) < 1e-12, String(peak));
    const flash = calculateEstimatedCostUsd('deepseek-v4-flash', {
      prompt_tokens: 3_000_000,
      completion_tokens: 1_000_000,
      total_tokens: 4_000_000,
      prompt_cache_hit_tokens: 1_000_000,
      prompt_cache_miss_tokens: 2_000_000,
    }, new Date('2026-12-29T00:00:00Z'), {});
    assert.ok(flash !== null);
    assert.ok(Math.abs(flash - 0.903) < 1e-12, String(flash));
  });

  it('allows per-price environment overrides and returns null for unknown models', () => {
    const overridden = calculateEstimatedCostUsd('deepseek-v4-pro', {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      total_tokens: 1_000_000,
      prompt_cache_hit_tokens: 1_000_000,
      prompt_cache_miss_tokens: 0,
    }, new Date('2026-12-29T08:00:00Z'), { LLM_PRICE_PRO_CACHE_HIT_OFF_PEAK: '1' });
    assert.equal(overridden, 1);
    assert.equal(calculateEstimatedCostUsd('some-other-model', proUsage, new Date(), {}), null);
  });
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-usage-test-'));
const usageFile = path.join(tmpDir, 'llm-usage.jsonl');
process.env.LLM_USAGE_FILE = usageFile;
process.env.LLM_API_KEY = 'test-key-never-used';
const originalPost = axios.post;
const llm = require('./llm') as typeof import('./llm');

async function flushUsageWrite(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    if (fs.existsSync(usageFile) && fs.readFileSync(usageFile, 'utf-8').trim().length > 0) return;
    await new Promise(resolve => setImmediate(resolve));
  }
}

after(() => {
  axios.post = originalPost;
  delete process.env.LLM_USAGE_FILE;
  delete process.env.LLM_API_KEY;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('LLM usage JSONL', () => {
  it('appends complete records without exposing credentials', async () => {
    const file = path.join(tmpDir, 'direct.jsonl');
    const options = {
      filePath: file,
      model: 'deepseek-v4-flash',
      source: 'unit-test',
      usage: proUsage,
      now: new Date('2026-12-29T08:00:00Z'),
      env: {},
    };
    await writeLlmUsage(options);
    await writeLlmUsage(options);
    const lines = fs.readFileSync(file, 'utf-8').trim().split('\n');
    assert.equal(lines.length, 2);
    const record = JSON.parse(lines[0]);
    assert.equal(record.timestamp, '2026-12-29T08:00:00.000Z');
    assert.equal(record.model, 'deepseek-v4-flash');
    assert.equal(record.source, 'unit-test');
    assert.equal(record.promptTokens, 1000);
    assert.equal(record.cacheHitTokens, 600);
    assert.equal(record.cacheMissTokens, 400);
    assert.equal(record.completionTokens, 500);
    assert.equal(record.totalTokens, 1500);
    assert.equal(record.billingPeriod, 'off-peak');
    assert.ok(!lines[0].includes('test-key-never-used'));
  });

  it('records non-stream response usage and caller source', async () => {
    axios.post = (async () => ({
      data: {
        choices: [{ message: { content: '译文' } }],
        usage: proUsage,
      },
    })) as typeof axios.post;
    const result = await llm.chat([{ role: 'user', content: 'translate' }], { source: 'translate-test' });
    assert.equal(result, '译文');
    await flushUsageWrite();
    assert.ok(fs.existsSync(usageFile), 'non-stream usage JSONL was written');
    const record = JSON.parse(fs.readFileSync(usageFile, 'utf-8').trim().split('\n')[0]);
    assert.equal(record.source, 'translate-test');
    assert.equal(record.promptTokens, 1000);
    assert.equal(record.completionTokens, 500);
  });

  it('reads SSE usage chunks instead of estimating streamed tokens', async () => {
    fs.rmSync(usageFile, { force: true });
    let requestBody: { stream_options?: { include_usage?: boolean } } = {};
    axios.post = (async (_url: string, body: typeof requestBody) => {
      requestBody = body;
      return {
        data: Readable.from([
          'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
          `data: {"choices":[],"usage":${JSON.stringify(proUsage)}}\n\n`,
          'data: [DONE]\n\n',
        ]),
      };
    }) as typeof axios.post;
    let output = '';
    for await (const piece of llm.chatStream([{ role: 'user', content: 'stream test' }], { source: 'stream-test' })) {
      output += piece;
    }
    assert.equal(output, '你好');
    assert.equal(requestBody.stream_options?.include_usage, true);
    await flushUsageWrite();
    assert.ok(fs.existsSync(usageFile), 'stream usage JSONL was written');
    const record = JSON.parse(fs.readFileSync(usageFile, 'utf-8').trim());
    assert.equal(record.source, 'stream-test');
    assert.equal(record.promptTokens, 1000);
    assert.equal(record.completionTokens, 500);
  });
});
