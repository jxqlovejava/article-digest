import { describe, it } from 'node:test';
import assert from 'node:assert';

// renderer 顶层会打开 search.db / 建 data 目录，隔离到临时目录（同 topics.test.ts）
import fs from 'fs';
import path from 'path';
import os from 'os';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-fallback-test-'));
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');

const {
  renderTweetHtml,
  videoFallbackBoxHtml,
  isDeadRemoteVideoSrc,
} = require('./renderer') as typeof import('./renderer');

const DEAD_TWIMG = 'https://video.twimg.com/amplify_video/2127392141362008064/vid/avc1/854x480/sP4sQTDcqzShj1Dy.mp4?tag=29';
const COS_MP4 = 'https://articlevideo-1316871392.cos.ap-shanghai.myqcloud.com/videos/x_fixvid0.mp4';

function makeTweet(text: string) {
  return {
    id: '2127392141362008064',
    url: 'https://x.com/0xlangeai/status/2127392141362008064',
    text,
    title: 'Google 的 Harness 课程来了',
    author: {
      name: '蓝哥AI',
      screen_name: '0xlangeai',
      avatar_url: 'https://unavatar.io/x/0xlangeai',
    },
    created_at: 'Mon Dec 01 00:00:00 +0000 2026',
    created_timestamp: 1796045550,
    likes: 70,
    retweets: 18,
    replies: 7,
    media: { photos: [], videos: [{ url: DEAD_TWIMG, thumbnail_url: '', type: 'video' }] },
    sourceType: 'twitter',
  } as any;
}

describe('isDeadRemoteVideoSrc', () => {
  it('twimg 原链未被本地/COS 覆盖时判为死链', () => {
    assert.strictEqual(isDeadRemoteVideoSrc(DEAD_TWIMG, DEAD_TWIMG), true);
  });
  it('已落地(COS 或本地相对路径)不算死链', () => {
    assert.strictEqual(isDeadRemoteVideoSrc(DEAD_TWIMG, COS_MP4), false);
    assert.strictEqual(isDeadRemoteVideoSrc(DEAD_TWIMG, '../videos/a_vid0.mp4'), false);
  });
  it('微信 mpvideo 死链交给既有封面盒分支', () => {
    const mp = 'https://mpvideo.qpic.cn/0bc3.jpga.mp4?vid=abc';
    assert.strictEqual(isDeadRemoteVideoSrc(mp, mp), false);
  });
});

describe('renderTweetHtml 视频降级', () => {
  it('[VIDEO:N] 下载失败 → 输出跳原推的降级盒，不留 twimg 播放器', () => {
    const html = renderTweetHtml(makeTweet('开头\n\n[VIDEO:0]\n\n结尾'), [], [], [DEAD_TWIMG], [DEAD_TWIMG]);
    assert.ok(html.includes('video-fallback-box'), '应包含降级盒');
    assert.ok(!/<video[^>]*video\.twimg\.com/.test(html), '不应再有指向 twimg 的 <video>');
    assert.ok(html.includes('href="https://x.com/0xlangeai/status/2127392141362008064"'), '应链回原推');
  });

  it('无 [VIDEO:N] 标记的普通推文（尾部补挂媒体）同样降级', () => {
    const html = renderTweetHtml(makeTweet('只有一段文字，没有媒体标记'), [], [], [DEAD_TWIMG], [DEAD_TWIMG]);
    assert.ok(html.includes('video-fallback-box'));
    assert.ok(!/<video[^>]*video\.twimg\.com/.test(html));
  });

  it('下载成功（COS 地址）时保留内嵌播放器', () => {
    const html = renderTweetHtml(makeTweet('正文\n\n[VIDEO:0]'), [], [], [DEAD_TWIMG], [COS_MP4]);
    assert.ok(html.includes(`<video src="${COS_MP4}"`), 'COS 地址应内嵌播放');
    assert.ok(!html.includes('video-fallback-box'), '不应出现降级盒');
  });
});

describe('videoFallbackBoxHtml', () => {
  it('全内联样式，且转义链接与文案', () => {
    const box = videoFallbackBoxHtml('https://x.com/a/status/1?x=1&y=2', '约 1MB <script>');
    assert.ok(box.includes('style="'), '必须自带内联样式');
    assert.ok(box.includes('x=1&amp;y=2'), 'URL 需转义');
    assert.ok(!box.includes('<script>'), '文案需转义');
  });
});
