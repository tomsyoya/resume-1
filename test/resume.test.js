const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { PDFDocument } = require('pdfkit');
const { parseArgs, build, createQueue, render } = require('../resume');

test('cli_入力ファイルを引数で受け取る_パス指定あり', () => {
  const args = parseArgs(['docs/INPUT.md']);
  assert.equal(args.input, path.resolve('docs/INPUT.md'));
  assert.equal(args.output, path.resolve(__dirname, '../output/pdf/resume.pdf'));
});

test('cli_入力指定を必須にする_省略または重複', () => {
  assert.throws(() => parseArgs([]), /入力Markdown/);
  assert.throws(() => parseArgs(['--watch']), /入力Markdown/);
  assert.throws(() => parseArgs(['one.md', 'two.md']), /重複/);
  assert.throws(() => parseArgs(['one.md', '--input', 'two.md']), /重複/);
  assert.throws(() => parseArgs(['career.txt']), /\.md/);
  assert.equal(parseArgs(['--help']).help, true);
});

test('cli_入力と出力を指定できる_引数あり', () => {
  const args = parseArgs(['--input', 'career.md', '--output', 'out.pdf', '--watch']);
  assert.equal(args.input, path.resolve('career.md'));
  assert.equal(args.output, path.resolve('out.pdf'));
  assert.equal(args.watch, true);
  assert.throws(() => parseArgs(['--unknown']), /不明/);
  assert.throws(() => parseArgs(['--input']), /値/);
  assert.throws(() => parseArgs(['--output', 'career.md']), /pdf/);
});

test('pdf_成功時だけ置き換える_生成失敗時は既存出力を保持', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'resume-test-'));
  const input = path.join(dir, 'career.md');
  const output = path.join(dir, 'out.pdf');
  try {
    await writeFile(input, '# 職務経歴書\n\n## 保有スキル\n- Go');
    await writeFile(output, 'old');
    await assert.rejects(build({ input, output }, async () => { throw Error('failed'); }));
    assert.equal(await readFile(output, 'utf8'), 'old');
    await build({ input, output }, async (markdown) => {
      assert.match(markdown, /^# 職務経歴書/);
      assert.match(markdown, /- Go/);
      return Buffer.from('%PDF-test');
    });
    assert.equal(await readFile(output, 'utf8'), '%PDF-test');
  } finally { await rm(dir, { recursive: true }); }
});

test('pdf_日本語フォントとリンクを埋め込む_ブラウザー指定が無効でも生成', async () => {
  const previous = process.env.RESUME_BROWSER;
  process.env.RESUME_BROWSER = '/does/not/exist/chrome';
  try {
    const pdf = await render('# 職務経歴書\n\n| 項目 | 内容 |\n| --- | --- |\n| 技術 | Java、日本語 |\n\n- **担当**: [API開発](https://example.com/career)\n\n<p><a href="https://example.com/profile"><img alt="GitHub" src="https://example.com/badge.svg"></a></p>');
    const raw = pdf.toString('latin1');
    assert.equal(raw.slice(0, 5), '%PDF-');
    assert.match(raw, /\/FontFile[23]/);
    assert.match(raw, /\/ToUnicode/);
    assert.match(raw, /https:\/\/example.com\/career/);
    assert.match(raw, /https:\/\/example.com\/profile/);
    assert.doesNotMatch(raw, /badge\.svg/);
  } finally {
    if (previous === undefined) delete process.env.RESUME_BROWSER;
    else process.env.RESUME_BROWSER = previous;
  }
});

test('pdf_長い文章と表を改ページする_A4の複数ページ', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => `| 案件${i + 1} | ${'日本語の設計・実装・テスト。'.repeat(5)} |`).join('\n');
  const pdf = await render(`# 職務経歴書\n\n## 職務経歴詳細\n\n| 案件 | 内容 |\n| --- | --- |\n${rows}\n\n${'長い業務内容の説明です。'.repeat(500)}`);
  const pages = [...pdf.toString('latin1').matchAll(/\/Type \/Page\b/g)].length;
  assert.ok(pages >= 3, `pages=${pages}`);
  assert.ok(pages < 100, `不要な改ページがある: pages=${pages}`);
});

test('pdf_氏名ヘッダーを描く_基本情報表は出さない', async (t) => {
  const drawn = [];
  const originalText = PDFDocument.prototype.text;
  t.mock.method(PDFDocument.prototype, 'text', function (text, ...args) {
    drawn.push({ text: String(text), size: this._fontSize });
    return originalText.call(this, text, ...args);
  });
  const pdf = await render(`<div class="resume-header">
<p class="name">佐野 創也</p>
<p class="name-en">Soya Sano</p>
<p class="meta">静岡県在住　｜　バックエンドエンジニア</p>
<p class="doc-title">職務経歴書</p>
<p>GitHub：<a href="https://github.com/tomsyoya">https://github.com/tomsyoya</a></p>
</div>

## 職務要約

- 要約本文

## 職務経歴詳細

### 株式会社メイプルシステムズ

#### 案件A

保守を担当。`);
  const textOf = value => drawn.filter(item => item.text === value);
  const name = textOf('佐野 創也');
  const title = textOf('職務経歴書');
  assert.equal(name.length, 1);
  assert.equal(title.length, 1);
  assert.ok(name[0].size > title[0].size);
  assert.ok(title[0].size < 14);
  assert.ok(textOf('Soya Sano').length === 1);
  assert.ok(textOf('静岡県在住　｜　バックエンドエンジニア').length === 1);
  assert.ok(textOf('https://github.com/tomsyoya').length === 1);
  assert.ok(textOf('職務要約').length === 1);
  assert.ok(textOf('株式会社メイプルシステムズ').length === 1);
  assert.equal(drawn.some(item => item.text.includes('基本情報')), false);
  assert.equal(drawn.some(item => item.text.includes('生年月日')), false);
  assert.equal(drawn.some(item => item.text.includes('最終学歴')), false);
  assert.match(pdf.toString('latin1'), /https:\/\/github.com\/tomsyoya/);
});

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('pdf_技術スタックのバッジを画像で描く_取得できたPNG', async () => {
  const src = 'https://img.shields.io/badge/-Java-007396?style=flat-square&logo=Java&logoColor=white';
  const requested = [];
  const pdf = await render(`## 技術スタック\n\n![Java](${src})![Go](https://img.shields.io/badge/-Go-00ADD8?style=flat-square&logo=Go&logoColor=white)`, {
    loadImage: async (url) => { requested.push(url); return tinyPng; },
  });
  assert.deepEqual(requested, [
    src,
    'https://img.shields.io/badge/-Go-00ADD8?style=flat-square&logo=Go&logoColor=white',
  ]);
  assert.match(pdf.toString('latin1'), /\/Subtype \/Image/);
});

test('pdf_バッジ取得失敗時は代替テキスト_リンクは維持', async (t) => {
  const drawn = [];
  const originalText = PDFDocument.prototype.text;
  t.mock.method(PDFDocument.prototype, 'text', function (text, ...args) {
    drawn.push(String(text));
    return originalText.call(this, text, ...args);
  });
  const pdf = await render('[![GitHub](https://img.shields.io/badge/-GitHub-181717)](https://github.com/tomsyoya)', {
    loadImage: async () => null,
  });
  assert.ok(drawn.includes('[GitHub]'));
  assert.match(pdf.toString('latin1'), /https:\/\/github.com\/tomsyoya/);
  assert.doesNotMatch(pdf.toString('latin1'), /\/Subtype \/Image/);
});

test('pdf_shieldsのバッジをPNGで取得して再利用する_キャッシュあり', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'resume-badges-'));
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url) => {
    calls.push(String(url));
    return new Response(tinyPng, { status: 200, headers: { 'content-type': 'image/png' } });
  };
  try {
    const markdown = '![Java](https://img.shields.io/badge/-Java-007396?style=flat-square&logo=Java&logoColor=white)';
    const first = await render(markdown, { cacheDir: dir });
    const second = await render(markdown, { cacheDir: dir });
    assert.deepEqual(calls, ['https://img.shields.io/badge/-Java-007396.png?style=flat-square&logo=Java&logoColor=white']);
    assert.match(first.toString('latin1'), /\/Subtype \/Image/);
    assert.match(second.toString('latin1'), /\/Subtype \/Image/);
  } finally {
    global.fetch = original;
    await rm(dir, { recursive: true });
  }
});

test('pdf_shields以外の画像は取得しない_代替テキストのまま', async (t) => {
  const drawn = [];
  const originalText = PDFDocument.prototype.text;
  t.mock.method(PDFDocument.prototype, 'text', function (text, ...args) {
    drawn.push(String(text));
    return originalText.call(this, text, ...args);
  });
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url) => { calls.push(String(url)); throw new Error('network'); };
  try {
    await render('![GitHub](https://example.com/badge.svg)');
    assert.deepEqual(calls, []);
    assert.ok(drawn.includes('[GitHub]'));
  } finally { global.fetch = original; }
});

test('pdf_フォントの指定ミスを通知する_存在しないファイル', async () => {
  await assert.rejects(render('# 職務経歴書', { fontPath: '/does/not/exist/font.ttf' }), /フォント/);
});

test('pdf_同梱日本語フォントを使用する_フォント指定なし', async () => {
  const previousFont = process.env.RESUME_FONT;
  const previousName = process.env.RESUME_FONT_NAME;
  delete process.env.RESUME_FONT;
  delete process.env.RESUME_FONT_NAME;
  try {
    const pdf = await render('# 日本語の職務経歴書\n\n設計・実装・試験。漢字、ひらがな、カタカナ。');
    const raw = pdf.toString('latin1');
    assert.match(raw, /NotoSansCJKjp-Regular/);
    assert.match(raw, /\/FontFile[23]/);
    assert.match(raw, /\/ToUnicode/);
    assert.doesNotMatch(raw, /ArialUnicode|Meiryo/);
  } finally {
    if (previousFont === undefined) delete process.env.RESUME_FONT;
    else process.env.RESUME_FONT = previousFont;
    if (previousName === undefined) delete process.env.RESUME_FONT_NAME;
    else process.env.RESUME_FONT_NAME = previousName;
  }
});

test('pdf_継続ページに所属会社を表示する_複数社の案件がある', async (t) => {
  const drawn = [];
  const originalText = PDFDocument.prototype.text;
  t.mock.method(PDFDocument.prototype, 'text', function (text, ...args) {
    drawn.push(String(text));
    return originalText.call(this, text, ...args);
  });
  const paragraphs = Array.from({ length: 35 }, () => '設計と実装、テストを担当しました。'.repeat(6)).join('\n\n');
  const index = '| 参画期間 | プロジェクト |\n| --- | --- |\n' + Array.from({ length: 9 }, (_, i) => `| 2020/04〜現在 | プロジェクト${i + 1} |`).join('\n');
  const pdf = await render(`## 職務経歴詳細\n\n### 所属会社A\n\n在籍期間: 2020/04〜現在\n\n${index}\n\n#### プロジェクトA\n\n${paragraphs}\n\n### 所属会社B\n\n在籍期間: 2018/04〜2020/03\n\n#### プロジェクトB\n\nシステムの保守を担当。`);
  const pages = [...pdf.toString('latin1').matchAll(/\/Type \/Page\b/g)].length;
  assert.ok(pages >= 3);
  assert.equal(drawn.filter(text => text === '所属会社A（続き）').length, pages - 2);
  assert.equal(drawn.filter(text => text === '所属会社B（続き）').length, 0);
});

test('watch_処理中の更新を再実行する_連続保存', async () => {
  let calls = 0;
  let release;
  const queue = createQueue(async () => {
    calls++;
    if (calls === 1) await new Promise(resolve => { release = resolve; });
  });
  const first = queue();
  queue();
  queue();
  release();
  await first;
  assert.equal(calls, 2);
});

test('watch_保存後にPDFを再生成する_実プロセスでブラウザー不要', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'resume-watch-'));
  const input = path.join(dir, 'career.md');
  const output = path.join(dir, 'career.pdf');
  let child;
  try {
    await writeFile(input, '# 職務経歴書\n\n初回の経歴');
    child = spawn(process.execPath, [path.resolve(__dirname, '../resume.js'), input, '--output', output, '--watch'], {
      cwd: dir, env: { ...process.env, RESUME_BROWSER: '/does/not/exist/chrome' },
    });
    let messages = '';
    child.stdout.on('data', data => { messages += data; });
    child.stderr.on('data', data => { messages += data; });
    async function waitForBuild(count) {
      const deadline = Date.now() + 5000;
      while ((messages.match(/PDF生成完了/g) || []).length < count) {
        assert.equal(child.exitCode, null, messages);
        assert.ok(Date.now() < deadline, messages);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    await waitForBuild(1);
    const first = await readFile(output);
    await writeFile(input, '# 職務経歴書\n\n更新した経歴と新しいプロジェクト');
    await waitForBuild(2);
    const second = await readFile(output);
    assert.equal(second.subarray(0, 5).toString(), '%PDF-');
    assert.notDeepEqual(first, second);
  } finally {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGINT');
      await exited;
    }
    await rm(dir, { recursive: true });
  }
});
