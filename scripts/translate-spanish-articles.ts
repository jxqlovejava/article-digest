/**
 * translate-spanish-articles.ts
 *
 * 把知识库里的西班牙语文章翻译成中文(标题+正文),其他语言不动。
 *
 * 使用与 translate-foreign-articles.ts 及 renderer 异步翻译共用的行内聚合翻译单元
 * (src/utils/htmlTranslateUnits.ts):整句送翻、原位回填标签、实体安全编解码。
 *
 * 原文备份 <file>.bak-es,meta.json 备份 meta.json.bak-es
 * 翻译失败(HTML 写盘前抛错)自动恢复。
 *
 * Usage:
 *   DRY=1 npx ts-node scripts/translate-spanish-articles.ts   # 只探测不改动
 *   npx ts-node scripts/translate-spanish-articles.ts          # 实际翻译
 */

import * as fs from 'fs';
import * as path from 'path';
import { isLlmEnabled } from '../src/services/llm';
import { shouldTranslateText, translateMarkdown, translateWithPasses } from '../src/services/translate';
import { normalizeTitle, escapeHtmlText } from '../src/utils/textDecode';
import { stripHtmlToText, translateHtmlUnits } from '../src/utils/htmlTranslateUnits';
import { insertArticle as insertSearchArticle, generateEmbedding } from '../src/services/search';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.join(BASE, 'data', 'articles');
const META_PATH = path.join(BASE, 'data', 'meta.json');
const DRY = process.env.DRY === '1';

// 只用英语中不会出现的西语词(a/no/me/es/y 这类短词英语也用,会误判)
const ES_STOP = new Set(('el la de que en los las una por con para del como pero sus este esta esto muy sin sobre tambien hasta hay donde desde todo nos ni ese eso entre cuando puede ser tiene anos dia asi mismo otro otra otros antes despues solo tiempo quien ahora cada mucho poco nada algo').split(' '));

const stripTags = stripHtmlToText;

function isSpanish(text: string): { hit: boolean; special: number; stops: number; latin: number } {
  const cjk = (text.match(/[一-鿿]/g) || []).length;
  const special = (text.match(/[¿¡ñáéíóúüÑÁÉÍÓÚÜ]/g) || []).length;
  const words = text.toLowerCase().match(/[a-záéíóúüñ]+/g) || [];
  const stops = words.filter(w => ES_STOP.has(w)).length;
  const latin = words.length;
  const hit = latin >= 15 && cjk < latin * 0.2 && (special >= 2 || (stops >= 6 && stops / latin > 0.08));
  return { hit, special, stops, latin };
}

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
  const files = fs.readdirSync(ARTICLES_DIR).filter(f => f.endsWith('.html'));

  // ---- 探测 ----
  const candidates: { file: string; title: string }[] = [];
  for (const f of files) {
    // 内嵌 hidden 子文章只作本地详情页，任何批量/单篇翻译都不消耗 token。
    if (metaMap.get(f)?.hidden) continue;
    const html = fs.readFileSync(path.join(ARTICLES_DIR, f), 'utf-8');
    const title = (html.match(/<h1 class="article-title">([\s\S]*?)<\/h1>/)?.[1] || '').trim();
    const c = extractContentInner(html);
    const probe = stripTags(title + ' ' + (c ? c.inner.substring(0, 3000) : '')).substring(0, 1500);
    const det = isSpanish(probe);
    if (det.hit) candidates.push({ file: f, title: stripTags(title).substring(0, 60) + ` [西语标记${det.special} 停用词${det.stops}/${det.latin}]` });
  }
  console.log(`扫描 ${files.length} 篇,探测到西班牙语 ${candidates.length} 篇:`);
  candidates.forEach(c => console.log(`  ${c.file} | ${c.title}`));
  if (DRY || candidates.length === 0) return;
  if (!isLlmEnabled()) { console.error('LLM not configured'); process.exit(1); }

  fs.copyFileSync(META_PATH, META_PATH + '.bak-es');

  // ---- 翻译 ----
  let done = 0, failed = 0;
  for (const { file } of candidates) {
    const p = path.join(ARTICLES_DIR, file);
    let html = fs.readFileSync(p, 'utf-8');
    if (!fs.existsSync(p + '.bak-es')) {
      fs.copyFileSync(p, p + '.bak-es');
    }
    let htmlWritten = false;
    try {
      // 1. 标题 (纯文本)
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

      // 3. meta + 搜索索引(写盘后失败不回滚已翻译 HTML)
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
        console.error(`[es→zh] search index fail ${file}(译文已保留): ${idxErr instanceof Error ? idxErr.message : idxErr}`);
      }
      generateEmbedding(file, `${newTitle}\n${entry?.author || ''}\n${newPlain}`).catch(() => {});
      done++;
      console.log(`[es→zh] ${file} | ${trRes.totalItems} texts | ${oldTitle.substring(0, 30)} → ${newTitle.substring(0, 30)}`);
    } catch (err) {
      failed++;
      if (htmlWritten) {
        console.error(`[es→zh] POST-WRITE FAIL ${file}(译文已保留): ${err instanceof Error ? err.message : err}`);
      } else {
        console.error(`[es→zh] FAIL ${file}: ${err instanceof Error ? err.message : err}(已从备份恢复)`);
        fs.copyFileSync(p + '.bak-es', p);
      }
    }
  }

  fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + '\n');
  console.log(`\nDone. translated: ${done}, failed: ${failed}. 重启容器重建索引页后生效。`);
}

main().catch(err => { console.error(err); process.exit(1); });
