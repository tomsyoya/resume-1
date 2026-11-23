const { createHash } = require('node:crypto');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PDFDocument } = require('pdfkit');
const { marked } = require('marked');
const { parseDocument } = require('htmlparser2');

const configPath = path.join(__dirname, 'pdf-config.json');

function findFont(options) {
  const requested = options.fontPath || process.env.RESUME_FONT;
  if (requested) {
    if (!existsSync(requested)) throw Error(`日本語フォントが見つかりません: ${requested}`);
    return { path: requested, name: options.fontName || process.env.RESUME_FONT_NAME };
  }
  const bundled = path.join(__dirname, 'assets/fonts/NotoSansCJKjp-Regular.otf');
  if (!existsSync(bundled)) throw Error('同梱の日本語フォントが見つかりません。assets/fonts を復元してください。');
  return { path: bundled };
}

const badgeCacheDir = path.join(__dirname, '.cache', 'badges');

// スクリプトや任意の外部リソースは実行・取得しない。
// img.shields.io のバッジだけPNGを取得し、失敗時は代替テキストにする。
function inline(nodes, style = {}) {
  const runs = [];
  for (const node of nodes) {
    if (node.type === 'text') {
      runs.push({ text: node.data.replace(/\s+/g, ' '), ...style });
      continue;
    }
    if (!node.name || ['script', 'style', 'iframe', 'object', 'embed'].includes(node.name)) continue;
    const next = { ...style };
    if (['strong', 'b'].includes(node.name)) next.bold = true;
    if (['em', 'i'].includes(node.name)) next.italic = true;
    if (['s', 'del'].includes(node.name)) next.strike = true;
    if (node.name === 'a' && /^(https?:|mailto:)/i.test(node.attribs.href || '')) next.link = node.attribs.href;
    if (node.name === 'br') runs.push({ text: '\n', ...style });
    else if (node.name === 'img') runs.push({ text: `[${node.attribs.alt || '画像'}] `, ...next });
    else runs.push(...inline(node.children || [], next));
  }
  return runs;
}

function hasClass(node, className) {
  return String(node.attribs?.class || '').split(/\s+/).includes(className);
}

function findByClass(node, className) {
  if (node?.name && hasClass(node, className)) return node;
  for (const child of node?.children || []) {
    const found = findByClass(child, className);
    if (found) return found;
  }
  return null;
}

function rawText(node) {
  let text = '';
  for (const child of node?.children || []) {
    if (child.type === 'text') text += child.data;
    else if (child.name === 'br') text += '\n';
    else if (child.name) text += rawText(child);
  }
  return text.replace(/[ \t]*\n[ \t]*/g, '').trim();
}

function linkRuns(node) {
  const runs = [];
  for (const child of node?.children || []) {
    if (child.type === 'text') {
      if (child.data) runs.push({ text: child.data, link: null });
    } else if (child.name === 'a' && /^(https?:|mailto:)/i.test(child.attribs?.href || '')) {
      const text = rawText(child);
      if (text) runs.push({ text, link: child.attribs.href });
    } else if (child.name) runs.push(...linkRuns(child));
  }
  return runs;
}

function findParagraphWithLink(node) {
  if (node?.name === 'p' && linkRuns(node).some(run => run.link)) return node;
  for (const child of node?.children || []) {
    const found = findParagraphWithLink(child);
    if (found) return found;
  }
  return null;
}

function isPng(data) {
  return Buffer.isBuffer(data) && data.length >= 24 && data.length <= 512 * 1024 && data.readUInt32BE(0) === 0x89504e47;
}

function shieldPngUrl(src) {
  let url;
  try { url = new URL(src); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'img.shields.io') return null;
  url.pathname = url.pathname.replace(/\.svg$/i, '');
  if (!/\.png$/i.test(url.pathname)) url.pathname += '.png';
  return url.toString();
}

function badgeItems(node) {
  const items = [];
  for (const child of node.children || []) {
    if (child.type === 'text') {
      if (child.data.trim()) return null;
      continue;
    }
    if (!child.name || ['script', 'style', 'iframe', 'object', 'embed'].includes(child.name)) continue;
    if (child.name === 'img') {
      if (!child.attribs?.src) return null;
      items.push({ src: child.attribs.src, alt: child.attribs.alt || '画像', link: null });
      continue;
    }
    if (child.name === 'a') {
      const href = child.attribs?.href || '';
      const link = /^(https?:|mailto:)/i.test(href) ? href : null;
      const inner = (child.children || []).filter(part => !(part.type === 'text' && !part.data.trim()));
      if (inner.length === 1 && inner[0].name === 'img' && inner[0].attribs?.src) {
        items.push({ src: inner[0].attribs.src, alt: inner[0].attribs.alt || '画像', link });
        continue;
      }
    }
    return null;
  }
  return items.length ? items : null;
}

function collectBadgeSrcs(nodes, srcs) {
  for (const node of nodes || []) {
    if (!node.name || ['script', 'style', 'iframe', 'object', 'embed'].includes(node.name)) continue;
    if (['p', 'blockquote'].includes(node.name)) {
      const items = badgeItems(node);
      if (items) items.forEach(item => srcs.push(item.src));
      continue;
    }
    if (node.name === 'img' && node.attribs?.src) {
      srcs.push(node.attribs.src);
      continue;
    }
    collectBadgeSrcs(node.children, srcs);
  }
}

async function loadCachedShield(src, cacheDir) {
  const url = shieldPngUrl(src);
  if (!url) return null;
  const file = path.join(cacheDir, `${createHash('sha256').update(url).digest('hex')}.png`);
  try {
    const cached = await fs.readFile(file);
    if (isPng(cached)) return cached;
  } catch { /* キャッシュが無い場合は取得する */ }
  const warn = () => console.warn(`バッジ画像を取得できなかったため、代替テキストで表示します: ${src}`);
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
    const type = response.headers.get('content-type') || '';
    if (!response.ok || !/^image\/png\b/i.test(type)) { warn(); return null; }
    const data = Buffer.from(await response.arrayBuffer());
    if (!isPng(data)) { warn(); return null; }
    try {
      await fs.mkdir(cacheDir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, data);
      await fs.rename(temp, file);
    } catch { /* キャッシュに書けなくても描画は続ける */ }
    return data;
  } catch { warn(); return null; }
}

async function loadImages(srcs, options) {
  const loaded = new Map();
  const cacheDir = options.cacheDir || badgeCacheDir;
  await Promise.all([...new Set(srcs)].map(async (src) => {
    try {
      const data = options.loadImage ? await options.loadImage(src) : await loadCachedShield(src, cacheDir);
      if (Buffer.isBuffer(data) && data.length > 0) loaded.set(src, data);
    } catch {
      if (!options.loadImage) console.warn(`バッジ画像を取得できなかったため、代替テキストで表示します: ${src}`);
    }
  }));
  return loaded;
}

async function render(markdown, options = {}) {
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  const font = findFont(options);
  const doc = new PDFDocument({
    size: 'A4', bufferPages: true,
    margins: { top: config.margin, left: config.margin, right: config.margin, bottom: config.bottomMargin },
    info: { Title: '職務経歴書', Creator: 'Markdown Resume / PDFKit' },
  });
  const chunks = [];
  const result = new Promise((resolve, reject) => {
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  try {
    doc.registerFont('Japanese', font.path, font.name);
    doc.font('Japanese').fontSize(config.fontSize);
    const root = parseDocument(marked(markdown));
    const imageSrcs = [];
    collectBadgeSrcs(root.children, imageSrcs);
    const images = await loadImages(imageSrcs, options);
    const left = config.margin;
    const width = doc.page.width - left * 2;
    let activeSection = '';
    let activeCompany = null;
    const pageCompanies = new Map([[doc.page, null]]);
    doc.on('pageAdded', () => { pageCompanies.set(doc.page, activeCompany); });
    const bottom = () => doc.page.height - config.bottomMargin;
    const lineHeight = () => doc.currentLineHeight(true) + config.lineGap;
    const ensureSpace = height => {
      if (doc.y + height > bottom() && doc.y > config.margin) doc.addPage();
    };

    function paragraph(runs, { indent = 0, size = config.fontSize, gap = 5, align = 'left', keepNext = false } = {}) {
      const text = runs.map(run => run.text).join('');
      if (!text.trim()) return;
      doc.font('Japanese').fontSize(size);
      const textOptions = { width: width - indent, lineGap: config.lineGap, align };
      const height = doc.heightOfString(text, textOptions);
      ensureSpace(Math.min(height + (keepNext ? lineHeight() * 2 : 0), bottom() - config.margin));
      for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        doc.fillColor(run.link ? '#244e70' : config.textColor).strokeColor(config.textColor).lineWidth(0.18);
        const opts = {
          ...textOptions, continued: i < runs.length - 1,
          link: run.link || null, underline: Boolean(run.link),
          oblique: Boolean(run.italic), strike: Boolean(run.strike),
          stroke: Boolean(run.bold), fill: true,
        };
        if (i === 0) doc.text(run.text, left + indent, doc.y, opts);
        else doc.text(run.text, opts);
      }
      doc.x = left;
      doc.y += gap;
    }

    function list(node, depth = 0) {
      let index = Number(node.attribs.start || 1);
      for (const item of node.children.filter(child => child.name === 'li')) {
        const content = item.children.filter(child => !['ul', 'ol'].includes(child.name));
        const runs = inline(content);
        const indent = 12 + depth * 14;
        // ラベルだけをページ末尾に残さず、本文の冒頭と同じページへ送る。
        doc.fontSize(config.fontSize);
        const labelOnly = runs.filter(run => run.text.trim()).every(run => run.bold);
        let required = lineHeight() * (labelOnly ? 3 : 2);
        if (labelOnly) {
          const nested = item.children.find(child => ['ul', 'ol'].includes(child.name));
          const firstItem = nested?.children.find(child => child.name === 'li');
          if (firstItem) {
            const firstText = inline(firstItem.children.filter(child => !['ul', 'ol'].includes(child.name))).map(run => run.text).join('');
            const firstHeight = doc.heightOfString(firstText, { width: width - indent - 14, lineGap: config.lineGap });
            required = Math.max(required, lineHeight() + firstHeight + 10);
          }
        }
        ensureSpace(Math.min(required, bottom() - config.margin));
        const y = doc.y;
        doc.fillColor(config.textColor).text(node.name === 'ol' ? `${index++}.` : '•', left + indent - 12, y, { lineBreak: false });
        doc.y = y;
        paragraph(runs, { indent, gap: labelOnly ? 3 : 4, keepNext: labelOnly });
        for (const child of item.children.filter(child => ['ul', 'ol'].includes(child.name))) list(child, depth + 1);
      }
      doc.y += 3;
    }

    function table(node) {
      const rows = [];
      const collect = parent => {
        for (const child of parent.children || []) {
          if (child.name === 'tr') rows.push(child);
          else if (['thead', 'tbody', 'tfoot'].includes(child.name)) collect(child);
        }
      };
      collect(node);
      if (!rows.length) return;
      doc.font('Japanese').fontSize(config.fontSize - 0.5).fillColor(config.textColor);
      ensureSpace(lineHeight() * 3);
      const firstHeader = rows[0].children.find(cell => ['th', 'td'].includes(cell.name));
      const isProjectIndex = inline(firstHeader?.children || []).map(run => run.text).join('').trim() === '参画期間';
      doc.table({
        position: { x: left, y: doc.y }, maxWidth: width,
        columnStyles: isProjectIndex ? [118, '*'] : undefined,
        defaultStyle: { border: 0.5, borderColor: '#cbd2d9', padding: 7, font: 'Japanese', textColor: config.textColor },
        rowStyles: i => i === 0 ? { backgroundColor: '#edf1f5' } : {},
        data: rows.map(row => row.children.filter(cell => ['th', 'td'].includes(cell.name)).map(cell => inline(cell.children).map(run => run.text).join('').trim())),
      });
      doc.x = left;
      doc.y += 10;
    }

    function drawBadges(items) {
      if (!items.length) return;
      // 1ページ目の技術スタックに収まるよう、原稿の20pxより少し小さい12ptにする。
      const targetHeight = 12;
      const gap = 4;
      doc.font('Japanese').fontSize(config.fontSize);
      const prepared = items.map((item) => {
        const text = `[${item.alt}]`;
        const fallback = () => ({ fallback: true, text, w: doc.widthOfString(text), h: doc.currentLineHeight(), link: item.link });
        const data = images.get(item.src);
        if (!data) return fallback();
        try {
          const image = doc.openImage(data);
          let w = image.width * (targetHeight / image.height);
          let h = targetHeight;
          if (w > width) {
            w = width;
            h = image.height * (width / image.width);
          }
          return { fallback: false, image, w, h, link: item.link };
        } catch { return fallback(); }
      });
      let index = 0;
      while (index < prepared.length) {
        const row = [];
        let used = 0;
        while (index < prepared.length) {
          const part = prepared[index];
          if (row.length && used + gap + part.w > width) break;
          row.push(part);
          used += (row.length > 1 ? gap : 0) + part.w;
          index++;
        }
        const rowHeight = Math.max(...row.map(part => part.h));
        ensureSpace(rowHeight + 4);
        const y = doc.y;
        let x = left;
        for (const part of row) {
          if (part.fallback) {
            doc.fillColor(part.link ? '#244e70' : config.textColor);
            doc.text(part.text, x, y + Math.max(0, (rowHeight - part.h) / 2), {
              lineBreak: false, stroke: false, link: part.link || null, underline: Boolean(part.link),
            });
          } else {
            const imageOptions = { width: part.w, height: part.h };
            if (part.link) imageOptions.link = part.link;
            doc.image(part.image, x, y + (rowHeight - part.h) / 2, imageOptions);
          }
          x += part.w + gap;
        }
        doc.x = left;
        doc.y = y + rowHeight + 4;
      }
    }

    function drawResumeHeader(node) {
      const name = rawText(findByClass(node, 'name'));
      const nameEn = rawText(findByClass(node, 'name-en'));
      const meta = rawText(findByClass(node, 'meta'));
      const docTitle = rawText(findByClass(node, 'doc-title'));
      const contact = linkRuns(findParagraphWithLink(node));
      const muted = '#66707c';
      const nameSize = 26;
      const enSize = 11;
      const titleSize = 10.5;
      const metaSize = 10;
      doc.font('Japanese').fillColor(config.textColor);
      doc.fontSize(nameSize);
      const nameHeight = name ? doc.currentLineHeight() : 0;
      doc.fontSize(titleSize);
      const titleWidth = docTitle ? doc.widthOfString(docTitle) : 0;
      const titleHeight = docTitle ? doc.currentLineHeight() : 0;
      const rowHeight = Math.max(nameHeight, titleHeight, lineHeight());
      ensureSpace(rowHeight + 96);
      const top = doc.y;
      if (name) {
        doc.fontSize(nameSize).fillColor(config.textColor);
        doc.text(name, left, top + (rowHeight - nameHeight) / 2, {
          lineBreak: false, stroke: false, link: null, underline: false, width: width - titleWidth - 16,
        });
      }
      if (docTitle) {
        doc.fontSize(titleSize).fillColor(muted);
        doc.text(docTitle, left + width - titleWidth, top + (rowHeight - titleHeight) / 2, {
          lineBreak: false, stroke: false, link: null, underline: false, width: titleWidth + 2,
        });
      }
      let y = top + rowHeight + 8;
      if (nameEn) {
        doc.fontSize(enSize).fillColor(muted);
        const height = doc.currentLineHeight();
        doc.text(nameEn, left, y, { lineBreak: false, stroke: false, link: null, underline: false });
        y += height + 16;
      }
      if (meta) {
        doc.fontSize(metaSize).fillColor(config.textColor);
        const height = doc.heightOfString(meta, { width, lineGap: 2 });
        doc.text(meta, left, y, { width, lineGap: 2, stroke: false, link: null, underline: false });
        y += height + 6;
      }
      if (contact.length) {
        doc.fontSize(metaSize);
        const height = doc.currentLineHeight();
        let x = left;
        for (const run of contact) {
          doc.fillColor(run.link ? '#244e70' : config.textColor);
          const textWidth = doc.widthOfString(run.text);
          doc.text(run.text, x, y, {
            lineBreak: false, stroke: false, underline: Boolean(run.link), link: run.link || null, width: textWidth + 1,
          });
          x += textWidth;
        }
        y += height + 14;
      }
      doc.moveTo(left, y).lineTo(left + width, y).lineWidth(0.7).strokeColor('#c5ced6').stroke();
      doc.fillColor(config.textColor);
      doc.x = left;
      doc.y = y + 6;
    }

    function blocks(nodes) {
      for (const node of nodes) {
        if (!node.name || ['script', 'style', 'iframe', 'object', 'embed'].includes(node.name)) continue;
        if (node.name === 'div' && hasClass(node, 'resume-header')) {
          drawResumeHeader(node);
          continue;
        }
        if (/^h[1-6]$/.test(node.name)) {
          const depth = Number(node.name[1]);
          const title = inline(node.children).map(run => run.text).join('').trim();
          if (depth <= 2) {
            activeSection = title;
            activeCompany = null;
          }
          if (depth === 3 && activeSection === '職務経歴詳細') {
            const previousCompany = activeCompany;
            activeCompany = title;
            if (previousCompany && doc.y > config.margin) doc.addPage();
            const size = config.headingSizes[2] + 1;
            doc.font('Japanese').fontSize(size);
            const bandHeight = doc.heightOfString(title, { width: width - 24, lineGap: config.lineGap }) + 18;
            ensureSpace(bandHeight + 75);
            pageCompanies.set(doc.page, null);
            const y = doc.y;
            doc.rect(left, y, width, bandHeight).fill('#edf1f5');
            doc.rect(left, y, 4, bandHeight).fill(config.accentColor);
            doc.fillColor(config.accentColor).text(title, left + 12, y + 9, { width: width - 24, lineGap: config.lineGap, stroke: false, link: null, underline: false });
            doc.x = left;
            doc.y = y + bandHeight + 10;
            continue;
          }
          const size = config.headingSizes[depth - 1];
          doc.fontSize(size);
          const runs = inline(node.children, { bold: true });
          const headingHeight = doc.heightOfString(runs.map(run => run.text).join(''), { width, lineGap: config.lineGap });
          const compactTechStack = depth === 3 && activeSection === '技術スタック';
          const followingSpace = depth <= 2 ? 110 : depth === 4 && activeCompany ? 120 : compactTechStack ? 20 : 65;
          ensureSpace(headingHeight + followingSpace);
          if (doc.y > config.margin) doc.y += depth === 1 ? 0 : compactTechStack ? 2 : 12;
          paragraph(runs, { size, align: depth === 1 ? 'center' : 'left', gap: depth === 1 ? 14 : compactTechStack ? 2 : 8, keepNext: !compactTechStack });
          if (depth === 2) {
            doc.moveTo(left, doc.y - 3).lineTo(left + width, doc.y - 3).lineWidth(1).strokeColor(config.accentColor).stroke();
            doc.y += 4;
          }
        } else if (node.name === 'ul' || node.name === 'ol') list(node);
        else if (node.name === 'table') table(node);
        else if (node.name === 'hr') {
          ensureSpace(20);
          doc.y += 6;
          doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.5).strokeColor('#d8dee5').stroke();
          doc.y += 12;
        } else if (node.name === 'pre') {
          const text = node.children.map(child => child.children ? child.children.map(part => part.data || '').join('') : child.data || '').join('');
          paragraph([{ text }], { indent: 10, size: config.fontSize - 0.5 });
        } else if (['p', 'blockquote'].includes(node.name)) {
          const badges = badgeItems(node);
          if (badges) drawBadges(badges);
          else paragraph(inline(node.children));
        } else if (node.name === 'img' && node.attribs?.src) {
          drawBadges([{ src: node.attribs.src, alt: node.attribs.alt || '画像', link: null }]);
        } else blocks(node.children || []);
      }
    }

    blocks(root.children);
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      // フッター描画時は本文の下余白制限を外し、余分なページを作らない。
      const originalBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font('Japanese').fontSize(8).fillColor('#666666');
      const company = pageCompanies.get(doc.page);
      if (company) {
        doc.text(`${company}（続き）`, left, 24, { width, lineBreak: false, stroke: false, link: null, underline: false });
      }
      doc.text(`${i + 1} / ${range.count}`, left, doc.page.height - 31, { width, align: 'center', lineBreak: false, stroke: false, link: null, underline: false });
      doc.page.margins.bottom = originalBottom;
    }
    doc.end();
  } catch (error) {
    doc.destroy();
    throw error;
  }
  return result;
}

module.exports = { render, configPath };
