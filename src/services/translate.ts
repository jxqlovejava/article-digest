import fs from 'fs';
import path from 'path';
import { chat, isLlmEnabled, isThinkingEnabledFor, pickLlmModel } from './llm';

// 多遍翻译:初翻(draft)→评审(critique,只诊断)→精修(revise)
// prompt 存于 prompts/translate/*.md(提示词即代码,改后重跑即生效)
// 术语表 data/glossary.json:命中注入,手编不覆盖
const PROMPT_DIR = path.join(process.cwd(), 'prompts', 'translate');
const GLOSSARY_PATH = path.join(process.cwd(), 'data', 'glossary.json');
const LONG_TEXT_CHARS = 1500;   // ≥ 此长度先跑分析 pass
const BATCH_CHARS = 2500;       // 单次调用最大输入

interface GlossaryTerm { source: string; target: string; keepOriginal?: boolean }
export interface TranslationResult {
  text: string;
  translated: boolean;
  status: 'translated' | 'unchanged' | 'failed';
}

const promptCache = new Map<string, string>();
function loadPrompt(name: string): string {
  if (!promptCache.has(name)) {
    promptCache.set(name, fs.readFileSync(path.join(PROMPT_DIR, name), 'utf-8'));
  }
  return promptCache.get(name)!;
}

let glossaryCache: GlossaryTerm[] | null = null;
function loadGlossary(): GlossaryTerm[] {
  if (glossaryCache) return glossaryCache;
  try {
    const j = JSON.parse(fs.readFileSync(GLOSSARY_PATH, 'utf-8'));
    glossaryCache = j.terms || [];
  } catch {
    glossaryCache = [];
  }
  return glossaryCache!;
}

/** 术语表命中注入(学 translate-book print-terms-for-chunk:只注入本文出现的) */
function glossaryHitsFor(text: string): string {
  const lower = text.toLowerCase();
  const hits = loadGlossary().filter(t => lower.includes(t.source.toLowerCase()));
  if (hits.length === 0) return '(无)';
  return hits.map(t => `- ${t.source} → ${t.target}`).join('\n');
}

/** 泛语种非中文检测:假名(日)/谚文(韩)/拉丁(英西法德…)/阿拉伯文等一切非汉字字母主导即非中文;汉字占比高即中文 */
export function isNonChinese(text: string): boolean {
  // NFKC 归一化后计数:X 用户爱用花式 Unicode(𝗘𝘃𝗲𝗿𝘆𝘁𝗵𝗶𝗻𝗴 数学粗体 U+1D400-1D7FF、
  // 全角字母),这些字符不落字母计数 -> 全花式英文被误判"中文"跳过翻译
  // (Axel_bitblaze69_2037978621684621428 标题/正文块都漏翻)。归一化只用于
  // 检测,不改原文显示。
  const s = text.normalize('NFKC');
  const kana = (s.match(/[぀-ゟ゠-ヿ]/g) || []).length;
  const hangul = (s.match(/[가-힯]/g) || []).length;
  const han = (s.match(/[一-鿿]/g) || []).length;
  // nonHan 用 \p{L}(全部 Unicode 字母)减汉字:阿拉伯文/希伯来文/泰文/天城文等
  // 非拉丁文字也算外文。旧实现只数假名+谚文+拉丁,纯阿拉伯语推文四项全 0
  // → nonHan<6 → 误判"中文"跳过翻译(EngMoElgaraihy 4 篇阿拉伯语文章全漏翻)
  const letters = (s.match(/\p{L}/gu) || []).length;
  const nonHan = letters - han;
  if (nonHan < 6) return false;                     // 极短/几乎没文字,不翻(避免误判符号行)
  if (kana + hangul >= 5 && kana + hangul > han * 0.15) return true;  // 日/韩
  return han < nonHan * 0.2;                        // 其他文字主导且汉字 <20%
}

/**
 * HTML 翻译单元的送翻判定:保留 isNonChinese 的文章/段落级规则,同时放行
 * 整单元级短外文(如表头 `O que é`、被旧 tag-split 切碎遗留的 `para o`),
 * 但排除纯数字/标点(`.`、`2024`)与纯大写缩写(`API`、`GPT`)和已含汉字的单元。
 */
export function shouldTranslateText(text: string): boolean {
  if (isNonChinese(text)) return true;
  const s = text.normalize('NFKC');
  if (/[一-鿿]/.test(s)) return false;
  const letters = (s.match(/\p{L}/gu) || []).length;
  if (letters < 2) return false;
  return /\p{Ll}/u.test(s) || /[぀-ゟ゠-ヿ가-힯]/.test(s);
}

/** 按空行块切分,每批 ≤ maxChars(不切断段落) */
export function splitIntoBatches(text: string, maxChars = BATCH_CHARS): string[] {
  const paras = text.split(/\n{2,}/);
  const batches: string[] = [];
  let cur = '';
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > maxChars) { batches.push(cur); cur = p; }
    else { cur = cur ? cur + '\n\n' + p : p; }
  }
  if (cur) batches.push(cur);
  // 单段超长的硬切(罕见)
  return batches.flatMap(b => {
    if (b.length <= maxChars) return [b];
    const out: string[] = [];
    for (let i = 0; i < b.length; i += maxChars) out.push(b.substring(i, i + maxChars));
    return out;
  });
}

async function llm(system: string, user: string, maxTokens: number): Promise<string> {
  return chat([
    { role: 'system', content: system },
    { role: 'user', content: user },
  ], { temperature: 0.2, maxTokens, preferPro: true, source: 'translate' });
}

/** LLM 拒绝/道歉输出检测(如"抱歉,我无法访问该链接的内容")。
 *  输入含裸链接时 LLM 会误以为要它访问链接而道歉;此前道歉文本被当成译文写回,
 *  污染正文和标题(2026-08 四篇文章事故)。检出即视为该步失败,回退上一稿/原文。
 *  只查开头 300 字符——道歉总出现在第一句,正文合法内容可能恰好含这些词。 */
const REFUSAL_RE = /抱歉.{0,12}无法|无法访问.{0,8}链接|无法(为您|帮你)?翻译|请[将把].{0,16}粘贴|I(?:'m| am) (?:sorry|unable)|I can(?:not|'t) (?:access|open|read|view)|unable to access/i;

export function looksLikeRefusal(s: string): boolean {
  // 只查开头 150 字符:道歉总在第一句,窗口放宽会误伤正文里合法提及"无法访问"的译文
  return REFUSAL_RE.test(s.trim().substring(0, 150));
}

/** 单批文本的多遍翻译:分析(长文)→初翻→评审→精修;任一步失败回退上一稿 */
/** 多遍管道的提示词脚手架标记。final 输出(draft/revise)里出现这些说明 LLM
 *  把提示词结构当译文吐回来了(实测:短花体标题输入会触发,输出整段
 *  【原文】…【初翻】…【评审意见】…回显)。critique 输出合法含这些词,只查 final。 */
const SCAFFOLD_RE = /【(原文|初翻|评审意见|文章分析|待翻译正文)】/;

async function translateWithPassesResult(text: string, opts?: { noStripMarker?: boolean }): Promise<TranslationResult> {
  // 输入无编号时,输出可能自发带上【1】标记——统一剥掉,防止泄漏进标题/正文
  // noStripMarker=true:跳过全部标记处理(编号输入,由调用方负责解析)
  const stripMarker = (s: string) => {
    if (opts?.noStripMarker) return s;
    return /【\d+】/.test(text) ? s : s.replace(/^【(?:\d+|终稿|译文|翻译)】\s*/, '');
  };
  const failure = (): TranslationResult => ({ text, translated: false, status: 'failed' });
  const success = (output: string): TranslationResult => {
    const result = stripMarker(output);
    return result === text
      ? { text: result, translated: false, status: 'unchanged' }
      : { text: result, translated: true, status: 'translated' };
  };
  const glossary = glossaryHitsFor(text);

  // 强制思考模型（如 k3.2-flash，thinking 不可关）推理本身冗长，多 pass 会让 analysis/critique
  // 反复撞 max_tokens 三连重试（实测单批 critique 三次烧 3.2 万 output token、4.5 分钟后仍回退 draft）。
  // 思考模型只跑单遍初翻并给足预算（8192+4096=12288，实测 ~25s/批）。
  const thinkingOnly = isThinkingEnabledFor(pickLlmModel([], { preferPro: true }));

  // 分析 pass(仅长文):领域/语气/术语/难点,给初翻当上下文
  let analysis = '';
  if (!thinkingOnly && text.length >= LONG_TEXT_CHARS) {
    try {
      analysis = await llm(
        '你是翻译前的内容分析师。用中文给出:1) 领域与体裁 2) 语气风格 3) 关键术语与难点 4) 翻译策略建议。200 字以内,分条列出。',
        text, 600);
    } catch (err) {
      console.error('[translate] analysis pass failed, continue without:', err instanceof Error ? err.message : err);
    }
  }

  // 初翻
  const draftPrompt = loadPrompt('draft.md').replace('{GLOSSARY}', glossary);
  const draftInput = analysis ? `【文章分析】\n${analysis}\n\n【待翻译正文】\n${text}` : text;
  let draft: string;
  try {
    draft = await llm(draftPrompt, draftInput, thinkingOnly ? 8192 : 4096);
  } catch (err) {
    console.error('[translate] draft pass failed, keep original:', err instanceof Error ? err.message : err);
    return failure();
  }
  if (looksLikeRefusal(draft)) {
    console.error('[translate] draft pass returned refusal/apology, keep original');
    return failure();
  }
  if (SCAFFOLD_RE.test(draft)) {
    console.error('[translate] draft pass leaked prompt scaffolding, keep original');
    return failure();
  }
  // 初翻短路：空白输出视为失败，与原文一致直接判 unchanged，不再跑评审/精修白烧 token
  if (!draft.trim()) {
    console.error('[translate] draft pass returned empty output, keep original');
    return failure();
  }
  if (stripMarker(draft) === text) return success(draft);
  if (thinkingOnly) return success(draft);

  // 评审(只诊断)
  let critique: string;
  try {
    critique = await llm(loadPrompt('critique.md'), `【原文】\n${text}\n\n【初翻】\n${draft}`, 2048);
  } catch (err) {
    console.error('[translate] critique pass failed, use draft:', err instanceof Error ? err.message : err);
    return success(draft);
  }
  if (/^无问题/.test(critique.trim())) return success(draft);

  // 精修
  try {
    const revised = await llm(loadPrompt('revise.md'), `【原文】\n${text}\n\n【初翻】\n${draft}\n\n【评审意见】\n${critique}`, 4096);
    if (looksLikeRefusal(revised)) {
      console.error('[translate] revise pass returned refusal/apology, use draft');
      return success(draft);
    }
    if (SCAFFOLD_RE.test(revised)) {
      console.error('[translate] revise pass leaked prompt scaffolding, use draft');
      return success(draft);
    }
    return success(revised);
  } catch (err) {
    console.error('[translate] revise pass failed, use draft:', err instanceof Error ? err.message : err);
    return success(draft);
  }
}

/** 批量脚本沿用纯文本接口；正文重试策略通过 translateMarkdown 获取明确状态。 */
export async function translateWithPasses(text: string, opts?: { noStripMarker?: boolean }): Promise<string> {
  return (await translateWithPassesResult(text, opts)).text;
}

/** 数学花体字符 -> ASCII:LLM 译文会自发回显 X 风格花体(𝗴𝗶𝘁𝗵𝘂𝗯 数学粗体
 *  U+1D400-1D7FF、全角拉丁/数字),输入侧 NFKC 管不住输出侧的幻觉。
 *  只归一化字母/数字类区间,全角标点(：（）！？)不动--中文排版需要它们。
 *  案例:Axel_bitblaze69 译文残留 𝗴𝗶𝘁𝗵𝘂𝗯：搜仓库、𝗿𝘂𝗻𝘀: */
export function normalizeStylizedText(s: string): string {
  return s.replace(/[\u{1D400}-\u{1D7FF}\u{FF10}-\u{FF19}\u{FF21}-\u{FF3A}\u{FF41}-\u{FF5A}]+/gu,
    run => run.normalize('NFKC'));
}

/** 翻译输出的 markdown 行内标记 -> HTML 标签。LLM 给"智能体""终端"这类关键词
 *  自发改 ** 加粗,但 HTML 块级翻译的回填目标是纯 HTML 文本节点,字面 ** 会
 *  原样显示(历史 bug:单篇 28 处残留)。输入必须已过 enc() 实体转义,标记内
 *  内容随之保持转义,插入的标签本身可信。
 *  只换 **加粗** 和 ~~删除~~;单 * 斜体不碰(CSS 注释装饰 `* xxx *` 会误伤)。
 *  加粗标记两侧不能紧邻斜杠或反斜杠(glob 通配符里相邻的成对星号会误配对)。 */
export function markdownInlineToHtml(escaped: string): string {
  return escaped
    .replace(/(?<![\/\\])\*\*([^*\n]{1,200})\*\*(?![\/\\])/g, '<strong>$1</strong>')
    .replace(/~~([^~\n]{1,200})~~/g, '<del>$1</del>');
}

/** 入口:非中文才翻,分块多遍翻译后按原样拼回 */
export async function translateMarkdown(text: string, opts?: { allowShort?: boolean }): Promise<TranslationResult> {
  if (!opts?.allowShort && !isNonChinese(text)) return { text, translated: false, status: 'unchanged' };
  if (!isLlmEnabled()) return { text, translated: false, status: 'failed' };
  // NFKC 归一化输入再翻:X 花式字体(𝗘𝘃𝗲𝗿𝘆𝘁𝗵𝗶𝗻𝗴 数学粗体/全角字母)直接喂给
  // LLM 时,输出常保留花体样式、短标题甚至会触发提示词结构回显(【原文】…泄漏)。
  // 归一化成普通字符后翻译可靠,译文也是普通字体。原文由 .orig.md 备份保留。
  const src = text.normalize('NFKC');
  const batches = splitIntoBatches(src);
  const out: string[] = [];
  let consecutiveFails = 0;
  let anyTranslated = false;
  let anyFailed = false;
  for (let i = 0; i < batches.length; i++) {
    if (!isLlmEnabled()) {
      console.error('[translate] LLM disabled mid-run, stop remaining batches');
      return { text, translated: false, status: 'failed' };
    }
    const original = batches[i];
    const result = await translateWithPassesResult(original);
    if (result.status === 'failed') {
      anyFailed = true;
      consecutiveFails++;
    } else {
      consecutiveFails = 0;
      if (result.translated) anyTranslated = true;
    }
    // 只有真正的 LLM 连续失败才提前退出；unchanged 是有效响应，不能计为失败。
    if (consecutiveFails >= 3) {
      console.error(`[translate] early exit after ${i + 1} batches — LLM unavailable (${consecutiveFails}x fail)`);
      return { text, translated: false, status: 'failed' };
    }
    out.push(result.text);
    if (i < batches.length - 1) await new Promise(r => setTimeout(r, 300));
  }
  return {
    text: out.join('\n\n'),
    translated: anyTranslated,
    status: anyFailed ? 'failed' : anyTranslated ? 'translated' : 'unchanged',
  };
}
