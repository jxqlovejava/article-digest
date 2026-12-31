import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-topics-retry-test-'));
fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
fs.cpSync(path.join(originalCwd, 'prompts'), path.join(tmpDir, 'prompts'), { recursive: true });
process.chdir(tmpDir);
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');
process.env.USE_PROXY = '0';
process.env.LLM_API_KEY = 'test-key-never-used';

const llm = require('./llm');
const renderer = require('./renderer') as typeof import('./renderer');
const summary = require('./summary') as typeof import('./summary');
const topics = require('./topics') as typeof import('./topics');

const VALID_SUMMARY = '本文介绍了大模型智能体在软件工程中的落地路径与工程实践要点，并对比了多种架构方案的取舍。';
const VALID_ASSIGN = { assignments: [{ category: '人工智能', sub: '智能体工程' }] };

let llmEnabled = true;
const originalChat = llm.chat;
const originalChatWithJson = llm.chatWithJson;
const originalIsLlmEnabled = llm.isLlmEnabled;

function seedArticle(
  fileName: string,
  opts: { summary?: string; topics?: unknown[]; bodyText?: string; hidden?: boolean; extra?: Record<string, unknown> } = {},
): void {
  const articlesDir = renderer.getArticlesDir();
  fs.mkdirSync(articlesDir, { recursive: true });
  const body = opts.bodyText ?? '这是一段用于摘要和主题测试的中文正文内容，包含足够的字数以便通过长度检查并触发真实的模型调用流程。它还会补充更多细节描述，确保纯文本长度稳定超过一百个字符的最低门槛。继续补充工程实践背景、架构取舍依据与落地注意事项，保证任何正文提取方式下都远超一百字门槛。';
  fs.writeFileSync(
    path.join(articlesDir, fileName),
    `<!doctype html><html><body><div class="article-content"><p>${body}</p></div></body></html>`,
    'utf-8',
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const meta = renderer.loadMeta().filter(m => m.fileName !== fileName);
  meta.push({
    fileName,
    title: `标题 ${fileName}`,
    author: 'author',
    authorHandle: 'author',
    authorAvatar: '',
    tweetUrl: `https://example.com/${fileName}`,
    tweetDate: '2026-12-30',
    savedDate: '2026-12-30',
    tweetTimestamp: nowSec,
    savedTimestamp: nowSec,
    contentKey: body.slice(0, 200),
    ...(opts.summary ? { summary: opts.summary } : {}),
    ...(opts.topics ? { topics: opts.topics } : {}),
    ...(opts.hidden ? { hidden: true } : {}),
    ...(opts.extra || {}),
  } as any);
  renderer.saveMeta(meta);
}

function patchMeta(fileName: string, patch: Record<string, unknown>): void {
  renderer.saveMeta(renderer.loadMeta().map(m => (m.fileName === fileName ? { ...m, ...patch } as any : m)));
}

function entryOf(fileName: string): Record<string, any> {
  const found = renderer.loadMeta().find(m => m.fileName === fileName);
  assert.ok(found, `meta entry ${fileName} exists`);
  return found as unknown as Record<string, any>;
}

function hideAllExisting(): void {
  renderer.saveMeta(renderer.loadMeta().map(m => ({ ...m, hidden: true })));
}

beforeEach(() => {
  llmEnabled = true;
  llm.isLlmEnabled = () => llmEnabled;
  hideAllExisting();
});

after(() => {
  llm.chat = originalChat;
  llm.chatWithJson = originalChatWithJson;
  llm.isLlmEnabled = originalIsLlmEnabled;
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('summary retry backoff, dedup and scan budget', () => {
  it('deduplicates concurrent in-flight summary calls into one LLM request', async () => {
    seedArticle('sum-dedup.html');
    let release!: (value: string) => void;
    const gate = new Promise<string>(resolve => { release = resolve; });
    let chatCalls = 0;
    llm.chat = async () => { chatCalls++; return gate; };

    const p1 = summary.generateArticleSummary('sum-dedup.html');
    const p2 = summary.generateArticleSummary('sum-dedup.html', { force: true });
    assert.strictEqual(p2, p1, 'concurrent callers share the exact same promise');
    assert.equal(chatCalls, 1);
    release(VALID_SUMMARY);
    assert.equal(await p1, VALID_SUMMARY);
    assert.equal(await p2, VALID_SUMMARY);
    assert.equal(chatCalls, 1);

    const entry = entryOf('sum-dedup.html');
    assert.equal(entry.summary, VALID_SUMMARY);
    assert.equal(entry.summaryLastStatus, 'success');
    assert.equal(entry.summaryFailureCount, 0);
  });

  it('records failures persistently (throw and invalid output), blocks immediate retry, and skips prereqs for free', async () => {
    seedArticle('sum-fail.html');
    let chatCalls = 0;
    llm.chat = async () => { chatCalls++; throw new Error('network down'); };

    assert.equal(await summary.generateArticleSummary('sum-fail.html'), null);
    assert.equal(chatCalls, 1);
    let entry = entryOf('sum-fail.html');
    assert.equal(entry.summaryLastStatus, 'failed');
    assert.equal(entry.summaryFailureCount, 1);
    assert.ok(Math.abs(entry.summaryAttemptedAt - Math.floor(Date.now() / 1000)) < 30);

    assert.equal(await summary.generateArticleSummary('sum-fail.html'), null);
    assert.equal(chatCalls, 1, 'failure cooldown blocks immediate second attempt');

    // Short invalid output also counts as a failure.
    patchMeta('sum-fail.html', { summaryAttemptedAt: Math.floor(Date.now() / 1000) - 600 });
    llm.chat = async () => { chatCalls++; return '太短'; };
    assert.equal(await summary.generateArticleSummary('sum-fail.html'), null);
    entry = entryOf('sum-fail.html');
    assert.equal(entry.summaryFailureCount, 2);
    assert.equal(entry.summaryLastStatus, 'failed');

    // Prereq failures must not write failure meta or call the LLM.
    seedArticle('sum-short-body.html', { bodyText: '短' });
    assert.equal(await summary.generateArticleSummary('sum-short-body.html'), null);
    assert.equal(entryOf('sum-short-body.html').summaryLastStatus, undefined);

    seedArticle('sum-hidden.html', { hidden: true });
    assert.equal(await summary.generateArticleSummary('sum-hidden.html'), null);
    assert.equal(entryOf('sum-hidden.html').summaryLastStatus, undefined);

    llmEnabled = false;
    seedArticle('sum-disabled.html');
    assert.equal(await summary.generateArticleSummary('sum-disabled.html'), null);
    assert.equal(entryOf('sum-disabled.html').summaryLastStatus, undefined);
    llmEnabled = true;
    assert.equal(chatCalls, 2);
  });

  it('follows 5m/30m/2h/24h backoff, stops permanently at 5 failures, and force bypasses the cap', async () => {
    seedArticle('sum-backoff.html');
    let chatCalls = 0;
    llm.chat = async () => { chatCalls++; return VALID_SUMMARY; };
    const setAttempt = (count: number, secondsAgo: number) => {
      patchMeta('sum-backoff.html', {
        summary: undefined,
        summaryLastStatus: 'failed',
        summaryFailureCount: count,
        summaryAttemptedAt: Math.floor(Date.now() / 1000) - secondsAgo,
      });
      const fresh = renderer.loadMeta().map(m => {
        if (m.fileName !== 'sum-backoff.html') return m;
        const copy = { ...m } as any;
        delete copy.summary;
        return copy;
      });
      renderer.saveMeta(fresh);
    };

    setAttempt(1, 4 * 60);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), null);
    assert.equal(chatCalls, 0);
    setAttempt(1, 5 * 60 + 5);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), VALID_SUMMARY);

    setAttempt(2, 29 * 60);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), null);
    assert.equal(chatCalls, 1);
    setAttempt(2, 31 * 60);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), VALID_SUMMARY);

    setAttempt(3, 119 * 60);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), null);
    assert.equal(chatCalls, 2);
    setAttempt(3, 121 * 60);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), VALID_SUMMARY);

    setAttempt(4, 23 * 3600);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), null);
    assert.equal(chatCalls, 3);
    setAttempt(4, 25 * 3600);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), VALID_SUMMARY);

    setAttempt(5, 40 * 86400);
    assert.equal(await summary.generateArticleSummary('sum-backoff.html'), null);
    assert.equal(chatCalls, 4, 'five failures permanently stop unchanged retries');

    assert.equal(await summary.generateArticleSummary('sum-backoff.html', { force: true }), VALID_SUMMARY);
    const entry = entryOf('sum-backoff.html');
    assert.equal(entry.summaryFailureCount, 0);
    assert.equal(entry.summaryLastStatus, 'success');
  });

  it('scan skips cooling/stopped/prereq-ineligible candidates without budget and reports real attempts', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    seedArticle('sc-cool-1.html', { extra: { summaryLastStatus: 'failed', summaryFailureCount: 1, summaryAttemptedAt: nowSec } });
    seedArticle('sc-cool-2.html', { extra: { summaryLastStatus: 'failed', summaryFailureCount: 1, summaryAttemptedAt: nowSec } });
    seedArticle('sc-stop.html', { extra: { summaryLastStatus: 'failed', summaryFailureCount: 5, summaryAttemptedAt: nowSec - 40 * 86400 } });
    seedArticle('sc-fail.html', { bodyText: '本文介绍失败案例的正文标记词 SC_FAIL_MARKER，内容足够长超过一百个字，用来触发真实的摘要失败分支并记录退避。这里继续追加补充说明文字以确保正文长度达标，并补充更多上下文背景细节描述让提取后的纯文本稳定超过一百字门槛。' });
    seedArticle('sc-ok-1.html');
    seedArticle('sc-ok-2.html');

    const promptedFiles: string[] = [];
    llm.chat = async (messages: Array<{ content: string }>) => {
      const user = messages[1].content as string;
      promptedFiles.push(user);
      if (user.includes('SC_FAIL_MARKER')) throw new Error('LLM boom');
      return VALID_SUMMARY;
    };

    const first = await summary.scanMissingSummaries(3);
    assert.deepEqual(first, { scanned: 3, generated: 2 });
    assert.equal(promptedFiles.length, 3);
    assert.ok(promptedFiles.some(p => p.includes('SC_FAIL_MARKER')));
    assert.ok(!promptedFiles.some(p => p.includes('sc-cool-1.html')));
    assert.ok(promptedFiles.every(p => !p.includes('SC_COOL_MARKER')));
    assert.ok(entryOf('sc-ok-1.html').summary);
    assert.ok(entryOf('sc-ok-2.html').summary);
    assert.equal(entryOf('sc-fail.html').summaryFailureCount, 1);
    assert.equal(entryOf('sc-cool-1.html').summaryFailureCount, 1, 'cooling candidate untouched');

    const callsAfterFirst = promptedFiles.length;
    const second = await summary.scanMissingSummaries(3);
    assert.deepEqual(second, { scanned: 0, generated: 0 });
    assert.equal(promptedFiles.length, callsAfterFirst);

    // Short-text articles at the front must not starve normal candidates.
    hideAllExisting();
    for (let i = 0; i < 4; i++) seedArticle(`sc-short-${i}.html`, { bodyText: '短' });
    seedArticle('sc-norm-a.html');
    seedArticle('sc-norm-b.html');
    promptedFiles.length = 0;
    const shortScan = await summary.scanMissingSummaries(2);
    assert.deepEqual(shortScan, { scanned: 2, generated: 2 });

    // Circuit breaker tripping mid-scan stops the loop early.
    hideAllExisting();
    llmEnabled = true;
    seedArticle('sc-cb-a.html');
    seedArticle('sc-cb-b.html');
    seedArticle('sc-cb-c.html');
    let cbCalls = 0;
    llm.chat = async () => {
      cbCalls++;
      llmEnabled = false;
      return VALID_SUMMARY;
    };
    const cbScan = await summary.scanMissingSummaries(3);
    assert.equal(cbCalls, 1, 'scan stops as soon as isLlmEnabled() turns false');
    assert.equal(cbScan.scanned, 1);
  });
});

describe('topics retry backoff, dedup and scan budget', () => {
  it('passes source:topics to chatWithJson and deduplicates in-flight assignments', async () => {
    seedArticle('top-dedup.html', { summary: VALID_SUMMARY });
    const seenOptions: Array<Record<string, unknown> | undefined> = [];
    let calls = 0;
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>(resolve => { release = resolve; });
    llm.chatWithJson = async (_messages: unknown, options?: Record<string, unknown>) => {
      calls++;
      seenOptions.push(options);
      return gate;
    };

    const p1 = topics.assignArticleTopics('top-dedup.html');
    const p2 = topics.assignArticleTopics('top-dedup.html', { force: true });
    assert.strictEqual(p2, p1);
    assert.equal(calls, 1);
    release(VALID_ASSIGN);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1?.length, 1);
    assert.equal(r2?.length, 1);
    assert.equal(seenOptions[0]?.source, 'topics');
    const entry = entryOf('top-dedup.html');
    assert.equal(entry.topicLastStatus, 'success');
    assert.equal(entry.topicFailureCount, 0);
    assert.equal(entry.topics?.length, 1);
  });

  it('records topic failures, blocks immediate retry, and skips prereq-ineligible articles for free', async () => {
    seedArticle('top-fail.html', { summary: VALID_SUMMARY });
    let calls = 0;
    llm.chatWithJson = async () => { calls++; throw new Error('topics boom'); };

    assert.equal(await topics.assignArticleTopics('top-fail.html'), null);
    assert.equal(calls, 1);
    let entry = entryOf('top-fail.html');
    assert.equal(entry.topicLastStatus, 'failed');
    assert.equal(entry.topicFailureCount, 1);
    assert.ok(entry.topicAttemptedAt > 0);

    assert.equal(await topics.assignArticleTopics('top-fail.html'), null);
    assert.equal(calls, 1);

    // Invalid empty assignments count as failure too.
    patchMeta('top-fail.html', { topicAttemptedAt: Math.floor(Date.now() / 1000) - 600 });
    llm.chatWithJson = async () => { calls++; return { assignments: [] }; };
    assert.equal(await topics.assignArticleTopics('top-fail.html'), null);
    entry = entryOf('top-fail.html');
    assert.equal(entry.topicFailureCount, 2);

    // Prereq failures: missing summary, hidden, disabled LLM -> no failure meta, no LLM call.
    seedArticle('top-no-summary.html');
    assert.equal(await topics.assignArticleTopics('top-no-summary.html'), null);
    assert.equal(entryOf('top-no-summary.html').topicLastStatus, undefined);

    seedArticle('top-hidden.html', { summary: VALID_SUMMARY, hidden: true });
    assert.equal(await topics.assignArticleTopics('top-hidden.html'), null);
    assert.equal(entryOf('top-hidden.html').topicLastStatus, undefined);

    llmEnabled = false;
    seedArticle('top-disabled.html', { summary: VALID_SUMMARY });
    assert.equal(await topics.assignArticleTopics('top-disabled.html'), null);
    assert.equal(entryOf('top-disabled.html').topicLastStatus, undefined);
    llmEnabled = true;
    assert.equal(calls, 2);
  });

  it('topic backoff 5m/30m/2h/24h, permanent stop at 5, force bypass resets counter', async () => {
    seedArticle('top-backoff.html', { summary: VALID_SUMMARY });
    let chatCalls = 0;
    llm.chatWithJson = async () => { chatCalls++; return VALID_ASSIGN; };
    const setAttempt = (count: number, secondsAgo: number) => {
      patchMeta('top-backoff.html', {
        topicLastStatus: 'failed',
        topicFailureCount: count,
        topicAttemptedAt: Math.floor(Date.now() / 1000) - secondsAgo,
      });
      const fresh = renderer.loadMeta().map(m => {
        if (m.fileName !== 'top-backoff.html') return m;
        const copy = { ...m } as any;
        delete copy.topics;
        return copy;
      });
      renderer.saveMeta(fresh);
    };

    setAttempt(1, 4 * 60);
    assert.equal(await topics.assignArticleTopics('top-backoff.html'), null);
    assert.equal(chatCalls, 0);
    setAttempt(1, 5 * 60 + 5);
    assert.ok(await topics.assignArticleTopics('top-backoff.html'));

    setAttempt(2, 29 * 60);
    assert.equal(await topics.assignArticleTopics('top-backoff.html'), null);
    assert.equal(chatCalls, 1);
    setAttempt(2, 31 * 60);
    assert.ok(await topics.assignArticleTopics('top-backoff.html'));

    setAttempt(3, 119 * 60);
    assert.equal(await topics.assignArticleTopics('top-backoff.html'), null);
    assert.equal(chatCalls, 2);
    setAttempt(3, 121 * 60);
    assert.ok(await topics.assignArticleTopics('top-backoff.html'));

    setAttempt(4, 23 * 3600);
    assert.equal(await topics.assignArticleTopics('top-backoff.html'), null);
    assert.equal(chatCalls, 3);
    setAttempt(4, 25 * 3600);
    assert.ok(await topics.assignArticleTopics('top-backoff.html'));

    setAttempt(5, 40 * 86400);
    assert.equal(await topics.assignArticleTopics('top-backoff.html'), null);
    assert.equal(chatCalls, 4, 'five failures permanently stop topic retries');

    assert.ok(await topics.assignArticleTopics('top-backoff.html', { force: true }));
    const entry = entryOf('top-backoff.html');
    assert.equal(entry.topicFailureCount, 0);
    assert.equal(entry.topicLastStatus, 'success');
  });

  it('topic scan skips cooling/stopped candidates without budget and reports real attempts', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    seedArticle('tc-cool-1.html', { summary: VALID_SUMMARY, extra: { topicLastStatus: 'failed', topicFailureCount: 1, topicAttemptedAt: nowSec } });
    seedArticle('tc-cool-2.html', { summary: VALID_SUMMARY, extra: { topicLastStatus: 'failed', topicFailureCount: 1, topicAttemptedAt: nowSec } });
    seedArticle('tc-stop.html', { summary: VALID_SUMMARY, extra: { topicLastStatus: 'failed', topicFailureCount: 5, topicAttemptedAt: nowSec - 40 * 86400 } });
    seedArticle('tc-fail.html', { summary: `${VALID_SUMMARY} TC_FAIL_MARKER` });
    seedArticle('tc-ok-1.html', { summary: VALID_SUMMARY });
    seedArticle('tc-ok-2.html', { summary: VALID_SUMMARY });

    let chatCalls = 0;
    const prompts: string[] = [];
    llm.chatWithJson = async (messages: Array<{ content: string }>) => {
      chatCalls++;
      const user = messages[1].content as string;
      prompts.push(user);
      if (user.includes('TC_FAIL_MARKER')) return { assignments: [] };
      return VALID_ASSIGN;
    };

    const first = await topics.scanUnassignedTopics(3);
    assert.deepEqual(first, { scanned: 3, assigned: 2 });
    assert.equal(chatCalls, 3);
    assert.ok(entryOf('tc-ok-1.html').topics?.length);
    assert.ok(entryOf('tc-ok-2.html').topics?.length);
    assert.equal(entryOf('tc-fail.html').topicFailureCount, 1);
    assert.equal(entryOf('tc-cool-1.html').topicFailureCount, 1);

    const second = await topics.scanUnassignedTopics(3);
    assert.deepEqual(second, { scanned: 0, assigned: 0 });
    assert.equal(chatCalls, 3);
  });
});
