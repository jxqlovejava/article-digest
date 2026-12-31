/**
 * 主题聚合目录：文章保存（翻译+摘要完成）后自动归入层级主题。
 *
 * 设计要点：
 * - data/topics.json 是唯一的目录真相（注册表）：大类 → 子类 → 文章 fileName 列表
 * - meta.json 的 topics 字段冗余存主题名（文章页/列表直接用，不查注册表）
 * - LLM 只做「归档判断」：标题+摘要 → 归入现有子类 or 新建；匹配走全量名称归一化，
 *   prompt 里的目录截断 Top N 不会导致重复建类
 * - 触发三层兜底：保存路径 fire-and-forget → 补偿扫描（30min,扫有摘要但没主题的）
 *   → 存量 backfill 脚本
 * - 单篇可属最多 2 个主题（主+次），重派（force）会自动从旧子类摘除（move 语义）
 */

import fs from 'fs';
import path from 'path';
import { loadMeta, saveMeta, getArticlesDir } from './renderer';
import { chatWithJson, isLlmEnabled } from './llm';
import { shouldRetryFailedAttempt } from '../utils/translation-policy';

let topicLlmAttempts = 0;
const topicFlights = new Map<string, Promise<ArticleTopicRef[] | null>>();

const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOPICS_FILE = path.join(DATA_DIR, 'topics.json');
const ASSIGN_PROMPT_PATH = path.join(process.cwd(), 'prompts', 'topics', 'assign.md');

const MAX_TOPICS_PER_ARTICLE = 2;
const MAX_SUBS_IN_PROMPT = 50;
const MAX_NAME_CHARS = 20;   // 类/子类名超长（LLM 返回整句）直接丢弃

// ── 类型 ────────────────────────────────────────────────────────────────

/** 冗余在 meta.json 里的主题引用（文章级） */
export interface ArticleTopicRef {
  catId: string;
  catName: string;
  subId: string;
  subName: string;
  /** 同篇多个主题时第 1 个为主主题 */
  primary: boolean;
}

export interface TopicSub {
  id: string;
  name: string;
  articles: string[];
  createdAt: number;
}

export interface TopicCategory {
  id: string;
  name: string;
  subs: TopicSub[];
  createdAt: number;
}

export interface TopicRegistry {
  categories: TopicCategory[];
  updatedAt: number;
}

/** LLM 输出的原始指派 */
interface AssignOutput {
  assignments?: Array<{ category?: unknown; sub?: unknown }>;
}

/** 清洗后的指派请求 */
export interface AssignRequest {
  category: string;
  sub: string;
}

// ── 纯函数（可测试） ────────────────────────────────────────────────────

/**
 * 主题名归一化：去全部空白 + 小写。
 * 「AI 游戏」「ai游戏」「AI游戏」视为同名，防 LLM 漂移造重复类。
 */
export function normalizeTopicName(name: string): string {
  return (name || '').replace(/\s+/g, '').toLowerCase();
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 清洗 LLM 输出：只要字符串对、去重、限长、限个数 */
export function sanitizeAssignments(raw: unknown): AssignRequest[] {
  if (!raw || typeof raw !== 'object') return [];
  const arr = (raw as AssignOutput).assignments;
  if (!Array.isArray(arr)) return [];

  const out: AssignRequest[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const category = typeof item.category === 'string' ? item.category.trim() : '';
    const sub = typeof item.sub === 'string' ? item.sub.trim() : '';
    if (!category || !sub) continue;
    if (category.length > MAX_NAME_CHARS || sub.length > MAX_NAME_CHARS) continue;
    const key = `${normalizeTopicName(category)}/${normalizeTopicName(sub)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ category, sub });
    if (out.length >= MAX_TOPICS_PER_ARTICLE) break;
  }
  return out;
}

/**
 * 把一篇文章归到目标子类（find-or-create，move 语义）：
 * - 大类/子类按归一化名在全注册表匹配，命中复用（保留原有显示名，不被 LLM 变体改名）
 * - 未命中才新建；文章自动从非目标子类摘除（重派不留残渣）
 * 返回新注册表 + 冗余引用（不写盘，IO 由调用方做）
 */
export function applyAssignments(
  registry: TopicRegistry,
  fileName: string,
  requests: AssignRequest[],
): { registry: TopicRegistry; refs: ArticleTopicRef[] } {
  if (requests.length === 0) return { registry, refs: [] };

  const categories = [...registry.categories];
  const refs: ArticleTopicRef[] = [];

  for (const req of requests.slice(0, MAX_TOPICS_PER_ARTICLE)) {
    const catKey = normalizeTopicName(req.category);
    let catIdx = categories.findIndex(c => normalizeTopicName(c.name) === catKey);
    if (catIdx < 0) {
      categories.push({ id: newId('cat'), name: req.category, subs: [], createdAt: Date.now() });
      catIdx = categories.length - 1;
    }
    const cat = categories[catIdx];
    const subKey = normalizeTopicName(req.sub);
    let subIdx = cat.subs.findIndex(s => normalizeTopicName(s.name) === subKey);
    if (subIdx < 0) {
      cat.subs = [...cat.subs, { id: newId('sub'), name: req.sub, articles: [], createdAt: Date.now() }];
      subIdx = cat.subs.length - 1;
    }
    refs.push({
      catId: cat.id,
      catName: cat.name,
      subId: cat.subs[subIdx].id,
      subName: cat.subs[subIdx].name,
      primary: refs.length === 0,
    });
  }

  const targetIds = new Set(refs.map(r => r.subId));
  const nextCategories = categories.map(cat => ({
    ...cat,
    subs: cat.subs.map(sub => {
      const isTarget = targetIds.has(sub.id);
      const has = sub.articles.includes(fileName);
      if (isTarget && !has) return { ...sub, articles: [...sub.articles, fileName] };
      if (!isTarget && has) return { ...sub, articles: sub.articles.filter(a => a !== fileName) };
      return sub;
    }),
  }));

  return { registry: { ...registry, categories: nextCategories, updatedAt: Date.now() }, refs };
}

/** 清掉注册表里已不存在（被删/改名）的 fileName；返回新注册表 + 是否有变化 */
export function pruneRegistry(
  registry: TopicRegistry,
  validFileNames: Set<string>,
): { registry: TopicRegistry; changed: boolean } {
  let changed = false;
  const categories = registry.categories.map(cat => ({
    ...cat,
    subs: cat.subs.map(sub => {
      const kept = sub.articles.filter(a => validFileNames.has(a));
      if (kept.length !== sub.articles.length) {
        changed = true;
        return { ...sub, articles: kept };
      }
      return sub;
    }),
  }));
  if (!changed) return { registry, changed: false };
  return { registry: { ...registry, categories, updatedAt: Date.now() }, changed: true };
}

/** 构建 LLM 用户消息：标题 + 摘要 + 截断目录（子类按文章数倒序 Top N） */
export function buildAssignPayload(
  title: string,
  summary: string,
  registry: TopicRegistry,
  maxSubs: number = MAX_SUBS_IN_PROMPT,
): string {
  const pairs: Array<{ cat: TopicCategory; sub: TopicSub }> = [];
  for (const cat of registry.categories) {
    for (const sub of cat.subs) pairs.push({ cat, sub });
  }
  pairs.sort((a, b) => b.sub.articles.length - a.sub.articles.length);
  const shown = pairs.slice(0, maxSubs);

  let dir: string;
  if (shown.length === 0) {
    dir = '（目录为空，请为本文创建第一个主题）';
  } else {
    const lines: string[] = [`（共 ${registry.categories.length} 个大类 / ${pairs.length} 个子类${pairs.length > maxSubs ? `，仅列出文章数最多的 ${maxSubs} 个子类，都不合适可新建` : ''}）`];
    const catOrder: TopicCategory[] = [];
    for (const { cat } of shown) if (!catOrder.includes(cat)) catOrder.push(cat);
    catOrder.forEach((cat, i) => {
      lines.push(`${i + 1}. ${cat.name}`);
      for (const { sub } of shown.filter(p => p.cat === cat)) {
        lines.push(`   - ${sub.name}（${sub.articles.length} 篇）`);
      }
    });
    dir = lines.join('\n');
  }

  return `标题：${title}\n\n摘要：${summary}\n\n现有主题目录：\n${dir}`;
}

// ── 注册表 IO ───────────────────────────────────────────────────────────

export function loadRegistry(): TopicRegistry {
  if (!fs.existsSync(TOPICS_FILE)) return { categories: [], updatedAt: 0 };
  try {
    const raw = JSON.parse(fs.readFileSync(TOPICS_FILE, 'utf-8')) as TopicRegistry;
    if (!raw || !Array.isArray(raw.categories)) return { categories: [], updatedAt: 0 };
    return raw;
  } catch {
    return { categories: [], updatedAt: 0 };
  }
}

export function saveRegistry(registry: TopicRegistry): void {
  fs.mkdirSync(path.dirname(TOPICS_FILE), { recursive: true });
  fs.writeFileSync(TOPICS_FILE, JSON.stringify(registry, null, 2), 'utf-8');
}

// ── 文章页主题 chips 补丁 ───────────────────────────────────────────────

const CHIPS_RE = /<!--topic-chips-->[\s\S]*?<!--\/topic-chips-->/;

function escapeHtmlText(s: string): string {
  return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildChipsHtml(refs: ArticleTopicRef[]): string {
  if (refs.length === 0) return '';
  const links = refs.map(r =>
    `<a href="/topics?sub=${encodeURIComponent(r.subId)}" style="font-size:12px;color:var(--accent);text-decoration:none;padding:2px 10px;background:var(--accent-bg);border-radius:12px;white-space:nowrap">${escapeHtmlText(r.catName)} / ${escapeHtmlText(r.subName)}</a>`
  ).join('');
  return `<div class="topic-chips" style="display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0"><!--topic-chips-->${links}<!--/topic-chips--></div>`;
}

/**
 * 文章 HTML 是保存时预渲染的静态页，主题又是摘要生成后才指派——
 * 所以指派完成后回补丁文章页：在正文前注入主题 chips（链接用内联样式，
 * 左右对齐由文章页 .topic-chips CSS 提供；重复指派先剥旧块，幂等）。
 */
export function patchArticleChips(fileName: string, refs: ArticleTopicRef[]): void {
  try {
    const htmlPath = path.join(getArticlesDir(), fileName);
    if (!fs.existsSync(htmlPath)) return;
    let html = fs.readFileSync(htmlPath, 'utf-8');
    html = html.replace(CHIPS_RE, '');
    const chips = buildChipsHtml(refs);
    if (!chips) return;
    const marker = '<div class="article-content">';
    const idx = html.indexOf(marker);
    if (idx < 0) return;
    html = html.slice(0, idx) + chips + '\n      ' + html.slice(idx);
    fs.writeFileSync(htmlPath, html, 'utf-8');
  } catch (err) {
    console.error('[topics] patch chips failed:', err instanceof Error ? err.message : err);
  }
}

// ── 单篇指派 + 补偿扫描 ─────────────────────────────────────────────────

let promptCache: string | null = null;
function loadAssignPrompt(): string {
  if (!promptCache) {
    promptCache = fs.readFileSync(ASSIGN_PROMPT_PATH, 'utf-8');
  }
  return promptCache;
}

/**
 * 为单篇文章指派主题。前置条件：摘要已生成（无摘要返回 null，交给补偿扫描）。
 * 已有主题且非 force → 直接返回现有指派（幂等）。
 */
export function assignArticleTopics(
  fileName: string,
  opts?: { force?: boolean },
): Promise<ArticleTopicRef[] | null> {
  const existing = topicFlights.get(fileName);
  if (existing) return existing;
  const promise = assignArticleTopicsInner(fileName, opts).finally(() => {
    if (topicFlights.get(fileName) === promise) topicFlights.delete(fileName);
  });
  topicFlights.set(fileName, promise);
  return promise;
}

async function assignArticleTopicsInner(
  fileName: string,
  opts?: { force?: boolean },
): Promise<ArticleTopicRef[] | null> {
  if (!isLlmEnabled()) return null;

  const meta = loadMeta();
  const entry = meta.find(m => m.fileName === fileName);
  if (!entry || entry.hidden) return null;
  if (entry.topics && entry.topics.length > 0 && !opts?.force) return entry.topics;
  if (!entry.summary) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (!opts?.force && entry.topicLastStatus === 'failed'
    && !shouldRetryFailedAttempt(entry.topicAttemptedAt, entry.topicFailureCount, nowSec)) {
    return null;
  }

  const metaFiles = new Set(meta.map(m => m.fileName));
  const pruned = pruneRegistry(loadRegistry(), metaFiles);
  const registry = pruned.registry;

  // 请求前预写失败计数：抛错/返回空指派/进程重启都会退避，连续 5 次永久停试（force 可绕过）
  const preMeta = loadMeta();
  const preTarget = preMeta.find(m => m.fileName === fileName);
  if (!preTarget) return null;
  const prevFailures = preTarget.topicLastStatus === 'failed' ? (preTarget.topicFailureCount || 0) : 0;
  preTarget.topicAttemptedAt = nowSec;
  preTarget.topicLastStatus = 'failed';
  preTarget.topicFailureCount = prevFailures + 1;
  saveMeta(preMeta);

  topicLlmAttempts++;
  let raw: unknown;
  try {
    raw = await chatWithJson<AssignOutput>(
      [
        { role: 'system', content: loadAssignPrompt() },
        { role: 'user', content: buildAssignPayload(entry.title, entry.summary, registry) },
      ],
      { temperature: 0.2, source: 'topics' },
    );
  } catch (err) {
    console.error(`[topics] LLM assign failed for ${fileName}:`, err instanceof Error ? err.message : err);
    return null;
  }

  const requests = sanitizeAssignments(raw);
  if (requests.length === 0) {
    console.error(`[topics] invalid assign output for ${fileName}:`, JSON.stringify(raw).slice(0, 120));
    return null;
  }

  const applied = applyAssignments(registry, fileName, requests);
  // 两次写盘之间无 await，尽量缩小并发窗口（meta.json 的写并发风险与 summary.ts 同级）
  saveRegistry(applied.registry);

  const fresh = loadMeta();
  const target = fresh.find(m => m.fileName === fileName);
  if (!target) return null;
  target.topics = applied.refs;
  target.topicAttemptedAt = Math.floor(Date.now() / 1000);
  target.topicLastStatus = 'success';
  target.topicFailureCount = 0;
  saveMeta(fresh);

  patchArticleChips(fileName, applied.refs);
  console.log(`[topics] ${fileName} → ${applied.refs.map(r => `${r.catName}/${r.subName}`).join(', ')}`);
  return applied.refs;
}

/** 补偿扫描：扫有摘要但没主题的文章；scanned 只计真实 LLM 尝试，冷却/停试候选不占额度 */
export async function scanUnassignedTopics(limit = 4): Promise<{ scanned: number; assigned: number }> {
  if (!isLlmEnabled() || limit <= 0) return { scanned: 0, assigned: 0 };
  const candidates = loadMeta().filter(m => !m.hidden && m.summary && !(m.topics && m.topics.length));

  let scanned = 0;
  let assigned = 0;
  for (const m of candidates) {
    if (scanned >= limit || !isLlmEnabled()) break;
    const before = topicLlmAttempts;
    const refs = await assignArticleTopics(m.fileName).catch(() => null);
    scanned += topicLlmAttempts - before;
    if (refs && refs.length > 0) assigned++;
  }
  return { scanned, assigned };
}

// ── 浏览树（API/页面用） ────────────────────────────────────────────────

export interface TopicsTreeArticle {
  fileName: string;
  title: string;
  author: string;
  unread?: boolean;
  savedTimestamp: number;
}

export interface TopicsTreeSub {
  id: string;
  name: string;
  articles: TopicsTreeArticle[];
}

export interface TopicsTreeCat {
  id: string;
  name: string;
  subs: TopicsTreeSub[];
}

export interface TopicsTree {
  categories: TopicsTreeCat[];
  totalArticles: number;
  updatedAt: number;
}

/** 注册表 × meta join 出浏览树：隐藏/已删文章剔除，子类/大类按文章数倒序 */
export function getTopicsTree(): TopicsTree {
  const meta = loadMeta().filter(m => !m.hidden);
  const byFile = new Map(meta.map(m => [m.fileName, m]));

  const pruned = pruneRegistry(loadRegistry(), new Set(meta.map(m => m.fileName)));
  if (pruned.changed) saveRegistry(pruned.registry);

  let totalArticles = 0;
  const categories = pruned.registry.categories
    .map(cat => {
      const subs = cat.subs
        .map(sub => ({
          id: sub.id,
          name: sub.name,
          articles: sub.articles
            .map(f => byFile.get(f))
            .filter((m): m is NonNullable<typeof m> => !!m)
            .map(m => ({
              fileName: m.fileName,
              title: m.title,
              author: m.author,
              unread: m.unread,
              savedTimestamp: m.savedTimestamp || 0,
            }))
            .sort((a, b) => b.savedTimestamp - a.savedTimestamp),
        }))
        .filter(sub => sub.articles.length > 0)
        .sort((a, b) => b.articles.length - a.articles.length);
      return { id: cat.id, name: cat.name, subs };
    })
    .filter(cat => cat.subs.length > 0)
    .sort((a, b) => b.subs.reduce((n, s) => n + s.articles.length, 0) - a.subs.reduce((n, s) => n + s.articles.length, 0));

  const seen = new Set<string>();
  for (const cat of categories) for (const sub of cat.subs) for (const a of sub.articles) seen.add(a.fileName);
  totalArticles = seen.size;

  return { categories, totalArticles, updatedAt: pruned.registry.updatedAt };
}

// ── 维护：合并子类 ──────────────────────────────────────────────────────

/**
 * 把 fromSubId 并入 toSubId（名称漂移的人工兜底）：文章迁移、源子类删除、
 * meta.json 里的冗余引用同步改写。
 */
export function mergeSubs(fromSubId: string, toSubId: string): { ok: boolean; error?: string } {
  if (fromSubId === toSubId) return { ok: false, error: 'from 与 to 相同' };
  const registry = loadRegistry();

  let from: { cat: TopicCategory; sub: TopicSub } | null = null;
  let to: { cat: TopicCategory; sub: TopicSub } | null = null;
  for (const cat of registry.categories) {
    for (const sub of cat.subs) {
      if (sub.id === fromSubId) from = { cat, sub };
      if (sub.id === toSubId) to = { cat, sub };
    }
  }
  if (!from || !to) return { ok: false, error: '子类不存在' };

  const toArticles = new Set(to.sub.articles);
  for (const a of from.sub.articles) toArticles.add(a);

  const categories = registry.categories
    .map(cat => ({
      ...cat,
      subs: cat.subs
        .map(sub => (sub.id === toSubId ? { ...sub, articles: [...toArticles] } : sub))
        .filter(sub => sub.id !== fromSubId),
    }))
    .filter(cat => cat.subs.length > 0);
  saveRegistry({ ...registry, categories, updatedAt: Date.now() });

  const fresh = loadMeta();
  let dirty = false;
  for (const m of fresh) {
    if (!m.topics || !m.topics.some(t => t.subId === fromSubId)) continue;
    const next = m.topics
      .map(t => (t.subId === fromSubId
        ? { catId: to.cat.id, catName: to.cat.name, subId: to.sub.id, subName: to.sub.name, primary: t.primary }
        : t))
      .filter((t, i, arr) => arr.findIndex(x => x.subId === t.subId) === i);
    m.topics = next;
    dirty = true;
    patchArticleChips(m.fileName, next);
  }
  if (dirty) saveMeta(fresh);
  return { ok: true };
}
