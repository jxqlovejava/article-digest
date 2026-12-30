import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FetchedTweet } from './fetcher';
import { extractTweetStatusId } from '../utils/url';

describe('tweet status identity', () => {
  it('treats canonical, i/status and mobile URLs as the same numeric status', () => {
    const id = '2092999999999999999';
    assert.equal(extractTweetStatusId(`https://x.com/some_author/status/${id}`), id);
    assert.equal(extractTweetStatusId(`https://x.com/i/status/${id}`), id);
    assert.equal(extractTweetStatusId(`https://mobile.twitter.com/i/status/${id}?s=20`), id);
    assert.equal(extractTweetStatusId('https://example.com/not-a-tweet'), null);
  });
});

const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweet-identity-test-'));
process.chdir(tmpDir);
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');
process.env.USE_PROXY = '0';
delete process.env.LLM_API_KEY;

const search = require('./search') as typeof import('./search');
search.generateEmbedding = async () => {};

const tweetsById = new Map<string, FetchedTweet>();
const fetchCounts = new Map<string, number>();
let likedUrls: string[] = [];
const fetcher = require('./fetcher') as typeof import('./fetcher');
fetcher.fetchTweet = async parsed => {
  fetchCounts.set(parsed.tweetId, (fetchCounts.get(parsed.tweetId) || 0) + 1);
  const tweet = tweetsById.get(parsed.tweetId);
  if (!tweet) throw new Error(`Unexpected fetch: ${parsed.tweetId}`);
  return tweet;
};
fetcher.fetchBookmarks = async () => [];
fetcher.fetchLikes = async () => likedUrls;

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

describe('URL-independent tweet deduplication', () => {
  before(async () => {
    const existing = makeTweet('3101', 'existing_author', '已经归档的 canonical 子文章');
    const incoming = makeTweet('3102', 'incoming_author', '尚未归档的另一篇子文章');
    const main = makeTweet(
      '3100',
      'main_author',
      `主文包含两个 i/status 引用\n\nhttps://x.com/i/status/${existing.id}\n\nhttps://x.com/i/status/${incoming.id}`,
    );
    await renderer.saveTweet(existing);
    fetchCounts.clear();
    await renderer.saveTweet(main);
  });

  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('autoArchive skips an existing canonical article referenced through i/status', () => {
    assert.equal(fetchCounts.get('3101') || 0, 0, 'existing status must not be fetched again');
    assert.equal(fetchCounts.get('3102') || 0, 1, 'new status is archived once');
    assert.equal(renderer.loadMeta().filter(m => m.tweetUrl.endsWith('/3101')).length, 1);
  });

  it('sync skips an i/status like when the canonical article is already visible', async () => {
    likedUrls = ['https://x.com/i/status/3101'];
    fetchCounts.clear();
    const app = createServerWithoutBackgroundTimers();
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/sync-bookmarks`, { method: 'POST' });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.added, 0);
      assert.equal(fetchCounts.get('3101') || 0, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });
});
