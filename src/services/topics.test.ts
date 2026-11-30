import { describe, it } from 'node:test';
import assert from 'node:assert';

// topics.ts 顶层会经 renderer 打开 search.db,隔离到临时目录（同 summary.test.ts）
import fs from 'fs';
import path from 'path';
import os from 'os';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topics-test-'));
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');

const {
  normalizeTopicName,
  sanitizeAssignments,
  applyAssignments,
  pruneRegistry,
  buildAssignPayload,
} = require('./topics') as typeof import('./topics');

function emptyRegistry() {
  return { categories: [], updatedAt: 0 };
}

describe('normalizeTopicName', () => {
  it('strips whitespace and lowercases', () => {
    assert.strictEqual(normalizeTopicName('AI 游戏'), 'ai游戏');
    assert.strictEqual(normalizeTopicName('AI游戏'), 'ai游戏');
    assert.strictEqual(normalizeTopicName('  TDS 工具 '), 'tds工具');
  });
});

describe('sanitizeAssignments', () => {
  it('keeps valid pairs and caps at 2', () => {
    const raw = {
      assignments: [
        { category: '实用工具', sub: 'TDS 工具' },
        { category: 'AI 游戏开发', sub: '独立游戏' },
        { category: '第三', sub: '不该出现' },
      ],
    };
    const out = sanitizeAssignments(raw);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].category, '实用工具');
    assert.strictEqual(out[1].sub, '独立游戏');
  });

  it('dedupes by normalized name', () => {
    const raw = {
      assignments: [
        { category: 'AI 游戏', sub: '独立游戏' },
        { category: 'ai游戏', sub: '独立游戏' },
      ],
    };
    assert.strictEqual(sanitizeAssignments(raw).length, 1);
  });

  it('drops non-strings, empties, and overly long names', () => {
    const raw = {
      assignments: [
        { category: 42, sub: 'x' },
        { category: '', sub: '' },
        { category: '短', sub: '这是一句明显超过二十个字的话应该被丢弃掉才对呀' },
        null,
      ],
    };
    assert.strictEqual(sanitizeAssignments(raw).length, 0);
  });

  it('returns empty on garbage input', () => {
    assert.strictEqual(sanitizeAssignments(null).length, 0);
    assert.strictEqual(sanitizeAssignments({}).length, 0);
    assert.strictEqual(sanitizeAssignments({ assignments: 'no' }).length, 0);
  });
});

describe('applyAssignments', () => {
  it('creates category and sub, marks first as primary', () => {
    const { registry, refs } = applyAssignments(emptyRegistry(), 'a.html', [
      { category: '实用工具', sub: 'TDS 工具' },
    ]);
    assert.strictEqual(registry.categories.length, 1);
    assert.strictEqual(registry.categories[0].subs.length, 1);
    assert.deepStrictEqual(registry.categories[0].subs[0].articles, ['a.html']);
    assert.strictEqual(refs[0].primary, true);
    assert.strictEqual(refs[0].catName, '实用工具');
    assert.strictEqual(refs[0].subName, 'TDS 工具');
  });

  it('reuses existing category/sub matched by normalized name (no dupes)', () => {
    const base = applyAssignments(emptyRegistry(), 'a.html', [
      { category: 'AI 游戏开发', sub: '独立游戏' },
    ]).registry;
    const { registry, refs } = applyAssignments(base, 'b.html', [
      { category: 'ai 游戏开发', sub: '独立 游戏' },
    ]);
    assert.strictEqual(registry.categories.length, 1);
    assert.strictEqual(registry.categories[0].subs.length, 1);
    assert.deepStrictEqual(registry.categories[0].subs[0].articles, ['a.html', 'b.html']);
    // 保留首次创建时的显示名
    assert.strictEqual(refs[0].catName, 'AI 游戏开发');
  });

  it('moves article out of previous sub on re-assign (force semantics)', () => {
    const base = applyAssignments(emptyRegistry(), 'a.html', [
      { category: '实用工具', sub: 'TDS 工具' },
    ]).registry;
    const { registry } = applyAssignments(base, 'a.html', [
      { category: 'AI 游戏开发', sub: '独立游戏' },
    ]);
    assert.deepStrictEqual(registry.categories[0].subs[0].articles, []);
    assert.deepStrictEqual(registry.categories[1].subs[0].articles, ['a.html']);
  });

  it('two assignments land in two subs, second not primary', () => {
    const { registry, refs } = applyAssignments(emptyRegistry(), 'a.html', [
      { category: '实用工具', sub: 'TDS 工具' },
      { category: '实用工具', sub: '剪贴板' },
    ]);
    assert.strictEqual(registry.categories.length, 1);
    assert.strictEqual(registry.categories[0].subs.length, 2);
    assert.strictEqual(refs.length, 2);
    assert.strictEqual(refs[0].primary, true);
    assert.strictEqual(refs[1].primary, false);
  });

  it('no-op on empty requests', () => {
    const { registry, refs } = applyAssignments(emptyRegistry(), 'a.html', []);
    assert.strictEqual(registry.categories.length, 0);
    assert.strictEqual(refs.length, 0);
  });
});

describe('pruneRegistry', () => {
  it('removes stale fileNames and reports change', () => {
    const reg = applyAssignments(emptyRegistry(), 'gone.html', [
      { category: 'A', sub: 'B' },
    ]).registry;
    const { registry, changed } = pruneRegistry(reg, new Set(['other.html']));
    assert.strictEqual(changed, true);
    assert.deepStrictEqual(registry.categories[0].subs[0].articles, []);
  });

  it('unchanged when all articles valid', () => {
    const reg = applyAssignments(emptyRegistry(), 'a.html', [
      { category: 'A', sub: 'B' },
    ]).registry;
    const { registry, changed } = pruneRegistry(reg, new Set(['a.html']));
    assert.strictEqual(changed, false);
    assert.strictEqual(registry, reg);
  });
});

describe('buildAssignPayload', () => {
  it('renders empty directory hint', () => {
    const p = buildAssignPayload('标题', '摘要', emptyRegistry());
    assert.ok(p.includes('标题：标题'));
    assert.ok(p.includes('摘要：摘要'));
    assert.ok(p.includes('目录为空'));
  });

  it('sorts subs by article count desc and caps list', () => {
    let reg = applyAssignments(emptyRegistry(), 'a.html', [
      { category: '工具', sub: '冷门' },
    ]).registry;
    reg = applyAssignments(reg, 'b.html', [
      { category: '游戏', sub: '热门' },
    ]).registry;
    reg = applyAssignments(reg, 'c.html', [
      { category: '游戏', sub: '热门' },
    ]).registry;
    const p = buildAssignPayload('t', 's', reg, 1);
    // 只有 1 个名额 → 给文章数最多的「热门」
    assert.ok(p.includes('热门'));
    assert.ok(!p.includes('冷门'));
  });
});
