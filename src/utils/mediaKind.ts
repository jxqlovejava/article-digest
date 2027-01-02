import { decodeHtmlEntitiesOnce } from './textDecode';

/** 首页筛选维度:视频 / 图文 / 文章(文章 = 视频、图文之外的其余内容,排除法)。 */
export type MediaKind = 'video' | 'image' | 'article';

export function parseMediaKind(value: unknown): MediaKind | undefined {
  return value === 'video' || value === 'image' || value === 'article' ? value : undefined;
}

export function classifyMediaKind(input: { hasVideo: boolean; imageCount: number; textLength: number }): MediaKind {
  if (input.hasVideo) return 'video';
  // 图主导短文案(小绿书/轮播图/截图集)算图文;图多且文长(带配图教程/长文)算文章
  if (input.imageCount >= 1 && (input.textLength < 400 || (input.imageCount >= 4 && input.textLength < 1000))) {
    return 'image';
  }
  return 'article';
}

export function mediaKindFromHtml(html: string): MediaKind {
  const m = /<div class="article-content">([\s\S]*?)(?:<\/div>\s*(?:<div class="article-footer"|<div class="share-overlay"))/.exec(html);
  const inner = m ? m[1] : html;
  const hasVideo = /<video\b/i.test(inner)
    || inner.includes('video-fallback-box')
    || inner.includes('wechat-video-box');
  const imageCount = (inner.match(/<img\b[^>]*>/gi) || [])
    .filter(tag => !/wechat-videosnap-avatar|header-img/.test(tag)).length;
  const textLength = decodeHtmlEntitiesOnce(decodeHtmlEntitiesOnce(
    inner.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '),
  )).replace(/\s+/g, '').length;
  return classifyMediaKind({ hasVideo, imageCount, textLength });
}
