/**
 * 存量文章主题回填：为已有摘要但无主题指派的文章批量 assignArticleTopics。
 *
 * - 幂等：已有 topics 的文章默认跳过；ONLY=<file> 时 force 重派
 * - 并发 3，连续失败 10 次熔断（同 backfill-summaries.ts）
 * - 用法（容器内）: node -r ts-node/register/transpile-only scripts/backfill-topics.ts
 *   ONLY=<fileName.html>  只跑单篇（force 重派）
 *   LIMIT=<n>             只跑前 n 篇
 */

process.env.TS_NODE_TRANSPILE_ONLY = 'true';

import { loadMeta } from '../src/services/renderer';
import { assignArticleTopics } from '../src/services/topics';

const ONLY = process.env.ONLY || '';
const LIMIT = process.env.LIMIT ? parseInt(process.env.LIMIT, 10) : Infinity;

async function main() {
  const meta = loadMeta();
  const candidates = meta.filter(m => {
    if (m.hidden) return false;
    if (!m.summary) return false; // 无摘要的先交给摘要回填/补偿扫描
    if (ONLY) return m.fileName === ONLY;
    return !(m.topics && m.topics.length);
  });

  if (candidates.length === 0) {
    console.log('[backfill-topics] 没有待指派的文章');
    return;
  }

  const list = candidates.slice(0, LIMIT);
  console.log(`[backfill-topics] 待指派 ${candidates.length} 篇${Number.isFinite(LIMIT) ? `，本轮跑 ${list.length} 篇` : ''}${ONLY ? '（ONLY 强制重派）' : ''}`);

  let done = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  const queue = [...list];

  async function worker() {
    while (queue.length > 0) {
      const m = queue.shift()!;
      try {
        const refs = await assignArticleTopics(m.fileName, { force: !!ONLY });
        if (refs && refs.length > 0) {
          done++;
          consecutiveFailures = 0;
        } else {
          failed++;
          consecutiveFailures++;
        }
      } catch (err) {
        failed++;
        consecutiveFailures++;
        console.error(`[backfill-topics] ${m.fileName} failed:`, err instanceof Error ? err.message : err);
      }
      if (consecutiveFailures >= 10) {
        console.error('[backfill-topics] 连续失败 10 次，熔断退出（检查 LLM 配置/代理）');
        queue.length = 0;
      }
    }
  }

  await Promise.all([worker(), worker(), worker()]);
  console.log(`[backfill-topics] 完成: 指派 ${done}, 失败/跳过 ${failed}`);
}

main().catch(err => {
  console.error('[backfill-topics] fatal:', err);
  process.exit(1);
});
