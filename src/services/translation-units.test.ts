import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  segmentHtml,
  joinSegs,
  buildTranslateUnits,
  rebuildUnitHtml,
  translateHtmlUnits,
} from '../utils/htmlTranslateUnits';
import { shouldTranslateText, translateMarkdown } from './translate';

const llm = require('./llm');
const originalIsLlmEnabled = llm.isLlmEnabled;
after(() => { llm.isLlmEnabled = originalIsLlmEnabled; });

/** 假翻译:按编号解析后交给 mapper,重新带编号拼回。 */
function fakeBatch(mapper: (text: string) => string) {
  const calls: string[] = [];
  const fn = async (numbered: string) => {
    calls.push(numbered);
    const out = numbered.split(/\n\n/).map(block => {
      const m = /^【(\d+)】(.*)$/s.exec(block);
      return m ? `【${m[1]}】${mapper(m[2])}` : block;
    }).join('\n\n');
    return { text: out, failed: false };
  };
  return { calls, fn };
}

const fastOpts = { batchDelayMs: 0, sleep: async () => {} };

describe('HTML translate units', () => {
  it('decodes &quot; and &amp;quot; before sending and never emits &amp;quot;', async () => {
    const inner = '<h2>荣格是谁，他所说的&quot;心灵&quot;是什么意思</h2><p>What is &amp;quot;psyche&amp;quot; in Jung?</p>';
    const { calls, fn } = fakeBatch(t => (t.includes('What is') ? '荣格语境里的 "psyche" 指什么？' : t));
    const res = await translateHtmlUnits({ inner, translateBatch: fn, ...fastOpts });
    assert.equal(res.failed, false);
    assert.ok(!res.inner.includes('&amp;quot;'), res.inner);
    assert.ok(calls[0].includes('What is "psyche" in Jung?'), calls[0]);
    assert.ok(res.inner.includes('<p>荣格语境里的 "psyche" 指什么？</p>'), res.inner);
  });

  it('sends <strong>-split sentence as ONE unit so para o never gets stranded and no 。.', async () => {
    const inner = '<p>Ele queria uma psicologia que olhasse para o <strong>sentido</strong>, para o <strong>futuro</strong> e para os <strong>símbolos</strong>.</p>';
    const { calls, fn } = fakeBatch(() => '他想要一种既关注<strong>意义</strong>、面向<strong>未来</strong>，也关注那些<strong>象征</strong>的心理学。');
    const res = await translateHtmlUnits({ inner, translateBatch: fn, ...fastOpts });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('<strong>sentido</strong>, para o <strong>futuro</strong>'), calls[0]);
    assert.ok(!res.inner.includes('para o'));
    assert.ok(!res.inner.includes('。.'));
    assert.equal(res.inner, '<p>他想要一种既关注<strong>意义</strong>、面向<strong>未来</strong>，也关注那些<strong>象征</strong>的心理学。</p>');
  });

  it('translates short foreign units like <th>O que é</th> while skipping digits, dots, acronyms and Chinese', async () => {
    const inner = '<table><tr><th>原型</th><th>O que é</th><th>它提出的问题</th><th>2024</th><th>.</th><th>API</th></tr></table>';
    const { calls, fn } = fakeBatch(t => (t === 'O que é' ? '它是什么' : t));
    const res = await translateHtmlUnits({ inner, translateBatch: fn, ...fastOpts });
    assert.equal(calls.length, 1);
    assert.equal(calls[0], '【0】O que é');
    assert.ok(res.inner.includes('<th>它是什么</th>'), res.inner);
    assert.ok(res.inner.includes('<th>原型</th><th>它是什么</th><th>它提出的问题</th><th>2024</th><th>.</th><th>API</th>'));

    assert.equal(shouldTranslateText('O que é'), true);
    assert.equal(shouldTranslateText(', para o '), true);
    assert.equal(shouldTranslateText('2024'), false);
    assert.equal(shouldTranslateText('.'), false);
    assert.equal(shouldTranslateText('API'), false);
    assert.equal(shouldTranslateText('中文段落'), false);
  });

  it('falls back to safe plain-text escaping when LLM breaks tag sequence or injects <script>', async () => {
    const inner = '<p>He said <strong>hello</strong> to everyone today</p>';
    const fn = async (numbered: string) => {
      if (numbered.includes('<strong>')) {
        return { text: '【0】他说 <script>alert(1)</script> 大家好', failed: false };
      }
      return { text: numbered.replace('He said', '他说').replace('hello', '你好').replace('to everyone today', '向大家问好'), failed: false };
    };
    const res = await translateHtmlUnits({ inner, translateBatch: fn, ...fastOpts });
    assert.ok(!/<script\b/i.test(res.inner), res.inner);
    assert.equal(res.inner, '<p>他说<strong>你好</strong>向大家问好</p>');
  });

  it('preserves <a href> attributes byte-for-byte', async () => {
    const inner = '<p>Read <a href="https://example.com?a=1&amp;b=2">the docs</a> now</p>';
    const { fn } = fakeBatch(t => t.includes('<a') ? '阅读 <a href="IGNORED">文档</a> 吧' : t);
    const res = await translateHtmlUnits({ inner, translateBatch: fn, ...fastOpts });
    assert.ok(res.inner.includes('<a href="https://example.com?a=1&amp;b=2">文档</a>'), res.inner);
  });

  it('skips Chinese units entirely', async () => {
    const inner = '<p>这是一段已经完成翻译的中文正文，没有任何需要处理的外文内容。</p>';
    const { calls, fn } = fakeBatch(t => t);
    const res = await translateHtmlUnits({ inner, translateBatch: fn, ...fastOpts });
    assert.equal(calls.length, 0);
    assert.equal(res.inner, inner);
  });

  it('segmentHtml round-trips losslessly and rebuildUnitHtml returns null on tag mismatch', () => {
    const samples = [
      '<p>a < b &amp; c</p><!-- comment --><pre><code>if (a < b) x()</code></pre>',
      '<p>unclosed < span at end',
      '<div><span title="x">text</span></div>',
    ];
    for (const h of samples) assert.equal(joinSegs(segmentHtml(h)), h);
    const units = buildTranslateUnits(segmentHtml('<p>Hello <strong>world</strong></p>'));
    assert.equal(units.length, 1);
    assert.equal(rebuildUnitHtml(units[0], '你好 <em>世界</em>'), null);
    assert.equal(rebuildUnitHtml(units[0], '你好 <strong>世界</strong>'), '你好 <strong>世界</strong>');
  });

  it('translateMarkdown gates short text unless allowShort is true', async () => {
    llm.isLlmEnabled = () => false; // 确保不触网
    const gated = await translateMarkdown('【0】O que é');
    assert.equal(gated.status, 'unchanged');
    const allowed = await translateMarkdown('【0】O que é', { allowShort: true });
    assert.equal(allowed.status, 'failed');
  });
});
