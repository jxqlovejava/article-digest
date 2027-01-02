import { decodeHtmlEntitiesOnce, escapeHtmlText } from './textDecode';
import { markdownInlineToHtml, normalizeStylizedText, shouldTranslateText } from '../services/translate';

/**
 * 行内聚合的 HTML 翻译单元(供 renderer 异步翻译与两个批量脚本三方共用)。
 * 解决三类历史根因:
 * 1. `<strong>` 等行内标签把整句切碎 → 片段脱离上下文单翻、残留 `para o`、句尾 `。.`。
 * 2. `&quot;` 未解码送翻再 `enc` → `&amp;quot;` 双重转义。统一 decodeTextEntities 进、escapeHtmlText 出。
 * 3. `isNonChinese` 的 `nonHan < 6` 漏掉 `O que é` 等完整短单元 → 用 shouldTranslateText 判定单元。
 */

export type Seg = { tag: true; raw: string; trans?: string } | { tag: false; raw: string; trans?: string };

export interface TranslateUnit {
  startIdx: number;
  endIdx: number;
  origHtml: string;
  input: string;
  plain: string;
  lead: string;
  trail: string;
  normTags: string[];
  rawTags: string[];
}

export interface TranslateBatchOut {
  text: string;
  failed: boolean;
  parseOnFailed?: boolean;
}

export interface TranslateHtmlUnitsOptions {
  inner: string;
  shouldTranslate?: (plain: string) => boolean;
  translateBatch: (numbered: string) => Promise<TranslateBatchOut | null>;
  shouldContinue?: () => boolean;
  onBatchDone?: (innerSoFar: string) => void | Promise<void>;
  batchDelayMs?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

export interface TranslateHtmlUnitsResult {
  inner: string;
  failed: boolean;
  totalItems: number;
}

const PROTECT_RE = /<\/?(pre|code|script|style)\b[^>]*>/gi;
const INLINE_TAGS = new Set(['strong', 'em', 'b', 'i', 'u', 'del', 's', 'strike', 'span', 'mark', 'small', 'sub', 'sup', 'a']);
const FORBIDDEN_RE = /<\s*\/?\s*(script|style|iframe|object|embed|img|pre|code|p|div|section|article|h[1-6]|ul|ol|li|table|thead|tbody|tfoot|tr|td|th|blockquote|figure|video|audio|form|input|button|br|hr|link|meta)\b/i;
const TAG_RE = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g;

const MAX_BATCH_CHARS = 2450;
const MAX_UNIT_INPUT_CHARS = 2400;
const MAX_TEXT_PIECE_CHARS = 2000;

const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** 两次单遍解码:`&amp;quot;` → `&quot;` → `"`，`&quot;` → `"`。 */
export function decodeTextEntities(s: string): string {
  return decodeHtmlEntitiesOnce(decodeHtmlEntitiesOnce(s));
}

export function stripHtmlToText(html: string): string {
  return decodeTextEntities(html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 字节级无损切分:joinSegs(segmentHtml(h)) === h。pre/code/script/style 整块作为保护 tag seg。 */
export function segmentHtml(html: string): Seg[] {
  const stack: { tag: string; start: number }[] = [];
  const rawRanges: [number, number][] = [];
  for (const m of html.matchAll(PROTECT_RE)) {
    const isClose = m[0].startsWith('</');
    const tagName = m[1].toLowerCase();
    if (isClose) {
      if (stack.length > 0 && stack[stack.length - 1].tag === tagName) {
        const open = stack.pop()!;
        if (stack.length === 0) rawRanges.push([open.start, m.index + m[0].length]);
      }
    } else {
      stack.push({ tag: tagName, start: m.index });
    }
  }
  const skipRanges: [number, number][] = [];
  for (const r of rawRanges.sort((a, b) => a[0] - b[0])) {
    if (skipRanges.length > 0 && r[0] < skipRanges[skipRanges.length - 1][1]) {
      skipRanges[skipRanges.length - 1][1] = Math.max(skipRanges[skipRanges.length - 1][1], r[1]);
    } else {
      skipRanges.push([r[0], r[1]]);
    }
  }

  const segs: Seg[] = [];
  let i = 0;
  let textStart = -1;
  let skipIdx = 0;
  while (i < html.length) {
    if (skipIdx < skipRanges.length && i === skipRanges[skipIdx][0]) {
      if (textStart >= 0 && i > textStart) segs.push({ tag: false, raw: html.slice(textStart, i) });
      textStart = -1;
      segs.push({ tag: true, raw: html.slice(skipRanges[skipIdx][0], skipRanges[skipIdx][1]) });
      i = skipRanges[skipIdx][1];
      skipIdx++;
      continue;
    }
    if (html[i] === '<') {
      const tagEnd = html.indexOf('>', i);
      if (tagEnd === -1) {
        // 未闭合的 `<` 留在文本段里,保证无损
        break;
      }
      if (textStart >= 0 && i > textStart) segs.push({ tag: false, raw: html.slice(textStart, i) });
      textStart = -1;
      segs.push({ tag: true, raw: html.slice(i, tagEnd + 1) });
      i = tagEnd + 1;
      continue;
    }
    if (textStart < 0) textStart = i;
    i++;
  }
  if (textStart >= 0 && textStart < html.length) segs.push({ tag: false, raw: html.slice(textStart) });
  return segs;
}

export function joinSegs(segs: Seg[]): string {
  return segs.map(s => (s.trans !== undefined ? s.trans : s.raw)).join('');
}

/** 行内标签返回规范名(`<strong>`/`</strong>`),块级/其他/自闭合返回 null(硬边界)。 */
function inlineTagNorm(raw: string): string | null {
  const m = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>$/.exec(raw);
  if (!m) return null;
  if (!INLINE_TAGS.has(m[2].toLowerCase())) return null;
  if (m[3].trim().endsWith('/')) return null;
  return (m[1] ? '</' : '<') + m[2].toLowerCase() + '>';
}

export function buildTranslateUnits(segs: Seg[]): TranslateUnit[] {
  const units: TranslateUnit[] = [];
  let runStart = -1;

  const flush = (endIdx: number) => {
    if (runStart < 0 || endIdx < runStart) { runStart = -1; return; }
    const startIdx = runStart;
    runStart = -1;
    const slice = segs.slice(startIdx, endIdx + 1);
    let textJoined = '';
    let inputJoined = '';
    const rawTags: string[] = [];
    const normTags: string[] = [];
    for (const s of slice) {
      if (s.tag) {
        rawTags.push(s.raw);
        normTags.push(inlineTagNorm(s.raw) || s.raw);
        inputJoined += s.raw;
      } else {
        const t = decodeTextEntities(s.raw).replace(/\s+/g, ' ');
        textJoined += t;
        inputJoined += t;
      }
    }
    const plain = textJoined.trim();
    if (!plain) return;
    const lead = (textJoined.match(/^\s*/) || [''])[0];
    const trail = (textJoined.match(/\s*$/) || [''])[0];
    units.push({
      startIdx,
      endIdx,
      origHtml: slice.map(s => s.raw).join(''),
      input: inputJoined.trim(),
      plain,
      lead,
      trail,
      normTags,
      rawTags,
    });
  };

  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const inline = !s.tag || inlineTagNorm(s.raw) !== null;
    if (!inline) {
      flush(i - 1);
    } else if (runStart < 0) {
      runStart = i;
    }
  }
  flush(segs.length - 1);
  return units;
}

/** 译文文本块安全格式化:解码(含双重编码) → 只转义 &<> → 花体归一 → markdown 行内转 HTML。 */
export function formatTextTranslation(chunk: string): string {
  const clean = decodeTextEntities(chunk).replace(/\s+/g, ' ');
  return markdownInlineToHtml(normalizeStylizedText(escapeHtmlText(clean)));
}

/**
 * 把整单元译文按原行内标签原位回填:标签序列必须与原文一致,插入的是原文 rawTags
 * (因此 `<a href="...">` 的 href 等属性字节级保留,LLM 标签属性一律忽略)。
 * 校验失败返回 null,调用方走纯文本 fallback,绝不把危险标签写进 HTML。
 */
export function rebuildUnitHtml(unit: TranslateUnit, trRaw: string): string | null {
  const s0 = trRaw.trim();
  if (!s0) return null;
  if (s0.includes('<!--') || FORBIDDEN_RE.test(s0)) return null;

  const matches: { norm: string; start: number; end: number }[] = [];
  TAG_RE.lastIndex = 0;
  for (const m of s0.matchAll(TAG_RE)) {
    matches.push({
      norm: (m[1] ? '</' : '<') + m[2].toLowerCase() + '>',
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  if (matches.length !== unit.normTags.length) return null;
  for (let k = 0; k < matches.length; k++) {
    if (matches[k].norm !== unit.normTags[k]) return null;
  }

  const out: string[] = [unit.lead];
  let pos = 0;
  for (let k = 0; k < matches.length; k++) {
    out.push(formatTextTranslation(s0.slice(pos, matches[k].start)));
    out.push(unit.rawTags[k]);
    pos = matches[k].end;
  }
  out.push(formatTextTranslation(s0.slice(pos)));
  out.push(unit.trail);
  return out.join('');
}

/** rebuilt === origHtml(原文回显 unchanged)时不写 trans,保持 no-change 语义。 */
export function applyUnit(segs: Seg[], unit: TranslateUnit, rebuilt: string): boolean {
  if (rebuilt === unit.origHtml) return false;
  segs[unit.startIdx] = { ...segs[unit.startIdx], trans: rebuilt };
  for (let i = unit.startIdx + 1; i <= unit.endIdx; i++) {
    segs[i] = { ...segs[i], trans: '' };
  }
  return true;
}

type QueueItem =
  | { kind: 'unit'; text: string; len: number; unit: TranslateUnit }
  | { kind: 'seg'; text: string; len: number; segIdx: number; part: number; parts: number };

function splitSafePieces(raw: string, maxChars: number): string[] {
  if (raw.length <= maxChars) return [raw];
  const out: string[] = [];
  let pos = 0;
  while (pos < raw.length) {
    let end = Math.min(raw.length, pos + maxChars);
    if (end < raw.length) {
      const code = raw.charCodeAt(end);
      if (code >= 0xd800 && code <= 0xdbff) end--; // 不拆代理对
    }
    out.push(raw.slice(pos, end));
    pos = end;
  }
  return out;
}

function buildSegQueueItems(segs: Seg[], segIndices: number[]): QueueItem[] {
  const items: QueueItem[] = [];
  for (const idx of segIndices) {
    const pieces = splitSafePieces(segs[idx].raw, MAX_TEXT_PIECE_CHARS);
    pieces.forEach((piece, part) => {
      items.push({
        kind: 'seg',
        text: decodeTextEntities(piece).trim(),
        len: piece.normalize('NFKC').length,
        segIdx: idx,
        part,
        parts: pieces.length,
      });
    });
  }
  return items.filter(it => it.text.length > 0);
}

export async function translateHtmlUnits(opts: TranslateHtmlUnitsOptions): Promise<TranslateHtmlUnitsResult> {
  const segs = segmentHtml(opts.inner);
  const shouldTranslate = opts.shouldTranslate || shouldTranslateText;
  const sleep = opts.sleep || defaultSleep;
  const batchDelayMs = opts.batchDelayMs ?? 200;
  const retryDelayMs = opts.retryDelayMs ?? 600;
  let failed = false;
  const invalidUnits = new Map<number, TranslateUnit>();
  const oversizedSegIdx = new Set<number>();
  const segPartResults = new Map<number, Map<number, string>>();

  const primary: QueueItem[] = [];
  for (const u of buildTranslateUnits(segs)) {
    if (!shouldTranslate(u.plain)) continue;
    if (u.input.length <= MAX_UNIT_INPUT_CHARS) {
      primary.push({ kind: 'unit', text: u.input, len: u.input.normalize('NFKC').length, unit: u });
    } else {
      // 超长单元不喂 translateMarkdown(内部 2500 硬切会丢后半段),拆纯文本 seg 小片送翻
      for (let i = u.startIdx; i <= u.endIdx; i++) {
        if (!segs[i].tag) oversizedSegIdx.add(i);
      }
    }
  }

  const applyOut = (batch: QueueItem[], raw: string): number => {
    const parts = raw.split(/【(\d+)】/);
    const translated = new Map<number, string>();
    for (let i = 1; i + 1 < parts.length; i += 2) {
      const idx = parseInt(parts[i], 10);
      const val = parts[i + 1].trim();
      if (!isNaN(idx) && idx >= 0 && idx < batch.length && val) translated.set(idx, val);
    }
    for (const [i, tr] of translated) {
      const item = batch[i];
      // 原文原样回显视为 unchanged:不重建,避免空白折叠/实体往返造成伪 diff(破坏 no-change 冷却)
      if (tr === item.text) continue;
      if (item.kind === 'unit') {
        const rebuilt = rebuildUnitHtml(item.unit, tr);
        if (rebuilt === null) {
          invalidUnits.set(item.unit.startIdx, item.unit);
        } else if (applyUnit(segs, item.unit, rebuilt)) {
          invalidUnits.delete(item.unit.startIdx);
        }
      } else {
        let got = segPartResults.get(item.segIdx);
        if (!got) { got = new Map<number, string>(); segPartResults.set(item.segIdx, got); }
        got.set(item.part, formatTextTranslation(tr));
        if (got.size === item.parts) {
          let joined = '';
          for (let k = 0; k < item.parts; k++) joined += got.get(k) || '';
          if (joined !== segs[item.segIdx].raw) {
            segs[item.segIdx] = { ...segs[item.segIdx], trans: joined };
          }
          segPartResults.delete(item.segIdx);
        }
      }
    }
    return translated.size;
  };

  const runQueue = async (queue: QueueItem[], retryOnZeroParse: boolean, breakOnFailure: boolean) => {
    let off = 0;
    while (off < queue.length) {
      if (opts.shouldContinue && !opts.shouldContinue()) { failed = true; break; }
      const batch: QueueItem[] = [];
      let batchChars = 0;
      while (off + batch.length < queue.length) {
        const next = queue[off + batch.length];
        if (batch.length > 0 && batchChars + next.len + 8 * (batch.length + 1) > MAX_BATCH_CHARS) break;
        batch.push(next);
        batchChars += next.len;
      }
      off += batch.length;

      const numbered = batch.map((it, i) => `【${i}】${it.text}`).join('\n\n');
      const out = await opts.translateBatch(numbered).catch((e: unknown) => {
        opts.log?.(`batch fail: ${e instanceof Error ? e.message : e}`);
        return null;
      });
      if (!out || out.failed) failed = true;
      const canParse = !!out && (!out.failed || !!out.parseOnFailed);
      const parsed = canParse ? applyOut(batch, out.text) : 0;

      if (out && !out.failed && parsed === 0 && retryOnZeroParse) {
        if (opts.shouldContinue && !opts.shouldContinue()) {
          failed = true;
        } else {
          opts.log?.('batch had no numbered translations, retry once');
          await sleep(retryDelayMs);
          const retry = await opts.translateBatch(numbered).catch(() => null);
          if (!retry || retry.failed) failed = true;
          if (retry && (!retry.failed || retry.parseOnFailed)) applyOut(batch, retry.text);
        }
      }

      if (opts.onBatchDone) await opts.onBatchDone(joinSegs(segs));
      if (breakOnFailure && (!out || out.failed)) break;
      if (batchDelayMs > 0 && off < queue.length) await sleep(batchDelayMs);
    }
  };

  await runQueue(primary, true, false);

  // fallback 只收两类:① LLM 返回了非空译文但标签校验失败的 unit;② 超长 unit 的文本 seg。
  // 请求失败/编号解析失败绝不进 fallback(避免故障时翻倍烧 token、破坏精确重试契约)。
  const fallbackSegIdx = new Set<number>(oversizedSegIdx);
  for (const u of invalidUnits.values()) {
    for (let i = u.startIdx; i <= u.endIdx; i++) {
      if (!segs[i].tag) fallbackSegIdx.add(i);
    }
  }
  const fallbackItems = buildSegQueueItems(segs, Array.from(fallbackSegIdx).sort((a, b) => a - b))
    .filter(it => shouldTranslate(it.text));
  if (fallbackItems.length > 0 && (!opts.shouldContinue || opts.shouldContinue())) {
    await runQueue(fallbackItems, false, true);
  }

  return { inner: joinSegs(segs), failed, totalItems: primary.length + fallbackItems.length };
}
