import { describe, it } from 'node:test';
import assert from 'node:assert';

const {
  expandQuoteOrRetweet,
  parseJinaAiContent,
  extractBodyHtml,
  parseJinaMarkdownPayload,
  extractTitleFromHtml,
  toThumbnailUrl,
} = require('./fetcher') as typeof import('./fetcher');
const { generateWebPageId } = require('../utils/url') as typeof import('../utils/url');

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

describe('parseJinaAiContent — X 页面泛化标题', () => {
  // 复刻 Jina 对 X 推文页的返回：Title 是页面级 "用户名 (@handle) on X"，
  // 正文首行是作者块，真正标题在 markdown heading 里（历史 bug：刘多肉标题被污染）。
  const jinaRaw = `Title: 刘多肉 (@leo_xiaolei) on X
URL Source: https://x.com/leo_xiaolei/status/2090814252877824234
Published Time: 2026-08-21T22:52:00.000Z

Markdown Content:
* [刘多肉](https://x.com/leo_xiaolei) [@leo_xiaolei](https://x.com/leo_xiaolei) [IMG](https://pbs.twimg.com/media/foo.jpg)
# 【干货教程】36个作品70w粉丝的神级抖音账号，完美复刻

这件事源自最近爆火的抖音账号：不吃下饭菜。截至 2026 年 8 月 21 日，主页只有 36 个作品，粉丝已经接近 70 万。`;

  it('"用户名 (@handle) on X" 泛化标题 → 改用正文首个 markdown 标题', () => {
    const result = parseJinaAiContent(jinaRaw, {
      username: 'leo_xiaolei',
      tweetId: '2090814252877824234',
      originalUrl: 'https://x.com/leo_xiaolei/status/2090814252877824234',
    } as any);
    assert.strictEqual(result.title, '【干货教程】36个作品70w粉丝的神级抖音账号，完美复刻');
    assert.ok(result.text.includes('这件事源自最近爆火的抖音账号'), '正文应保留');
  });

  it('带引号的推文标题不被误伤', () => {
    const raw = `Title: "如何构建优秀的评估" on X\n\nMarkdown Content:\n如何构建优秀的评估\n\n正文内容`;
    const result = parseJinaAiContent(raw, {
      username: 'u',
      tweetId: '1',
      originalUrl: 'https://x.com/u/status/1',
    } as any);
    // 带引号的标题走 quoteMatch 提取,不受泛化标题规则影响
    assert.strictEqual(result.title, '如何构建优秀的评估');
  });
});

describe('extractBodyHtml — Feishu #docx 区域', () => {
  it('优先取 #docx 平衡 div,排除 sidebar/breadcrumb/comments chrome', () => {
    const html = `
<html><head><title>t</title></head>
<body>
  <div class="sidebar-share-space"><span class="sidebar-share-space-ask-entry-text">Ask Wiki</span></div>
  <div class="breadcrumb-container-item__text"><span>WaytoAGI</span></div>
  <div id="mainContainer">
    <div id="docx" class="garr-container">
      <div class="block docx-text-block">正文第一段，这里需要超过 200 个字符才能命中 Feishu docx 区域守卫，避免退回到整页 body。</div>
      <div class="block docx-text-block">第二段正文内容，继续填充足够的文本，确保长度判断通过并且内容结构符合预期，方便后续断言。</div>
      <div class="block docx-code-block">code here</div>
    </div>
    <div id="docCommentContainer">Comments</div>
  </div>
</body></html>`;
    const body = extractBodyHtml(html);
    assert.match(body, /正文第一段/);
    assert.match(body, /docx-code-block/);
    assert.ok(!body.includes('Ask Wiki'));
    assert.ok(!body.includes('WaytoAGI'));
    assert.ok(!body.includes('Comments'));
  });

  it('新 SSR 布局取 wiki-ssr-content-box / root-render-unit-container', () => {
    const html = `<body>
  <div class="wiki-ssr-content-box">empty shell</div>
  <div class="wiki-ssr-content-box">
    <div class="root-render-unit-container">
      <div class="block docx-text-block">这是新的 SSR 布局正文，需要足够长以便越过 200 字符的内容守卫，并确认提取到真实的 docx 内容块而不是空壳。</div>
      <div class="block docx-code-block">code block</div>
    </div>
    <script>var catalogRecordInfo = {};</script>
  </div>
</body>`;
    const body = extractBodyHtml(html);
    assert.match(body, /这是新的 SSR 布局正文/);
    assert.match(body, /docx-code-block/);
    assert.ok(!body.includes('catalogRecordInfo'));
  });
});

describe('飞书泛化标题回退', () => {
  it('jina-md Title: Docs → 回退到正文 h1', () => {
    const raw = `Title: Docs

URL Source: https://waytoagi.feishu.cn/wiki/xxx

Markdown Content:
# AI 做海报、HTML构图手册：16 种控制焦点与动势的海报构图

正文内容。
`;
    const r = parseJinaMarkdownPayload(raw, true);
    assert.match(r.title, /AI 做海报、HTML构图手册/);
  });

  it('HTML og:title 为 Docs → 回退到正文 h1', () => {
    const html = `<html><head><title>Docs</title><meta property="og:title" content="Docs"></head>
<body><div id="docx"><h1>真正的文章标题</h1><p>内容</p></div></body></html>`;
    assert.match(extractTitleFromHtml(html), /真正的文章标题/);
  });
});

describe('generateWebPageId — 同空间飞书 URL 不碰撞', () => {
  it('不同 wiki 文档生成不同 id（不再 24 字符截断）', () => {
    const a = generateWebPageId('https://waytoagi.feishu.cn/wiki/MXIzwnvSaipysMkxX79crgfen3q');
    const b = generateWebPageId('https://waytoagi.feishu.cn/wiki/U6C3wpb9OiwXn9kngvkcwluGnSb');
    assert.notEqual(a, b);
    assert.equal(generateWebPageId('https://waytoagi.feishu.cn/wiki/MXIzwnvSaipysMkxX79crgfen3q'), a);
  });
});

describe('toThumbnailUrl — fxTwitter 视频封面可能是对象', () => {
  it('字符串原样返回', () => {
    assert.equal(toThumbnailUrl('https://pbs.twimg.com/thumb.jpg'), 'https://pbs.twimg.com/thumb.jpg');
  });
  it('对象取 original_img_url（历史 bug: escapeHtml 收到对象崩溃）', () => {
    const obj = {
      original_img_url: 'https://pbs.twimg.com/amplify_video_thumb/123.jpg',
      original_img_height: 1080,
    };
    assert.equal(toThumbnailUrl(obj), 'https://pbs.twimg.com/amplify_video_thumb/123.jpg');
  });
  it('非字符串/对象返回空', () => {
    assert.equal(toThumbnailUrl(undefined), '');
    assert.equal(toThumbnailUrl(123 as unknown), '');
  });
});

describe('飞书附件文档空壳防御（waytoagi 历史 bug）', () => {
  it('jina-md 的 data:svg 占位图被剥除，不留字面 markdown', () => {
    const raw = `Title: X（Twitter）发帖&增长方法与技巧-向阳乔木 - Feishu Docs

URL Source: https://waytoagi.feishu.cn/wiki/xxx

Markdown Content:
# X（Twitter）发帖&增长方法与技巧-向阳乔木

图片版

![](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)

![Image 1](blob:http://localhost/50f587834ece53b59ef847e5a32d4650)
`;
    const r = parseJinaMarkdownPayload(raw, true);
    assert.ok(!r.text.includes('data:image'), `text 不应残留 data: 图: ${r.text}`);
    assert.ok(!r.text.includes('blob:'), `text 不应残留 blob: 图: ${r.text}`);
    assert.equal(r.photos.length, 0);
  });

  it('正文只剩标题+「图片版」且无图 → 判空壳', () => {
    const { isHollowWebpageContent } = require('./fetcher') as typeof import('./fetcher');
    const hollow = '# X（Twitter）发帖&增长方法与技巧-向阳乔木\n\n图片版\n\n';
    assert.equal(isHollowWebpageContent(hollow, 0), true);
  });

  it('有可用图片 或 正文足够长 → 不判空壳', () => {
    const { isHollowWebpageContent } = require('./fetcher') as typeof import('./fetcher');
    assert.equal(isHollowWebpageContent('图片版', 4), false);
    const longText = '这是一段'.repeat(60);
    assert.equal(isHollowWebpageContent(longText, 0), false);
  });
});
