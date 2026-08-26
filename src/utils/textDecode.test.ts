import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScrapedText, normalizeAuthorField, normalizeTitle } from './textDecode';

describe('normalizeScrapedText', () => {
  it('decodes single HTML entities', () => {
    assert.equal(normalizeScrapedText('Founder&nbsp;Park'), 'Founder Park');
    assert.equal(normalizeScrapedText('a&amp;b'), 'a&b');
    assert.equal(normalizeScrapedText('&quot;x&quot;'), '"x"');
    assert.equal(normalizeScrapedText('Don&#39;t'), "Don't");
    assert.equal(normalizeScrapedText('Don&#x27;t'), "Don't");
  });

  it('fully undoes double/triple amp encoding', () => {
    assert.equal(normalizeScrapedText('营销&amp;交易技术'), '营销&交易技术');
    assert.equal(normalizeScrapedText('营销&amp;amp;交易技术'), '营销&交易技术');
    assert.equal(normalizeScrapedText('营销&amp;amp;amp;交易技术'), '营销&交易技术');
  });

  it('decodes unicode escapes', () => {
    assert.equal(normalizeScrapedText('\\u4e2d\\u6587'), '中文');
    assert.equal(normalizeScrapedText('hello\\u0026world'), 'hello&world');
  });

  it('strips WeChat .html(false) suffix', () => {
    assert.equal(normalizeScrapedText('标题.html(false)'), '标题');
  });

  it('handles mixed entity + nbsp in author names', () => {
    assert.equal(normalizeAuthorField('小灰&nbsp;&amp;amp;&nbsp;阿咕噜'), '小灰 & 阿咕噜');
    assert.equal(normalizeAuthorField('tin&amp;#39;y'), "tin'y");
  });

  it('decodes JavaScript \\n and \\\\ escapes from source extraction', () => {
    // WeChat sometimes puts literal \n in msg_title (JS source string escapes)
    assert.equal(
      normalizeScrapedText('第一行\\n第二行\\n第三行'),
      '第一行\n第二行\n第三行'
    );
    // escaped backslash (\\\\ in JS source = single literal \)
    assert.equal(
      normalizeScrapedText('path\\\\to\\\\file'),
      'path\\to\\file'
    );
    // \t, \", \' etc. are NOT decoded (only \n and \\ are handled); these
    // stay as literal backslash sequences in the output
    assert.equal(
      normalizeScrapedText('a\\tb'),
      'a\\tb'
    );
    assert.equal(
      normalizeScrapedText('he said \\"hello\\"'),
      'he said \\"hello\\"'
    );
  });
});

describe('normalizeTitle', () => {
  it('strips markdown heading markers from translated titles', () => {
    assert.equal(normalizeTitle('# 第一性原理：产品经理的核心技能'), '第一性原理：产品经理的核心技能');
    assert.equal(normalizeTitle('# LLM 中的 KV 缓存，清晰详解'), 'LLM 中的 KV 缓存，清晰详解');
    assert.equal(normalizeTitle('## 二级标题'), '二级标题');
  });
  it('keeps hashtags (#无空格不是标题标记)', () => {
    assert.equal(normalizeTitle('#突破 交易的处理 #价格行为学'), '#突破 交易的处理 #价格行为学');
    assert.equal(normalizeTitle('#每日推荐 自媒体运营利器'), '#每日推荐 自媒体运营利器');
  });
  it('strips stray blockquote/list markers', () => {
    assert.equal(normalizeTitle('> 引用标题'), '引用标题');
    assert.equal(normalizeTitle('- 列表标题'), '列表标题');
  });
  it('keeps plain titles and decodes entities', () => {
    assert.equal(normalizeTitle('普通标题'), '普通标题');
    assert.equal(normalizeTitle('Founder&nbsp;Park'), 'Founder Park');
  });
});
