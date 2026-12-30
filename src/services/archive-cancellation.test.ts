import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import type { FetchedTweet } from './fetcher';
import { KeyedSingleFlight, withTimeout } from '../utils/async';

describe('cancellable archive tasks', () => {
  it('withTimeout aborts the underlying task factory instead of only racing it', async () => {
    let observedSignal: AbortSignal | undefined;
    await assert.rejects(
      withTimeout(signal => new Promise<void>((_resolve, reject) => {
        observedSignal = signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }), 15, 'fetch test'),
      /fetch test timed out/,
    );
    assert.equal(observedSignal?.aborted, true);
  });

  it('single-flight does not restart a tweet ID while its first task is pending', async () => {
    const flights = new KeyedSingleFlight();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = flights.run('42', async () => {
      calls++;
      await gate;
      return 'saved';
    });
    const duplicate = await flights.run('42', async () => {
      calls++;
      return 'duplicate';
    });
    assert.deepEqual(duplicate, { started: false });
    assert.equal(calls, 1);
    release();
    assert.deepEqual(await first, { started: true, value: 'saved' });
  });
});

const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-cancellation-test-'));
process.chdir(tmpDir);
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');
process.env.USE_PROXY = '0';
delete process.env.LLM_API_KEY;
const search = require('./search') as typeof import('./search');
search.generateEmbedding = async () => {};
const renderer = require('./renderer') as typeof import('./renderer');

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('archive abort propagation', () => {
  it('passes the caller signal into media axios requests', async () => {
    const originalGet = axios.get;
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    axios.get = (async (_url: string, config: { signal?: AbortSignal }) => {
      observedSignal = config.signal;
      throw new Error('Not a media file: cancelled test response');
    }) as typeof axios.get;
    try {
      await assert.rejects(
        renderer.downloadFile('https://example.com/video.mp4', path.join(tmpDir, 'video.mp4'), undefined, controller.signal),
        /Not a media file/,
      );
      assert.equal(observedSignal, controller.signal);
    } finally {
      axios.get = originalGet;
    }
  });

  it('does not ghost-save an article when its save signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('save timed out'));
    const tweet: FetchedTweet = {
      id: '4201',
      url: 'https://x.com/author/status/4201',
      text: '取消后不应落盘的中文正文',
      title: '取消后不应落盘',
      author: { name: 'author', screen_name: 'author', avatar_url: '' },
      created_at: 'Mon Nov 30 01:00:00 +0000 2026',
      created_timestamp: 1796000400,
      likes: 0,
      retweets: 0,
      replies: 0,
      sourceType: 'twitter',
      media: { photos: [], videos: [] },
    };
    await assert.rejects(renderer.saveTweet(tweet, { signal: controller.signal }), /save timed out/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'data', 'articles', 'author_4201.html')), false);
  });
});
