import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const llm = require('./llm') as typeof import('./llm');
const translate = require('./translate') as typeof import('./translate');
const originalChat = llm.chat;
const originalIsLlmEnabled = llm.isLlmEnabled;

after(() => {
  llm.chat = originalChat;
  llm.isLlmEnabled = originalIsLlmEnabled;
});

beforeEach(() => {
  llm.isLlmEnabled = () => true;
});

describe('translation result classification', () => {
  it('tells unchanged model output apart from failure and does not count it toward early exit', async () => {
    let calls = 0;
    llm.chat = async messages => {
      calls++;
      return calls % 2 === 1 ? messages[1].content : '无问题';
    };
    const input = [
      'First English paragraph that should remain unchanged.',
      'Second English paragraph that should remain unchanged.',
      'Third English paragraph that should remain unchanged.',
      'Fourth English paragraph that should remain unchanged.',
    ].map(paragraph => paragraph.padEnd(1400, ' x')).join('\n\n');

    const result = await translate.translateMarkdown(input);

    assert.deepEqual(result, { text: input, translated: false, status: 'unchanged' });
    assert.equal(calls, 8, 'all four batches complete instead of treating unchanged output as three failures');
  });

  it('reports a failed draft request as failed without calling critique', async () => {
    let calls = 0;
    llm.chat = async () => {
      calls++;
      throw new Error('network unavailable');
    };
    const input = 'An English paragraph whose translation request fails.';

    const result = await translate.translateMarkdown(input);

    assert.deepEqual(result, { text: input, translated: false, status: 'failed' });
    assert.equal(calls, 1);
  });
});
