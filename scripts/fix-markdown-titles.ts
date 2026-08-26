/**
 * fix-markdown-titles.ts
 *
 * 一次性存量修复:把翻译标题里的 markdown 标记剥掉(历史 bug —— LLM 翻译
 * 标题时输出 `# 第一性原理：产品经理的核心技能`,meta.title 和文章 h1 都带了 #)。
 *
 * 同步更新 meta.title + 文章 HTML 的 h1/<title>/var title,然后重建索引。
 * 后续新翻译由 renderer 的 normalizeTitle() 预防。
 *
 * Usage(容器内):
 *   node -r ts-node/register/transpile-only scripts/fix-markdown-titles.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { loadMeta, saveMeta, rebuildIndex } from '../src/services/renderer';
import { normalizeTitle } from '../src/utils/textDecode';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.join(BASE, 'data', 'articles');

// `# ` 必须有空格才算 markdown 标题(`#突破` 是 hashtag,不能剥)
const MARKER_RE = /^(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+)/;

async function main() {
  const meta = loadMeta();
  let fixed = 0;
  for (const entry of meta) {
    const t = entry.title || '';
    if (!MARKER_RE.test(t)) continue;
    const clean = normalizeTitle(t);
    if (clean === t) continue;

    // 1) meta.title
    entry.title = clean;

    // 2) 文章 HTML 的 h1 / <title> / var title
    const p = path.join(ARTICLES_DIR, entry.fileName);
    if (fs.existsSync(p)) {
      let html = fs.readFileSync(p, 'utf-8');
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const cleanHtml = esc(clean);
      html = html.replace(/<h1 class="article-title">[\s\S]*?<\/h1>/, `<h1 class="article-title">${cleanHtml}</h1>`);
      html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${cleanHtml}</title>`);
      html = html.replace(/var title = "[^"]*";/, `var title = "${cleanHtml.replace(/"/g, '\\"')}";`);
      fs.writeFileSync(p, html, 'utf-8');
    }

    console.log(`[fix-title] "${t}" → "${clean}"`);
    fixed++;
  }
  if (fixed > 0) {
    saveMeta(meta);
    await rebuildIndex();
    console.log(`[fix-title] done, fixed ${fixed} articles, index rebuilt`);
  } else {
    console.log('[fix-title] no markdown-prefixed titles found');
  }
}

main().catch(err => {
  console.error('[fix-title] fatal:', err);
  process.exit(1);
});
