import * as zlib from 'node:zlib';
import { readZip } from '../util/zip';

/**
 * Turns the bytes of one captured source into Markdown with real headings, so later steps can split it into
 * sections and check that nothing in the source's table of contents is lost.
 *
 * Supported: HTML (web pages, Confluence storage format), .docx, .xlsx, .csv, .md, .txt, .pdf (text layer,
 * best effort) and images (read by the model's vision in the pipeline; here only a placeholder).
 * No external libraries: .docx and .xlsx are zip files of XML, read with the built-in zip reader.
 */

export type Format = 'html' | 'docx' | 'xlsx' | 'csv' | 'md' | 'txt' | 'pdf' | 'image' | 'jira';
export interface Normalized {
  title: string;
  markdown: string;
  report: { format: Format; quality: 'good' | 'partial' | 'low'; notes: string[] };
}

export function formatOf(name: string, mime = ''): Format {
  const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) || mime.startsWith('image/')) return 'image';
  if (ext === 'docx') return 'docx';
  if (ext === 'xlsx') return 'xlsx';
  if (ext === 'csv') return 'csv';
  if (ext === 'md' || ext === 'markdown') return 'md';
  if (ext === 'txt') return 'txt';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  return 'html';
}

export const decodeEntities = (s: string): string =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

const clean = (s: string) => s.replace(/[ \t ]+/g, ' ').trim();
const cell = (s: string) => clean(s).replace(/\|/g, '\\|').replace(/\n+/g, ' ');

function table(rows: string[][]): string {
  const r = rows.filter((x) => x.some((c) => c.trim()));
  if (!r.length) return '';
  const w = Math.max(...r.map((x) => x.length));
  const pad = (x: string[]) => [...x, ...Array(w - x.length).fill('')];
  const [head, ...body] = r.map(pad);
  return [`| ${head.map(cell).join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...body.map((x) => `| ${x.map(cell).join(' | ')} |`)].join('\n');
}

// ---------------------------------------------------------------- HTML

export function htmlToMarkdown(html: string): { title: string; markdown: string } {
  let h = html.replace(/<!--[\s\S]*?-->/g, '');
  const title = decodeEntities(clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h)?.[1]?.replace(/<[^>]+>/g, '') ?? ''));
  h = h.replace(/<(script|style|noscript|svg|nav|header|footer|template|head)\b[\s\S]*?<\/\1>/gi, '');
  // Prefer the main content block when the page marks one.
  const main = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(h) ?? /<div[^>]+(?:id|class)="[^"]*(?:main-content|topic|body-content|wiki-content)[^"]*"[^>]*>([\s\S]*)/i.exec(h);
  if (main) h = main[main.length - 1];
  // Tables first, so cell text stays together.
  h = h.replace(/<table\b[\s\S]*?<\/table>/gi, (t) => {
    const rows = [...t.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((r) => [...r[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => decodeEntities(c[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '))));
    return `\n\n${table(rows)}\n\n`;
  });
  h = h
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => `\n\n\`\`\`\n${decodeEntities(c.replace(/<[^>]+>/g, ''))}\n\`\`\`\n\n`)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${'#'.repeat(Number(n))} ${clean(decodeEntities(t.replace(/<[^>]+>/g, '')))}\n\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|ul|ol|section|li|dd|dt|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<img\b[^>]*alt="([^"]+)"[^>]*>/gi, ' [image: $1] ')
    .replace(/<[^>]+>/g, '');
  const md = decodeEntities(h)
    .split('\n')
    .map((l) => (l.startsWith('|') || l.startsWith('```') ? l : l.replace(/[ \t ]+/g, ' ').trimEnd()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, markdown: md };
}

// ---------------------------------------------------------------- DOCX

export function docxToMarkdown(buf: Buffer): { title: string; markdown: string } {
  const files = readZip(buf);
  const xml = files.get('word/document.xml')?.toString('utf8');
  if (!xml) throw new Error('This .docx has no word/document.xml.');
  const text = (frag: string) => decodeEntities([...frag.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g)].map((m) => (m[1] !== undefined ? m[1] : m[0] === '<w:tab/>' ? '\t' : '\n')).join(''));
  const out: string[] = [];
  let title = '';
  const body = xml.slice(xml.indexOf('<w:body'));
  for (const m of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[ >][\s\S]*?<\/w:p>/g)) {
    const blk = m[0];
    if (blk.startsWith('<w:tbl>')) {
      const rows = [...blk.matchAll(/<w:tr[ >][\s\S]*?<\/w:tr>/g)].map((r) => [...r[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((c) => text(c[0])));
      out.push(table(rows));
      continue;
    }
    const t = clean(text(blk));
    if (!t) continue;
    const style = /<w:pStyle w:val="([^"]+)"/.exec(blk)?.[1] ?? '';
    const lvl = /^(?:Heading|heading)\s?(\d)$/.exec(style)?.[1];
    if (style === 'Title') {
      title ||= t;
      out.push(`# ${t}`);
    } else if (lvl) out.push(`${'#'.repeat(Math.min(6, Number(lvl) + (title ? 1 : 0)))} ${t}`);
    else if (/<w:numPr>/.test(blk) || /List/.test(style)) out.push(`- ${t}`);
    else out.push(t);
  }
  return { title, markdown: out.join('\n\n') };
}

// ---------------------------------------------------------------- XLSX / CSV

export function xlsxToMarkdown(buf: Buffer): { title: string; markdown: string } {
  const files = readZip(buf);
  const shared = [...(files.get('xl/sharedStrings.xml')?.toString('utf8') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => decodeEntities([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join('')));
  const wb = files.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const rels = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const target = new Map([...rels.matchAll(/<Relationship[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)].map((m) => [m[1], m[2].replace(/^\/?xl\//, '')]));
  const sheets = [...wb.matchAll(/<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/g)].map((m) => ({ name: decodeEntities(m[1]), file: `xl/${target.get(m[2]) ?? ''}` }));
  const col = (ref: string) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? 'A')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
  const out: string[] = [];
  for (const s of sheets) {
    const xml = files.get(s.file)?.toString('utf8');
    if (!xml) continue;
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = /r="([A-Z]+\d+)"/.exec(c[1])?.[1] ?? 'A1';
        const type = /t="([^"]+)"/.exec(c[1])?.[1];
        const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? '')?.[1] ?? /<t[^>]*>([\s\S]*?)<\/t>/.exec(c[2] ?? '')?.[1] ?? '';
        row[col(ref)] = type === 's' ? (shared[Number(v)] ?? '') : decodeEntities(v);
      }
      rows.push(Array.from(row, (x) => x ?? ''));
    }
    out.push(`## ${s.name}`, table(rows));
  }
  return { title: sheets[0]?.name ?? '', markdown: out.join('\n\n') };
}

export function csvToMarkdown(text: string): string {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cur += '"'), i++;
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',' || ch === ';') row.push(cur), (cur = '');
    else if (ch === '\n') row.push(cur), rows.push(row), (row = []), (cur = '');
    else if (ch !== '\r') cur += ch;
  }
  if (cur || row.length) row.push(cur), rows.push(row);
  return table(rows);
}

// ---------------------------------------------------------------- PDF (text layer, best effort)

export function pdfToText(buf: Buffer): { text: string; pages: number } {
  const s = buf.toString('latin1');
  const chunks: string[] = [];
  const pages = (s.match(/\/Type\s*\/Page\b/g) ?? []).length;
  for (const m of s.matchAll(/<<([\s\S]{0,600}?)>>\s*stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) continue;
    let data = buf.subarray(start, end);
    if (/FlateDecode/.test(m[1])) {
      try {
        data = zlib.inflateSync(data);
      } catch {
        continue;
      }
    } else if (/\/Filter/.test(m[1])) continue;
    const c = data.toString('latin1');
    if (!/\bBT\b/.test(c)) continue;
    for (const bt of c.matchAll(/BT([\s\S]*?)ET/g)) {
      let line = '';
      for (const op of bt[1].matchAll(/\((?:\\.|[^\\)])*\)\s*(?:Tj|'|")|\[((?:\\.|[^\]])*)\]\s*TJ|(T\*|Td|TD)\b/g)) {
        if (op[2] !== undefined || op[0].endsWith('Tj') || /['"]$/.test(op[0])) {
          const raw = op[2] !== undefined ? [...op[2].matchAll(/\((?:\\.|[^\\)])*\)|(-?\d+(?:\.\d+)?)/g)].map((x) => (x[1] && Number(x[1]) < -200 ? ' ' : x[0].startsWith('(') ? x[0].slice(1, -1) : '')).join('') : op[0].slice(1, op[0].lastIndexOf(')'));
          line += raw.replace(/\\([nrt()\\])/g, (_, e) => ({ n: '\n', r: '', t: '\t', '(': '(', ')': ')', '\\': '\\' })[e as string] ?? e).replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
        } else if (line) {
          chunks.push(line);
          line = '';
        }
      }
      if (line) chunks.push(line);
    }
  }
  return { text: chunks.map((l) => clean(l)).filter(Boolean).join('\n'), pages };
}

/** Guess headings in plain text: numbered ("2.3 Attendees") or short Title-Case lines without a full stop. */
export function textToMarkdown(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => {
      const t = l.trim();
      const num = /^(\d+(?:\.\d+){0,3})\.?\s+([A-Z][^.]{2,80})$/.exec(t);
      if (num) return `\n${'#'.repeat(Math.min(6, num[1].split('.').length + 1))} ${num[2]}\n`;
      if (t.length > 2 && t.length < 60 && /^[A-Z][A-Za-z0-9 &/()-]+$/.test(t) && t.split(' ').length <= 7 && !/[.:;,]$/.test(t)) return `\n## ${t}\n`;
      return t;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------- dispatcher

export function normalize(name: string, bytes: Buffer, mime = ''): Normalized {
  const format = formatOf(name, mime);
  const notes: string[] = [];
  const base = name.replace(/\.[^.]+$/, '');
  switch (format) {
    case 'docx': {
      const r = docxToMarkdown(bytes);
      if (!/^#{1,6} /m.test(r.markdown)) notes.push('No heading styles found: the document will be one section.');
      return { title: r.title || base, markdown: ensureTitle(r.markdown, r.title || base), report: { format, quality: notes.length ? 'partial' : 'good', notes } };
    }
    case 'xlsx': {
      const r = xlsxToMarkdown(bytes);
      return { title: base, markdown: `# ${base}\n\n${r.markdown}`, report: { format, quality: 'good', notes } };
    }
    case 'csv':
      return { title: base, markdown: `# ${base}\n\n${csvToMarkdown(bytes.toString('utf8'))}`, report: { format, quality: 'good', notes } };
    case 'md':
      return { title: /^#\s+(.+)$/m.exec(bytes.toString('utf8'))?.[1] ?? base, markdown: ensureTitle(bytes.toString('utf8').replace(/^﻿/, ''), base), report: { format, quality: 'good', notes } };
    case 'txt':
      return { title: base, markdown: ensureTitle(textToMarkdown(bytes.toString('utf8')), base), report: { format, quality: 'partial', notes: ['Plain text: headings were guessed.'] } };
    case 'pdf': {
      const r = pdfToText(bytes);
      const quality = r.text.length < 200 * Math.max(1, r.pages) ? 'low' : 'partial';
      if (quality === 'low') notes.push('Little text was found in this PDF (scanned pages or embedded fonts). Upload a .docx or HTML export if you have one, or screenshots of the pages.');
      notes.push('PDF: headings were guessed from numbering and short lines.');
      return { title: base, markdown: ensureTitle(textToMarkdown(r.text), base), report: { format, quality, notes } };
    }
    case 'image':
      return { title: base, markdown: `# ${base}\n\n[image: ${base}]`, report: { format, quality: 'low', notes: ['Screenshot: read by the model in the normalize step.'] } };
    default: {
      const r = htmlToMarkdown(bytes.toString('utf8'));
      return { title: r.title || base, markdown: ensureTitle(r.markdown, r.title || base), report: { format: 'html', quality: 'good', notes } };
    }
  }
}

function ensureTitle(md: string, title: string): string {
  const first = md.split('\n').find((l) => l.trim());
  return first?.startsWith('# ') ? md : `# ${title}\n\n${md}`;
}
