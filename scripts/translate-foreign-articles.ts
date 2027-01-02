/**
 * translate-foreign-articles.ts
 *
 * 存量批量:把知识库里所有非中文文章(英/西/日/韩…)翻译成中文(标题+正文)。
 *
 * ## 策略:行内聚合翻译单元(与 renderer 异步翻译共用 src/utils/htmlTranslateUnits.ts)
 *
 * 1. 行内标签(`<strong>` 等)不切断句子,整句作为一个单元送翻,避免碎片漏翻(`para o`)
 * 2. 输入先 `decodeTextEntities` 解码 `&quot;`/`&amp;quot;`,输出只 `escapeHtmlText` 转义 `&<>`,
 *    杜绝 `&amp;quot;` 双重转义
 * 3. 单元级 `shouldTranslateText` 放行 `O que é` 等完整短外文,跳过纯数字/缩写/已含汉字单元
 * 4. 译文校验行内标签序列后原位回填原标签(属性保留),校验失败回退纯文本回填
 *
 *   标题同样纯文本翻译,同步 <title>、<h1>、var title、meta.json、FTS 索引
 *
 * 原文备份 <file>.bak-trans;meta.json 备份 meta.json.bak-trans
 * 翻译失败(HTML 写盘前任一步抛错)从 .bak-trans 恢复,不影响其他文章。
 *
 * Usage:
 *   DRY=1 npx ts-node scripts/translate-foreign-articles.ts   # 只探测
 *   npx ts-node scripts/translate-foreign-articles.ts          # 实跑
 *   ONLY=<fileName> npx ts-node scripts/translate-foreign-articles.ts  # 只翻某一篇
 */

import * as fs from 'fs';
import * as path from 'path';
import { isLlmEnabled } from '../src/services/llm';
import { isNonChinese, shouldTranslateText, translateMarkdown, translateWithPasses } from '../src/services/translate';
import { normalizeTitle, escapeHtmlText } from '../src/utils/textDecode';
import { stripHtmlToText, translateHtmlUnits } from '../src/utils/htmlTranslateUnits';
import { insertArticle as insertSearchArticle, generateEmbedding } from '../src/services/search';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.join(BASE, 'data', 'articles');
const META_PATH = path.join(BASE, 'data', 'meta.json');
const DRY = process.env.DRY === '1';
const ONLY = process.env.ONLY || '';

const stripTags = stripHtmlToText;

/** 提取 article-content 内部 HTML */
function extractContentInner(html: string): { inner: string; start: number; end: number } | null {
  const m = html.match(/(<div class="article-content">)([\s\S]*?)(<\/div>\s*(?:<div class="article-footer"|<div class="share-overlay"))/);
  if (!m || m.index === undefined) return null;
  const start = m.index + m[1].length;
  return { inner: m[2], start, end: start + m[2].length };
}

// ---- 主流程 ----

async function main() {
  const meta: any[] = JSON.parse(fs.readFileSync(META_PATH, 'utf-8'));
  const metaMap = new Map(meta.map(m => [m.fileName, m]));
  let files = fs.readdirSync(ARTICLES_DIR).filter(f => f.endsWith('.html'));
  if (ONLY) files = files.filter(f => f === ONLY);

  // ---- 探测 ----
  const candidates: string[] = [];
  for (const f of files) {
    // 内嵌 hidden 子文章只作本地详情页，任何批量/单篇翻译都不消耗 token。
    if (metaMap.get(f)?.hidden) continue;
    const html = fs.readFileSync(path.join(ARTICLES_DIR, f), 'utf-8');
    const title = (html.match(/<h1 class="article-title">([\s\S]*?)<\/h1>/)?.[1] || '').trim();
    const c = extractContentInner(html);
    if (isNonChinese(stripTags(title + ' ' + (c ? c.inner.substring(0, 3000) : '')).substring(0, 1500))) {
      candidates.push(f);
    }
  }
  console.log(`扫描 ${files.length} 篇,非中文候选 ${candidates.length} 篇`);
  if (DRY || candidates.length === 0) return;
  if (!isLlmEnabled()) { console.error('LLM not configured'); process.exit(1); }

  fs.copyFileSync(META_PATH, META_PATH + '.bak-trans');

  let done = 0, failed = 0;
  const CONCURRENCY = 3;

  const processArticle = async (file: string) => {
    const p = path.join(ARTICLES_DIR, file);
    let html = fs.readFileSync(p, 'utf-8');
    // 保留首次备份(.bak-trans 已存在就不覆盖,避免丢原文)
    if (!fs.existsSync(p + '.bak-trans')) {
      fs.copyFileSync(p, p + '.bak-trans');
    }
    // HTML 写入成功后的收尾步骤(搜索索引/embedding)失败绝不能回滚文件——
    // 否则已翻译成果被英文备份覆盖:meta 已写中文、正文退回英文,且这类文章
    // 多无 .orig.md,补偿扫描发现不了(180 篇 meta-中文/正文-英文事故根因)
    let htmlWritten = false;
    try {
      // 1. 标题 (纯文本翻译)
      const oldTitle = stripTags(html.match(/<h1 class="article-title">([\s\S]*?)<\/h1>/)?.[1] || '');
      const newTitle = (normalizeTitle((await translateWithPasses(oldTitle, { noStripMarker: false })).replace(/<[^>]+>/g, '')) || oldTitle).substring(0, 80);
      const ht = escapeHtmlText(newTitle);
      const jsTitle = newTitle.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/</g, '\\x3c');
      html = html.replace(/<h1 class="article-title">[\s\S]*?<\/h1>/, () => `<h1 class="article-title">${ht}</h1>`);
      html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${ht}</title>`);
      html = html.replace(/var title = "(?:[^"\\]|\\.)*";/, () => `var title = "${jsTitle}";`);

      // 2. 正文 (行内聚合翻译单元)
      const c = extractContentInner(html);
      if (!c) throw new Error('content div not found');

      const trRes = await translateHtmlUnits({
        inner: c.inner,
        shouldTranslate: shouldTranslateText,
        shouldContinue: () => isLlmEnabled(),
        batchDelayMs: 300,
        translateBatch: async (numbered) => {
          const out = await translateMarkdown(numbered, { allowShort: true });
          return { text: out.text, failed: out.status === 'failed', parseOnFailed: out.translated };
        },
      });
      const newInner = trRes.inner;
      html = html.substring(0, c.start) + newInner + html.substring(c.end);
      fs.writeFileSync(p, html, 'utf-8');
      htmlWritten = true;

      // 3. meta + 搜索索引(索引失败不致命,绝不能让翻译成果被回滚)
      const entry: any = metaMap.get(file);
      const newPlain = stripTags(newInner);
      if (entry) {
        entry.title = newTitle;
        entry.contentKey = newPlain.substring(0, 200);
      }
      try {
        insertSearchArticle({
          fileName: file,
          title: newTitle,
          author: entry?.author || '',
          authorHandle: entry?.authorHandle || '',
          body: newPlain,
        });
      } catch (idxErr) {
        console.error(`[→zh] search index fail ${file}(译文已保留,可重跑 reindex-translated): ${idxErr instanceof Error ? idxErr.message : idxErr}`);
      }
      generateEmbedding(file, `${newTitle}\n${entry?.author || ''}\n${newPlain}`).catch(() => {});
      done++;
      console.log(`[→zh] ${file} | ${trRes.totalItems} texts | ${oldTitle.substring(0, 35)} → ${newTitle.substring(0, 35)}`);
    } catch (err) {
      failed++;
      if (htmlWritten) {
        // 译文已落盘,只日志不回滚
        console.error(`[→zh] POST-WRITE FAIL ${file}(译文已保留): ${err instanceof Error ? err.message : err}`);
      } else {
        console.error(`[→zh] FAIL ${file}: ${err instanceof Error ? err.message : err}(已从备份恢复)`);
        fs.copyFileSync(p + '.bak-trans', p);
      }
    }
  };

  for (let i = 0; i < candidates.length; i += CONCURRENCY) {
    await Promise.all(candidates.slice(i, i + CONCURRENCY).map(processArticle));
  }

  fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + '\n');
  console.log(`\nDone. translated: ${done}, failed: ${failed}. 重启容器重建索引页后生效。`);
}

main().catch(err => { console.error(err); process.exit(1); });
