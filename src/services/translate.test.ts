import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeRefusal, isNonChinese, markdownInlineToHtml, normalizeStylizedText } from './translate';

describe('looksLikeRefusal', () => {
  it('catches the four real apology variants from the 2026-08 incident', () => {
    assert.ok(looksLikeRefusal('抱歉，我无法访问该链接的内容。如果你把文章文本粘贴到这里，我可以帮你翻译。'));
    assert.ok(looksLikeRefusal('抱歉，我无法访问该链接的内容。如果你把文章正文粘贴过来，我可以帮你翻译。'));
    assert.ok(looksLikeRefusal('抱歉，我无法访问该链接的内容。请将文章正文粘贴到对话中，我来为你翻译。'));
    assert.ok(looksLikeRefusal('很抱歉，我无法为您翻译该链接的内容。'));
  });

  it('catches english refusals', () => {
    assert.ok(looksLikeRefusal("I'm sorry, I cannot access the content of this link."));
    assert.ok(looksLikeRefusal("Sorry, I can't open external URLs. Please paste the text."));
    assert.ok(looksLikeRefusal('Unable to access the link provided.'));
  });

  it('does not flag real translations', () => {
    assert.ok(!looksLikeRefusal('我每天工作 16 小时，坚持了 6 个月，最终辞掉了工作。'));
    assert.ok(!looksLikeRefusal('以下是我的做法：首先，建立晨间惯例。'));
    assert.ok(!looksLikeRefusal('The quick brown fox jumps over the lazy dog.'));
  });

  it('does not flag legitimate content mentioning links mid-body', () => {
    // 合法译文正文中间提到"无法访问链接"不算道歉(只查开头 300 字符且需命中模式)
    const body = '第一段是正常的翻译内容。\n\n'.repeat(20) + '有些人说抱歉，这个故事无法访问链接之外的真相。';
    assert.ok(!looksLikeRefusal(body));
  });
});

describe('isNonChinese', () => {
  it('detects plain english/japanese as non-chinese', () => {
    assert.ok(isNonChinese('Everything I Learned Using Claude Code for 2 months'));
    assert.ok(isNonChinese('これは日本語のテキストです'));
  });

  it('detects chinese as chinese', () => {
    assert.ok(!isNonChinese('我用 Claude Code 两个月学到的一切'));
    assert.ok(!isNonChinese('比中转站更赚钱的生意：AI 培训'));
  });

  it('detects arabic/hebrew/thai as non-chinese', () => {
    // 非拉丁文字也是外文;历史 bug:纯阿拉伯语推文 kana/hangul/latin/han 全 0
    // → nonHan<6 → 误判"中文"跳过翻译(EngMoElgaraihy 4 篇阿拉伯语文章漏翻)
    assert.ok(isNonChinese('بروفيسور في جامعة ستانفورد يحول 100 ألف دولار إلى 7 ملايين دولار'));
    assert.ok(isNonChinese('שלום עולם, זהו טקסט בעברית לבדיקה'));
    assert.ok(isNonChinese('สวัสดีครับ นี่คือข้อความภาษาไทยสำหรับทดสอบ'));
  });

  it('detects fancy unicode (mathematical bold) english as non-chinese', () => {
    // X 用户爱用花式字体;历史 bug:数学粗体不落 latin 计数 -> 误判中文跳过翻译
    // (Axel_bitblaze69_2037978621684621428 标题没翻)
    assert.ok(isNonChinese('𝗘𝘃𝗲𝗿𝘆𝘁𝗵𝗶𝗻𝗴 𝗜 𝗟𝗲𝗮𝗿𝗻𝗲𝗱 𝗨𝘀𝗶𝗻𝗴 𝗖𝗹𝗮𝘂𝗱𝗲 𝗖𝗼𝗱𝗲 𝗳𝗼𝗿 𝟮'));
    assert.ok(isNonChinese('𝕋𝕙𝕖 𝕠𝕡𝕖𝕟 𝕡𝕣𝕠𝕥𝕠𝕔𝕠𝕝 𝕡𝕙𝕚𝕝𝕠𝕤𝕠𝕡𝕙𝕪 𝕠𝕗 𝕤𝕔𝕒𝕝𝕚𝕟𝕘'));
    assert.ok(isNonChinese('Ｆｕｌｌｗｉｄｔｈ Ｅｎｇｌｉｓｈ Ｔｅｘｔ Ｈｅｒｅ')); // 全角字母
  });

  it('keeps fancy-unicode-chinese as chinese', () => {
    // 中文为主、个别花式字符(如 𝕏 logo)不误判
    assert.ok(!isNonChinese('我们对扩展 𝚏𝚡 的理念：开放协议。'));
    assert.ok(!isNonChinese('𝕏 .AI:0成本领美国号码 + AI语音代理从0到1搭建指南(附提示词）'));
  });

  it('keeps short/symbol-only text untranslated', () => {
    assert.ok(!isNonChinese('2026'));
    assert.ok(!isNonChinese('🚀🔥💪'));
    assert.ok(!isNonChinese(''));
  });
});

describe('markdownInlineToHtml', () => {
  it('converts LLM-added bold markers to strong tags (real residue cases)', () => {
    // 历史 bug:LLM 给译文关键词自加 ** -> HTML 文本节点字面星号
    assert.equal(markdownInlineToHtml('它是一个**智能体**。一个真正能自主行动的智能体'), '它是一个<strong>智能体</strong>。一个真正能自主行动的智能体');
    assert.equal(markdownInlineToHtml('开发者平均每天花费约 **6 美元**。'), '开发者平均每天花费约 <strong>6 美元</strong>。');
    assert.equal(markdownInlineToHtml('**终端**：原汁原味'), '<strong>终端</strong>：原汁原味');
    assert.equal(markdownInlineToHtml('**GSD get shit done**（gsd-build）'), '<strong>GSD get shit done</strong>（gsd-build）');
  });

  it('converts multiple bolds and strikethrough, keeps escaped entities intact', () => {
    assert.equal(markdownInlineToHtml('a **b** c **d** e'), 'a <strong>b</strong> c <strong>d</strong> e');
    assert.equal(markdownInlineToHtml('~~删除线~~'), '<del>删除线</del>');
    assert.equal(markdownInlineToHtml('已转义 &amp; 保留 **x**'), '已转义 &amp; 保留 <strong>x</strong>');
  });

  it('leaves unmatched/single asterisks alone (globs, CSS decorations)', () => {
    assert.equal(markdownInlineToHtml('src/api/**/*.ts'), 'src/api/**/*.ts');
    assert.equal(markdownInlineToHtml('* 内嵌推文引用链接:纯蓝色 *'), '* 内嵌推文引用链接:纯蓝色 *');
    assert.equal(markdownInlineToHtml('孤立的 ** 星号'), '孤立的 ** 星号');
  });
});

describe('normalizeStylizedText', () => {
  it('converts mathematical alphanumeric and fullwidth latin/digits to ascii', () => {
    assert.equal(normalizeStylizedText('𝗴𝗶𝘁𝗵𝘂𝗯：搜仓库'), 'github：搜仓库');
    assert.equal(normalizeStylizedText('𝗿𝘂𝗻𝘀:'), 'runs:');
    assert.equal(normalizeStylizedText('𝗺𝗮𝘅 𝟱𝘅'), 'max 5x');
    assert.equal(normalizeStylizedText('Ｆｕｌｌｗｉｄｔｈ'), 'Fullwidth');
  });

  it('keeps fullwidth punctuation (chinese typography needs it)', () => {
    assert.equal(normalizeStylizedText('中文标点：（）、！？保持'), '中文标点：（）、！？保持');
    assert.equal(normalizeStylizedText('全角空格　和逗号，不动'), '全角空格　和逗号，不动');
  });
});
