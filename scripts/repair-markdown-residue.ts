/**
 * repair-markdown-residue.ts
 *
 * 修复 HTML 块级翻译(translateArticleContent / translate-foreign-articles)
 * 的历史存量残留,两类:
 *   1) LLM 译文自发的 markdown 行内标记:字面 `**智能体**` 直接写进 HTML 文本
 *      节点,渲染出来是裸星号(单篇最多 28 处)。转成真实 <strong> 标签。
 *   2) 花式 Unicode 残留:LLM 输出偶发数学粗体(𝗴𝗶𝘁𝗵𝘂𝗯),短文本段
 *      (𝗿𝘂𝗻𝘀: 之类 nonHan<6 阈值跳过翻译)整段留花体。归一化成 ASCII。
 *
 * 顺带修 meta.json 里 title/contentKey 的同款残留(标题不能带标签,剥对)。
 *
 * 用法(在 app 容器内):
 *   node -r ts-node/register/transpile-only scripts/repair-markdown-residue.ts          # 全量
 *   ONLY=<fileName>.html node -r ts-node/register/transpile-only scripts/repair-markdown-residue.ts
 *
 * 幂等:`**` 转完不再匹配、花体归一化后无残留,重跑无副作用。
 * 首次改动前备份 <file>.bak-mdres(已存在则不覆盖)。
 */
import * as fs from 'fs';
import * as path from 'path';
import { normalizeStylizedText } from '../src/services/translate';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.join(BASE, 'data', 'articles');
const META_PATH = path.join(BASE, 'data', 'meta.json');
const ONLY = process.env.ONLY || '';

/** split 用捕获组保留受保护区内容(原始代码/glob/CSS/注释),后续按前缀识别 */
const PROTECT_SPLIT_RE = /(<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->)/gi;
const PROTECTED_PREFIX_RE = /^(<pre\b|<code\b|<script\b|<style\b|<!--)/i;
const TAG_PART_RE = /^<[^>]+>$/;
const CJK_RE = /[一-鿿]/;
const BOLD_TEST_RE = /\*\*[^*\n]+\*\*/;
// `**` 两侧不能紧邻 / 或 \(glob `src/api/**/*.ts` 里 `**/../**` 会误配对)
const BOLD_RE = /(?<![\/\\])\*\*([^*\n]{1,200})\*\*(?![\/\\])/g;

/** 单个文本节点:`**x**` -> <strong>x</strong>(含 CJK 才动,防误伤 markdown
 *  教程类文章里合法的字面 ** 示例) */
function fixBoldInTextNode(text: string): { out: string; count: number } {
  if (!BOLD_TEST_RE.test(text) || !CJK_RE.test(text)) return { out: text, count: 0 };
  let count = 0;
  const out = text.replace(BOLD_RE, (_m, inner: string) => {
    count++;
    return `<strong>${inner}</strong>`;
  });
  return { out, count };
}

function repairHtml(html: string): { html: string; boldFixed: number; stylizedFixed: number } {
  const stylizedBefore = (html.match(/[\u{1D400}-\u{1D7FF}\u{FF10}-\u{FF19}\u{FF21}-\u{FF3A}\u{FF41}-\u{FF5A}]/gu) || []).length;
  // 花体归一化全文件做(纯字母数字类区间,代码块里的 𝗺𝗮𝘅 𝟱𝘅 也只会更可读)
  html = normalizeStylizedText(html);

  let boldFixed = 0;
  const parts = html.split(PROTECT_SPLIT_RE).map(part => {
    if (!part || PROTECTED_PREFIX_RE.test(part)) return part;
    // 按标签切出纯文本节点逐个处理(捕获组保留标签)
    return part.split(/(<[^>]+>)/).map(piece => {
      if (!piece || TAG_PART_RE.test(piece)) return piece;
      const { out, count } = fixBoldInTextNode(piece);
      boldFixed += count;
      return out;
    }).join('');
  });
  return { html: parts.join(''), boldFixed, stylizedFixed: stylizedBefore };
}

async function main() {
  const files = fs.readdirSync(ARTICLES_DIR)
    .filter(f => f.endsWith('.html') && (!ONLY || f === ONLY));

  let meta: { fileName: string; title?: string; contentKey?: string }[] = [];
  try { meta = JSON.parse(fs.readFileSync(META_PATH, 'utf-8')); } catch { /* meta 缺失则跳过 meta 修复 */ }
  const metaByFile = new Map(meta.map(m => [m.fileName, m]));
  let metaDirty = false;

  let repaired = 0;
  for (const f of files) {
    const p = path.join(ARTICLES_DIR, f);
    const html = fs.readFileSync(p, 'utf-8');
    const { html: fixed, boldFixed, stylizedFixed } = repairHtml(html);

    const entry = metaByFile.get(f);
    const oldTitle = entry?.title || '';
    const newTitle = normalizeStylizedText(oldTitle).replace(/\*\*([^*]+)\*\*/g, '$1');
    const oldKey = entry?.contentKey || '';
    const newKey = normalizeStylizedText(oldKey).replace(/\*\*([^*\n]+)\*\*/g, '$1');
    const metaChanged = (newTitle !== oldTitle || newKey !== oldKey) && !!entry;
    if (metaChanged && entry) { entry.title = newTitle; entry.contentKey = newKey; metaDirty = true; }

    if (fixed === html && !metaChanged) continue;

    const bak = p + '.bak-mdres';
    if (!fs.existsSync(bak)) fs.writeFileSync(bak, html, 'utf-8');
    fs.writeFileSync(p, fixed, 'utf-8');
    repaired++;
    console.log(`[repair-mdres] ${f}: bold=${boldFixed} stylized=${stylizedFixed}${metaChanged ? ' +meta' : ''}`);
  }

  if (metaDirty) fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2), 'utf-8');
  console.log(`[repair-mdres] done: ${repaired}/${files.length} files repaired`);
}

main().catch(err => { console.error(err); process.exit(1); });
