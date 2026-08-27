/**
 * Backfill semantic embeddings for all existing articles (bge-small-zh-v1.5, 512-dim).
 * Run once after deploying the embedding model swap. Idempotent (overwrites).
 *
 * Usage: node scripts/backfill-embeddings.js
 * In Docker: docker exec <app容器> node scripts/backfill-embeddings.js  (cwd=/app, needs dist/)
 *
 * Model weights download to data/.cache/transformers on first run (~95MB, via hf-mirror).
 */
const fs = require('fs');
const path = require('path');

// Prefer compiled dist in production container
let search;
let loadMeta;
try {
  search = require('../dist/services/search');
  loadMeta = require('../dist/services/renderer').loadMeta;
} catch {
  console.error('[backfill-embeddings] Run after npm run build (need dist/).');
  process.exit(1);
}

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(process.cwd(), 'data');
const ARTICLES_DIR = path.join(DATA_DIR, 'articles');

function stripHtml(html) {
  return String(html || '')
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&\w+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function main() {
  if (!fs.existsSync(ARTICLES_DIR)) {
    console.error('[backfill-embeddings] No articles dir:', ARTICLES_DIR);
    process.exit(1);
  }

  const metaList = loadMeta();
  const metaMap = new Map(metaList.map((m) => [m.fileName, m]));
  const files = fs.readdirSync(ARTICLES_DIR).filter((f) => f.endsWith('.html'));
  console.log(`[backfill-embeddings] articles=${files.length} meta=${metaList.length}`);
  console.log('[backfill-embeddings] loading model (first run downloads ~95MB)...');

  const t0 = Date.now();
  let done = 0;
  let failed = 0;
  for (const fileName of files) {
    const meta = metaMap.get(fileName);
    if (!meta) continue;
    let body = '';
    try {
      body = stripHtml(fs.readFileSync(path.join(ARTICLES_DIR, fileName), 'utf-8'));
    } catch {
      body = meta.title || '';
    }
    const text = `${meta.title || ''}\n${meta.author || ''}\n${body}`.slice(0, 4000);
    try {
      await search.generateEmbedding(fileName, text);
    } catch {
      failed++;
    }
    done++;
    if (done % 50 === 0) {
      console.log(`[backfill-embeddings] ${done}/${files.length} (${failed} failed, ${Math.round((Date.now() - t0) / 1000)}s)`);
    }
  }

  console.log(`[backfill-embeddings] done: ${done} articles, ${failed} failed, ${Math.round((Date.now() - t0) / 1000)}s total`);

  if (typeof search.closeSearchDb === 'function') search.closeSearchDb();
  // pipeline holds the ONNX session; force exit so process doesn't hang
  process.exit(failed > 0 && failed === done ? 1 : 0);
}

main();
