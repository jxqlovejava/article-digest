/**
 * repair-feishu-articles.ts
 *
 * 修复飞书(Feishu/Lark)文档页面抓取质量问题 —— 用修复后的 fetcher/htmlToMarkdown
 * 重新抓取并重存,解决:
 *   1) `<script src>` 遥测 JS(lf3-short.ibytedapm.com/...browser.cn.js)被 harvest
 *      regex 当成图片 → 破图 + 首图加载慢
 *   2) 飞书代码块(docx-code-block)解析成裸段落,# 注释被 marked 渲染成 h1
 *   3) 飞书 sidebar("Ask Wiki") / breadcrumb / 评论区 chrome 泄漏进正文
 *
 * 用法(在 app 容器内,需 .env 代理与 COS 已生效):
 *   npx ts-node scripts/repair-feishu-articles.ts <url>   # 重抓单篇
 *   npx ts-node scripts/repair-feishu-articles.ts --all   # 重抓所有 feishu 源文章
 *
 * 可断点重跑:每篇重存会覆盖同名 html + meta。
 */
import * as fs from 'fs';
import * as path from 'path';
import { fetchWebPage } from '../src/services/fetcher';
import { saveTweet, loadMeta } from '../src/services/renderer';

const BASE = path.join(__dirname, '..');

function isFeishuUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === 'feishu.cn' ||
      host.endsWith('.feishu.cn') ||
      host === 'larksuite.com' ||
      host.endsWith('.larksuite.com') ||
      host === 'feishu.com' ||
      host.endsWith('.feishu.com')
    );
  } catch {
    return false;
  }
}

async function repairOne(url: string): Promise<boolean> {
  console.log(`[repair-feishu] Refetching ${url}`);
  try {
    const tweet = await fetchWebPage(url);
    console.log(
      `[repair-feishu] got title="${tweet.title}" text=${tweet.text.length}c photos=${tweet.media?.photos?.length ?? 0}`
    );
    const fileName = await saveTweet(tweet);
    console.log(`[repair-feishu] re-saved ${fileName}`);
    return true;
  } catch (err) {
    console.error(
      `[repair-feishu] FAILED ${url}: ${err instanceof Error ? err.message : err}`
    );
    return false;
  }
}

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error('Usage: npx ts-node scripts/repair-feishu-articles.ts <url> | --all');
    process.exit(1);
  }
  if (arg !== '--all') {
    process.exit((await repairOne(arg)) ? 0 : 1);
  }
  // --all: 从 meta.json 收集所有 Feishu 源文章
  const metaFile = path.join(BASE, 'data', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as Array<{
    tweetUrl?: string;
    fileName?: string;
  }>;
  const targets = meta.filter(m => m.tweetUrl && isFeishuUrl(m.tweetUrl));
  console.log(`[repair-feishu] found ${targets.length} Feishu articles`);
  let ok = 0;
  for (const t of targets) {
    if (await repairOne(t.tweetUrl!)) ok++;
  }
  console.log(`[repair-feishu] done ${ok}/${targets.length}`);
  process.exit(ok === targets.length ? 0 : 1);
}

main().catch(err => {
  console.error('[repair-feishu] fatal:', err);
  process.exit(1);
});
