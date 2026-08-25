import { describe, it } from 'node:test';
import assert from 'node:assert';

const { expandQuoteOrRetweet } = require('./fetcher') as typeof import('./fetcher');

// 复刻 FxTwitter 对「引用推文 + X Article」的返回形状：
// 外层推文 text 短、自身无 article；被引用推文 text 是预览（>30 字）、
// 但 article.content.blocks 里有完整正文（历史 bug：只存预览不展开全文）。
function buildQuoteWithArticleFixture() {
  const preview = '我把3年的爆款IP策划经验凝练成了这篇长文，里面完整地阐述了：一个 IP，如何从价值判断走到真实可交付的商业结果，并且拆解清楚一套完整的IP构建逻辑：怎么把真实价值，变成用户认知、持续信任和购买理由。';

  // 12 段正文，每段超过预览长度，保证完整正文明显更长
  const blocks = Array.from({ length: 12 }, (_, i) => ({
    key: `block-${i}`,
    text: `第${i + 1}段：IP 从价值判断走到真实可交付商业结果的完整路径，拆解用户情绪洞察、内容与成交之间的转化逻辑。`,
    type: 'unstyled',
    depth: 0,
    inlineStyleRanges: [],
    entityRanges: [],
  }));

  const quote = {
    id: '2091700000000000000',
    url: 'https://x.com/bbkirstry/status/2091700000000000000',
    text: preview,
    raw_text: { text: preview },
    author: { screen_name: 'bbkirstry', name: 'bbkirstry' },
    article: {
      title: '一个有商业价值的 IP，是怎么一步步做出来的？',
      preview_text: preview,
      content: { blocks, entityMap: [] },
      media_entities: [],
      cover_media: null,
    },
    media: null,
  };

  return {
    id: '2091751867944735107',
    text: '在X上总能看到付费水平的内容，很难不爱',
    quote,
    media: null,
    author: { screen_name: 'noahduck283', name: '诺鸭船长3' },
  };
}

describe('expandQuoteOrRetweet — 引用推文带 X Article 时展开全文', () => {
  it('quote.text 是短预览但 article 含完整正文：应合并全文而非只留预览', async () => {
    const tweet = buildQuoteWithArticleFixture();
    const result = await expandQuoteOrRetweet(tweet);

    // 完整正文的每一段都应出现在合并结果里（预览里只有开头一句，没这些段落）
    for (let i = 1; i <= 12; i++) {
      assert.ok(
        result.text.includes(`第${i}段`),
        `完整正文第 ${i} 段应被合并进结果（预览只含开头）`
      );
    }

    // 合并结果应明显长于「评论 + 预览」
    assert.ok(result.text.length > 500, `合并正文应超过 500 字符，实际 ${result.text.length}`);
  });

  it('quote 无 article 且 text 完整时：保持原样不破坏', async () => {
    const tweet = buildQuoteWithArticleFixture();
    // 剥掉 article，模拟普通引用推文（评论 + 完整自述文本）
    const noArticle = {
      ...tweet,
      quote: { ...tweet.quote, article: null },
    };
    const result = await expandQuoteOrRetweet(noArticle);
    assert.ok(result.text.includes(noArticle.quote.text), '无 article 的引用文本应保留');
  });
});
