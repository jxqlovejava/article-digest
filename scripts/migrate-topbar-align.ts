/**
 * migrate-topbar-align.ts
 *
 * 文章页桌面端(≥769px)顶部返回/分享/主题图标与内容列(头图)左右边缘对齐:
 * .top-bar 去掉 16px 横向 padding,主题按钮负 margin 抵消 36px 按钮内 16px 图标的留白。
 *
 * 只处理现代模板(含 `padding: max(8px, env(safe-area-inset-top)) 16px 12px` 的 .top-bar)。
 * 用法(在 app 容器内):
 *   node -r ts-node/register/transpile-only scripts/migrate-topbar-align.ts          # 全量
 *   ONLY=<fileName>.html node -r ts-node/register/transpile-only scripts/migrate-topbar-align.ts
 *
 * 幂等:已注入 `.top-bar { padding-left: 0` 的跳过。备份 <file>.bak-topbar(已存在不覆盖)。
 */
import * as fs from 'fs';
import * as path from 'path';

const ARTICLES_DIR = path.join(__dirname, '..', 'data', 'articles');
const ONLY = process.env.ONLY || '';

const OLD_MEDIA = `    @media (min-width: 769px) {
      .article-title { font-size: 30px; }`;

const NEW_MEDIA = `    @media (min-width: 769px) {
      .top-bar { padding-left: 0; padding-right: 0; }
      .top-bar .theme-btn { margin-right: -10px; }
      .article-title { font-size: 30px; }`;

const MODERN_TOPBAR = 'padding: max(8px, env(safe-area-inset-top)) 16px 12px';
const MARKER = '.top-bar { padding-left: 0;';

function main() {
  const files = fs
    .readdirSync(ARTICLES_DIR)
    .filter(f => f.endsWith('.html') && (!ONLY || f === ONLY));
  let changed = 0;
  let skipped = 0;
  let oldTemplate = 0;
  for (const f of files) {
    const p = path.join(ARTICLES_DIR, f);
    const html = fs.readFileSync(p, 'utf-8');
    if (!html.includes(MODERN_TOPBAR)) {
      oldTemplate++;
      continue;
    }
    if (html.includes(MARKER)) {
      skipped++;
      continue;
    }
    if (!html.includes(OLD_MEDIA)) {
      console.log(`[skip] ${f}: media block not found`);
      skipped++;
      continue;
    }
    const bak = p + '.bak-topbar';
    if (!fs.existsSync(bak)) fs.writeFileSync(bak, html);
    fs.writeFileSync(p, html.replace(OLD_MEDIA, NEW_MEDIA));
    changed++;
    if (ONLY) console.log(`[fixed] ${f}`);
  }
  console.log(`\nDone: ${changed} fixed, ${skipped} already-up-to-date/skipped, ${oldTemplate} old-template untouched, ${files.length} total`);
}

main();
