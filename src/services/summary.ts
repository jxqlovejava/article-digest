/**
 * 文章摘要层（借鉴 ai-research-os 的 wiki/sources 思路）：
 * 每篇文章一段 100-200 字中文摘要，存 meta.json 的 summary 字段。
 * 供递进式 RAG 的「摘要优先」层：候选扩容靠摘要，原文按需展开。
 *
 * 生成时机：
 * 1. saveTweet 保存中文文章后（外文文章等翻译完成后再生成，摘要基于中文正文）
 * 2. translateArticleContent 翻译完成后（force 重新生成）
 * 3. scanMissingSummaries 定时补偿扫描（兜底 fire-and-forget 失败 + 存量回填）
 */

import fs from 'fs';
import path from 'path';
import { chat, isLlmEnabled } from './llm';
import { looksLikeRefusal } from './translate';
import { loadMeta, saveMeta, getArticlesDir } from './renderer';

const SUMMARY_PROMPT_PATH = path.join(process.cwd(), 'prompts', 'summary.md');
const SUMMARY_INPUT_CHARS = 8000;   // 摘要输入正文上限
const SUMMARY_MIN_CHARS = 30;       // 输出低于此长度视为失败

let promptCache: string | null = null;
function loadSummaryPrompt(): string {
  if (!promptCache) {
    promptCache = fs.readFileSync(SUMMARY_PROMPT_PATH, 'utf-8');
  }
  return promptCache;
}

function extractPlainText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 清洗 LLM 摘要输出：去围栏/「摘要：」前缀/包裹引号，只取第一段；
 * 道歉拒绝或太短 → null（不重试，留给下一轮补偿扫描）。
 */
export function cleanSummaryOutput(raw: string): string | null {
  let s = (raw || '').trim();
  s = s.replace(/^```(?:\w+)?\s*/, '').replace(/```\s*$/, '').trim();
  // 模型有时在摘要后追加解释，只取第一段
  s = s.split(/\n{2,}/)[0].trim();
  s = s.replace(/^(摘要|总结|Summary)[:：]\s*/i, '');
  s = s.replace(/^["'「『]+/, '').replace(/["'」』]+$/, '').trim();
  if (s.length < SUMMARY_MIN_CHARS) return null;
  if (looksLikeRefusal(s)) return null;
  return s;
}

/**
 * 为单篇文章生成摘要并写回 meta.json。
 * 已有摘要且未指定 force → 直接返回现有摘要。
 */
export async function generateArticleSummary(
  fileName: string,
  opts?: { force?: boolean }
): Promise<string | null> {
  if (!isLlmEnabled()) return null;

  const meta = loadMeta();
  const entry = meta.find(m => m.fileName === fileName);
  if (!entry) return null;
  if (entry.summary && !opts?.force) return entry.summary;

  const htmlPath = path.join(getArticlesDir(), fileName);
  if (!fs.existsSync(htmlPath)) return null;
  const text = extractPlainText(fs.readFileSync(htmlPath, 'utf-8'));
  // 太短不需要摘要——meta.contentKey 已覆盖全文
  if (text.length < 100) return null;
  const input = text.length > SUMMARY_INPUT_CHARS
    ? text.substring(0, SUMMARY_INPUT_CHARS) + '…'
    : text;

  let raw: string;
  try {
    raw = await chat([
      { role: 'system', content: loadSummaryPrompt() },
      { role: 'user', content: `标题：${entry.title}\n\n正文：\n${input}` },
    ], { temperature: 0.2, maxTokens: 512, source: 'summary' });
  } catch (err) {
    console.error(`[summary] LLM call failed for ${fileName}:`, err instanceof Error ? err.message : err);
    return null;
  }

  const summary = cleanSummaryOutput(raw);
  if (!summary) {
    console.error(`[summary] Invalid summary output for ${fileName}:`, raw.slice(0, 80));
    return null;
  }

  // 重新加载再写：生成期间可能有 pin/read/翻译等并发 meta 更新
  const fresh = loadMeta();
  const target = fresh.find(m => m.fileName === fileName);
  if (!target) return null;
  target.summary = summary;
  saveMeta(fresh);
  return summary;
}

/**
 * 摘要补偿扫描：为缺摘要的可见文章补生成。
 * 每轮上限 limit 篇，避免 LLM 突发；启动延迟 + 定时调用。
 */
export async function scanMissingSummaries(limit = 4): Promise<{ scanned: number; generated: number }> {
  if (!isLlmEnabled()) return { scanned: 0, generated: 0 };
  const candidates = loadMeta().filter(m => !m.hidden && !m.summary);
  if (candidates.length === 0) return { scanned: 0, generated: 0 };

  let generated = 0;
  for (const m of candidates.slice(0, limit)) {
    const s = await generateArticleSummary(m.fileName).catch(() => null);
    if (s) generated++;
  }
  return { scanned: candidates.length, generated };
}
