import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  htmlToMarkdown,
  cleanWebpageMarkdown,
  contentScore,
  pushPhoto,
  isUsableImageUrl,
  preprocessHtmlForMarkdown,
} from './htmlToMarkdown';

describe('htmlToMarkdown (turndown)', () => {
  it('converts headings, bold, lists, tables', () => {
    const photos: { url: string; width: number; height: number }[] = [];
    const html = `
      <h2>Section</h2>
      <p>Hello <strong>world</strong></p>
      <ul><li>one</li><li>two</li></ul>
      <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
    `;
    const md = htmlToMarkdown(html, photos);
    assert.match(md, /##\s+Section/);
    assert.match(md, /\*\*world\*\*/);
    assert.match(md, /-\s+one/);
    assert.match(md, /\|.*A.*\|/);
  });

  it('maps images to [IMG:N] and drops blob:', () => {
    const photos: { url: string; width: number; height: number }[] = [];
    const html = `
      <p><img src="https://cdn.example.com/a.png" alt="a"></p>
      <p><img src="blob:http://localhost/abc" alt="bad"></p>
      <p><img data-origin-src="https://feishucdn.com/x/img" src="data:image/gif;base64,xx"></p>
    `;
    const md = htmlToMarkdown(html, photos);
    assert.equal(photos.length, 2);
    assert.ok(md.includes('[IMG:0]'));
    assert.ok(md.includes('[IMG:1]'));
    assert.ok(!md.includes('blob:'));
  });

  it('promotes Feishu style bold spans', () => {
    const html = preprocessHtmlForMarkdown(
      `<p><span style="font-weight: bold">重要结论</span> 普通</p>`
    );
    assert.match(html, /<strong>重要结论<\/strong>/);
    const md = htmlToMarkdown(html, []);
    assert.match(md, /\*\*重要结论\*\*/);
  });
});

describe('cleanWebpageMarkdown feishu noise', () => {
  it('strips wiki chrome and failed load lines', () => {
    const raw = `
Wiki space inaccessible

# Real Title

Unable to print

Failed to load. Please try again.

正文第一段。
`;
    const cleaned = cleanWebpageMarkdown(raw, { isFeishu: true });
    assert.ok(!/Wiki space inaccessible/i.test(cleaned));
    assert.ok(!/Unable to print/i.test(cleaned));
    assert.ok(!/Failed to load/i.test(cleaned));
    assert.match(cleaned, /正文第一段/);
  });

  it('strips Feishu TOC bullets and empty headings', () => {
    const raw = `
- [什么是Harness工程，为什么我要关心？](#CENgdWqIVohTD6xjEOecn3lAnwe)
- [Show me the code](#doxcnxd2FEHcGME7AF6PgpNBtUe)

#

什么是Harness工程，为什么我要关心？

正文内容。
`;
    const cleaned = cleanWebpageMarkdown(raw, { isFeishu: true });
    assert.ok(!/什么是Harness工程，为什么我要关心？.*\(#CENgdWqIVohTD6xjEOecn3lAnwe\)/.test(cleaned), 'TOC bullet removed');
    assert.ok(!/^#\s*$/m.test(cleaned), 'empty heading removed');
    assert.match(cleaned, /正文内容/);
    // 真正的 # 标题 + 文章标题不能误伤
    assert.match(cleaned, /什么是Harness工程，为什么我要关心？/);
  });
});

describe('contentScore', () => {
  it('penalizes noise and rewards structure', () => {
    const noisy = contentScore('Wiki space inaccessible\nUnable to print\nshort', 0);
    const good = contentScore('## Intro\n\n- a\n- b\n\nlong body '.repeat(20), 2);
    assert.ok(good > noisy);
  });

  it('pushPhoto dedupes', () => {
    const photos: { url: string; width: number; height: number }[] = [];
    const a = pushPhoto(photos, 'https://x.com/1.png');
    const b = pushPhoto(photos, 'https://x.com/1.png');
    assert.equal(a, '[IMG:0]');
    assert.equal(b, '[IMG:0]');
    assert.equal(photos.length, 1);
    assert.equal(isUsableImageUrl('blob:http://x'), false);
  });
});

describe('image URL hardening (Feishu telemetry scripts)', () => {
  it('isUsableImageUrl rejects non-image assets', () => {
    assert.equal(isUsableImageUrl('https://lf3-short.ibytedapm.com/slardar/fe/sdk-web/browser.cn.js?bid=docs_pc&x=1'), false);
    assert.equal(isUsableImageUrl('https://x.com/app.css'), false);
    assert.equal(isUsableImageUrl('https://x.com/font.woff2'), false);
    assert.equal(isUsableImageUrl('https://x.com/app.js.map'), false);
    assert.equal(isUsableImageUrl('https://x.com/pic.jpg'), true);
    assert.equal(isUsableImageUrl('https://x.com/photo?w=400'), true);
  });

  it('rejects auth-gated Feishu drive-stream images (401)', () => {
    assert.equal(
      isUsableImageUrl(
        'https://internal-api-drive-stream.feishu.cn/space/api/box/stream/download/v2/cover/SLQXbUV3zo19u1xu0bXcyYiTnze/?fallback_source=1&height=1280&mount_point=docx_image'
      ),
      false
    );
    assert.equal(
      isUsableImageUrl('https://s3-imfile.feishucdn.com/real/media/photo.jpg'),
      true
    );
  });

  it('rejects Feishu static-resource placeholders / default-face avatars (文章开头空头像)', () => {
    assert.equal(
      isUsableImageUrl(
        'https://s3-imfile.feishucdn.com/static-resource/v1/d8853c01-f8e5-44ce-b17c-1c748cb277de~?image_size=72x72&cut_type=default-face'
      ),
      false
    );
    assert.equal(
      isUsableImageUrl('https://s3-imfile.feishucdn.com/static-resource/v1/real-cover.jpg'),
      false
    );
  });

  it('pushPhoto decodes &amp; and skips script-style urls', () => {
    const photos: { url: string; width: number; height: number }[] = [];
    const m = pushPhoto(photos, 'https://lf3-short.ibytedapm.com/slardar/browser.cn.js?bid=a&amp;globalName=b');
    assert.equal(m, '');
    assert.equal(photos.length, 0);
    const real = pushPhoto(photos, 'https://cdn.example.com/a.jpg?a=1&amp;b=2');
    assert.equal(real, '[IMG:0]');
    assert.equal(photos[0].url, 'https://cdn.example.com/a.jpg?a=1&b=2');
  });
});

describe('Feishu code blocks (docx-code-block)', () => {
  it('converts Feishu code block divs to fenced markdown and strips chrome', () => {
    const html = `<div class="block docx-code-block" data-block-type="code">
  <div class="code-block-header uneditable">
    <div class="code-block-header-toolbar"><span class="code-block-header-btn-con"><button class="code-block-header-btn"><span>Plain Text</span></button></span></div>
  </div>
  <div class="code-block-content">
    <div class="zone-container" data-zone-id="1">
      <div class="ace-line" data-node="true">
        <div class="code-line-wrapper" data-line-num="1"><span data-string="true">import os</span><span data-enter="true">​</span></div>
        <div class="code-line-wrapper" data-line-num="2"><span data-string="true">    indented = 1</span></div>
        <div class="code-line-wrapper" data-line-num="3"><span data-string="true"># comment</span></div>
      </div>
    </div>
  </div>
</div>`;
    const photos: { url: string; width: number; height: number }[] = [];
    const md = htmlToMarkdown(html, photos);
    assert.match(md, /```plaintext/);
    assert.match(md, /import os/);
    assert.match(md, /indented = 1/);
    assert.ok(!/Code block/.test(md));
    assert.ok(!/Plain Text/.test(md));
  });

  it('maps known language labels', () => {
    const html = `<div class="block docx-code-block"><div class="code-block-header-toolbar"><button class="code-block-header-btn"><span>Python</span></button></div><div class="code-block-content"><div class="code-line-wrapper" data-line-num="1"><span data-string="true">print(1)</span></div></div></div>`;
    const md = htmlToMarkdown(html, []);
    assert.match(md, /```python/);
  });
});

describe('Feishu lists (docx-ordered-block)', () => {
  it('joins number and content into ol/li', () => {
    const html = `<div class="block docx-ordered-block" data-block-type="ordered">
  <div class="list-wrapper ordered-list"><div class="list">
    <div class="order orderUnedit">1.</div>
    <div class="list-content"><div class="zone-container"><div class="ace-line"><span data-string="true">第一项内容</span></div></div></div>
  </div></div>
</div>
<div class="block docx-ordered-block" data-block-type="ordered">
  <div class="list-wrapper ordered-list"><div class="list">
    <div class="order orderUnedit">2.</div>
    <div class="list-content"><div class="zone-container"><div class="ace-line"><span data-string="true">第二项内容</span></div></div></div>
  </div></div>
</div>`;
    const md = htmlToMarkdown(html, []);
    assert.match(md, /1\.\s+第一项内容/);
    assert.match(md, /2\.\s+第二项内容/);
    assert.ok(!/^1\.\s*$/m.test(md), 'no orphan number line');
  });
});
