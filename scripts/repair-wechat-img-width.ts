/**
 * repair-wechat-img-width.ts
 *
 * 修复微信文章「小图标/二维码被拉成整栏宽」——重抓原文并重存。
 *
 * 背景: 公众号编辑器把这类图按固定 px 设定显示宽度(430×430 的小程序码
 * style="width:140px;height:140px"、628×248 的横幅 width:235px…)。旧管线在
 * 收割图片时只取 url(fetcher.ts `photos.push({url, width:0, height:0})`),
 * 宽度丢失 → 渲染端只剩自然尺寸,小图填满整栏。
 *
 * 显示宽度只存在于原文 HTML 里 —— 存量文章的 img 已被替换成 [IMG:N] 标记,
 * 无法从本地 HTML 恢复,必须重抓。修好后新抓的文章自动带上 `style="max-width:Npx"`。
 *
 * 用法(在 app 容器内跑,需要 .env 的代理与 COS 已生效):
 *   node -r ts-node/register/transpile-only scripts/repair-wechat-img-width.ts <url>
 *   node -r ts-node/register/transpile-only scripts/repair-wechat-img-width.ts --all
 *   node -r ts-node/register/transpile-only scripts/repair-wechat-img-width.ts --dry-run  # 只看待修篇数
 *
 * 注意: 不能用 `npx ts-node`(容器内会 MODULE_NOT_FOUND),必须走 -r ts-node/register/transpile-only。
 * 幂等: 已带内联 max-width 的文章跳过;可断点重跑。
 */
import * as fs from 'fs';
import * as path from 'path';
import { fetchWechatArticle } from '../src/services/fetcher';
import { saveTweet, loadMeta } from '../src/services/renderer';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.join(BASE, 'data', 'articles');

/** 已处理过的标记: 渲染端给带显示宽度的图加内联 width。 */
function isAlreadyRepaired(fileName: string): boolean {
  try {
    const html = fs.readFileSync(path.join(ARTICLES_DIR, fileName), 'utf-8');
    return /class="tweet-inline-img" style="width:\d+px"/.test(html);
  } catch {
    return false;
  }
}

function isWechatEntry(entry: { sourceType?: string; tweetUrl?: string }): boolean {
  if (entry.sourceType === 'wechat') return true;
  return /mp\.weixin\.qq\.com|weixin\.qq\.com/.test(entry.tweetUrl || '');
}

async function repairOne(url: string): Promise<boolean> {
  console.log(`[repair-wechat-img] Refetching ${url}`);
  try {
    const tweet = await fetchWechatArticle(url);
    const sized = (tweet.media?.photos || []).filter(p => (p.displayWidth || 0) > 0).length;
    console.log(
      `[repair-wechat-img] title="${tweet.title}" photos=${tweet.media?.photos?.length ?? 0} sized=${sized}`
    );
    const fileName = await saveTweet(tweet);
    console.log(`[repair-wechat-img] re-saved ${fileName}`);
    return true;
  } catch (err) {
    console.error(
      `[repair-wechat-img] FAILED ${url}: ${err instanceof Error ? err.message : err}`
    );
    return false;
  }
}

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error(
      '用法: node -r ts-node/register/transpile-only scripts/repair-wechat-img-width.ts <wechat-url> | --all'
    );
    process.exit(1);
  }

  if (arg !== '--all' && arg !== '--dry-run') {
    const ok = await repairOne(arg);
    process.exit(ok ? 0 : 1);
  }

  const targets = loadMeta()
    .filter(isWechatEntry)
    .filter(e => e.tweetUrl)
    .filter(e => {
      if (isAlreadyRepaired(e.fileName)) {
        console.log(`[repair-wechat-img] skip (already repaired) ${e.fileName}`);
        return false;
      }
      return true;
    });

  console.log(`[repair-wechat-img] ${targets.length} wechat article(s) to repair`);
  if (arg === '--dry-run') return;
  let ok = 0;
  let failed = 0;
  for (const e of targets) {
    // eslint-disable-next-line no-await-in-loop -- 串行: 微信侧限流,并发抓会被拒
    const success = await repairOne(e.tweetUrl);
    if (success) ok++;
    else failed++;
  }
  console.log(`[repair-wechat-img] done: ${ok} repaired, ${failed} failed`);
}

main().catch(err => {
  console.error('[repair-wechat-img] fatal', err);
  process.exit(1);
});
