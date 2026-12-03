/**
 * repair-twitter-videos.ts
 *
 * 修复历史文章中视频下载失败回退成 video.twimg.com 原始链接的问题
 * (根因是 downloadFile 旧的 20s 总超时,长视频必挂;已修复为 60s 无活动超时)。
 *
 * 对每篇仍含 video.twimg.com 的文章:
 *   1. 提取所有 Twitter 视频 URL
 *   2. 逐个下载(走代理,无总时长限制) → 上传 COS(键 videos/<base>_fixvid<k>.mp4)
 *   3. HTML 中的 URL 替换为 COS 地址
 * 下载失败(如原视频已 404)保留原链接,可重跑。
 *
 * Usage(容器内):
 *   docker exec app-green npx ts-node scripts/repair-twitter-videos.ts
 *   ONLY=<文件名或子串> 只修指定文章(默认全量扫描)
 *   MAX_MB=<n> 跳过大于 n MB 的视频(不下载不替换,留给 degrade-oversized-videos.ts 降级成跳转盒)
 *   —— COS 存储按量计费，1GB 级录屏灌进去不划算
 */

import * as fs from 'fs';
import * as path from 'path';
import { downloadFile, probeRemoteSize } from '../src/services/renderer';
import { isCosEnabled, uploadToCos, cosObjectExists, cosUrl } from '../src/services/cos';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.join(BASE, 'data', 'articles');
const TMP_DIR = path.join(BASE, 'data', 'videos');

async function main() {
  if (!isCosEnabled()) {
    console.error('COS not configured');
    process.exit(1);
  }
  // ONLY=<文件名或子串> 时只处理匹配的文章，避免为单篇修复全量扫描
  const only = (process.env.ONLY || '').trim();
  const htmlFiles = fs
    .readdirSync(ARTICLES_DIR)
    .filter(f => f.endsWith('.html'))
    .filter(f => !only || f.includes(only));
  if (only) console.log(`[repair] ONLY=${only} → ${htmlFiles.length} 篇匹配`);
  const maxMB = Number(process.env.MAX_MB || 0);
  if (maxMB > 0) console.log(`[repair] MAX_MB=${maxMB} —— 超过的视频跳过(由 degrade-oversized-videos.ts 降级)`);
  const sizeCache = new Map<string, number>();
  let fixedArticles = 0, fixedVideos = 0, failedVideos = 0, skippedBig = 0, uploadedBytes = 0;

  for (const f of htmlFiles) {
    const p = path.join(ARTICLES_DIR, f);
    const original = fs.readFileSync(p, 'utf-8');
    let html = original;
    const urls = [...new Set([...html.matchAll(/https:\/\/video\.twimg\.com[^"<]+/g)].map(m => m[0]))];
    if (urls.length === 0) continue;

    const base = f.replace(/\.html$/, '');
    let touched = false;
    for (let k = 0; k < urls.length; k++) {
      const url = urls[k];
      const key = `videos/${base}_fixvid${k}.mp4`;
      const cleanUrl = url.replace(/&amp;/g, '&');
      try {
        if (maxMB > 0) {
          let size = sizeCache.get(cleanUrl);
          if (size === undefined) {
            size = await probeRemoteSize(cleanUrl);
            sizeCache.set(cleanUrl, size);
          }
          if (!Number.isNaN(size) && size > maxMB * 1e6) {
            skippedBig++;
            console.log(`[repair] SKIP ${(size / 1e6).toFixed(0)}MB>${maxMB}MB  ${f}`);
            continue;
          }
        }
        if (!(await cosObjectExists(key))) {
          const tmpPath = path.join(TMP_DIR, key.replace('videos/', ''));
          await downloadFile(cleanUrl, tmpPath);
          await uploadToCos(tmpPath, key, 'video/mp4', 'video');
          uploadedBytes += fs.statSync(tmpPath).size; // 统计要在删文件前取
          fs.unlinkSync(tmpPath);
          console.log(`[repair] uploaded ${key}`);
        }
        html = html.split(url).join(cosUrl(key));
        touched = true;
        fixedVideos++;
      } catch (err) {
        failedVideos++;
        console.error(`[repair] FAIL ${f} ${url}: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (touched) {
      const bak = p + '.bak-repair';
      if (!fs.existsSync(bak)) fs.writeFileSync(bak, original, 'utf-8'); // 首次改动留底，重跑不覆盖好备份
      fs.writeFileSync(p, html, 'utf-8');
      fixedArticles++;
    }
  }
  console.log(`\nDone. articles fixed: ${fixedArticles}, videos fixed: ${fixedVideos} (${(uploadedBytes / 1e6).toFixed(1)}MB 入 COS), oversized skipped: ${skippedBig}, failed: ${failedVideos}`);
}

main().catch(err => { console.error(err); process.exit(1); });
