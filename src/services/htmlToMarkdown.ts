/**
 * HTML → Markdown via turndown (+ GFM tables/strikethrough).
 * Replaces the old regex-only path for webpage/Feishu archive quality.
 */
import TurndownService from 'turndown';
// turndown-plugin-gfm has no types; CJS export { gfm, tables, ... }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const turndownPluginGfm = require('turndown-plugin-gfm') as {
  gfm: (service: TurndownService) => void;
};

export interface PhotoSink {
  url: string;
  width: number;
  height: number;
}

/** UI chrome / non-content image URLs we never archive. */
export function isChromeImageUrl(imgUrl: string): boolean {
  return /feishu-static|marketplaceicon|dashboard_dm|shortcut_|appicon|favicon|logo[_-]?light|logo[_-]?dark|empty[_-]?state|placeholder|avatar[_-]?default|loading[_-]?icon|\/static\/svg\/|s3-imfile\.feishucdn\.com\/static-resource\/|cut_type=default-face|feishucdn\.com\/static-resource\//i.test(
    imgUrl
  );
}

/** Drop unusable image targets (blob, data without value, chrome assets). */
export function isUsableImageUrl(imgUrl: string): boolean {
  const u = (imgUrl || '').trim();
  if (!u) return false;
  if (u.startsWith('data:')) return false;
  if (u.startsWith('blob:')) return false;
  if (u === 'about:blank') return false;
  if (isChromeImageUrl(u)) return false;
  // Reject non-image assets (JS/CSS/fonts/data files) that a loose `src=`
  // harvest can pick up from <script>/<link> tags (Feishu page telemetry etc.).
  const path = u.replace(/^[a-z]+:\/\/[^/]+/i, '').split(/[?#]/)[0];
  const ext = path.match(/\.([a-z0-9]{1,5})$/i);
  if (ext && /^(js|mjs|cjs|css|map|json|xml|woff|woff2|ttf|otf|eot|html?|txt|wasm)$/i.test(ext[1])) {
    return false;
  }
  // Feishu drive-stream API images are auth-gated (401 without session) —
  // they can never be archived, so drop them instead of leaving broken imgs.
  if (/internal-api-drive-stream\.feishu\.cn|\/space\/api\/box\/stream\/download\//i.test(u)) {
    return false;
  }
  return true;
}

/** Decode HTML entities in harvested URLs (Feishu src often carries &amp;). */
function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

export function pushPhoto(photos: PhotoSink[], imgUrl: string): string {
  let cleaned = imgUrl.trim().replace(/^<|>$/g, '');
  if (cleaned.startsWith('//')) cleaned = 'https:' + cleaned;
  cleaned = decodeHtmlEntities(cleaned);
  if (!isUsableImageUrl(cleaned)) return '';
  const existing = photos.findIndex(p => p.url === cleaned);
  if (existing >= 0) return `[IMG:${existing}]`;
  photos.push({ url: cleaned, width: 0, height: 0 });
  return `[IMG:${photos.length - 1}]`;
}

/** Find the string offset just past the `</div>` that balances the `<div` at `divStart`. */
function findBalancedDivEnd(html: string, divStart: number): number {
  let depth = 0;
  const tagRe = /<\/?(div)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  tagRe.lastIndex = divStart;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth === 0) return tagRe.lastIndex;
    } else if (!/\/>$/.test(m[0])) {
      depth++;
    }
  }
  return -1;
}

const FEISHU_LANG_MAP: Record<string, string> = {
  'plain text': 'plaintext',
  text: 'plaintext',
  python: 'python',
  javascript: 'javascript',
  typescript: 'typescript',
  json: 'json',
  bash: 'bash',
  shell: 'bash',
  sql: 'sql',
  java: 'java',
  go: 'go',
  golang: 'go',
  c: 'c',
  'c++': 'cpp',
  css: 'css',
  html: 'xml',
  xml: 'xml',
  markdown: 'markdown',
  yaml: 'yaml',
  rust: 'rust',
  ruby: 'ruby',
  php: 'php',
  'c#': 'csharp',
  kotlin: 'kotlin',
  swift: 'swift',
  scala: 'scala',
  r: 'r',
  dart: 'dart',
  less: 'less',
  scss: 'scss',
  nginx: 'nginx',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  powershell: 'powershell',
  diff: 'diff',
};

/** Feishu code blocks are `<div class="block docx-code-block">` with one
 *  `code-line-wrapper` div per line (no `<pre><code>`), plus a header that
 *  leaks "Code block"/"Plain Text Copy" labels. Rewrite to `<pre><code>`
 *  so turndown emits fenced code and the renderer can highlight it. */
function feishuCodeBlockToPre(block: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const langRaw =
    (block.match(/code-block-header-btn[^>]*>\s*<span[^>]*>([^<]{1,30})<\/span>/) ||
      [])[1] || '';
  const lines: string[] = [];
  const lr = /data-line-num="\d+"[^>]*>([\s\S]*?)<\/div>/g;
  let lm: RegExpExecArray | null;
  while ((lm = lr.exec(block)) !== null) {
    lines.push(
      lm[1]
        .replace(/<[^>]+>/g, '')
        .replace(/​|‌|‍|﻿/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
    );
  }
  const code = lines.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  // Trust the Feishu language label; unknown/ambiguous → plaintext to avoid
  // highlightAuto mis-detecting prose/Chinese comments as a random language.
  const raw = langRaw.trim().toLowerCase();
  let lang = '';
  if (!raw || raw === 'plain text' || raw === 'text') lang = 'plaintext';
  else if (FEISHU_LANG_MAP[raw]) lang = FEISHU_LANG_MAP[raw];
  else lang = 'plaintext'; // unknown label → plaintext (avoid highlightAuto mis-detection)
  const codeHtml = esc(code);
  return `<pre><code class="hljs language-${lang}">${codeHtml}</code></pre>`;
}

function transformFeishuCodeBlocks(html: string): string {
  if (!html.includes('docx-code-block')) return html;
  const out: string[] = [];
  let idx = 0;
  const marker = 'class="block docx-code-block"';
  while (true) {
    const mk = html.indexOf(marker, idx);
    if (mk === -1) {
      out.push(html.slice(idx));
      break;
    }
    const divStart = html.lastIndexOf('<div', mk);
    if (divStart < idx) {
      out.push(html.slice(idx));
      break;
    }
    out.push(html.slice(idx, divStart));
    const end = findBalancedDivEnd(html, divStart);
    if (end === -1) {
      out.push(html.slice(divStart));
      break;
    }
    out.push(feishuCodeBlockToPre(html.slice(divStart, end)));
    idx = end;
  }
  return out.join('');
}

/** Feishu ordered/bullet lists split the number (`order orderUnedit`) from the
 *  content (`list-content`) into sibling divs, so turndown emits bare "1." then
 *  a paragraph. Rebuild proper `<ol>/<ul><li>` runs. */
function extractListContent(block: string): string {
  const mk = block.indexOf('class="list-content"');
  if (mk === -1) return block;
  const divStart = block.lastIndexOf('<div', mk);
  const end = findBalancedDivEnd(block, divStart);
  if (end === -1) return block;
  const gt = block.indexOf('>', divStart);
  return block.slice(gt + 1, end - '</div>'.length).trim();
}

function transformFeishuLists(html: string): string {
  if (!html.includes('docx-ordered-block') && !html.includes('docx-bullet-block')) {
    return html;
  }
  const markers: Array<{ at: number; tag: 'ol' | 'ul' }> = [];
  const re = /class="block (docx-ordered-block|docx-bullet-block)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    markers.push({ at: m.index, tag: m[1].startsWith('docx-ordered') ? 'ol' : 'ul' });
  }
  markers.sort((a, b) => a.at - b.at);
  const parts: string[] = [];
  let idx = 0;
  let currentTag: 'ol' | 'ul' | null = null;
  let run: string[] = [];
  const flush = () => {
    if (run.length && currentTag) parts.push(`<${currentTag}>${run.join('')}</${currentTag}>`);
    run = [];
    currentTag = null;
  };
  for (const mk of markers) {
    const divStart = html.lastIndexOf('<div', mk.at);
    if (divStart < idx) continue;
    parts.push(html.slice(idx, divStart));
    const end = findBalancedDivEnd(html, divStart);
    if (end === -1) {
      parts.push(html.slice(divStart));
      idx = html.length;
      break;
    }
    const block = html.slice(divStart, end);
    if (currentTag !== mk.tag) flush();
    currentTag = mk.tag;
    run.push(`<li>${extractListContent(block)}</li>`);
    idx = end;
  }
  flush();
  parts.push(html.slice(idx));
  return parts.join('');
}

/**
 * Feishu / ProseMirror often encodes bold via style, not <strong>.
 * Normalize a few high-signal patterns before turndown.
 */
export function preprocessHtmlForMarkdown(html: string): string {
  let h = html;
  h = h.replace(/<script[\s\S]*?<\/script>/gi, '');
  h = h.replace(/<style[\s\S]*?<\/style>/gi, '');
  h = h.replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
  h = h.replace(/<!--[\s\S]*?-->/g, '');
  // Feishu docx blocks → standard HTML before turndown (code, lists)
  h = transformFeishuCodeBlocks(h);
  h = transformFeishuLists(h);

  // style bold/italic → semantic tags (non-greedy inner text only, nested-safe-ish)
  h = h.replace(
    /<span\b[^>]*style=["'][^"']*font-weight\s*:\s*(?:bold|[6-9]00)[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi,
    (_m, inner: string) => `<strong>${inner}</strong>`
  );
  h = h.replace(
    /<span\b[^>]*style=["'][^"']*font-style\s*:\s*italic[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi,
    (_m, inner: string) => `<em>${inner}</em>`
  );

  // Empty Feishu leaf paragraphs that only hold <br>
  h = h.replace(/<p\b[^>]*>\s*(?:<span\b[^>]*>\s*)*(?:<br\s*\/?>\s*)+(?:<\/span>\s*)*<\/p>/gi, '\n');

  // Prefer data-origin-src / data-src on img: rewrite as src for turndown
  h = h.replace(/<img\b([^>]*)>/gi, (tag, attrs: string) => {
    const origin =
      attrs.match(/\bdata-origin-src=["']([^"']+)["']/i) ||
      attrs.match(/\bdata-src=["']([^"']+)["']/i) ||
      attrs.match(/\bsrc=["']([^"']+)["']/i);
    if (!origin) return '';
    let u = origin[1];
    if (u.startsWith('//')) u = 'https:' + u;
    if (!isUsableImageUrl(u)) return '';
    // Strip other src-like attrs and set a clean src
    let a = attrs
      .replace(/\b(?:src|data-src|data-origin-src)=["'][^"']*["']/gi, '')
      .trim();
    return `<img src="${u}" ${a}>`;
  });

  return h;
}

function createTurndown(photos: PhotoSink[]): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
    hr: '---',
  });
  td.use(turndownPluginGfm.gfm);

  // Images → [IMG:N] so archive pipeline can download & rewrite
  td.addRule('archiveImages', {
    filter: 'img',
    replacement: (_content, node) => {
      const el = node as unknown as {
        getAttribute?: (n: string) => string | null;
      };
      const raw =
        (el.getAttribute &&
          (el.getAttribute('src') ||
            el.getAttribute('data-origin-src') ||
            el.getAttribute('data-src'))) ||
        '';
      const marker = pushPhoto(photos, raw);
      return marker ? `\n\n${marker}\n\n` : '';
    },
  });

  // Drop pure chrome / svg icons (cast: turndown accepts any tag name)
  td.remove([
    'script',
    'style',
    'noscript',
    'svg',
    'button',
    'nav',
    'footer',
    'header',
  ] as unknown as Array<keyof HTMLElementTagNameMap>);

  return td;
}

/**
 * Convert HTML fragment → markdown, collecting photos into `photos`.
 */
export function htmlToMarkdown(html: string, photos: PhotoSink[] = []): string {
  if (!html || !html.trim()) return '';
  const prepared = preprocessHtmlForMarkdown(html);
  const td = createTurndown(photos);
  let md = td.turndown(prepared);

  // Turndown may leave bare image markdown if rule missed; harvest
  md = md.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, _alt, url: string) => {
    return pushPhoto(photos, url) || '';
  });

  return md.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Feishu/Jina noise cleanup shared by all webpage sources.
 */
export function cleanWebpageMarkdown(
  text: string,
  opts: { isFeishu?: boolean } = {}
): string {
  let t = text;

  t = t.replace(/[\u200b\u200c\u200d\ufeff]/g, '');
  t = t.replace(/\u00a0/g, ' ');

  t = t.replace(/^Title:\s*.+$/gm, '');
  t = t.replace(/^URL Source:\s*.+$/gm, '');
  t = t.replace(/^Published Time:\s*.+$/gm, '');
  t = t.replace(/^Markdown Content:\s*$/gim, '');
  t = t.replace(/^Warning:\s*.+$/gm, '');

  // Drop blob/data image leftovers in markdown — these can never be archived
  // (blob: dies with the source page session; data:svg is a lazy-load placeholder
  // Jina captures for Feishu auth-gated attachments). extractMarkdownImages only
  // matches https?:// so without this strip they survive as literal broken imgs.
  t = t.replace(/!?\[[^\]]*\]\(blob:[^)]+\)/gi, '');
  t = t.replace(/!?\[[^\]]*\]\(data:[^)]+\)/gi, '');
  t = t.replace(/^blob:https?:\/\/\S+\s*$/gim, '');

  if (opts.isFeishu) {
    const feishuNoise = [
      /^#\s*Feishu Docs\s*$/gim,
      /^Error accessing wiki space\s*$/gim,
      /^Wiki space inaccessible\s*$/gim,
      /^Public access\s*$/gim,
      /^Table of contents.*$/gim,
      /^header-v2\s*$/gim,
      /^Last updated:.*$/gim,
      /^Log In or Sign Up\s*$/gim,
      /^Help Center\s*$/gim,
      /^Keyboard Shortcuts\s*$/gim,
      /^Share\s*$/gim,
      /^Type\s*['']?\/['']?\s*for commands\s*$/gim,
      /^Modified\s+(Yesterday|Today|\d.+$)/gim,
      /^✅\s*Copied\s*$/gim,
      /^Copy link\s*$/gim,
      /^Open in( app| desktop)?\s*$/gim,
      /^Unable to print\s*$/gim,
      /^附件不支持打印\s*$/gim,
      /^Failed to load\.?\s*(Please try again\.?)?\s*$/gim,
      // Jina 渲染的飞书字数统计页脚(「0 words」/「NaN 字」)
      /^[\d,]+\s+words?$/gim,
      /^NaN\s*字\s*$/gim,
      /^Loading(\.\.\.|…)?\s*$/gim,
      /^请稍后重试\s*$/gim,
      /^加载失败\s*$/gim,
      // Feishu comment sidebar chrome (leaks when region extraction misses it)
      /^Comments\s*$/gim,
      /^Go to the first comment\s*$/gim,
      /^Unable to load comment\.?\s*$/gim,
      /^Please try again\.?\s*$/gim,
      /^评论\s*$/gim,
      /^跳转到第一条评论\s*$/gim,
      /^无法加载评论。?\s*$/gim,
      /^请重试。?\s*$/gim,
      // Feishu TOC leaked from #docx: `- [Title](#blockId)` bullets
      /^\s*[-*]\s+\[[^\]]+\]\(#[A-Za-z0-9_-]{6,}\)\s*$/gm,
      // Empty heading left by the Feishu title block (`#` on its own line)
      /^#{1,6}\s*$/gm,
      // Feishu editor-meta chip: anonymous "user 6116user 6116" placeholder
      /^user\s*\d+(?:\s*user\s*\d+)*\s*$/gim,
    ];
    for (const re of feishuNoise) t = t.replace(re, '');

    t = t.replace(
      /(?:^|\n)(?:\s*[-*]\s+\[[^\]]+\]\(https?:\/\/[^)]*(?:feishu\.cn|larksuite\.com)[^)]*\)\s*\n){2,}/g,
      '\n'
    );
  }

  t = t.replace(
    /^(?!#\s)([一二三四五六七八九十百千]+、[^\n]{2,40})\s*$/gm,
    '## $1'
  );

  t = t.replace(/[ \t]+\n/g, '\n');
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  return t;
}

/** Score body quality for multi-source pick. */
export function contentScore(text: string, photoCount: number): number {
  const plain = text.replace(/\[IMG:\d+\]/g, '').replace(/\s+/g, ' ').trim();
  let score = plain.length + photoCount * 400;

  const headings = (text.match(/^#{1,3}\s+\S/gm) || []).length;
  score += headings * 80;
  const tables = (text.match(/^\| .+\|/gm) || []).length;
  score += Math.min(tables, 20) * 15;
  const lists = (text.match(/^[-*]\s+\S/gm) || []).length;
  score += Math.min(lists, 40) * 5;

  const noiseHits = [
    /Wiki space inaccessible/i,
    /Unable to print/i,
    /Failed to load/i,
    /Error accessing wiki/i,
    /Log In or Sign Up/i,
    /blob:/i,
    /Type\s*['/]\s*for commands/i,
  ];
  for (const re of noiseHits) {
    if (re.test(text)) score -= 600;
  }

  return score;
}

export function extractMarkdownImages(text: string): {
  text: string;
  photos: PhotoSink[];
} {
  const photos: PhotoSink[] = [];
  let next = text.replace(
    /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g,
    (_m, _desc, imgUrl: string) => pushPhoto(photos, imgUrl) || ''
  );
  next = next.replace(
    /<img\b[^>]*?\b(?:src|data-src|data-origin-src)=["']([^"']+)["'][^>]*>/gi,
    (_m, imgUrl: string) => pushPhoto(photos, imgUrl) || ''
  );
  next = next.replace(
    /^(https?:\/\/[^\s]+\.(?:png|jpe?g|gif|webp|bmp|svg)(?:\?[^\s]*)?)\s*$/gim,
    (_m, imgUrl: string) => pushPhoto(photos, imgUrl) || ''
  );
  next = next.replace(
    /^(https?:\/\/(?:[a-z0-9-]+\.)*(?:feishucdn\.com|larksuitecdn\.com|bytedance\.net|feishu\.cn|larksuite\.com)\/[^\s]+)\s*$/gim,
    (_m, imgUrl: string) => {
      if (/\.(?:css|js|woff2?|ttf|map)(?:\?|$)/i.test(imgUrl)) return '';
      return pushPhoto(photos, imgUrl) || '';
    }
  );
  return { text: next, photos };
}
