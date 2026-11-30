import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FetchedTweet } from './fetcher';

const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-visibility-test-'));
process.chdir(tmpDir);
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');
process.env.USE_PROXY = '0';
delete process.env.LLM_API_KEY;

const search = require('./search') as typeof import('./search');
// Embeddings download a model; keep the real FTS index but stub this slow side effect.
search.generateEmbedding = async () => {};

const tweetsById = new Map<string, FetchedTweet>();
let likedUrls: string[] = [];
let requestedLikeCount = 0;
const fetcher = require('./fetcher') as typeof import('./fetcher');
fetcher.fetchTweet = async (parsed) => {
  const tweet = tweetsById.get(parsed.tweetId);
  if (!tweet) throw new Error(`Unexpected fetch: ${parsed.tweetId}`);
  return tweet;
};
fetcher.fetchBookmarks = async () => [];
fetcher.fetchLikes = async (count = 30) => {
  requestedLikeCount = count;
  return likedUrls;
};

const renderer = require('./renderer') as typeof import('./renderer');
const { createServer } = require('../server') as typeof import('../server');

function makeTweet(id: string, handle: string, text: string): FetchedTweet {
  const tweet: FetchedTweet = {
    id,
    url: `https://x.com/${handle}/status/${id}`,
    text,
    title: text.split('\n')[0].substring(0, 80),
    author: { name: handle, screen_name: handle, avatar_url: '' },
    created_at: 'Mon Nov 30 01:00:00 +0000 2026',
    created_timestamp: 1796000400,
    likes: 1,
    retweets: 0,
    replies: 0,
    sourceType: 'twitter',
    media: { photos: [], videos: [] },
  };
  tweetsById.set(id, tweet);
  return tweet;
}

const embedded = makeTweet('2001', 'embedded_author', '隐藏子文章恢复可见测试正文');
const otherEmbedded = makeTweet('2002', 'other_author', '另一篇隐藏引用正文');
const main = makeTweet(
  '2000',
  'main_author',
  `主文章引用两篇推文\n\n${embedded.url}\n\n${otherEmbedded.url}`,
);

function createServerWithoutBackgroundTimers() {
  const originalSetInterval = global.setInterval;
  const originalSetTimeout = global.setTimeout;
  global.setInterval = (() => ({ unref() {} })) as unknown as typeof setInterval;
  global.setTimeout = (() => ({ unref() {} })) as unknown as typeof setTimeout;
  try {
    return createServer();
  } finally {
    global.setInterval = originalSetInterval;
    global.setTimeout = originalSetTimeout;
  }
}

describe('X sync visibility recovery', () => {
  before(async () => {
    await renderer.saveTweet(main);
    const embeddedMeta = renderer.loadMeta().find(m => m.tweetUrl === embedded.url);
    assert.strictEqual(embeddedMeta?.hidden, true, 'embedded articles start hidden');
    assert.ok(
      !renderer.getVisibleArticlesPage(0, 60).items.some(m => m.tweetUrl === embedded.url),
      'hidden embedded articles stay off the index',
    );
  });

  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('re-archives a hidden liked article and reads a 100-like recovery window', async () => {
    likedUrls = [embedded.url];
    const app = createServerWithoutBackgroundTimers();
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));

    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/sync-bookmarks`, {
        method: 'POST',
      });
      const body = await response.json();

      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.added, 1, 'the hidden liked article must not be skipped as already visible');
      assert.strictEqual(requestedLikeCount, 100);

      const saved = renderer.loadMeta().find(m => m.tweetUrl === embedded.url);
      assert.ok(saved && !saved.hidden, 'a top-level save must clear inherited hidden state');
      assert.ok(
        renderer.getVisibleArticlesPage(0, 60).items.some(m => m.tweetUrl === embedded.url),
        'the recovered article must appear on the index',
      );
      assert.ok(
        search.keywordSearch('隐藏子文章恢复可见').includes(saved?.fileName || ''),
        'the recovered article must be searchable',
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(err => err ? reject(err) : resolve());
      });
    }
  });
});
