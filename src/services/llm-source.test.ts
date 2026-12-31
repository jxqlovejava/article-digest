import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { Readable } from 'stream';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-source-test-'));
const usageFile = path.join(tmpDir, 'llm-usage.jsonl');
process.env.LLM_USAGE_FILE = usageFile;
process.env.LLM_API_KEY = 'test-key-never-used';
delete process.env.HTTPS_PROXY;
delete process.env.HTTP_PROXY;

const originalPost = axios.post;
const llm = require('./llm') as typeof import('./llm');
const { writeLlmUsage } = require('./llm-usage') as typeof import('./llm-usage');

let httpCalls = 0;

after(() => {
  axios.post = originalPost;
  delete process.env.LLM_USAGE_FILE;
  delete process.env.LLM_API_KEY;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function consumeStream(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const piece of stream) out += piece;
  return out;
}

async function readUsageRecords(): Promise<Array<Record<string, unknown>>> {
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(usageFile)) {
      const lines = fs.readFileSync(usageFile, 'utf-8').trim().split('\n').filter(Boolean);
      // Allow async appendFile promises to settle between checks.
      await new Promise(resolve => setImmediate(resolve));
      if (lines.length >= 3) {
        return lines.map(line => JSON.parse(line) as Record<string, unknown>);
      }
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('timed out waiting for llm-usage.jsonl records');
}

const messages = [{ role: 'user' as const, content: 'Say OK' }];

describe('LLM call source enforcement', () => {
  it('rejects chat without a non-empty source before any HTTP request', async () => {
    httpCalls = 0;
    axios.post = (async () => {
      httpCalls++;
      throw new Error('unexpected HTTP');
    }) as typeof axios.post;

    for (const opts of [undefined, {}, { source: '' }, { source: '   ' }]) {
      await assert.rejects(
        (llm.chat as any)(messages, opts),
        /source/i,
      );
    }
    await assert.rejects((llm.chat as any)(messages), /source/i);
    assert.equal(httpCalls, 0);
  });

  it('rejects chatWithJson and chatStream without a non-empty source before any HTTP request', async () => {
    httpCalls = 0;
    axios.post = (async () => {
      httpCalls++;
      throw new Error('unexpected HTTP');
    }) as typeof axios.post;

    await assert.rejects((llm.chatWithJson as any)(messages), /source/i);
    await assert.rejects((llm.chatWithJson as any)(messages, { source: '' }), /source/i);
    await assert.rejects(
      consumeStream((llm.chatStream as any)(messages)),
      /source/i,
    );
    await assert.rejects(
      consumeStream((llm.chatStream as any)(messages, { source: '  ' })),
      /source/i,
    );
    assert.equal(httpCalls, 0);
  });

  it('rejects writeLlmUsage without source and never writes an unknown-source row', async () => {
    const directFile = path.join(tmpDir, 'direct-missing.jsonl');
    await assert.rejects(
      (writeLlmUsage as any)({
        filePath: directFile,
        model: 'deepseek-v4-flash',
        usage: { total_tokens: 5 },
      }),
      /source/i,
    );
    await assert.rejects(
      (writeLlmUsage as any)({
        filePath: directFile,
        model: 'deepseek-v4-flash',
        source: '  ',
        usage: { total_tokens: 5 },
      }),
      /source/i,
    );
    assert.equal(fs.existsSync(directFile), false);
  });

  it('records the exact caller source for chat, chatStream and chatWithJson', async () => {
    axios.post = (async (_url: string, body: { stream?: boolean }) => {
      httpCalls++;
      if (body.stream) {
        return {
          data: Readable.from([
            'data: {"choices":[{"delta":{"content":"流式OK"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}\n\n',
            'data: [DONE]\n\n',
          ]),
        };
      }
      return {
        data: {
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        },
      };
    }) as typeof axios.post;

    assert.equal(await llm.chat(messages, { source: 'test-chat' }), '{"ok":true}');
    assert.equal(
      await consumeStream(llm.chatStream(messages, { source: 'test-stream' })),
      '流式OK',
    );
    assert.deepEqual(await llm.chatWithJson(messages, { source: 'test-json' }), { ok: true });
    assert.ok(httpCalls >= 3);

    const records = await readUsageRecords();
    const sources = records.map(r => r.source);
    for (const expected of ['test-chat', 'test-stream', 'test-json']) {
      assert.ok(sources.includes(expected), `expected source ${expected} in ${JSON.stringify(sources)}`);
    }
    assert.ok(!sources.includes('unknown'), `unknown source must never be written: ${JSON.stringify(sources)}`);
  });
});
