import { describe, it } from 'node:test';
import assert from 'node:assert';

// summary.ts 顶层会经 renderer → opinions 打开 search.db,隔离到临时目录
import fs from 'fs';
import path from 'path';
import os from 'os';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-test-'));
process.env.SEARCH_DB_PATH = path.join(tmpDir, 'search.db');

const { cleanSummaryOutput } = require('./summary') as typeof import('./summary');

describe('cleanSummaryOutput', () => {
  it('passes a plain valid summary through', () => {
    const s = '本文介绍三层记忆架构：L1 原始事件、L2 按主题整合、L3 长期综合。核心观点是纯文件加索引即可取代向量数据库，适合个人知识库场景。';
    assert.strictEqual(cleanSummaryOutput(s), s);
  });

  it('strips markdown fences and 摘要： prefix', () => {
    const s = '本文介绍三层记忆架构：L1 原始事件、L2 按主题整合、L3 长期综合。核心观点是纯文件加索引即可。';
    assert.strictEqual(cleanSummaryOutput('```markdown\n摘要：' + s + '\n```'), s);
  });

  it('keeps only the first paragraph when model appends explanation', () => {
    const s = '本文介绍三层记忆架构：L1 原始事件、L2 按主题整合、L3 长期综合。核心观点是纯文件加索引即可。';
    assert.strictEqual(cleanSummaryOutput(s + '\n\n希望这个摘要对你有帮助！'), s);
  });

  it('strips wrapping quotes', () => {
    const s = '本文介绍三层记忆架构：L1 原始事件、L2 按主题整合、L3 长期综合。核心观点是纯文件加索引即可。';
    assert.strictEqual(cleanSummaryOutput('「' + s + '」'), s);
    assert.strictEqual(cleanSummaryOutput('"' + s + '"'), s);
  });

  it('rejects refusal/apology output', () => {
    assert.strictEqual(cleanSummaryOutput('抱歉，我无法访问该链接的内容。请您提供正文文本，我才能为您撰写摘要。'), null);
  });

  it('rejects too-short output', () => {
    assert.strictEqual(cleanSummaryOutput('介绍记忆架构'), null);
    assert.strictEqual(cleanSummaryOutput(''), null);
  });
});
