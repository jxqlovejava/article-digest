import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { Readable } from 'stream';

const originalPost = axios.post;
process.env.LLM_API_KEY = 'test-key-never-used';
const llm = require('./llm') as typeof import('./llm');

after(() => {
  axios.post = originalPost;
  delete process.env.LLM_API_KEY;
});

describe('streaming LLM insufficient-balance circuit breaker', () => {
  it('activates the global cooldown for an SSE error payload', async () => {
    let httpCalls = 0;
    axios.post = (async () => {
      httpCalls++;
      return {
        data: Readable.from([
          'data: {"error":{"code":"insufficient_balance","message":"Insufficient Balance"}}\n\n',
        ]),
      };
    }) as typeof axios.post;

    await assert.rejects(async () => {
      for await (const _piece of llm.chatStream([{ role: 'user', content: 'stream' }], { source: 'stream-circuit-test' })) {
        // The error must abort consumption.
      }
    });
    assert.equal(httpCalls, 1);
    assert.equal(llm.isLlmEnabled(), false);
  });
});
