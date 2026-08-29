/**
 * repair-wechat-layout.ts
 *
 * 修复微信文章(尤其秀米编辑器产出)的存量排版问题:嵌套 <section style="padding:
 * 0px 16px"> 逐级累积(实测最深 65 层),把正文文本挤压成 66~94px 窄栏;另有
 * 零宽占位 svg 和 <mp-common-profile> 自定义元素渲染为空白块。
 *
 * 对每篇 wechat_*.html 的 article-content 区域应用 fetcher.ts 的
 * sanitizeWechatLayout()(剥 section/div/p 内联样式、保留 display:none、删占位
 * svg 和 mp-common-profile),不动页面 chrome 和 <style> 块。
 *
 * 用法(在 app 容器内):
 *   node -r ts-node/register/transpile-only scripts/repair-wechat-layout.ts          # 全量
 *   ONLY=<fileName>.html node -r ts-node/register/transpile-only scripts/repair-wechat-layout.ts
 *
 * 幂等:样式剥除/元素删除后不再匹配,重跑无副作用。
 * 首次改动前备份 <file>.bak-layout(已存在则不覆盖)。
 */
import * as fs from 'fs';
import * as path from 'path';
import { sanitizeWechatLayout } from '../src/services/fetcher';

const ARTICLES_DIR = path.join(__dirname, '..', 'data', 'articles');
const BACKUP_SUFFIX = '.bak-layout';
const CONTENT_START = '<div class="article-content">';
const CONTENT_END = '<div class="article-footer">';

function repairFile(filePath: string): { changed: boolean } {
  const html = fs.readFileSync(filePath, 'utf-8');
  const startIdx = html.indexOf(CONTENT_START);
  const footerIdx = html.indexOf(CONTENT_END);
  if (startIdx < 0 || footerIdx < 0 || footerIdx <= startIdx) return { changed: false };
  const contentBegin = startIdx + CONTENT_START.length;
  // article-content 的闭合 </div> 是 footer 前最后一个
  const contentEnd = html.lastIndexOf('</div>', footerIdx);
  if (contentEnd <= contentBegin) return { changed: false };

  const content = html.slice(contentBegin, contentEnd);
  const fixed = sanitizeWechatLayout(content);
  if (fixed === content) return { changed: false };

  const backup = filePath + BACKUP_SUFFIX;
  if (!fs.existsSync(backup)) fs.writeFileSync(backup, html);
  fs.writeFileSync(filePath, html.slice(0, contentBegin) + fixed + html.slice(contentEnd));
  return { changed: true };
}

function main() {
  const only = process.env.ONLY;
  const files = fs.readdirSync(ARTICLES_DIR)
    .filter(f => f.startsWith('wechat_') && f.endsWith('.html'))
    .filter(f => !only || f === only);
  let changed = 0;
  for (const f of files) {
    const r = repairFile(path.join(ARTICLES_DIR, f));
    if (r.changed) {
      changed++;
      console.log(`[fixed] ${f}`);
    }
  }
  console.log(`done: ${changed}/${files.length} files repaired`);
}

main();
