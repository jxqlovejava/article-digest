import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { classifyMediaKind, mediaKindFromHtml, parseMediaKind } from '../utils/mediaKind';

const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-kind-test-'));
fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
process.chdir(tmpDir);
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');
process.env.USE_PROXY = '0';

const renderer = require('./renderer') as typeof import('./renderer');

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function wrap(inner: string): string {
  return `<!doctype html><html><body><div class="article-content">${inner}</div><div class="article-footer"></div></body></html>`;
}

function imgs(n: number): string {
  return Array.from({ length: n }, (_, i) => `<img class="tweet-inline-img" src="/img/${i}.jpg">`).join('');
}

describe('mediaKind classification', () => {
  it('classifies video / image / article by exclusion rules', () => {
    assert.equal(classifyMediaKind({ hasVideo: true, imageCount: 0, textLength: 5000 }), 'video');
    assert.equal(classifyMediaKind({ hasVideo: false, imageCount: 9, textLength: 200 }), 'image');
    assert.equal(classifyMediaKind({ hasVideo: false, imageCount: 1, textLength: 300 }), 'image');
    assert.equal(classifyMediaKind({ hasVideo: false, imageCount: 1, textLength: 800 }), 'article');
    assert.equal(classifyMediaKind({ hasVideo: false, imageCount: 7, textLength: 5000 }), 'article');
    assert.equal(classifyMediaKind({ hasVideo: false, imageCount: 0, textLength: 50 }), 'article');
  });

  it('mediaKindFromHtml detects <video>, fallback boxes and ignores avatars/header images', () => {
    assert.equal(mediaKindFromHtml(wrap(`<video src="v.mp4"></video><p>${'字'.repeat(2000)}</p>`)), 'video');
    assert.equal(mediaKindFromHtml(wrap('<div class="wechat-video-box">看视频</div>')), 'video');
    assert.equal(mediaKindFromHtml(wrap('<div class="video-fallback-box">原推</div>')), 'video');
    assert.equal(mediaKindFromHtml(wrap(`${imgs(9)}<p>${'字'.repeat(200)}</p>`)), 'image');
    assert.equal(mediaKindFromHtml(wrap(`${imgs(7)}<p>${'字'.repeat(5000)}</p>`)), 'article');
    assert.equal(mediaKindFromHtml(wrap(`<img class="wechat-videosnap-avatar" src="a.jpg"><p>${'字'.repeat(100)}</p>`)), 'article');
  });

  it('parseMediaKind accepts only the three kinds', () => {
    assert.equal(parseMediaKind('video'), 'video');
    assert.equal(parseMediaKind('image'), 'image');
    assert.equal(parseMediaKind('article'), 'article');
    assert.equal(parseMediaKind('all'), undefined);
    assert.equal(parseMediaKind('bogus'), undefined);
    assert.equal(parseMediaKind(undefined), undefined);
    assert.equal(parseMediaKind(['video']), undefined);
  });

  it('getVisibleArticlesPage filters by kind with matching total and ignores bogus kind', () => {
    const seed = [
      { fileName: 'mk_video_1.html', inner: '<video src="a.mp4"></video><p>短文案</p>' },
      { fileName: 'mk_image_1.html', inner: `${imgs(6)}<p>${'图'.repeat(150)}</p>` },
      { fileName: 'mk_article_1.html', inner: `<p>${'长文'.repeat(1500)}</p>${imgs(2)}` },
      { fileName: 'mk_article_2.html', inner: `<p>纯文字文章，没有配图也没有视频内容。</p>` },
    ];
    const nowSec = Math.floor(Date.now() / 1000);
    const articlesDir = renderer.getArticlesDir();
    fs.mkdirSync(articlesDir, { recursive: true });
    for (let i = 0; i < seed.length; i++) {
      const s = seed[i];
      fs.writeFileSync(path.join(articlesDir, s.fileName), wrap(s.inner), 'utf-8');
    }
    renderer.saveMeta(seed.map((s, i) => ({
      fileName: s.fileName,
      title: s.fileName,
      author: 'a',
      authorHandle: 'a',
      authorAvatar: '',
      tweetUrl: `https://x.com/a/status/9000000000000000${i}`,
      tweetDate: '2026-12-30',
      savedDate: '2026-12-30',
      tweetTimestamp: nowSec,
      savedTimestamp: nowSec - i,
      contentKey: '',
      sourceType: 'twitter',
    })));

    const all = renderer.getVisibleArticlesPage(0, 60);
    assert.equal(all.total, 4);
    assert.equal(all.items.length, 4);

    const video = renderer.getVisibleArticlesPage(0, 60, 'video');
    assert.equal(video.total, 1);
    assert.deepEqual(video.items.map(i => i.fileName), ['mk_video_1.html']);

    const image = renderer.getVisibleArticlesPage(0, 60, 'image');
    assert.equal(image.total, 1);
    assert.deepEqual(image.items.map(i => i.fileName), ['mk_image_1.html']);

    const article = renderer.getVisibleArticlesPage(0, 60, 'article');
    assert.equal(article.total, 2);
    assert.ok(article.items.every(i => i.mediaKind === 'article'));

    const bogus = renderer.getVisibleArticlesPage(0, 60, parseMediaKind('bogus'));
    assert.equal(bogus.total, 4);
  });
});
