/**
 * degrade-oversized-videos.ts
 *
 * 把仍指向 video.twimg.com 的 <video> 换成「点开原推观看」的降级盒。
 * 背景：推文视频下载失败(代理瞬时故障)或体积过大(1GB 级 1080p 录屏，灌 COS 不划算)时，
 * HTML 里留的是 video.twimg.com 原链——国内直连打不开，页面上就是一个黑屏播放器，
 * 用户以为「文章没视频」。降级盒不依赖任何远程资源，一定能看见且能点。
 *
 * 与 repair-twitter-videos.ts 的配合顺序：
 *   1) MAX_MB=100 npm run repair:videos   —— 小条正常归档进 COS
 *   2) 本脚本                              —— 剩下的大条/死条降级
 *
 * Usage(容器内)：
 *   node -r ts-node/register/transpile-only scripts/degrade-oversized-videos.ts --dry-run
 *   ONLY=<文件名子串> 只处理匹配文章；MAX_MB=<n> 只降级大于 n MB 的(默认 0 = 全部剩余)
 * 幂等：替换后 HTML 里不再有 twimg <video>，重跑不动已降级的文章。首次改动留 .bak-degrade 备份。
 */

import * as fs from 'fs';
import * as path from 'path';
import { videoFallbackBoxHtml, probeRemoteSize } from '../src/services/renderer';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.join(BASE, 'data', 'articles');
const META_PATH = path.join(BASE, 'data', 'meta.json');

// 只吃真正指向 twimg 的 video 元素（已替换成 COS 地址的自然跳过 → 幂等）
const VIDEO_RE = /<video\b[^>]*src=["'](https:\/\/video\.twimg\.com[^"']*)["'][^>]*>(?:\s*<\/video>)?/g;

function loadTweetUrls(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf-8'));
    for (const m of Array.isArray(meta) ? meta : []) {
      if (m && m.fileName && m.tweetUrl) map.set(m.fileName, m.tweetUrl);
    }
  } catch (err) {
    console.warn(`[degrade] meta.json 读取失败，改用 HTML 里的 source-link: ${err instanceof Error ? err.message : err}`);
  }
  return map;
}

function tweetUrlFromHtml(html: string): string {
  const m = /class="source-link"[^>]*href="([^"]+)"/.exec(html) || /href="(https:\/\/x\.com\/[^"]+)"/.exec(html);
  return m ? m[1] : '';
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const only = (process.env.ONLY || '').trim();
  const maxMB = Number(process.env.MAX_MB || 0);

  const tweetUrls = loadTweetUrls();
  const files = fs
    .readdirSync(ARTICLES_DIR)
    .filter(f => f.endsWith('.html'))
    .filter(f => !only || f.includes(only));

  let touchedArticles = 0;
  let degraded = 0;
  let kept = 0;
  let totalBytes = 0;

  for (const f of files) {
    const p = path.join(ARTICLES_DIR, f);
    const original = fs.readFileSync(p, 'utf-8');
    const matches = [...original.matchAll(VIDEO_RE)];
    if (matches.length === 0) continue;

    const link = tweetUrls.get(f) || tweetUrlFromHtml(original);
    let html = original;
    let articleChanged = false;

    for (const m of matches) {
      const [full, rawSrc] = m;
      const src = rawSrc.replace(/&amp;/g, '&');
      // 总是探一次大小：既给 MAX_MB 判断用，也让盒子上能写出「约 1.2GB」这种具体信息
      const size = await probeRemoteSize(src);
      if (maxMB > 0 && !Number.isNaN(size) && size <= maxMB * 1e6) {
        kept++;
        console.log(`[degrade] KEEP ${(size / 1e6).toFixed(0)}MB ≤ ${maxMB}MB（该走 repair:videos） ${f}`);
        continue;
      }
      const mb = size ? Math.round(size / 1e6) : 0;
      // 面向用户的文案：只说体积/结果，不抖域名
      const humanSize = mb >= 1000 ? `${(mb / 1024).toFixed(1)}GB` : `${mb}MB`;
      const note = mb
        ? `原视频约 ${humanSize}，未归档（过大）`
        : '原视频未能归档，点开原推观看';
      const box = videoFallbackBoxHtml(link || src, note);
      html = html.split(full).join(box);
      articleChanged = true;
      degraded++;
      totalBytes += size || 0;
      console.log(`[degrade] ${f} → 跳转盒 ${mb ? mb + 'MB' : 'size unknown'} → ${link || src}`);
    }

    if (articleChanged) {
      touchedArticles++;
      if (!dryRun) {
        const bak = p + '.bak-degrade';
        if (!fs.existsSync(bak)) fs.writeFileSync(bak, original, 'utf-8');
        fs.writeFileSync(p, html, 'utf-8');
      }
    }
  }

  console.log(
    `\nDone${dryRun ? '（dry-run，未写文件）' : ''}. articles: ${touchedArticles}, degraded: ${degraded}, kept(应走 repair): ${kept}, 省下的下载量约 ${(totalBytes / 1e9).toFixed(2)}GB`,
  );
}

main().catch(err => { console.error(err); process.exit(1); });
