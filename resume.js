const fs = require('node:fs/promises');
const { watchFile, unwatchFile } = require('node:fs');
const path = require('node:path');
const { render, configPath } = require('./pdf-renderer');
const root = __dirname;

function parseArgs(argv) {
  const options = {
    input: undefined,
    output: path.join(root, 'output/pdf/resume.pdf'),
    watch: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--watch') options.watch = true;
    else if (arg === '--help') options.help = true;
    else if (arg === '--input' || arg === '--output') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw Error(`${arg} の値が必要です`);
      if (arg === '--input' && options.input) throw Error('入力Markdownの指定が重複しています');
      options[arg.slice(2)] = path.resolve(value);
    } else if (!arg.startsWith('-')) {
      if (options.input) throw Error('入力Markdownの指定が重複しています');
      options.input = path.resolve(arg);
    } else throw Error(`不明な引数: ${arg}`);
  }
  if (options.help) return options;
  if (!options.input) throw Error('入力Markdownを指定してください。例: npm run build:pdf -- docs/INPUT.md');
  if (path.extname(options.input).toLowerCase() !== '.md') throw Error('入力には .md を指定してください');
  if (path.extname(options.output).toLowerCase() !== '.pdf') throw Error('出力には .pdf を指定してください');
  return options;
}

async function build(options, renderer = render) {
  const markdown = await fs.readFile(options.input, 'utf8');
  if (!markdown.trim()) throw Error('入力Markdownが空です');
  const pdf = await renderer(markdown, options);
  await fs.mkdir(path.dirname(options.output), { recursive: true });
  const temp = `${options.output}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temp, pdf);
    await fs.rename(temp, options.output);
  } finally { await fs.rm(temp, { force: true }); }
}

function createQueue(task) {
  let running;
  let pending = false;
  return function enqueue() {
    pending = true;
    if (!running) {
      running = (async () => {
        while (pending) { pending = false; await task(); }
      })().finally(() => { running = undefined; });
    }
    return running;
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('node resume.js 入力.md [--output 経歴.pdf] [--watch]\n入力は --input 入力.md でも指定できます。');
    return;
  }
  const run = async () => {
    await build(options);
    console.log(`PDF生成完了: ${options.output}`);
  };
  if (!options.watch) return run();
  const enqueue = createQueue(async () => {
    try { await run(); } catch (error) { console.error(`生成失敗: ${error.message}`); }
  });
  const files = [options.input, configPath];
  for (const file of files) watchFile(file, { interval: 500 }, enqueue);
  process.once('SIGINT', () => { files.forEach(file => unwatchFile(file)); });
  console.log('保存を監視中です。終了: Ctrl+C');
  await enqueue();
}

module.exports = { parseArgs, build, createQueue, render };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
