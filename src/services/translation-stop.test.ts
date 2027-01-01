import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FetchedTweet } from './fetcher';

const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'translation-stop-test-'));
fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
fs.cpSync(path.join(originalCwd, 'prompts'), path.join(tmpDir, 'prompts'), { recursive: true });
process.chdir(tmpDir);
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');
process.env.USE_PROXY = '0';
process.env.LLM_API_KEY = 'test-key-never-used';

const search = require('./search');
search.generateEmbedding = async () => {};
const opinions = require('./opinions');
opinions.extractOpinions = async () => [];
const summary = require('./summary');
summary.generateArticleSummary = async () => null;
const topics = require('./topics');
topics.assignArticleTopics = async () => null;
const llm = require('./llm');
const originalIsLlmEnabled = llm.isLlmEnabled;
let llmEnabled = true;
llm.isLlmEnabled = () => llmEnabled;
const translate = require('./translate') as typeof import('./translate');
const originalTranslateMarkdown = translate.translateMarkdown;
const renderer = require('./renderer') as typeof import('./renderer');

function metaFor(fileName: string, title: string, extra: Record<string, unknown> = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    fileName,
    title,
    author: 'author',
    authorHandle: 'author',
    authorAvatar: '',
    tweetUrl: `https://x.com/author/status/${fileName.replace(/\D/g, '')}`,
    tweetDate: '2026-12-30',
    savedDate: '2026-12-30',
    tweetTimestamp: nowSec,
    savedTimestamp: nowSec,
    contentKey: title,
    sourceType: 'twitter' as const,
    ...extra,
  };
}

function seedEnglishArticle(fileName: string, title: string, paragraphs: string[]): void {
  const articlesDir = renderer.getArticlesDir();
  fs.mkdirSync(articlesDir, { recursive: true });
  const html = `<!doctype html><html><body><h1 class="article-title">${title}</h1><div class="article-content">${paragraphs.map(p => `<p>${p}</p>`).join('')}</div><div class="article-footer"></div></body></html>`;
  fs.writeFileSync(path.join(articlesDir, fileName), html, 'utf-8');
  const meta = renderer.loadMeta().filter(m => m.fileName !== fileName);
  meta.push(metaFor(fileName, title, { contentKey: paragraphs.join(' ').slice(0, 200) }));
  renderer.saveMeta(meta);
}

after(() => {
  llm.isLlmEnabled = originalIsLlmEnabled;
  translate.translateMarkdown = originalTranslateMarkdown;
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('permanent translation stop and LLM circuit propagation', () => {
  it('permanently stops unchanged sources after 5 failures, skips them in scans, and retries changed source', async () => {
    llmEnabled = true;
    const stoppedFiles: string[] = [];
    translate.translateMarkdown = async text => ({ text, translated: false, status: 'failed' });

    for (let i = 1; i <= 5; i++) {
      const f = `stop_${i}.html`;
      seedEnglishArticle(f, `Stopped English article ${i}`, [
        `This is the untranslated English body number ${i} for permanent stop verification.`,
      ]);
      stoppedFiles.push(f);
      await renderer.translateArticleContent(f);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    renderer.saveMeta(renderer.loadMeta().map(m =>
      stoppedFiles.includes(m.fileName)
        ? {
            ...m,
            translationLastStatus: 'failed' as const,
            translationFailureCount: 5,
            translationAttemptedAt: nowSec - 40 * 86400,
          }
        : m));

    let translatorCalls = 0;
    translate.translateMarkdown = async text => {
      translatorCalls++;
      return { text, translated: false, status: 'unchanged' as const };
    };

    assert.equal(await renderer.translateArticleContent('stop_1.html'), false);
    assert.equal(translatorCalls, 0, 'permanently stopped source makes zero LLM calls even 40 days later');

    seedEnglishArticle('fresh_a.html', 'Fresh English article A', [
      'Brand new English body A that has never been attempted and should be translated now.',
    ]);
    seedEnglishArticle('fresh_b.html', 'Fresh English article B', [
      'Brand new English body B that has never been attempted and should be translated now.',
    ]);

    const scan = await renderer.scanUntranslatedArticles();
    assert.equal(scan.scanned, 2, 'stopped articles do not consume scan attempt budget');
    assert.equal(translatorCalls, 4, 'only the two fresh articles call translator (body + title)');

    const metaAfterScan = renderer.loadMeta();
    for (const f of stoppedFiles) {
      const entry = metaAfterScan.find(m => m.fileName === f)! as unknown as Record<string, unknown>;
      assert.equal(entry.translationFailureCount, 5);
      assert.equal(entry.translationAttemptedAt, nowSec - 40 * 86400);
    }

    // Changing source text changes the fingerprint -> must retry immediately.
    const stop1Path = path.join(renderer.getArticlesDir(), 'stop_1.html');
    fs.writeFileSync(
      stop1Path,
      fs.readFileSync(stop1Path, 'utf-8').replace('permanent stop verification', 'permanent stop verification with new content'),
      'utf-8',
    );
    translatorCalls = 0;
    assert.equal(await renderer.translateArticleContent('stop_1.html'), true);
    assert.ok(translatorCalls > 0, 'changed source bypasses permanent stop');
  });

  it('stops remaining article batches and title translation when LLM becomes disabled mid-article', async () => {
    const fileName = 'midrun_9001.html';
    const paragraphs = Array.from({ length: 6 }, (_, i) =>
      `Paragraph ${i} of a long English article used to verify mid run circuit breaking. `.padEnd(1380, ' w'));
    seedEnglishArticle(fileName, 'Mid Run Circuit English Title', paragraphs);

    let enabled = true;
    llm.isLlmEnabled = () => enabled;
    let translatorCalls = 0;
    translate.translateMarkdown = async text => {
      translatorCalls++;
      enabled = false; // first batch trips billing cooldown
      return { text, translated: false, status: 'failed' as const };
    };
    try {
      await renderer.translateArticleContent(fileName);
      assert.equal(translatorCalls, 1, 'later body batches and title must not call translateMarkdown after cooldown');
    } finally {
      llm.isLlmEnabled = () => llmEnabled;
    }
  });

  it('preserves summary and topic retry metadata when an article is re-saved', async () => {
    const fileName = 'keeper_777001.html';
    const nowSec = Math.floor(Date.now() / 1000);
    const meta = renderer.loadMeta().filter(m => m.fileName !== fileName);
    meta.push(metaFor(fileName, '中文标题', {
      tweetUrl: 'https://x.com/keeper/status/777001',
      summary: '已有中文摘要，长度足够用于测试保留字段，不需要重新生成。',
      summaryAttemptedAt: nowSec - 3600,
      summaryFailureCount: 3,
      summaryLastStatus: 'failed',
      topicAttemptedAt: nowSec - 1800,
      topicFailureCount: 4,
      topicLastStatus: 'failed',
    }));
    renderer.saveMeta(meta);

    const tweet: FetchedTweet = {
      id: '777001',
      url: 'https://x.com/keeper/status/777001',
      text: '这是一篇完整的中文推文正文，重新保存时应该保留摘要与主题的失败退避和停试记录，不被覆盖清空。',
      title: '中文标题',
      author: { name: 'keeper', screen_name: 'keeper', avatar_url: '' },
      created_at: 'Wed Dec 30 01:00:00 +0000 2026',
      created_timestamp: 1700000000,
      likes: 0,
      retweets: 0,
      replies: 0,
      sourceType: 'twitter',
      media: { photos: [], videos: [] },
    };
    await renderer.saveTweet(tweet);

    const saved = renderer.loadMeta().find(m => m.fileName === fileName) as Record<string, unknown> | undefined;
    assert.ok(saved, 're-saved article keeps its meta entry');
    assert.equal(saved.summaryFailureCount, 3);
    assert.equal(saved.summaryLastStatus, 'failed');
    assert.equal(saved.summaryAttemptedAt, nowSec - 3600);
    assert.equal(saved.topicFailureCount, 4);
    assert.equal(saved.topicLastStatus, 'failed');
    assert.equal(saved.topicAttemptedAt, nowSec - 1800);
  });

  it('force bypasses permanent stop without stacking failure count toward the stop threshold', async () => {
    llmEnabled = true;
    const f = 'force_9001.html';
    seedEnglishArticle(f, 'Force retry English title', [
      'This body is still Portuguese or English and must be retranslated on demand.',
    ]);
    let calls = 0;
    translate.translateMarkdown = async () => {
      calls++;
      return { text: '原文', translated: false, status: 'failed' as const };
    };
    assert.equal(await renderer.translateArticleContent(f), true, 'initial attempt runs and records failure metadata');
    renderer.saveMeta(renderer.loadMeta().map(m => m.fileName === f
      ? { ...m, translationLastStatus: 'failed', translationFailureCount: 5, translationAttemptedAt: Math.floor(Date.now() / 1000) }
      : m));

    calls = 0;
    assert.equal(await renderer.translateArticleContent(f), false, 'non-force stays blocked at 5 failures');
    assert.equal(calls, 0);
    assert.equal(await renderer.translateArticleContent(f, { force: true }), true);
    assert.ok(calls > 0, 'force calls translator despite cooldown and 5 prior failures');
    let entry = renderer.loadMeta().find(m => m.fileName === f)! as unknown as Record<string, unknown>;
    assert.equal(entry.translationFailureCount, 1, 'force starts failure count at 1 instead of 5+1');
    assert.equal(entry.translationLastStatus, 'failed');

    translate.translateMarkdown = async (text: string) => text.startsWith('【0】')
      ? { text: '【0】这是重试成功后的中文正文译文，内容完整。', translated: true, status: 'translated' as const }
      : { text: '重试后的中文标题', translated: true, status: 'translated' as const };
    assert.equal(await renderer.translateArticleContent(f, { force: true }), true);
    entry = renderer.loadMeta().find(m => m.fileName === f)! as unknown as Record<string, unknown>;
    assert.equal(entry.translationLastStatus, 'success');
    assert.equal(entry.translationFailureCount, 0);
    const html = fs.readFileSync(path.join(renderer.getArticlesDir(), f), 'utf-8');
    assert.ok(html.includes('这是重试成功后的中文正文译文'));
  });

  it('persists each finished batch so a mid-run interruption resumes only remaining non-Chinese segments', async () => {
    llmEnabled = true;
    const f = 'incremental_resume_9002.html';
    const p1 = 'Alpha unique body sentence zero. ' + 'word '.repeat(280);
    const p2 = 'Beta unique body sentence two. ' + 'term '.repeat(280);
    seedEnglishArticle(f, '增量落盘断点续翻中文标题', [p1, p2]);
    const htmlPath = path.join(renderer.getArticlesDir(), f);

    let call = 0;
    let sawBatch1OnDiskAtBatch2 = false;
    translate.translateMarkdown = async (text: string) => {
      call++;
      if (call === 1) {
        assert.ok(text.includes('Alpha unique'));
        return { text: '【0】第一段已经完整翻译成中文落盘。', translated: true, status: 'translated' as const };
      }
      const midHtml = fs.readFileSync(htmlPath, 'utf-8');
      sawBatch1OnDiskAtBatch2 = midHtml.includes('第一段已经完整翻译成中文落盘') && midHtml.includes('Beta unique');
      // 模拟翻译期间并发写入 chips 补丁（在 article-content 之外）
      fs.writeFileSync(htmlPath, midHtml.replace('<div class="article-content">', '<!--topic-chips-->并发补丁<div class="article-content">'), 'utf-8');
      return { text, translated: false, status: 'failed' as const };
    };

    assert.equal(await renderer.translateArticleContent(f), true);
    assert.equal(call, 2, 'two paragraphs exceed 2500 chars per batch so run as two batches');
    assert.equal(sawBatch1OnDiskAtBatch2, true, 'batch 1 translation is on disk before batch 2 finishes');
    const afterRun1 = fs.readFileSync(htmlPath, 'utf-8');
    assert.ok(afterRun1.includes('第一段已经完整翻译成中文落盘'));
    assert.ok(afterRun1.includes('Beta unique'));

    const run2Inputs: string[] = [];
    translate.translateMarkdown = async (text: string) => {
      run2Inputs.push(text);
      return { text: '【0】第二段在断点续翻中补翻为中文。', translated: true, status: 'translated' as const };
    };
    assert.equal(await renderer.translateArticleContent(f, { force: true }), true);
    assert.equal(run2Inputs.length, 1, 'already translated Chinese segment is not retranslated');
    assert.ok(!run2Inputs[0].includes('Alpha unique'));
    assert.ok(run2Inputs[0].includes('Beta unique'));
    const afterRun2 = fs.readFileSync(htmlPath, 'utf-8');
    assert.ok(afterRun2.includes('第一段已经完整翻译成中文落盘'));
    assert.ok(afterRun2.includes('第二段在断点续翻中补翻为中文'));
    assert.ok(afterRun2.includes('并发补丁'), 'concurrent patch outside article-content preserved');
    const entry = renderer.loadMeta().find(m => m.fileName === f)! as unknown as Record<string, unknown>;
    assert.equal(entry.translationLastStatus, 'success');
  });
});
