/**
 * migrate-wechat-videos.js
 *
 * 一次性迁移:把存量文章里的微信 video_iframe(空 data-src,脱离公众号页面渲染空白)
 * 替换成"封面图 + 播放按钮"跳转盒 —— 与 fetcher.ts fetchWechatArticle 新路径产出的标记一致。
 * 封面图直接热链 mmbiz.qpic.cn(https,已验证可加载),不重新下载上传 COS。
 *
 * Usage(在 app 容器内):
 *   node scripts/migrate-wechat-videos.js [articlesDir]
 */
const fs = require('fs');
const path = require('path');

function decodeHtmlEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function escapeHtmlAttr(s) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 新样式注入:文章页 CSS 内嵌在 HTML 里,迁移只改标记不够——必须把新类样式也写进 <style>。
const NEW_CSS = `\n    /* migrated wechat media embed styles */\n    .wechat-video-box { position: relative; margin: 20px 0; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 12px var(--shadow-sm); background: #000; min-height: 160px; }\n    .wechat-video-link { position: relative; display: block; text-decoration: none; }\n    .wechat-video-box .tweet-inline-img { display: block; width: 100%; height: auto; margin: 0; border-radius: 0; box-shadow: none; }\n    .wechat-video-play { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 64px; height: 64px; border-radius: 50%; background: rgba(0,0,0,0.55); border: 2px solid rgba(255,255,255,0.85); color: #fff; font-size: 26px; display: flex; align-items: center; justify-content: center; box-shadow: 0 4px 16px rgba(0,0,0,0.4); -webkit-tap-highlight-color: transparent; }\n    .wechat-video-tip { position: absolute; left: 50%; bottom: 10px; transform: translateX(-50%); padding: 3px 10px; border-radius: 12px; background: rgba(0,0,0,0.55); color: #fff; font-size: 12px; line-height: 1.6; white-space: nowrap; }\n    .wechat-videosnap-card { display: flex; align-items: flex-start; gap: 10px; margin: 20px 0; padding: 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }\n    .wechat-videosnap-avatar { width: 40px; height: 40px; border-radius: 50%; object-fit: cover; flex-shrink: 0; }\n    .wechat-videosnap-main { flex: 1; min-width: 0; }\n    .wechat-videosnap-nick { font-size: 14px; font-weight: 600; color: var(--text); margin-bottom: 2px; }\n    .wechat-videosnap-desc { font-size: 13px; color: var(--text-secondary); line-height: 1.5; word-break: break-word; }\n    .wechat-videosnap-type { flex-shrink: 0; align-self: flex-start; padding: 2px 8px; border-radius: 10px; font-size: 11px; color: var(--accent); background: var(--accent-bg); white-space: nowrap; }\n`;

/** 给文章注入微信媒体新样式;已含则跳过(幂等)。返回注入后的 html 或 null。 */
function injectCssIfMissing(html) {
  if (html.includes('.wechat-video-box') || html.includes('.wechat-videosnap-card')) return null;
  if (!html.includes('</style>')) return null;
  return html.replace('</style>', NEW_CSS + '  </style>');
}

function main() {
  const articlesDir = path.resolve(process.argv[2] || path.join(process.cwd(), 'data', 'articles'));
  if (!fs.existsSync(articlesDir)) {
    console.error('articles dir missing:', articlesDir);
    process.exit(1);
  }
  const files = fs.readdirSync(articlesDir).filter(f => f.endsWith('.html'));
  const iframeRe = /<iframe\b[^>]*\bvideo_iframe\b[^>]*\/?>(?:<\/iframe>)?/gi;
  const videosnapRe = /<mp-common-videosnap\b[^>]*>(?:<\/mp-common-videosnap>)?/gi;
  let filesChanged = 0;
  let iframesReplaced = 0;
  let videosnapReplaced = 0;

  const videosnapCard = m => {
    const getAttr = k => {
      const g = m.match(new RegExp('\\bdata-' + k + '="([^"]*)"'));
      return g ? decodeHtmlEntities(g[1]) : '';
    };
    const avatar = getAttr('headimgurl').replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://');
    const nick = getAttr('nickname');
    const desc = getAttr('desc');
    const intro = getAttr('intro');
    const type = getAttr('type');
    if (!avatar && !nick && !desc) return m; // nothing useful — leave as-is
    const typeLabel = type === 'live' ? '视频号直播' : '视频号视频';
    const descText = type === 'live' && intro ? `${desc} · ${intro}` : desc;
    return `<section class="wechat-videosnap-card"><img class="wechat-videosnap-avatar" src="${escapeHtmlAttr(avatar)}" alt="" loading="lazy" /><div class="wechat-videosnap-main"><div class="wechat-videosnap-nick">${escapeHtmlAttr(nick)}</div><div class="wechat-videosnap-desc">${escapeHtmlAttr(descText)}</div></div><span class="wechat-videosnap-type">${typeLabel}</span></section>`;
  };

  for (const file of files) {
    const filePath = path.join(articlesDir, file);
    let html;
    try {
      html = fs.readFileSync(filePath, 'utf8');
    } catch (e) {
      console.error('[skip] cannot read', file, e.message);
      continue;
    }
    const hasIframe = iframeRe.test(html);
    iframeRe.lastIndex = 0;
    const hasSnap = videosnapRe.test(html);
    videosnapRe.lastIndex = 0;
    // 已迁移出标记但缺样式的文件也需要处理(补 CSS),不能直接跳过
    const cssMissing = injectCssIfMissing(html) !== null;
    if (!hasIframe && !hasSnap && !cssMissing) continue;

    let changed = false;
    let iframes = 0;
    let snaps = 0;
    let next = html;
    if (hasIframe) {
      next = next.replace(iframeRe, m => {
        const coverAttr = m.match(/\bdata-cover="([^"]*)"/);
        const srcAttr = m.match(/\bdata-src="([^"]*)"/);
        const mpvidAttr = m.match(/\bdata-mpvid="([^"]*)"/);
        let cover = '';
        if (coverAttr) {
          try {
            cover = decodeHtmlEntities(decodeURIComponent(coverAttr[1]));
          } catch {
            cover = decodeHtmlEntities(coverAttr[1]);
          }
          cover = cover.replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://');
        }
        let videoUrl = '';
        if (srcAttr) {
          videoUrl = decodeHtmlEntities(srcAttr[1]);
        } else if (mpvidAttr) {
          videoUrl = 'https://mp.weixin.qq.com/mp/readtemplate?t=pages/video_player_tmpl&action=mpvideo&auto=0&vid=' + decodeHtmlEntities(mpvidAttr[1]);
        }
        if (!cover && !videoUrl) return m; // can't build a poster — leave as-is
        changed = true;
        iframes++;
        const img = cover ? `<img src="${escapeHtmlAttr(cover)}" alt="配图" loading="lazy" class="tweet-inline-img" />` : '';
        return `<section class="wechat-video-box"><a class="wechat-video-link" href="${escapeHtmlAttr(videoUrl)}" target="_blank" rel="noopener">${img}<span class="wechat-video-play">▶</span><span class="wechat-video-tip">点击观看视频</span></a></section>`;
      });
    }
    if (hasSnap) {
      next = next.replace(videosnapRe, m => {
        const card = videosnapCard(m);
        if (card !== m) { changed = true; snaps++; }
        return card;
      });
    }

    // 迁移标记后必须补注入新样式(文章 CSS 内嵌);首次迁移的 video box 也靠这步补样式
    const cssInjected = injectCssIfMissing(next);
    if (cssInjected !== null) next = cssInjected;

    if (changed || cssInjected !== null) {
      try {
        fs.writeFileSync(filePath, next, 'utf8');
        filesChanged++;
        iframesReplaced += iframes;
        videosnapReplaced += snaps;
        const detail = [];
        if (iframes) detail.push(`${iframes} video iframe(s)`);
        if (snaps) detail.push(`${snaps} videosnap embed(s)`);
        if (cssInjected !== null) detail.push('css injected');
        console.log(`[ok] ${file} — ${detail.join(', ')}`);
      } catch (e) {
        console.error('[fail] cannot write', file, e.message);
      }
    }
  }

  console.log(`\nDone: ${iframesReplaced} video iframe(s) + ${videosnapReplaced} videosnap embed(s) across ${filesChanged} file(s)`);
}

main();
