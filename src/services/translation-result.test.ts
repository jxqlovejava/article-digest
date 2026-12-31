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
  it('short-circuits unchanged drafts without critique/revise and completes all batches', async () => {
    let calls = 0;
    llm.chat = async messages => {
      calls++;
      // Draft user message is raw text; critique/revise user messages start with 【原文】.
      if (messages[1].content.startsWith('【原文】')) return '完全不同的中文改写';
      return messages[1].content;
    };
    const input = [
      'First English paragraph that should remain unchanged.',
      'Second English paragraph that should remain unchanged.',
      'Third English paragraph that should remain unchanged.',
      'Fourth English paragraph that should remain unchanged.',
    ].map(paragraph => paragraph.padEnd(1400, ' x')).join('\n\n');

    const result = await translate.translateMarkdown(input);

    assert.deepEqual(result, { text: input, translated: false, status: 'unchanged' });
    assert.equal(calls, 4, 'unchanged drafts skip critique/revise, one draft call per batch');
  });

  it('short-circuits a single unchanged draft even when critique would rewrite it', async () => {
    let calls = 0;
    llm.chat = async messages => {
      calls++;
      return calls === 1 ? messages[1].content : '完全不同的中文改写结果';
    };
    const input = 'This short English sentence stays identical.';

    const result = await translate.translateMarkdown(input);

    assert.deepEqual(result, { text: input, translated: false, status: 'unchanged' });
    assert.equal(calls, 1);
  });

  it('treats a whitespace-only draft as failed and skips critique/revise', async () => {
    let calls = 0;
    llm.chat = async messages => {
      calls++;
      // Draft is blank; critique/revise would return non-empty garbage if called.
      return messages[1].content.startsWith('【原文】') ? '无问题' : '   \n\t ';
    };
    const input = [
      'First English paragraph for blank draft handling.',
      'Second English paragraph for blank draft handling.',
      'Third English paragraph for blank draft handling.',
      'Fourth English paragraph for blank draft handling.',
    ].map(paragraph => paragraph.padEnd(1400, ' y')).join('\n\n');

    const result = await translate.translateMarkdown(input);

    assert.deepEqual(result, { text: input, translated: false, status: 'failed' });
    assert.equal(calls, 3, 'each blank draft fails in one call and early exit triggers after three');
  });

  it('stops remaining translation batches promptly once isLlmEnabled turns false', async () => {
    let calls = 0;
    let enabled = true;
    llm.isLlmEnabled = () => enabled;
    llm.chat = async () => {
      calls++;
      enabled = false; // simulate 402 billing cooldown tripped during batch 1
      throw new Error('LLM insufficient balance; requests paused for 24h');
    };
    const input = [
      'First English paragraph before billing cooldown.',
      'Second English paragraph before billing cooldown.',
      'Third English paragraph before billing cooldown.',
      'Fourth English paragraph before billing cooldown.',
    ].map(paragraph => paragraph.padEnd(1400, ' z')).join('\n\n');

    const result = await translate.translateMarkdown(input);

    assert.deepEqual(result, { text: input, translated: false, status: 'failed' });
    assert.equal(calls, 1, 'batches after the 402 cooldown must not call the LLM');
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
