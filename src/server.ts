import fs from 'fs';
import express from 'express';
import path from 'path';
import { rateLimit } from 'express-rate-limit';
import { extractTweetStatusId, parseTweetUrl } from './utils/url';
import { KeyedSingleFlight, withTimeout } from './utils/async';
import { fetchTweet, fetchWechatArticle, fetchWebPage, fetchBookmarks, fetchLikes } from './services/fetcher';
import { saveTweet, isTweetChanged, togglePin, markRead, markUnread, deleteArticle, getPublicDir, getArticlesDir, getImagesDir, getVideosDir, getAvatarsDir, loadMeta, loadBlockedUrls } from './services/renderer';
import { searchArticles } from './services/search';
import { extractOpinions, extractAllOpinions, getOpinionsByArticle, linkOpinions } from './services/opinions';
import { answerQuestion, answerQuestionStream, generateSuggestedQuestions, getOrGenerateSuggestions, useSuggestion } from './services/synthesize';
import { isLlmEnabled } from './services/llm';
import { registerKnowledgeRoutes } from './services/knowledge-api';
import { traceArchive, traceRead, traceQA } from './services/memory/hooks';

export function createServer(): express.Express {
  const app = express();

  // Behind tweet-nginx: required so express-rate-limit accepts X-Forwarded-For
  // (without this, rateLimit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR).
  app.set('trust proxy', 1);

  const searchRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'Too many search requests, please slow down' });
    },
  });

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Auto mark as read when accessing article pages
  app.use('/articles', async (req, _res, next) => {
    const match = req.path.match(/^\/([^/]+\.html)$/);
    if (match) {
      try { await markRead(match[1]); } catch {}
      try { await traceRead(match[1]); } catch {}
    }
    next();
  });

  // Serve static files
  app.use('/articles', express.static(getArticlesDir()));
  app.use('/images', express.static(getImagesDir()));
  app.use('/avatars', express.static(getAvatarsDir()));
  app.use('/videos', express.static(getVideosDir()));
  app.use(express.static(getPublicDir(), { index: false }));

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // 首页分页:加载更多(skip hidden,置顶在前,savedTimestamp 降序,与首页默认一致)
  app.get('/api/articles', (req, res) => {
    const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
    const limit = Math.min(Math.max(1, parseInt(String(req.query.limit || '60'), 10) || 60), 200);
    try {
      const { getVisibleArticlesPage } = require('./services/renderer');
      const { parseMediaKind } = require('./utils/mediaKind');
      const page = getVisibleArticlesPage(offset, limit, parseMediaKind(req.query.kind));
      res.json({ success: true, items: page.items, total: page.total });
    } catch (err) {
      console.error('[api/articles] Error:', err);
      res.status(500).json({ success: false, error: 'Failed to load articles' });
    }
  });

  app.get('/api/search/keywords', (_req, res) => {
    try {
      const { getSearchSuggestions } = require('./services/search');
      const keywords = getSearchSuggestions(5);
      res.json({ success: true, keywords });
    } catch (err) {
      console.error('[search] Keywords error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Keywords failed' });
    }
  });

  // Full-text search (keyword + semantic)
  app.get('/api/search', searchRateLimit, async (req, res) => {
    const q = req.query.q;
    if (typeof q !== 'string' || q.trim().length < 2) {
      res.status(400).json({ error: 'Query too short' });
      return;
    }
    try {
      const { searchArticles, getSnippets } = await import('./services/search');
      const fileNames = await searchArticles(q.trim());
      const snippets = getSnippets(q.trim(), fileNames);
      const metaMap = new Map(loadMeta().map(m => [m.fileName, m]));
      // Keep relevance order from searchArticles — do NOT re-sort by date
      // (date sort buried exact title hits under weakly related recent posts).
      const results = fileNames
        .map(name => {
          const m = metaMap.get(name);
          if (!m) return null;
          return { ...m, snippet: snippets.get(name) || '' };
        })
        .filter((r): r is NonNullable<typeof r> => !!r);
      res.json({ success: true, results });
    } catch (err) {
      console.error('[search] Error:', err);
      res.status(500).json({ error: 'Search failed' });
    }
  });

  function isWechatUrl(url: string): boolean {
    try {
      const u = new URL(url);
      return u.hostname === 'mp.weixin.qq.com' || u.hostname.endsWith('.mp.weixin.qq.com');
    } catch {
      return false;
    }
  }

  // Archive endpoint
  app.post('/api/archive', async (req, res) => {
    const { url } = req.body;

    if (!url || typeof url !== 'string') {
      res.status(400).json({ error: 'Missing url parameter' });
      return;
    }

    // WeChat article
    if (isWechatUrl(url)) {
      try {
        console.log(`[archive] Fetching WeChat article: ${url}`);
        const article = await fetchWechatArticle(url);
        const fileName = await saveTweet(article);
        triggerKnowledgeAnnotation(fileName);
        traceArchive(fileName, { title: article.title || article.author.name, author: article.author.name, sourceType: 'wechat' }).catch(() => {});
        console.log(`[archive] Saved WeChat article to ${fileName}`);
        res.json({
          success: true,
          fileName,
          tweet: {
            id: article.id,
            author: article.author.name,
            text: article.text.substring(0, 100) + (article.text.length > 100 ? '...' : ''),
          },
        });
        return;
      } catch (err) {
        console.error('[archive] WeChat fetch error:', err);
        const message = err instanceof Error ? err.message : 'Unknown error';
        res.status(500).json({ error: message });
        return;
      }
    }

    // Tweet
    const parsed = parseTweetUrl(url);
    if (!parsed) {
      // Generic web page (non-Twitter, non-WeChat) → Jina AI
      try {
        console.log(`[archive] Fetching web page: ${url}`);
        const article = await fetchWebPage(url);
        const fileName = await saveTweet(article);
        triggerKnowledgeAnnotation(fileName);
        traceArchive(fileName, { title: article.title || url, sourceType: 'webpage' }).catch(() => {});
        console.log(`[archive] Saved web page to ${fileName}`);
        res.json({
          success: true,
          fileName,
          tweet: {
            id: article.id,
            author: article.author.name,
            text: article.text.substring(0, 100) + (article.text.length > 100 ? '...' : ''),
          },
        });
        // 异步翻译已由 saveTweetInternal 统一触发(仅可见文章；hidden 内嵌子文章不翻译)
        return;
      } catch (err) {
        console.error('[archive] Web page fetch error:', err);
        const message = err instanceof Error ? err.message : 'Unknown error';
        res.status(500).json({ error: message });
        return;
      }
    }

    try {
      console.log(`[archive] Fetching tweet: ${parsed.username}/status/${parsed.tweetId}`);
      const tweet = await fetchTweet(parsed);

      if (!isTweetChanged(parsed.tweetId, tweet)) {
        console.log(`[archive] Tweet unchanged, skipping: ${parsed.tweetId}`);
        res.json({ success: true, skipped: true, message: '未更新，已跳过' });
        return;
      }

      const fileName = await saveTweet(tweet);
      triggerKnowledgeAnnotation(fileName);
      traceArchive(fileName, { title: tweet.author?.name + ' - ' + (tweet.text || '').substring(0, 50), author: tweet.author?.name, sourceType: 'tweet' }).catch(() => {});
      console.log(`[archive] Saved to ${fileName}`);
      res.json({
        success: true,
        fileName,
        tweet: {
          id: tweet.id,
          author: tweet.author.name,
          text: tweet.text.substring(0, 100) + (tweet.text.length > 100 ? '...' : ''),
        },
      });
      // 异步翻译已由 saveTweetInternal 统一触发(仅可见文章；hidden 内嵌子文章不翻译)
    } catch (err) {
      console.error('[archive] Error:', err);
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  // Pin / Unpin
  app.post('/api/pin', async (req, res) => {
    const { id, pin } = req.body;
    if (!id) { res.status(400).json({ error: 'Missing id' }); return; }
    const ok = await togglePin(id, !!pin);
    res.json({ success: ok, pinned: !!pin });
  });

  // Mark as read
  app.post('/api/read', async (req, res) => {
    const { id } = req.body;
    if (!id) { res.status(400).json({ error: 'Missing id' }); return; }
    const ok = await markRead(id);
    res.json({ success: ok });
  });

  // Mark as unread
  app.post('/api/unread', async (req, res) => {
    const { id } = req.body;
    if (!id) { res.status(400).json({ error: 'Missing id' }); return; }
    const ok = await markUnread(id);
    res.json({ success: ok });
  });

  // Delete article
  app.post('/api/delete', async (req, res) => {
    const { id } = req.body;
    if (!id) { res.status(400).json({ error: 'Missing id' }); return; }
    try {
      const ok = await deleteArticle(id);
      res.json({ success: ok });
    } catch (err) {
      console.error('[delete] Error:', err);
      res.status(500).json({ error: 'Delete failed' });
    }
  });

  // Sync X bookmarks → auto-archive
  app.post('/api/sync-bookmarks', async (_req, res) => {
    try {
      const meta = loadMeta();
      const blockedUrls = loadBlockedUrls();
      // 隐藏子文章不算已完成顶层同步；之后点赞/收藏时要重新保存为可见文章。
      const knownTweetIds = new Set(
        meta.filter(m => !m.hidden)
          .map(m => extractTweetStatusId(m.tweetUrl || ''))
          .filter((id): id is string => !!id),
      );
      const [bookmarkUrls, likeUrls] = await Promise.all([
        fetchBookmarks(100, 10),
        fetchLikes(100),
      ]);
      const allUrls = [...new Set([...bookmarkUrls, ...likeUrls])].filter(u => !blockedUrls.has(u));
      let added = 0;
      let skipped = 0;
      for (const url of allUrls) {
        const parsed = parseTweetUrl(url);
        if (!parsed || knownTweetIds.has(parsed.tweetId)) continue;
        try {
          if (!isTweetChanged(parsed.tweetId, { id: parsed.tweetId, text: '' } as any)) continue;
          const result = await archiveTweetForSync(parsed);
          if (!result.started) continue;
          // 异步翻译已由 saveTweetInternal 统一触发(仅可见文章；hidden 内嵌子文章不翻译)
          added++;
          knownTweetIds.add(parsed.tweetId);
        } catch (err) {
          console.error(`[sync-bookmarks] Failed to archive ${url}:`, err instanceof Error ? err.message : err);
        }
      }
      res.json({ success: true, added, totalChecked: allUrls.length, skippedBlocked: skipped });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: msg });
    }
  });

  // Background: poll X bookmarks every 5 minutes
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  let syncing = false;
  const archiveFlights = new KeyedSingleFlight();

  /** Fetch + save is one per-status flight. Each stage gets a real abort signal;
   * a later poll cannot restart this ID until the old task has actually settled. */
  async function archiveTweetForSync(parsed: NonNullable<ReturnType<typeof parseTweetUrl>>) {
    return archiveFlights.run(parsed.tweetId, async () => {
      const tweet = await withTimeout(
        signal => fetchTweet(parsed, { signal }),
        60_000,
        `fetch ${parsed.originalUrl}`,
      );
      return withTimeout(
        signal => saveTweet(tweet, { signal }),
        120_000,
        `save ${parsed.originalUrl}`,
      );
    });
  }

  async function syncLoop() {
    if (syncing) return;
    syncing = true;
    try {
      const meta = loadMeta();
      const blockedUrls = loadBlockedUrls();
      // 隐藏子文章不算已完成顶层同步；之后点赞/收藏时要重新保存为可见文章。
      const knownTweetIds = new Set(
        meta.filter(m => !m.hidden)
          .map(m => extractTweetStatusId(m.tweetUrl || ''))
          .filter((id): id is string => !!id),
      );
      // Merge bookmarks + likes, dedup, skip blocked
      // fetchBookmarks 分页翻取全部书签(默认 100/页 × 5 页),避免只取前 20 导致排名靠后的书签永不同步
      const [bookmarkUrls, likeUrls] = await Promise.all([
        fetchBookmarks(100, 10),
        fetchLikes(100),
      ]);
      const allUrls = [...new Set([...bookmarkUrls, ...likeUrls])].filter(u => !blockedUrls.has(u));
      for (const url of allUrls) {
        const parsed = parseTweetUrl(url);
        if (!parsed || knownTweetIds.has(parsed.tweetId)) continue;
        try {
          if (!isTweetChanged(parsed.tweetId, { id: parsed.tweetId, text: '' } as any)) continue;
          const result = await archiveTweetForSync(parsed);
          if (!result.started) continue;
          // 异步翻译已由 saveTweetInternal 统一触发(仅可见文章；hidden 内嵌子文章不翻译)
          console.log(`[sync] Auto-archived: ${url}`);
          knownTweetIds.add(parsed.tweetId);
        } catch (err) {
          // 单条失败/超时只跳过该条,不阻塞批次
          console.warn(`[sync] Skipped ${url}: ${err instanceof Error ? err.message : err}`);
        }
      }
    } catch (err) { /* skip transient errors */ console.warn(`[sync] batch error: ${err instanceof Error ? err.message : err}`); }
    syncing = false;
  }

  syncTimer = setInterval(syncLoop, 5 * 60 * 1000);
  setTimeout(syncLoop, 15000);

  // 翻译补偿扫描:兜底异步翻译失败导致的漏翻(启动延迟 60s + 每 30 分钟)
  // 有 .orig.md 但正文仍外文的文章会被自动补翻,不依赖保存时的 fire-and-forget 成功
  let translateScanTimer: ReturnType<typeof setInterval> | null = null;
  let translateScanning = false;
  async function translateCompensationScan() {
    if (translateScanning) return;
    translateScanning = true;
    try {
      const { scanUntranslatedArticles } = require('./services/renderer');
      const res = await scanUntranslatedArticles();
      if (res.scanned > 0) console.log(`[comp-scan] done: scanned ${res.scanned}, translated ${res.translated}`);
    } catch (err) {
      console.error('[comp-scan] scan error:', err instanceof Error ? err.message : err);
    } finally {
      translateScanning = false;
    }
  }
  translateScanTimer = setInterval(translateCompensationScan, 30 * 60 * 1000);
  setTimeout(translateCompensationScan, 60 * 1000);

  // 摘要补偿扫描:兜底保存/翻译时 fire-and-forget 失败的摘要 + 存量渐进回填
  // 每轮上限 4 篇防 LLM 突发;启动延迟 90s(错开翻译扫描)+ 每 30 分钟
  let summaryScanning = false;
  async function summaryCompensationScan() {
    if (summaryScanning) return;
    summaryScanning = true;
    try {
      const { scanMissingSummaries } = require('./services/summary');
      const res = await scanMissingSummaries(4);
      if (res.scanned > 0) console.log(`[summary-scan] done: missing ${res.scanned}, generated ${res.generated}`);
    } catch (err) {
      console.error('[summary-scan] scan error:', err instanceof Error ? err.message : err);
    } finally {
      summaryScanning = false;
    }
  }
  setInterval(summaryCompensationScan, 30 * 60 * 1000);
  setTimeout(summaryCompensationScan, 90 * 1000);

  // 主题指派补偿扫描:兜底保存/翻译路径 fire-and-forget 失败(摘要有但主题空)
  // 每轮上限 4 篇防 LLM 突发;启动延迟 120s(错开翻译/摘要扫描)+ 每 30 分钟
  let topicsScanning = false;
  async function topicsCompensationScan() {
    if (topicsScanning) return;
    topicsScanning = true;
    try {
      const { scanUnassignedTopics } = require('./services/topics');
      const res = await scanUnassignedTopics(4);
      if (res.scanned > 0) console.log(`[topics-scan] done: unassigned ${res.scanned}, assigned ${res.assigned}`);
    } catch (err) {
      console.error('[topics-scan] scan error:', err instanceof Error ? err.message : err);
    } finally {
      topicsScanning = false;
    }
  }
  setInterval(topicsCompensationScan, 30 * 60 * 1000);
  setTimeout(topicsCompensationScan, 120 * 1000);

  // ---- Opinion extraction ----

  app.post('/api/opinions/extract', async (req, res) => {
    const { fileName } = req.body;
    if (!fileName || typeof fileName !== 'string') {
      res.status(400).json({ error: 'Missing fileName' });
      return;
    }
    try {
      const opinions = await extractOpinions(fileName);
      res.json({ success: true, opinions, count: opinions.length });
    } catch (err) {
      console.error('[opinions] Extract error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Extraction failed' });
    }
  });

  app.post('/api/opinions/extract-all', async (_req, res) => {
    if (!isLlmEnabled()) {
      res.status(400).json({ error: 'LLM not configured. Set LLM_API_KEY.' });
      return;
    }
    try {
      const result = await extractAllOpinions();
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('[opinions] Extract-all error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Batch extraction failed' });
    }
  });

  app.get('/api/opinions', (req, res) => {
    const fileName = req.query.fileName;
    if (typeof fileName === 'string') {
      const opinions = getOpinionsByArticle(fileName);
      res.json({ success: true, opinions });
      return;
    }
    // List all
    const { getAllOpinions } = require('./services/opinions');
    const opinions = getAllOpinions();
    res.json({ success: true, opinions });
  });

  app.post('/api/opinions/link', async (_req, res) => {
    if (!isLlmEnabled()) {
      res.status(400).json({ error: 'LLM not configured.' });
      return;
    }
    try {
      const count = await linkOpinions();
      res.json({ success: true, linksCreated: count });
    } catch (err) {
      console.error('[opinions] Link error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Linking failed' });
    }
  });

  // ---- Knowledge Management ----
  registerKnowledgeRoutes(app);

  // ---- Topic Aggregation(主题聚合目录) ----
  app.get('/api/topics', (_req, res) => {
    try {
      const { getTopicsTree } = require('./services/topics');
      res.json(getTopicsTree());
    } catch (err) {
      console.error('[topics] tree error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load topics' });
    }
  });

  // 单篇手动重翻：走进程内 translateArticleContent(force)，避免外部脚本直接写 meta.json 竞争。
  // force 绕过失败退避/24h 冷却（隐藏文章仍不翻）。
  app.post('/api/translate/retry', async (req, res) => {
    const { fileName } = req.body || {};
    if (typeof fileName !== 'string' || path.basename(fileName) !== fileName || !/^[\w.-]+\.html$/.test(fileName)) {
      res.status(400).json({ error: 'Invalid fileName' });
      return;
    }
    try {
      const { translateArticleContent } = require('./services/renderer');
      const attempted = await translateArticleContent(fileName, { force: true });
      if (!attempted) {
        res.status(409).json({ error: '未发起翻译（文章不存在、已隐藏或无需翻译）' });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      console.error('[translate] retry error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Translate failed' });
    }
  });

  app.post('/api/topics/assign', async (req, res) => {
    const { fileName, force } = req.body || {};
    if (!fileName || typeof fileName !== 'string') {
      res.status(400).json({ error: 'Missing fileName' });
      return;
    }
    try {
      const { assignArticleTopics } = require('./services/topics');
      const refs = await assignArticleTopics(fileName, { force: !!force });
      if (!refs) {
        res.status(409).json({ error: 'LLM 不可用/文章无摘要/已指派(非 force)。补偿扫描会自动兜底。' });
        return;
      }
      res.json({ success: true, topics: refs });
    } catch (err) {
      console.error('[topics] assign error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Assign failed' });
    }
  });

  app.post('/api/topics/merge', (req, res) => {
    const { fromSubId, toSubId } = req.body || {};
    if (!fromSubId || !toSubId || typeof fromSubId !== 'string' || typeof toSubId !== 'string') {
      res.status(400).json({ error: 'Missing fromSubId/toSubId' });
      return;
    }
    try {
      const { mergeSubs } = require('./services/topics');
      const result = mergeSubs(fromSubId, toSubId);
      if (!result.ok) {
        res.status(400).json({ error: result.error || 'merge failed' });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      console.error('[topics] merge error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Merge failed' });
    }
  });

  /**
   * Fire-and-forget: trigger knowledge classification, quiz generation,
   * and spaced repetition initialization after a successful archive.
   * Runs only when LLM is configured.
   */
  function triggerKnowledgeAnnotation(fileName: string) {
    if (!isLlmEnabled()) return;
    setTimeout(async () => {
      try {
        const { annotateArticle } = await import('./services/knowledge-classifier');
        const knowledge = await annotateArticle(fileName);
        console.log(`[knowledge] Annotated ${fileName}: ${knowledge.knowledgeType}`);
      } catch (err) {
        console.error('[knowledge] Auto-annotation failed:', err instanceof Error ? err.message : err);
      }
      try {
        const { generateQuizForArticle } = await import('./services/quiz-generator');
        await generateQuizForArticle(fileName);
        console.log(`[knowledge] Quiz generated for ${fileName}`);
      } catch {
        // quiz generation is optional
      }
      try {
        const { initializeReviews } = await import('./services/spaced-repetition');
        await initializeReviews(fileName);
        console.log(`[knowledge] Reviews initialized for ${fileName}`);
      } catch {
        // review initialization is optional
      }
    }, 1000);
  }

  // ---- Q&A ----

  app.post('/api/qa', async (req, res) => {
    const { question, contextArticle, history } = req.body;
    if (!question || typeof question !== 'string' || question.trim().length < 2) {
      res.status(400).json({ error: 'Question too short' });
      return;
    }
    if (!isLlmEnabled()) {
      res.status(400).json({ error: 'LLM not configured. Set LLM_API_KEY.' });
      return;
    }
    try {
      const result = await answerQuestion(question.trim(), {
        contextArticle,
        history: Array.isArray(history) ? history : undefined,
      });
      // 问答回流:沉淀进 L1 trace,L2 整合后记忆用户关注点(fire-and-forget,不阻塞响应)
      traceQA({
        question: question.trim(),
        answerGist: result.answer.slice(0, 500),
        sources: result.sources.map(s => s.fileName),
      }).catch(() => {});
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('[qa] Error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Q&A failed' });
    }
  });

  // ---- Q&A streaming ----

  app.post('/api/qa/stream', async (req, res) => {
    const { question, contextArticle, history } = req.body;
    if (!question || typeof question !== 'string' || question.trim().length < 2) {
      res.status(400).json({ error: 'Question too short' });
      return;
    }
    if (!isLlmEnabled()) {
      res.status(400).json({ error: 'LLM not configured. Set LLM_API_KEY.' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Hint reverse proxies not to buffer SSE
      'X-Accel-Buffering': 'no',
    });
    // Disable Nagle-ish buffering on the socket when available
    try {
      (res as { flushHeaders?: () => void }).flushHeaders?.();
    } catch { /* ignore */ }

    let qaAnswer = '';
    let qaSources: string[] = [];
    try {
      for await (const event of answerQuestionStream(question.trim(), {
        contextArticle,
        history: Array.isArray(history) ? history : undefined,
      })) {
        if (event.type === 'sources') qaSources = event.sources.map(s => s.fileName);
        if (event.type === 'delta') qaAnswer += event.delta;
        res.write(
          `event: ${event.type}\ndata: ${JSON.stringify(
            event.type === 'sources'
              ? event.sources
              : event.type === 'delta'
                ? { delta: event.delta }
                : { error: event.error }
          )}\n\n`
        );
      }
    } catch (err) {
      console.error('[qa/stream] Error:', err instanceof Error ? err.message : err);
      res.write(
        `event: error\ndata: ${JSON.stringify({
          error: err instanceof Error ? err.message : 'Q&A failed',
        })}\n\n`
      );
    }
    res.end();
    // 问答回流:流结束后沉淀(拿到像样回答才记,半截错误流不记)
    if (qaAnswer.trim().length >= 20) {
      traceQA({
        question: question.trim(),
        answerGist: qaAnswer.trim().slice(0, 500),
        sources: qaSources,
      }).catch(() => {});
    }
  });

  app.get('/api/qa/suggestions', async (req, res) => {
    try {
      const context = typeof req.query.context === 'string' ? req.query.context : undefined;
      const suggestions = await getOrGenerateSuggestions(3, context);
      const questions = suggestions.map(s => s.question);
      const contextArticles = suggestions.map(s => s.contextArticle || '');
      res.json({ success: true, questions, contextArticles });
    } catch (err) {
      res.status(500).json({ error: 'Failed to generate suggestions' });
    }
  });

  app.post('/api/qa/suggestions/use', (req, res) => {
    const { context, count } = req.body || {};
    useSuggestion(typeof context === 'string' ? context || undefined : undefined, Math.max(1, count || 1));
    res.json({ success: true });
  });

  // Serve Q&A page
  // Serve search page
  app.get('/search', (_req, res) => {
    const p = path.join(getPublicDir(), 'search.html');
    if (fs.existsSync(p)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(fs.readFileSync(p, 'utf-8'));
    } else { res.status(404).send('Search page not ready'); }
  });

  app.get('/qa', (_req, res) => {
    const qaPath = path.join(getPublicDir(), 'qa.html');
    if (fs.existsSync(qaPath)) {
      const html = fs.readFileSync(qaPath, 'utf-8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(html);
    } else {
      res.status(404).send('Q&A page not ready');
    }
  });

  app.get('/knowledge', (_req, res) => {
    const knowledgePath = path.join(getPublicDir(), 'knowledge.html');
    if (fs.existsSync(knowledgePath)) {
      const html = fs.readFileSync(knowledgePath, 'utf-8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(html);
    } else {
      res.status(404).send('Knowledge page not ready');
    }
  });

  app.get('/topics', (_req, res) => {
    const topicsPath = path.join(getPublicDir(), 'topics.html');
    if (fs.existsSync(topicsPath)) {
      const html = fs.readFileSync(topicsPath, 'utf-8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(html);
    } else {
      res.status(404).send('Topics page not ready');
    }
  });

  // Fallback: serve index.html for root (force no-cache)
  app.get('/', (_req, res) => {
    const indexPath = path.join(getPublicDir(), 'index.html');
    if (fs.existsSync(indexPath)) {
      const html = fs.readFileSync(indexPath, 'utf-8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
      });
      res.end(html);
    } else {
      res.status(404).send('Index not ready');
    }
  });

  return app;
}
