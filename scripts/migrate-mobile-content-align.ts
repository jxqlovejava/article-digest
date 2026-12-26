/**
 * migrate-mobile-content-align.ts
 *
 * 主题 chips 与正文左右对齐；手机端头图按正文实际间距内缩，与标题/正文对齐。
 * 只处理可识别的扁平模板；旧卡片模板已经对齐，保持原样。
 *
 * 用法（app 容器内）：
 *   node -r ts-node/register/transpile-only scripts/migrate-mobile-content-align.ts
 *   ONLY=<fileName>.html node -r ts-node/register/transpile-only scripts/migrate-mobile-content-align.ts
 *   DRY_RUN=1 node -r ts-node/register/transpile-only scripts/migrate-mobile-content-align.ts
 *
 * 幂等；备份 <file>.bak-mobile-align（已存在不覆盖）。
 */
import * as fs from 'fs';
import * as path from 'path';

const ARTICLES_DIR = process.env.ARTICLES_DIR || path.join(__dirname, '..', 'data', 'articles');
const ONLY = process.env.ONLY || '';
const DRY_RUN = process.env.DRY_RUN === '1';

const MARKER = '/* mobile-content-align v1 */';
const OLD_CHIPS_OPEN = '<div style="display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0"><!--topic-chips-->';
const NEW_CHIPS_OPEN = '<div class="topic-chips" style="display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0"><!--topic-chips-->';

function ruleBody(css: string, selector: '.article-card' | '.article-content'): string | null {
  return css.match(new RegExp(`\\${selector}\\s*\\{([^}]*)\\}`))?.[1] || null;
}

function horizontalPadding(rule: string): string | null {
  const value = rule.match(/(?:^|;)\s*padding\s*:\s*([^;}]+)/)?.[1]
    .replace(/\s*!important\s*$/, '').trim();
  if (!value) return null;
  const parts = value.split(/\s+/);
  const horizontal = parts.length === 1 ? parts[0]
    : parts.length === 2 || parts.length === 3 ? parts[1]
    : parts.length === 4 && parts[1] === parts[3] ? parts[1]
    : null;
  return horizontal && /^(?:0|\d+(?:\.\d+)?px)$/.test(horizontal) ? horizontal : null;
}

function mediaBody(css: string, query: string): string {
  const match = new RegExp(`@media\\s*\\(${query}\\)\\s*\\{`).exec(css);
  if (!match) return '';
  const open = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}' && --depth === 0) return css.slice(open + 1, i);
  }
  return '';
}

function buildAlignCss(css: string): string | null {
  const baseCss = css.slice(0, css.indexOf('@media') >= 0 ? css.indexOf('@media') : css.length);
  const cardRule = ruleBody(baseCss, '.article-card');
  const cardPadding = cardRule ? horizontalPadding(cardRule) : null;
  if (cardPadding === null || Number.parseFloat(cardPadding) !== 0 || /padding-(?:left|right)\s*:/.test(cardRule || '')) return null;

  const baseRule = ruleBody(baseCss, '.article-content');
  const base = baseRule ? horizontalPadding(baseRule) : null;
  if (!base) return null;
  const desktopRule = ruleBody(mediaBody(css, 'min-width: 769px'), '.article-content');
  const mobileRule = ruleBody(mediaBody(css, 'max-width: 480px'), '.article-content');
  const desktop = (desktopRule && horizontalPadding(desktopRule)) || base;
  const mobile = (mobileRule && horizontalPadding(mobileRule)) || base;
  const mobileWidth = Number.parseFloat(mobile) * 2;

  return `    ${MARKER}
    /* chips/头图与正文左右对齐(桌面头图保持通栏) */
    .topic-chips { padding: 0 ${base}; }
    @media (min-width: 769px) {
      .topic-chips { padding: 0 ${desktop}; }
    }
    @media (max-width: 480px) {
      .topic-chips { padding: 0 ${mobile}; }
      .header-img { width: calc(100% - ${mobileWidth}px); margin-left: ${mobile}; margin-right: ${mobile}; }
    }
`;
}

function main(): void {
  const files = fs.readdirSync(ARTICLES_DIR)
    .filter(f => f.endsWith('.html') && (!ONLY || f === ONLY));
  let changed = 0;
  let skipped = 0;

  for (const [index, file] of files.entries()) {
    const filePath = path.join(ARTICLES_DIR, file);
    const html = fs.readFileSync(filePath, 'utf-8');
    let next = html;

    if (!next.includes(MARKER)) {
      const styleStart = next.indexOf('<style');
      const styleEnd = next.indexOf('</style>');
      if (styleStart < 0 || styleEnd < styleStart) {
        console.log(`[skip] ${file}: main style block not found`);
        skipped++;
        continue;
      }
      const cssStart = next.indexOf('>', styleStart) + 1;
      const alignCss = buildAlignCss(next.slice(cssStart, styleEnd));
      if (!alignCss) {
        console.log(`[skip] ${file}: unrecognized or card-padded layout`);
        skipped++;
        continue;
      }
      next = next.slice(0, styleEnd) + alignCss + '  ' + next.slice(styleEnd);
    }
    next = next.split(OLD_CHIPS_OPEN).join(NEW_CHIPS_OPEN);

    if (next === html) {
      skipped++;
      continue;
    }
    if (!DRY_RUN) {
      const backup = filePath + '.bak-mobile-align';
      if (!fs.existsSync(backup)) fs.writeFileSync(backup, html);
      fs.writeFileSync(filePath, next);
    }
    changed++;
    if (ONLY || changed % 500 === 0) console.log(`[${DRY_RUN ? 'would fix' : 'fixed'} ${changed}/${files.length}] ${file}`);
    if (index === files.length - 1 && changed % 500 !== 0 && !ONLY) console.log(`[progress] ${files.length}/${files.length}`);
  }

  console.log(`\nDone: ${changed} ${DRY_RUN ? 'would change' : 'changed'}, ${skipped} unchanged/skipped, ${files.length} total`);
}

main();
