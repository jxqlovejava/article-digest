import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FetchedTweet } from './fetcher';
import {
  shouldAttemptTranslation,
  translationSourceFingerprint,
} from '../utils/translation-policy';

describe('translation attempt policy', () => {
  it('keys the persistent fingerprint to source content, not rendered HTML patches', () => {
    const first = translationSourceFingerprint('English body', 'English title');
    assert.equal(first, translationSourceFingerprint('English body', 'English title'));
    assert.notEqual(first, translationSourceFingerprint('English body changed', 'English title'));
    assert.notEqual(first, translationSourceFingerprint('English body', 'English title changed'));
  });

  it('cools down unchanged no-change input for 24h but retries changed input immediately', () => {
    const now = 1_800_000_000;
    const fingerprint = translationSourceFingerprint('body', 'title');
    const meta = {
      translationSourceFingerprint: fingerprint,
      translationAttemptedAt: now - 3600,
      translationLastStatus: 'no-change' as const,
    };
    assert.equal(shouldAttemptTranslation(meta, fingerprint, now), false);
    assert.equal(shouldAttemptTranslation(meta, fingerprint, now + 22 * 3600), false);
    assert.equal(shouldAttemptTranslation(meta, fingerprint, now + 25 * 3600), true);
    assert.equal(shouldAttemptTranslation(meta, translationSourceFingerprint('new body', 'title'), now), true);
  });

  it('uses a short retry backoff for a first transient failure instead of a 24h no-change cooldown', () => {
    const now = 1_800_000_000;
    const fingerprint = translationSourceFingerprint('body', 'title');
    const meta = {
      translationSourceFingerprint: fingerprint,
      translationAttemptedAt: now,
      translationLastStatus: 'failed' as const,
    };
    assert.equal(shouldAttemptTranslation(meta, fingerprint, now + 60), false);
    assert.equal(shouldAttemptTranslation(meta, fingerprint, now + 6 * 60), true);
  });

  it('backs repeated failures off exponentially and caps them at 24h', () => {
    const now = 1_800_000_000;
    const fingerprint = translationSourceFingerprint('body', 'title');
    const meta = (translationFailureCount: number) => ({
      translationSourceFingerprint: fingerprint,
      translationAttemptedAt: now,
      translationLastStatus: 'failed' as const,
      translationFailureCount,
    });
    assert.equal(shouldAttemptTranslation(meta(2), fingerprint, now + 29 * 60), false);
    assert.equal(shouldAttemptTranslation(meta(2), fingerprint, now + 31 * 60), true);
    assert.equal(shouldAttemptTranslation(meta(3), fingerprint, now + 119 * 60), false);
    assert.equal(shouldAttemptTranslation(meta(3), fingerprint, now + 121 * 60), true);
    assert.equal(shouldAttemptTranslation(meta(4), fingerprint, now + 23 * 3600), false);
    assert.equal(shouldAttemptTranslation(meta(4), fingerprint, now + 25 * 3600), true);
    assert.equal(shouldAttemptTranslation(meta(20), fingerprint, now + 23 * 3600), false);
  });

  it('retries changed source immediately even when previous attempts failed repeatedly', () => {
    const now = 1_800_000_000;
    const fingerprint = translationSourceFingerprint('body', 'title');
    assert.equal(shouldAttemptTranslation({
      translationSourceFingerprint: fingerprint,
      translationAttemptedAt: now,
      translationLastStatus: 'failed',
      translationFailureCount: 20,
    }, translationSourceFingerprint('new body', 'title'), now + 1), true);
  });

  it('permanently stops retrying unchanged source after five consecutive failures', () => {
    const now = 1_800_000_000;
    const fingerprint = translationSourceFingerprint('body', 'title');
    const failedMeta = (count: number) => ({
      translationSourceFingerprint: fingerprint,
      translationAttemptedAt: now,
      translationLastStatus: 'failed' as const,
      translationFailureCount: count,
    });
    assert.equal(shouldAttemptTranslation(failedMeta(4), fingerprint, now + 25 * 3600), true);
    assert.equal(shouldAttemptTranslation(failedMeta(5), fingerprint, now + 25 * 3600), false);
    assert.equal(shouldAttemptTranslation(failedMeta(5), fingerprint, now + 40 * 86400), false);
    assert.equal(
      shouldAttemptTranslation(failedMeta(5), translationSourceFingerprint('new body', 'title'), now + 1),
      true,
      'source change still bypasses the permanent failure cap',
    );
  });
});

const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'translation-dedup-test-'));
process.chdir(tmpDir);
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');
process.env.USE_PROXY = '0';
process.env.LLM_API_KEY = 'test-key-never-used';

const search = require('./search') as typeof import('./search');
search.generateEmbedding = async () => {};
const opinions = require('./opinions') as typeof import('./opinions');
opinions.extractOpinions = async () => [];
const summary = require('./summary') as typeof import('./summary');
const topics = require('./topics') as typeof import('./topics');
const translate = require('./translate') as typeof import('./translate');
let summaryCalls = 0;
let topicCalls = 0;
summary.generateArticleSummary = async () => {
  summaryCalls++;
  return '测试摘要';
};
topics.assignArticleTopics = async () => {
  topicCalls++;
  return [];
};

const renderer = require('./renderer') as typeof import('./renderer');
let translatorCalls = 0;
let releaseTranslation: (() => void) | undefined;
let translationGate: Promise<void> | undefined;
translate.translateMarkdown = async text => {
  translatorCalls++;
  if (translationGate) await translationGate;
  return text.startsWith('【0】')
    ? { text, translated: true, status: 'translated' as const }
    : { text, translated: false, status: 'unchanged' as const };
};

function makeEnglishTweet(): FetchedTweet {
  return {
    id: '5301',
    url: 'https://x.com/author/status/5301',
    text: 'This is a sufficiently long English article body for translation deduplication testing.',
    title: 'English article title',
    author: { name: 'author', screen_name: 'author', avatar_url: '' },
    created_at: 'Mon Nov 30 01:00:00 +0000 2026',
    created_timestamp: 1796000400,
    likes: 0,
    retweets: 0,
    replies: 0,
    sourceType: 'wechat',
    media: { photos: [], videos: [] },
  };
}

describe('renderer translation deduplication', () => {
  before(async () => {
    await renderer.saveTweet(makeEnglishTweet());
    await new Promise(resolve => setImmediate(resolve));
    summaryCalls = 0;
    topicCalls = 0;
    translatorCalls = 0;
  });

  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('shares one in-flight promise per HTML file and persists a no-change cooldown', async () => {
    translationGate = new Promise<void>(resolve => { releaseTranslation = resolve; });
    const first = renderer.translateArticleContent('author_5301.html');
    const duplicate = renderer.translateArticleContent('author_5301.html');
    assert.strictEqual(duplicate, first, 'save trigger and compensation scan share the same promise');
    releaseTranslation?.();
    await first;

    const callsAfterFirst = translatorCalls;
    assert.ok(callsAfterFirst > 0, 'the real translation path was exercised');
    assert.equal(summaryCalls, 0, 'no-change must not regenerate summary');
    assert.equal(topicCalls, 0, 'no-change must not reassign topics');

    const entry = renderer.loadMeta().find(m => m.fileName === 'author_5301.html');
    assert.equal(entry?.translationLastStatus, 'no-change');
    assert.ok(entry?.translationSourceFingerprint);
    assert.ok(entry?.translationAttemptedAt);
    assert.ok(entry?.titleTranslateAttemptedAt, 'existing title-only cooldown remains intact');

    await renderer.translateArticleContent('author_5301.html');
    assert.equal(translatorCalls, callsAfterFirst, 'same source inside cooldown makes no LLM calls');
    assert.equal(summaryCalls, 0);
    assert.equal(topicCalls, 0);
  });

  it('keeps the cooldown when the title changes but the body stays untranslated', async () => {
    const fileName = 'author_5304.html';
    await renderer.saveTweet({
      ...makeEnglishTweet(),
      id: '5304',
      url: 'https://x.com/author/status/5304',
    });
    const defaultTranslator = translate.translateMarkdown;
    translate.translateMarkdown = async text => {
      translatorCalls++;
      return text.startsWith('【0】')
        ? { text, translated: true, status: 'translated' as const }
        : { text: '中文标题', translated: true, status: 'translated' as const };
    };
    try {
      translatorCalls = 0;
      await renderer.translateArticleContent(fileName);
      const callsAfterFirst = translatorCalls;
      assert.ok(callsAfterFirst > 0);
      assert.equal(renderer.loadMeta().find(m => m.fileName === fileName)?.title, '中文标题');

      await renderer.translateArticleContent(fileName);
      assert.equal(translatorCalls, callsAfterFirst, 'translated title must not change the source fingerprint');
    } finally {
      translate.translateMarkdown = defaultTranslator;
    }
  });

  async function createManualEnglishArticle(id: string): Promise<string> {
    const fileName = `author_${id}.html`;
    await renderer.saveTweet({
      ...makeEnglishTweet(),
      id,
      url: `https://x.com/author/status/${id}`,
      text: '这是一篇完整的中文正文，保存时不会触发自动翻译。内容足够长，用于构造补偿扫描测试数据。',
      title: '中文标题',
      sourceType: 'twitter',
    });
    const articlePath = path.join(renderer.getArticlesDir(), fileName);
    const html = fs.readFileSync(articlePath, 'utf-8')
      .replace(/<h1 class="article-title">[\s\S]*?<\/h1>/, '<h1 class="article-title">English article title</h1>')
      .replace(
        /(<div class="article-content">)[\s\S]*?(<\/div>\s*<div class="article-footer")/,
        '$1<p>This is a sufficiently long English article body for retry policy testing.</p>$2',
      );
    fs.writeFileSync(articlePath, html, 'utf-8');
    return fileName;
  }

  it('persists failure counts and resets them after a successful unchanged attempt', async () => {
    const fileName = await createManualEnglishArticle('5501');
    const defaultTranslator = translate.translateMarkdown;
    try {
      translate.translateMarkdown = async () => {
        translatorCalls++;
        throw new Error('network unavailable');
      };
      translatorCalls = 0;
      await renderer.translateArticleContent(fileName);

      let entry = renderer.loadMeta().find(m => m.fileName === fileName);
      assert.equal(entry?.translationLastStatus, 'failed');
      assert.equal(entry?.translationFailureCount, 1);
      assert.equal(translatorCalls, 2, 'one body attempt and one title attempt, without another immediate body retry');

      const articlePath = path.join(renderer.getArticlesDir(), fileName);
      const html = fs.readFileSync(articlePath, 'utf-8');
      fs.writeFileSync(articlePath, html.replace('retry policy testing', 'changed retry policy testing'), 'utf-8');
      translate.translateMarkdown = async text => {
        translatorCalls++;
        return { text, translated: false, status: 'unchanged' };
      };
      await renderer.translateArticleContent(fileName);

      entry = renderer.loadMeta().find(m => m.fileName === fileName);
      assert.equal(entry?.translationLastStatus, 'no-change');
      assert.equal(entry?.translationFailureCount, 0);
      assert.equal(translatorCalls, 4, 'unchanged body is not retried immediately');
    } finally {
      translate.translateMarkdown = defaultTranslator;
    }
  });

  it('limits each scan to four real attempts without starving later candidates', async () => {
    const fileNames: string[] = [];
    for (let id = 5510; id <= 5515; id++) fileNames.push(await createManualEnglishArticle(String(id)));
    const defaultTranslator = translate.translateMarkdown;
    translate.translateMarkdown = async text => {
      translatorCalls++;
      return { text, translated: false, status: 'unchanged' };
    };
    try {
      translatorCalls = 0;
      const first = await renderer.scanUntranslatedArticles();
      assert.equal(first.scanned, 4);
      assert.equal(translatorCalls, 8, 'four articles need one unchanged body and title call each');
      assert.equal(renderer.loadMeta().filter(m => fileNames.includes(m.fileName) && m.translationAttemptedAt).length, 4);

      const second = await renderer.scanUntranslatedArticles();
      assert.equal(second.scanned, 2, 'cooling-down articles do not consume the next scan attempt budget');
      assert.equal(translatorCalls, 12);
      assert.equal(renderer.loadMeta().filter(m => fileNames.includes(m.fileName) && m.translationAttemptedAt).length, 6);
    } finally {
      translate.translateMarkdown = defaultTranslator;
    }
  });

  async function createHiddenEnglishArticle(id: string): Promise<string> {
    const fileName = `author_${id}.html`;
    await renderer.saveTweet({
      ...makeEnglishTweet(),
      id,
      url: `https://x.com/author/status/${id}`,
    });
    renderer.saveMeta(renderer.loadMeta().map(entry =>
      entry.fileName === fileName ? { ...entry, hidden: true } : entry));
    translatorCalls = 0;
    return fileName;
  }

  it('rejects direct translation of hidden embedded articles', async () => {
    const fileName = await createHiddenEnglishArticle('5302');
    await renderer.translateArticleContent(fileName);
    assert.equal(translatorCalls, 0);
  });

  it('excludes hidden embedded articles from compensation scans', async () => {
    await createHiddenEnglishArticle('5303');
    await renderer.scanUntranslatedArticles();
    assert.equal(translatorCalls, 0);
  });

  it('does not trigger translation when saving multiple embedded articles', async () => {
    const embedded = new Map(['5401', '5402'].map(id => [id, {
      ...makeEnglishTweet(),
      id,
      url: `https://x.com/embedded/status/${id}`,
      sourceType: 'twitter' as const,
      author: { name: 'embedded', screen_name: 'embedded', avatar_url: '' },
    }]));
    const fetcher = require('./fetcher') as typeof import('./fetcher');
    fetcher.fetchTweet = async parsed => {
      const tweet = embedded.get(parsed.tweetId);
      if (!tweet) throw new Error(`Unexpected fetch: ${parsed.tweetId}`);
      return tweet;
    };
    translatorCalls = 0;
    await renderer.saveTweet({
      ...makeEnglishTweet(),
      id: '5400',
      url: 'https://x.com/author/status/5400',
      text: '这是一篇已经完整写完的中文主文，用来验证保存多个内嵌文章时不会消耗翻译额度。正文包含足够的中文内容，不会被语言检测误判为外文。\n\nhttps://x.com/embedded/status/5401\n\nhttps://x.com/embedded/status/5402',
      title: '中文主文',
      sourceType: 'twitter',
    });
    assert.equal(renderer.loadMeta().filter(entry => entry.hidden).length, 4);
    assert.equal(translatorCalls, 0);
  });
});
