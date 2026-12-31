import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

const originalApiKey = process.env.LLM_API_KEY;
const originalPost = axios.post;
process.env.LLM_API_KEY = 'test-key-never-used';
const llm = require('./llm') as typeof import('./llm');

after(() => {
  axios.post = originalPost;
  if (originalApiKey === undefined) delete process.env.LLM_API_KEY;
  else process.env.LLM_API_KEY = originalApiKey;
});

describe('LLM insufficient-balance circuit breaker', () => {
  it('stops retries and short-circuits later calls after a 402 response', async () => {
    let httpCalls = 0;
    axios.post = (async () => {
      httpCalls++;
      const error = new Error('Request failed with status code 402') as Error & {
        response?: { status: number; data: unknown };
      };
      error.response = { status: 402, data: { error: { code: 'insufficient_balance' } } };
      throw error;
    }) as typeof axios.post;

    await assert.rejects(llm.chat([{ role: 'user', content: 'test' }], { source: 'circuit-test' }));
    assert.equal(httpCalls, 1, '402 is not transient and must not be retried');
    assert.equal(llm.isLlmEnabled(), false, 'billing cooldown disables background LLM scans');

    await assert.rejects(llm.chat([{ role: 'user', content: 'must not reach HTTP' }], { source: 'circuit-test' }));
    assert.equal(httpCalls, 1, 'cooldown short-circuits without another HTTP request');
  });
});
