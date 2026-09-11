/**
 * migrate-inline-img-natural-size.ts
 *
 * 修复「小图标/栏目装饰图被拉满全宽」:旧 CSS `.tweet-inline-img { width: 100% }`
 * 把微信栏目装饰图(如 324×124「开发者·精选活动」)、小程序码(430×430)等小图
 * 强行放大到内容栏全宽(~680px),显示成"图标过大"。
 *
 * 新渲染规则改为 `max-width: 100%`(原始尺寸渲染、上限容器宽) + `margin: auto`(居中),
 * 大图(≥容器宽)视觉不变,小图按原始尺寸居中。
 *
 * 存量文章 HTML 内联 <style> 里有 3 个历史变体,逐一精确替换(保留各自圆角/阴影);
 * 视频封面盒规则 `.wechat-video-box .tweet-inline-img`(margin:0/border-radius:0)
 * 必须保持 100% 铺满,不在替换列表里。
 *
 * 用法(在 app 容器内):
 *   node -r ts-node/register/transpile-only scripts/migrate-inline-img-natural-size.ts          # 全量
 *   ONLY=<fileName>.html node -r ts-node/register/transpile-only scripts/migrate-inline-img-natural-size.ts
 *
 * 幂等:替换后不再含 `width: 100%` 基础规则,重跑无副作用。
 * 首次改动前备份 <file>.bak-inlineimg(已存在则不覆盖)。
 */
import * as fs from 'fs';
import * as path from 'path';

const ARTICLES_DIR = path.join(__dirname, '..', 'data', 'articles');
const ONLY = process.env.ONLY || '';

/** [旧规则, 新规则] — 3 个历史变体;只改 width→max-width 和 margin 居中,其余保留 */
const RULES: Array<[string, string]> = [
  [
    '.tweet-inline-img { display: block; width: 100%; height: auto; border-radius: 8px; margin: 20px 0; box-shadow: 0 4px 12px var(--shadow-sm); }',
    '.tweet-inline-img { display: block; max-width: 100%; height: auto; border-radius: 8px; margin: 20px auto; box-shadow: 0 4px 12px var(--shadow-sm); }',
  ],
  [
    '.tweet-inline-img { display: block; width: 100%; height: auto; border-radius: 4px; margin: 20px 0; }',
    '.tweet-inline-img { display: block; max-width: 100%; height: auto; border-radius: 4px; margin: 20px auto; }',
  ],
  [
    '.tweet-inline-img { display: block; width: 100%; height: auto; border-radius: 4px; margin: 16px 0; }',
    '.tweet-inline-img { display: block; max-width: 100%; height: auto; border-radius: 4px; margin: 16px auto; }',
  ],
];

function main() {
  const files = fs
    .readdirSync(ARTICLES_DIR)
    .filter(f => f.endsWith('.html') && (!ONLY || f === ONLY));
  let changed = 0;
  let skipped = 0;
  for (const f of files) {
    const p = path.join(ARTICLES_DIR, f);
    let html = fs.readFileSync(p, 'utf-8');
    let hit = 0;
    for (const [oldRule, newRule] of RULES) {
      if (html.includes(oldRule)) {
        html = html.split(oldRule).join(newRule);
        hit++;
      }
    }
    if (!hit) {
      skipped++;
      continue;
    }
    const bak = p + '.bak-inlineimg';
    if (!fs.existsSync(bak)) fs.writeFileSync(bak, fs.readFileSync(p, 'utf-8'));
    fs.writeFileSync(p, html);
    changed++;
    console.log(`[fixed] ${f} (${hit} rule variant(s))`);
  }
  console.log(`\nDone: ${changed} fixed, ${skipped} already-up-to-date, ${files.length} total`);
}

main();
