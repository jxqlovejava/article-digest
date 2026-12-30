import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const projectRoot = path.join(__dirname, '..', '..');
const tempRoots: string[] = [];

function runTranslationScript(scriptName: string, title: string, body: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'translation-script-test-'));
  tempRoots.push(root);
  fs.cpSync(path.join(projectRoot, 'src'), path.join(root, 'src'), { recursive: true });
  fs.copyFileSync(path.join(projectRoot, 'tsconfig.json'), path.join(root, 'tsconfig.json'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(projectRoot, 'scripts', scriptName), path.join(root, 'scripts', scriptName));
  fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');

  const articlesDir = path.join(root, 'data', 'articles');
  fs.mkdirSync(articlesDir, { recursive: true });
  for (const fileName of ['visible.html', 'hidden.html']) {
    const html = `<html><head><title>${title}</title></head><body>`
      + `<h1 class="article-title">${title}</h1>`
      + `<div class="article-content"><p>${body}</p></div>`
      + '<div class="article-footer"></div></body></html>';
    fs.writeFileSync(path.join(articlesDir, fileName), html);
  }
  fs.writeFileSync(path.join(root, 'data', 'meta.json'), JSON.stringify([
    { fileName: 'visible.html', title },
    { fileName: 'hidden.html', title, hidden: true },
  ]));

  return execFileSync(process.execPath, [
    '-r', 'ts-node/register/transpile-only', path.join(root, 'scripts', scriptName),
  ], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      DRY: '1',
      LLM_API_KEY: '',
      SEARCH_DB_PATH: path.join(root, 'data', 'search.db'),
      TS_NODE_TRANSPILE_ONLY: '1',
    },
  });
}

after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

describe('standalone translation scripts', () => {
  it('foreign translation excludes hidden embedded articles', () => {
    const output = runTranslationScript(
      'translate-foreign-articles.ts',
      'A complete English article title',
      'This is a sufficiently long English article body that must not be translated when its article is hidden.',
    );
    assert.match(output, /非中文候选 1 篇/);
  });

  it('Spanish translation excludes hidden embedded articles', () => {
    const output = runTranslationScript(
      'translate-spanish-articles.ts',
      '¿Cómo aprender español para la vida diaria?',
      '¿Cómo aprender español? Para la vida diaria, el aprendizaje de la lengua es muy importante. '
        + 'Los estudiantes tienen tiempo para practicar cada día con otras personas, pero también pueden leer '
        + 'libros sobre este tema. Desde el primer día, hay mucho que aprender entre todos nosotros.',
    );
    assert.match(output, /探测到西班牙语 1 篇/);
    assert.doesNotMatch(output, /hidden\.html/);
  });
});
