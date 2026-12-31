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

describe('Kimi k3.2-flash request compatibility', () => {
  it('uses the required temperature and thinking mode for non-stream requests', async () => {
    let requestBody: Record<string, unknown> | undefined;
    axios.post = (async (_url: string, body: Record<string, unknown>) => {
      requestBody = body;
      return {
        data: {
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 0,
          model: 'k3.2-flash',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: 'OK', reasoning_content: 'reasoning' },
            finish_reason: 'stop',
          }],
        },
      };
    }) as typeof axios.post;

    const result = await llm.chat(
      [{ role: 'user', content: 'Reply exactly: OK' }],
      { model: 'k3.2-flash', temperature: 0.3, source: 'kimi-test' }
    );

    assert.equal(result, 'OK');
    assert.equal(requestBody?.temperature, 1);
    assert.deepEqual(requestBody?.thinking, { type: 'enabled' });
  });

  it('keeps DeepSeek temperature and thinking defaults unchanged', async () => {
    let requestBody: Record<string, unknown> | undefined;
    axios.post = (async (_url: string, body: Record<string, unknown>) => {
      requestBody = body;
      return {
        data: {
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 0,
          model: 'deepseek-v4-flash',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: 'OK' },
            finish_reason: 'stop',
          }],
        },
      };
    }) as typeof axios.post;

    const result = await llm.chat(
      [{ role: 'user', content: 'Reply exactly: OK' }],
      { model: 'deepseek-v4-flash', source: 'kimi-test' }
    );

    assert.equal(result, 'OK');
    assert.equal(requestBody?.temperature, 0.3);
    assert.deepEqual(requestBody?.thinking, { type: 'disabled' });
  });

  it('preserves the DeepSeek reasoning fallback for truncated responses', async () => {
    axios.post = (async () => ({
      data: {
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 0,
        model: 'deepseek-v4-flash',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '', reasoning_content: 'unfinished reasoning' },
          finish_reason: 'length',
        }],
      },
    })) as typeof axios.post;

    const result = await llm.chat(
      [{ role: 'user', content: 'Write a detailed explanation.' }],
      { model: 'deepseek-v4-flash', maxTokens: 16, source: 'kimi-test' }
    );

    assert.equal(result, 'unfinished reasoning');
  });

  it('rejects a reasoning-only response instead of returning it as article content', async () => {
    axios.post = (async () => ({
      data: {
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 0,
        model: 'k3.2-flash',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '', reasoning_content: 'unfinished reasoning' },
          finish_reason: 'length',
        }],
      },
    })) as typeof axios.post;

    await assert.rejects(
      llm.chat(
        [{ role: 'user', content: 'Write a detailed explanation.' }],
        { model: 'k3.2-flash', maxTokens: 16, source: 'kimi-test' }
      ),
      /Empty response from LLM/
    );
  });

  it('uses the required temperature and thinking mode for stream requests', async () => {
    let requestBody: Record<string, unknown> | undefined;
    axios.post = (async (_url: string, body: Record<string, unknown>) => {
      requestBody = body;
      return {
        data: Readable.from([
          'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":0,"model":"k3.2-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      };
    }) as typeof axios.post;

    let result = '';
    for await (const piece of llm.chatStream(
      [{ role: 'user', content: 'Reply exactly: OK' }],
      { model: 'k3.2-flash', temperature: 0.3, source: 'kimi-test' }
    )) {
      result += piece;
    }

    assert.equal(result, 'OK');
    assert.equal(requestBody?.temperature, 1);
    assert.deepEqual(requestBody?.thinking, { type: 'enabled' });
  });
});
