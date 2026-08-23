/**
 * 存量文章摘要回填:npm run backfill:summaries
 * ONLY=<fileName> 只跑单篇(force 重新生成,用于调 prompt 后验证)
 * 并发 3,单篇失败不影响其他;已有摘要的跳过(幂等,可重跑)
 */
import { loadMeta } from '../src/services/renderer';
import { generateArticleSummary } from '../src/services/summary';
import { isLlmEnabled } from '../src/services/llm';

async function main() {
  if (!isLlmEnabled()) {
    console.error('[backfill] LLM not configured. Set LLM_API_KEY.');
    process.exit(1);
  }

  const only = process.env.ONLY;
  const limit = parseInt(process.env.LIMIT || '0', 10) || 0;
  const meta = loadMeta().filter(m => !m.hidden);
  let targets = only
    ? meta.filter(m => m.fileName === only)
    : meta.filter(m => !m.summary);
  // LIMIT=N: 只跑最新的 N 篇(按收藏时间倒序)
  if (!only && limit > 0) {
    targets = targets.sort((a, b) => (b.savedTimestamp || 0) - (a.savedTimestamp || 0)).slice(0, limit);
  }

  if (only && targets.length === 0) {
    console.error(`[backfill] ONLY=${only} not found in meta`);
    process.exit(1);
  }
  console.log(`[backfill] ${targets.length}/${meta.length} article(s) need summary`);

  let done = 0;
  let failed = 0;
  let consecutiveFail = 0;
  const CONCURRENCY = 3;
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    await Promise.all(targets.slice(i, i + CONCURRENCY).map(async (m) => {
      const s = await generateArticleSummary(m.fileName, { force: !!only }).catch(err => {
        console.error(`[backfill] ✗ ${m.fileName}:`, err instanceof Error ? err.message : err);
        return null;
      });
      if (s) {
        done++;
        consecutiveFail = 0;
        console.log(`[backfill] ✓ ${m.fileName} (${s.length} chars)`);
      } else {
        failed++;
        consecutiveFail++;
      }
    }));
    // 熔断:连续失败多为 LLM 配额/鉴权类硬故障(402/401),继续跑只会空转烧钱重试
    if (consecutiveFail >= 10) {
      console.error(`[backfill] ABORT: ${consecutiveFail} consecutive failures (likely LLM quota/auth). Fix and re-run — idempotent.`);
      break;
    }
  }
  console.log(`[backfill] done: ${done} generated, ${failed} failed/skipped`);
}

main().catch(err => {
  console.error('[backfill] fatal:', err);
  process.exit(1);
});
