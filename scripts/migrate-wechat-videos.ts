/**
 * migrate-wechat-videos.ts
 *
 * 微信媒体嵌入迁移(替代 migrate-wechat-videos.js 的一次性增强版):
 * 1) video_iframe → 封面跳转盒。封面走服务端下载(拿全尺寸,浏览器跨域会被 mmbiz 缩到 140x140)
 *    → 上传 COS;下载/上传失败回退 mmbiz 热链。
 * 2) mp-common-videosnap → 视频号信息卡(头像 wx.qlogo.cn 跨域可正常加载,保持热链)。
 * 3) 存量已迁移但封面仍是 mmbiz 热链的 .wechat-video-box 升级为 COS URL。
 * 4) 注入新 CSS(文章页 CSS 内嵌,迁移只改标记不够)。
 *
 * Usage(在 app 容器内,需 .env 里的 COS_* 与代理已生效):
 *   npx ts-node scripts/migrate-wechat-videos.ts [articlesDir]
 */
import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import hljs from 'highlight.js';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { isCosEnabled, uploadToCos, cosObjectExists, cosUrl, type CosKind } from '../src/services/cos';

const BASE = path.join(__dirname, '..');
const ARTICLES_DIR = path.resolve(process.argv[2] || path.join(BASE, 'data', 'articles'));
const IMAGES_DIR = path.join(BASE, 'data', 'images');

const PROXY_URL = process.env.HTTPS_PROXY || process.env.IMAGE_PROXY_URL || '';
const USE_PROXY = Boolean(process.env.USE_PROXY) && Boolean(PROXY_URL);

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function guessExt(url: string): string {
  try {
    const u = new URL(url);
    const wx = (u.searchParams.get('wx_fmt') || '').toLowerCase();
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(wx)) return wx === 'jpeg' ? '.jpg' : `.${wx}`;
    const hint = u.pathname.match(/mmbiz_(png|jpg|jpeg|gif|webp|svg)/i);
    if (hint) return hint[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${hint[1].toLowerCase()}`;
  } catch { /* ignore */ }
  return '.jpg';
}

const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

/** 服务端下载图片(走代理→直连),返回 Buffer;失败返回 null。 */
async function downloadImage(url: string): Promise<Buffer | null> {
  const headers: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    Referer: 'https://mp.weixin.qq.com/',
  };
  const agents: any[] = [];
  if (USE_PROXY) {
    try { agents.push(new HttpsProxyAgent(PROXY_URL)); } catch { /* ignore */ }
  }
  agents.push(undefined);
  let lastErr: unknown;
  for (const agent of agents) {
    try {
      const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000, maxRedirects: 5, httpsAgent: agent, headers });
      const buf = Buffer.from(res.data);
      if (buf.length < 200) continue; // HTML error page etc.
      return buf;
    } catch (err) { lastErr = err; }
  }
  if (lastErr) console.warn(`[cover] download failed: ${url.slice(0, 80)}… — ${lastErr instanceof Error ? lastErr.message : lastErr}`);
  return null;
}

/** 下载并上传 COS,返回 COS URL;失败返回 null(调用方回退热链)。 */
async function cosUploadCover(url: string, baseName: string, idx: number): Promise<string | null> {
  if (!isCosEnabled()) return null;
  const buf = await downloadImage(url);
  if (!buf) return null;
  const ext = guessExt(url);
  const fileName = `${baseName}_vcover${idx}${ext}`;
  const localPath = path.join(IMAGES_DIR, fileName);
  const key = `images/${fileName}`;
  try {
    fs.writeFileSync(localPath, buf);
    if (!(await cosObjectExists(key))) {
      await uploadToCos(localPath, key, CONTENT_TYPES[ext] || 'image/jpeg', 'image');
    }
    fs.unlinkSync(localPath);
    return cosUrl(key);
  } catch (err) {
    try { fs.unlinkSync(localPath); } catch { /* ignore */ }
    console.warn(`[cover] COS upload failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/** 抓取微信文章页全文(走代理)。剥离跟踪参数、多 UA 重试、识别验证页,失败返回 null。 */
async function fetchPage(url: string): Promise<string | null> {
  // 去掉 ?scene=&click_id=&from= 等跟踪参数(会触发反爬验证页);保留 /s/xxx 路径
  let cleanUrl = url;
  try {
    const u = new URL(url);
    u.search = '';
    cleanUrl = u.toString();
  } catch { /* keep original */ }
  const uas = [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  ];
  const agents: any[] = [];
  if (USE_PROXY) { try { agents.push(new HttpsProxyAgent(PROXY_URL)); } catch { /* ignore */ } }
  agents.push(undefined);
  for (const agent of agents) {
    for (const ua of uas) {
      try {
        const res = await axios.get(cleanUrl, {
          httpsAgent: agent, timeout: 30000, maxRedirects: 5,
          headers: { 'User-Agent': ua, Referer: 'https://mp.weixin.qq.com/' },
        });
        const text = typeof res.data === 'string' ? res.data : '';
        // 真实文章页很大(1MB+);验证页/错误页很小
        if (text.length > 100000) return text;
      } catch { /* try next */ }
    }
  }
  console.warn(`[page] fetch failed (captcha or error): ${url}`);
  return null;
}

/** 解析微信文章 HTML 里的 video_page_infos —— 每个 vid 的真实 MP4(最佳清晰度)。 */
function parseWechatVideoInfos(html: string): Array<{ vid: string; url: string; width: number; height: number }> {
  const out: Array<{ vid: string; url: string; width: number; height: number }> = [];
  const start = html.indexOf('video_page_infos:');
  if (start < 0) return out;
  const arrStart = html.indexOf('[', start);
  if (arrStart < 0) return out;
  const entries: string[] = [];
  let seg = '', depth = 0, inStr = false, strCh = '';
  for (let i = arrStart; i < html.length; i++) {
    const c = html[i];
    if (inStr) { seg += c; if (c === strCh && html[i - 1] !== '\\') inStr = false; continue; }
    if (c === '"' || c === "'") { inStr = true; strCh = c; seg += c; continue; }
    if (c === '{') { depth++; seg += c; continue; }
    if (c === '}') { depth--; seg += c; if (depth === 0) { entries.push(seg); seg = ''; } continue; }
    if (c === ']' && depth === 0) break;
    if (depth > 0) seg += c;
  }
  for (const e of entries) {
    const vid = (e.match(/video_id:\s*['"]([^'"]+)['"]/) || [])[1];
    const transMatch = e.match(/mp_video_trans_info:\s*(\[[\s\S]*?\])/);
    if (!vid || !transMatch) continue;
    const fmts = [...transMatch[1].matchAll(/\{([^{}]*?)\}/g)]
      .map(mm => {
        const url = (mm[1].match(/url:\s*['"]([^'"]+)['"]/) || [])[1];
        const width = Number((mm[1].match(/width:\s*'?(\d+)'?/) || [])[1] || 0);
        const height = Number((mm[1].match(/height:\s*'?(\d+)'?/) || [])[1] || 0);
        const quality = Number((mm[1].match(/video_quality_level:\s*'?(\d+)'?/) || [])[1] || 0);
        return { url, width, height, quality };
      })
      .filter(f => f.url);
    if (!fmts.length) continue;
    fmts.sort((a, b) => (b.quality - a.quality) || (b.width - a.width));
    out.push({ vid, url: fmts[0].url, width: fmts[0].width, height: fmts[0].height });
  }
  return out;
}

/** 下载 MP4(走代理,带微信 Referer)→ 上传 COS videos/,失败返回 null。 */
async function downloadVideoToCos(url: string, baseName: string, idx: number): Promise<string | null> {
  if (!isCosEnabled()) return null;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: 'video/*,*/*;q=0.8',
    Referer: 'https://mp.weixin.qq.com/',
  };
  const agents: any[] = [];
  if (USE_PROXY) { try { agents.push(new HttpsProxyAgent(PROXY_URL)); } catch { /* ignore */ } }
  agents.push(undefined);
  let buf: Buffer | null = null;
  for (const agent of agents) {
    try {
      const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 60000, maxRedirects: 5, httpsAgent: agent, headers });
      const b = Buffer.from(res.data);
      if (b.length < 10000) continue; // HTML error page etc.
      buf = b;
      break;
    } catch { /* try next */ }
  }
  if (!buf) { console.warn(`[video] download failed: ${url.slice(0, 80)}…`); return null; }
  const fileName = `${baseName}_vid${idx}.mp4`;
  const localPath = path.join(BASE, 'data', 'videos', fileName);
  const key = `videos/${fileName}`;
  try {
    fs.writeFileSync(localPath, buf);
    if (!(await cosObjectExists(key))) {
      await uploadToCos(localPath, key, 'video/mp4', 'video');
    }
    fs.unlinkSync(localPath);
    return cosUrl(key);
  } catch (err) {
    try { fs.unlinkSync(localPath); } catch { /* ignore */ }
    console.warn(`[video] COS upload failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

const NEW_CSS = `\n    /* migrated wechat media embed styles */\n    .wechat-video-box { position: relative; margin: 20px 0; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 12px var(--shadow-sm); background: #000; min-height: 160px; }\n    .wechat-video-link { position: relative; display: block; text-decoration: none; }\n    .wechat-video-box .tweet-inline-img { display: block; width: 100%; height: auto; margin: 0; border-radius: 0; box-shadow: none; }\n    .wechat-video-play { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 64px; height: 64px; border-radius: 50%; background: rgba(0,0,0,0.55); border: 2px solid rgba(255,255,255,0.85); color: #fff; font-size: 26px; display: flex; align-items: center; justify-content: center; box-shadow: 0 4px 16px rgba(0,0,0,0.4); -webkit-tap-highlight-color: transparent; }\n    .wechat-video-tip { position: absolute; left: 50%; bottom: 10px; transform: translateX(-50%); padding: 3px 10px; border-radius: 12px; background: rgba(0,0,0,0.55); color: #fff; font-size: 12px; line-height: 1.6; white-space: nowrap; }\n    .wechat-videosnap-card { display: flex; align-items: flex-start; gap: 10px; margin: 20px 0; padding: 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }\n    .wechat-videosnap-avatar { width: 40px; height: 40px; border-radius: 50%; object-fit: cover; flex-shrink: 0; }\n    .wechat-videosnap-main { flex: 1; min-width: 0; }\n    .wechat-videosnap-nick { font-size: 14px; font-weight: 600; color: var(--text); margin-bottom: 2px; }\n    .wechat-videosnap-desc { font-size: 13px; color: var(--text-secondary); line-height: 1.5; word-break: break-word; }\n    .wechat-videosnap-type { flex-shrink: 0; align-self: flex-start; padding: 2px 8px; border-radius: 10px; font-size: 11px; color: var(--accent); background: var(--accent-bg); white-space: nowrap; }\n`;

function injectCssIfMissing(html: string): string | null {
  if (html.includes('.wechat-video-box') || html.includes('.wechat-videosnap-card')) return null;
  if (!html.includes('</style>')) return null;
  return html.replace('</style>', NEW_CSS + '  </style>');
}

function videosnapCard(m: string): string | null {
  const getAttr = (k: string) => {
    const g = m.match(new RegExp(`\\bdata-${k}="([^"]*)"`));
    return g ? decodeHtmlEntities(g[1]) : '';
  };
  const avatar = getAttr('headimgurl').replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://');
  const nick = getAttr('nickname');
  const desc = getAttr('desc');
  const intro = getAttr('intro');
  const type = getAttr('type');
  if (!avatar && !nick && !desc) return null;
  const typeLabel = type === 'live' ? '视频号直播' : '视频号视频';
  const descText = type === 'live' && intro ? `${desc} · ${intro}` : desc;
  return `<section class="wechat-videosnap-card"><img class="wechat-videosnap-avatar" src="${escapeHtmlAttr(avatar)}" alt="" loading="lazy" /><div class="wechat-videosnap-main"><div class="wechat-videosnap-nick">${escapeHtmlAttr(nick)}</div><div class="wechat-videosnap-desc">${escapeHtmlAttr(descText)}</div></div><span class="wechat-videosnap-type">${typeLabel}</span></section>`;
}

/** 轻量代码格式化:JSON 美化,其余行尾/空行归一。 */
function formatWechatCode(code: string, lang: string): string {
  if (lang === 'json' || lang === 'jsonc') {
    try { return JSON.stringify(JSON.parse(code), null, 2); } catch { /* keep */ }
  }
  return code
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');
}

/** 微信旧式代码块(<pre class="language-xxx"><code> 无 hljs token) → hljs 高亮。
 *  中文/假名/谚文内容疑似 prompt 散文(微信标签常标错,如中文标成 css)→ 不高亮,
 *  否则误染一堆无关 token。纯 ASCII 真代码才用语言标签高亮。 */
function highlightLegacyWechatCodeBlocks(text: string): string {
  const un = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  return text.replace(/<pre class="language-([a-z0-9_+-]+)"[^>]*><code>([\s\S]*?)<\/code><\/pre>/g, (full, lang, escaped) => {
    if (/hljs-/.test(full)) return full; // already tokenized
    const code = formatWechatCode(un(escaped), lang);
    if (/[一-鿿぀-ヿ가-힯]/.test(code)) {
      try { return `<pre><code class="hljs language-plaintext">${hljs.highlight(code, { language: 'plaintext' }).value}</code></pre>`; } catch { return full; }
    }
    const safeLang = /^[a-zA-Z0-9_+-]+$/.test(lang) ? lang : '';
    if (safeLang && hljs.getLanguage(safeLang)) {
      try { return `<pre><code class="hljs language-${safeLang}">${hljs.highlight(code, { language: safeLang }).value}</code></pre>`; } catch { /* fall through */ }
    }
    try { return `<pre><code class="hljs">${hljs.highlightAuto(code).value}</code></pre>`; } catch { /* fall through */ }
    return full;
  });
}

/** 微信新式代码块(三点标题栏 + 语言标签) → 标准高亮 <pre><code>,与 fetcher 一致。 */
function transformWechatCodeBlocks(text: string): string {
  const re = /<section style="margin:0 0 20px;border-radius:8px;overflow:hidden[^"]*"[^>]*>([\s\S]*?<section style="padding:11px 14px;">)([\s\S]*?)<\/section><\/section>/g;
  return text.replace(re, (full, head: string, codeInner: string) => {
    const lang = (head.match(/Consolas,Monaco,monospace;"><span leaf="">([^<]{1,20})<\/span>/) || [])[1] || '';
    const lines: string[] = [];
    const lr = /<span leaf="">([\s\S]*?)<\/span>/g;
    let lm: RegExpExecArray | null;
    while ((lm = lr.exec(codeInner)) !== null) lines.push(lm[1]);
    const code = formatWechatCode(lines.join('\n'), lang);
    const safeLang = /^[a-zA-Z0-9_+-]+$/.test(lang) ? lang : '';
    if (safeLang && hljs.getLanguage(safeLang)) {
      try {
        return `<pre><code class="hljs language-${safeLang}">${hljs.highlight(code, { language: safeLang }).value}</code></pre>`;
      } catch { /* fall through */ }
    }
    try {
      return `<pre><code class="hljs">${hljs.highlightAuto(code).value}</code></pre>`;
    } catch { /* fall through */ }
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `<pre><code>${esc(code)}</code></pre>`;
  });
}

async function main() {
  if (!fs.existsSync(ARTICLES_DIR)) {
    console.error('articles dir missing:', ARTICLES_DIR);
    process.exit(1);
  }
  console.log(`[migrate] articles=${ARTICLES_DIR} cos=${isCosEnabled() ? 'ON' : 'OFF'} proxy=${USE_PROXY ? 'ON' : 'OFF'}`);
  const files = fs.readdirSync(ARTICLES_DIR).filter(f => f.endsWith('.html'));
  const iframeRe = /<iframe\b[^>]*\bvideo_iframe\b[^>]*\/?>(?:<\/iframe>)?/gi;
  const videosnapRe = /<mp-common-videosnap\b[^>]*>(?:<\/mp-common-videosnap>)?/gi;
  // 存量热链封面: .wechat-video-box 里的 mmbiz.qpic.cn <img>
  const hotlinkCoverRe = /(<section class="wechat-video-box">[\s\S]*?<a class="wechat-video-link" href="[^"]*"[^>]*>)(<img src="https:\/\/mmbiz\.qpic\.cn\/[^"]+)([^>]*>)/g;

  // meta: fileName → 原文 URL(重抓文章解析 MP4 用)
  const metaByFile = new Map<string, string>();
  const metaPath = path.join(BASE, 'data', 'meta.json');
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      for (const a of meta) if (a.fileName && a.tweetUrl) metaByFile.set(a.fileName, a.tweetUrl);
    } catch { /* ignore */ }
  }

  let filesChanged = 0, iframes = 0, snaps = 0, coversUploaded = 0, cssInjected = 0, videosInline = 0, codeBlocks = 0;

  for (const file of files) {
    const filePath = path.join(ARTICLES_DIR, file);
    let html: string;
    try {
      html = fs.readFileSync(filePath, 'utf8');
    } catch (e) {
      console.error('[skip] cannot read', file, (e as Error).message);
      continue;
    }
    const baseName = file.replace(/\.html$/, '');
    let changed = false;
    let fileIframes = 0, fileSnaps = 0, fileCovers = 0;

    // 1) video_iframe → poster box(异步下载封面 → COS)
    iframeRe.lastIndex = 0;
    const iframeMatches: Array<{ full: string; cover: string; videoUrl: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = iframeRe.exec(html)) !== null) {
      const coverAttr = m[0].match(/\bdata-cover="([^"]*)"/);
      const srcAttr = m[0].match(/\bdata-src="([^"]*)"/);
      const mpvidAttr = m[0].match(/\bdata-mpvid="([^"]*)"/);
      let cover = '';
      if (coverAttr) {
        try { cover = decodeHtmlEntities(decodeURIComponent(coverAttr[1])); } catch { cover = decodeHtmlEntities(coverAttr[1]); }
        cover = cover.replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://');
      }
      let videoUrl = '';
      if (srcAttr) videoUrl = decodeHtmlEntities(srcAttr[1]);
      else if (mpvidAttr) videoUrl = `https://mp.weixin.qq.com/mp/readtemplate?t=pages/video_player_tmpl&action=mpvideo&auto=0&vid=${decodeHtmlEntities(mpvidAttr[1])}`;
      if (!cover && !videoUrl) continue;
      iframeMatches.push({ full: m[0], cover, videoUrl });
    }
    if (iframeMatches.length > 0) {
      for (let i = 0; i < iframeMatches.length; i++) {
        const it = iframeMatches[i];
        let coverSrc = it.cover;
        if (it.cover) {
          const cosSrc = await cosUploadCover(it.cover, baseName, i);
          if (cosSrc) { coverSrc = cosSrc; fileCovers++; }
        }
        const img = coverSrc ? `<img src="${escapeHtmlAttr(coverSrc)}" alt="配图" loading="lazy" class="tweet-inline-img" />` : '';
        const box = `<section class="wechat-video-box"><a class="wechat-video-link" href="${escapeHtmlAttr(it.videoUrl)}" target="_blank" rel="noopener">${img}<span class="wechat-video-play">▶</span><span class="wechat-video-tip">点击观看视频</span></a></section>`;
        html = html.replace(it.full, box);
        fileIframes++;
      }
      changed = true;
    }

    // 2) mp-common-videosnap → 信息卡
    videosnapRe.lastIndex = 0;
    html = html.replace(videosnapRe, mm => {
      const card = videosnapCard(mm);
      if (card === null) return mm;
      fileSnaps++;
      changed = true;
      return card;
    });

    // 3) 存量热链封面升级为 COS
    hotlinkCoverRe.lastIndex = 0;
    html = await (async () => {
      const parts: string[] = [];
      let last = 0;
      let idx = 0;
      let hm: RegExpExecArray | null;
      hotlinkCoverRe.lastIndex = 0;
      while ((hm = hotlinkCoverRe.exec(html)) !== null) {
        parts.push(html.slice(last, hm.index));
        const oldCover = hm[2].slice('<img src="'.length); // group2 = <img src="https://mmbiz.qpic.cn/<url> (无闭合引号)
        const cosSrc = await cosUploadCover(oldCover, baseName, 100 + idx);
        idx++;
        if (cosSrc) { parts.push(hm[1] + `<img src="${escapeHtmlAttr(cosSrc)}"` + hm[3]); fileCovers++; changed = true; }
        else { parts.push(hm[0]); }
        last = hm.index + hm[0].length;
      }
      parts.push(html.slice(last));
      return parts.join('');
    })();

    // 4) CSS 注入
    const cssRes = injectCssIfMissing(html);
    if (cssRes !== null) { html = cssRes; cssInjected++; changed = true; }

    // 5) 存量 .wechat-video-box → 内嵌 <video>: 重抓文章 → 解析 MP4 → 下载 → COS
    const boxRe = /<section class="wechat-video-box">[\s\S]*?<\/section>/g;
    boxRe.lastIndex = 0;
    const boxes = [...html.matchAll(boxRe)];
    if (boxes.length > 0) {
      const metaUrl = metaByFile.get(file);
      if (metaUrl && /mp\.weixin\.qq\.com/.test(metaUrl)) {
        const page = await fetchPage(metaUrl);
        if (page) {
          const vidMap = new Map(parseWechatVideoInfos(page).map(v => [v.vid, v]));
          for (let bi = 0; bi < boxes.length; bi++) {
            const b = boxes[bi];
            const vid = (b[0].match(/vid=([a-zA-Z0-9_]+)/) || [])[1];
            const cover = (b[0].match(/<img src="([^"]+)"/) || [])[1];
            const info = vid ? vidMap.get(vid) : null;
            if (!info) continue;
            const mp4 = info.url.replace(/^http:\/\//, 'https://').replace(/\\x26amp;/g, '&').replace(/&amp;/g, '&');
            const cosMp4 = await downloadVideoToCos(mp4, baseName, 100 + bi);
            if (cosMp4) {
              const poster = cover ? ` poster="${escapeHtmlAttr(cover)}"` : '';
              const vtag = `<video src="${escapeHtmlAttr(cosMp4)}"${poster} controls preload="metadata" class="tweet-inline-video"></video>`;
              html = html.replace(b[0], vtag);
              videosInline++;
              changed = true;
            } else {
              console.warn(`[skip] ${file} — video ${vid} MP4 download failed, keeping poster box`);
            }
          }
        }
      }
    }

    // 6) 微信新式代码块(三点标题栏 + 语言标签) → 高亮 <pre><code> + 格式化
    const beforeCode = html;
    html = transformWechatCodeBlocks(html);
    if (html !== beforeCode) {
      const n = (beforeCode.match(/<section style="margin:0 0 20px;border-radius:8px;overflow:hidden[^"]*"/g) || []).length;
      codeBlocks += n;
      changed = true;
    }

    // 7) 微信旧式代码块(<pre class="language-xxx"><code>) → hljs 高亮(中文 prompt 不高亮)
    const beforeLegacy = html;
    html = highlightLegacyWechatCodeBlocks(html);
    if (html !== beforeLegacy) {
      const n = (beforeLegacy.match(/<pre class="language-[a-z0-9_+-]+"[^>]*><code>/g) || []).length;
      codeBlocks += n;
      changed = true;
    }

    if (changed) {
      try {
        fs.writeFileSync(filePath, html, 'utf8');
        filesChanged++;
        iframes += fileIframes;
        snaps += fileSnaps;
        coversUploaded += fileCovers;
        const detail = [];
        if (fileIframes) detail.push(`${fileIframes} video iframe(s)`);
        if (fileSnaps) detail.push(`${fileSnaps} videosnap embed(s)`);
        if (fileCovers) detail.push(`${fileCovers} cover→COS`);
        if (cssRes !== null) detail.push('css injected');
        console.log(`[ok] ${file} — ${detail.join(', ')}`);
      } catch (e) {
        console.error('[fail] cannot write', file, (e as Error).message);
      }
    }
  }

  console.log(`\nDone: ${iframes} video iframe(s) + ${snaps} videosnap embed(s), ${coversUploaded} cover→COS, ${videosInline} box→inline video, ${codeBlocks} code block(s) highlighted, ${cssInjected} css, across ${filesChanged} file(s)`);
}

main();
