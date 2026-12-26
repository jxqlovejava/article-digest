import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const rendererTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-align-renderer-'));
process.env.SEARCH_DB_PATH = path.join(rendererTmp, 'search.db');
const { renderTweetHtml } = require('./renderer') as typeof import('./renderer');

const SCRIPT = path.resolve(__dirname, '../../scripts/migrate-mobile-content-align.ts');
const OLD_CHIPS = '<div style="display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0"><!--topic-chips--><a href="/topics">主题</a><!--/topic-chips--></div>';

function runMigration(dir: string, fileName: string): void {
  const result = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', SCRIPT], {
    env: { ...process.env, ARTICLES_DIR: dir, ONLY: fileName },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function flatArticle(base: string, desktop: string, mobile: string): string {
  return `<style>
.article-card { padding: 0; }
.article-header { padding: 0 ${base}; }
.article-content { padding: 0 ${base}; }
@media (min-width: 769px) {
  .article-header { padding: 0 ${desktop}; }
  .article-content { padding: 0 ${desktop}; }
}
@media (max-width: 480px) {
  .article-header { padding: 0 ${mobile}; }
  .article-content { padding: 0 ${mobile}; }
  .header-img { margin: 0 0 16px; }
}
</style><div class="article-card"><img class="header-img"><div class="article-header">标题</div>${OLD_CHIPS}<div class="article-content">正文</div></div>`;
}

test('new renderer output is already aligned and is not migrated twice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-align-current-'));
  try {
    const file = path.join(dir, 'current.html');
    const original = renderTweetHtml({
      id: '1',
      url: 'https://x.com/example/status/1',
      text: '正文',
      title: '标题',
      author: { name: '作者', screen_name: 'example', avatar_url: '' },
      created_at: 'Mon Dec 01 00:00:00 +0000 2026',
      created_timestamp: 1796045550,
      likes: 0,
      retweets: 0,
      replies: 0,
      media: { photos: [], videos: [] },
      sourceType: 'twitter',
    } as any, [], [], [], []);
    fs.writeFileSync(file, original);

    runMigration(dir, 'current.html');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.existsSync(file + '.bak-mobile-align'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy flat articles keep their own 16px mobile and 20px desktop alignment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-align-legacy-'));
  try {
    const file = path.join(dir, 'legacy.html');
    const original = flatArticle('16px', '20px', '16px');
    fs.writeFileSync(file, original);

    runMigration(dir, 'legacy.html');
    const migrated = fs.readFileSync(file, 'utf8');
    assert.match(migrated, /\.topic-chips \{ padding: 0 16px; \}/);
    assert.match(migrated, /@media \(min-width: 769px\) \{\s*\.topic-chips \{ padding: 0 20px; \}/);
    assert.match(migrated, /\.header-img \{ width: calc\(100% - 32px\); margin-left: 16px; margin-right: 16px; \}/);
    assert.ok(migrated.includes('<div class="topic-chips" style='));
    assert.equal(fs.readFileSync(file + '.bak-mobile-align', 'utf8'), original);

    runMigration(dir, 'legacy.html');
    assert.equal(fs.readFileSync(file, 'utf8'), migrated);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy flat articles apply a different mobile padding to chips and header images', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-align-mobile-'));
  try {
    const file = path.join(dir, 'mobile.html');
    const original = `<style>
.article-card { padding: 0; }
.article-content { padding: 0 32px; }
@media (max-width: 480px) {
  .article-content { padding: 0 20px; }
}
</style><div class="article-card"><img class="header-img">${OLD_CHIPS}<div class="article-content">正文</div></div>`;
    fs.writeFileSync(file, original);

    runMigration(dir, 'mobile.html');
    const migrated = fs.readFileSync(file, 'utf8');
    assert.match(migrated, /\.topic-chips \{ padding: 0 32px; \}/);
    assert.match(migrated, /@media \(min-width: 769px\) \{\s*\.topic-chips \{ padding: 0 32px; \}/);
    assert.match(migrated, /@media \(max-width: 480px\) \{\s*\.topic-chips \{ padding: 0 20px; \}\s*\.header-img \{ width: calc\(100% - 40px\); margin-left: 20px; margin-right: 20px; \}/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy card-padded articles stay unchanged because their content is already aligned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-align-card-'));
  try {
    const file = path.join(dir, 'card.html');
    const original = `<style>
.article-card { padding: 32px 24px; }
.article-header { padding-bottom: 20px; }
.article-content { font-size: 20px; }
</style><div class="article-card"><img class="header-img">${OLD_CHIPS}<div class="article-content">正文</div></div>`;
    fs.writeFileSync(file, original);

    runMigration(dir, 'card.html');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.existsSync(file + '.bak-mobile-align'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async translation preserves concurrent alignment and topic-chip patches', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-align-translate-race-'));
  try {
    const rendererPath = path.resolve(__dirname, 'renderer');
    const translatePath = path.resolve(__dirname, 'translate');
    const summaryPath = path.resolve(__dirname, 'summary');
    const tsNodePath = require.resolve('ts-node/register/transpile-only');
    const program = `
      const assert = require('node:assert/strict');
      const fs = require('fs');
      const path = require('path');
      const articles = path.join(process.cwd(), 'data', 'articles');
      fs.mkdirSync(articles, { recursive: true });
      fs.mkdirSync(path.join(process.cwd(), 'public'), { recursive: true });
      const file = path.join(articles, 'race.html');
      const original = '<html><head><title>Hello title</title><style>.article-content { padding: 0 20px; }</style></head>'
        + '<body><h1 class="article-title">Hello title</h1><script>var title = "Hello title";</script>'
        + '<div class="article-content"><p>Hello world, this is a complete English paragraph.</p></div>'
        + '<div class="article-footer"></div></body></html>';
      fs.writeFileSync(file, original);
      fs.writeFileSync(file.replace(/\\.html$/, '.orig.md'), 'Hello world, this is a complete English paragraph.');
      fs.writeFileSync(path.join(process.cwd(), 'data', 'meta.json'), JSON.stringify([{
        fileName: 'race.html', title: 'Hello title', author: 'Tester', authorHandle: 'tester',
        tweetUrl: 'https://x.com/tester/status/1', savedTimestamp: 1, tweetTimestamp: 1,
        savedDate: '2026-12-26 00:00', tweetDate: '2026-12-26 00:00', sourceType: 'twitter',
        likes: 0, retweets: 0, replies: 0, unread: true,
      }]));
      const translate = require(${JSON.stringify(translatePath)});
      translate.translateMarkdown = async (text) => {
        if (text.startsWith('【0】')) {
          let latest = fs.readFileSync(file, 'utf8');
          latest = latest.replace('</style>', '/* mobile-content-align v1 */\\n</style>');
          latest = latest.replace('<div class="article-content">', '<div class="topic-chips">主题</div><div class="article-content">');
          fs.writeFileSync(file, latest);
          return { text: '【0】你好，世界。这是翻译后的正文。', translated: true };
        }
        return { text: '你好，标题', translated: true };
      };
      require(${JSON.stringify(summaryPath)}).generateArticleSummary = async () => null;
      const { translateArticleContent } = require(${JSON.stringify(rendererPath)});
      translateArticleContent('race.html').then(() => {
        const output = fs.readFileSync(file, 'utf8');
        assert.ok(output.includes('/* mobile-content-align v1 */'), 'concurrent CSS patch was overwritten');
        assert.ok(output.includes('<div class="topic-chips">主题</div>'), 'concurrent chips patch was overwritten');
        assert.ok(output.includes('你好，世界。这是翻译后的正文。'));
        assert.ok(output.includes('<h1 class="article-title">你好，标题</h1>'));
      }).catch((err) => { console.error(err); process.exitCode = 1; });
    `;
    const result = spawnSync(process.execPath, ['-r', tsNodePath, '-e', program], {
      cwd: dir,
      env: {
        ...process.env,
        SEARCH_DB_PATH: path.join(dir, 'search.db'),
        TS_NODE_PROJECT: path.resolve(__dirname, '../../tsconfig.json'),
      },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
